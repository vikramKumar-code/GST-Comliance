const mongoose = require('mongoose');
const FinaggService = require('../services/finagg.service');
const {
  searchGstinCached
} = require('../services/gstinLookup.service');
const AuditLog = require('../models/AuditLog');
const ApiError = require('../utils/apiError');
const { isValidGstin } = require('../utils/gstin');
const { resolveWorkspaceId } = require('../utils/workspaceHelper');
const logger = require('../utils/logger');

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_PER_WINDOW = Number(process.env.GSTIN_SEARCH_MAX_PER_MIN) || 30;

// Per-process sliding-window rate limiter.
// Multi-instance deployments should use Redis-backed limiter/middleware.
const rateBuckets = new Map();

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeErrorMessage(error) {
  if (!error) return 'unknown';

  const msg = typeof error.message === 'string' ? error.message : '';

  return (
    msg
      .replace(/https?:\/\/\S+/gi, '[URL_REDACTED]')
      .replace(
        /(password|token|secret|authtoken|auth-token|OTP|sid|sign|aspid)\s*[:=]\s*\S+/gi,
        '$1=[REDACTED]'
      )
      .slice(0, 200) || 'unknown'
  );
}

function makeRateLimitError() {
  const msg = 'Too many GSTIN searches. Please wait a minute and try again.';

  let err;

  if (typeof ApiError.rateLimited === 'function') {
    err = ApiError.rateLimited(msg);
  } else {
    err = ApiError.validationError(msg);
  }

  try {
    if (err && typeof err === 'object') {
      err.statusCode = 429;
      err.code = err.code || 'RATE_LIMITED';
    }
  } catch (_) {
    // Ignore if error object is frozen/sealed.
  }

  return err;
}

function enforceRateLimit(key) {
  const now = Date.now();

  let arr = rateBuckets.get(key);

  if (!arr) {
    arr = [];
    rateBuckets.set(key, arr);
  }

  while (arr.length && now - arr[0] >= RATE_WINDOW_MS) {
    arr.shift();
  }

  if (arr.length >= RATE_MAX_PER_WINDOW) {
    throw makeRateLimitError();
  }

  arr.push(now);

  // Prevent unbounded memory growth under abuse/random keys.
  if (rateBuckets.size > 5000) {
    for (const [bucketKey, timestamps] of rateBuckets.entries()) {
      if (
        !timestamps.length ||
        now - timestamps[timestamps.length - 1] >= RATE_WINDOW_MS
      ) {
        rateBuckets.delete(bucketKey);
      }
    }
  }
}

function writeAudit(entry) {
  if (mongoose.connection?.readyState !== 1) return;

  AuditLog.create(entry).catch((e) => {
    logger.warn('AuditLog write failed', {
      action: entry?.action,
      error: safeErrorMessage(e)
    });
  });
}

function getProviderNameSafe() {
  try {
    if (FinaggService && typeof FinaggService.getProviderName === 'function') {
      return FinaggService.getProviderName() || 'UNKNOWN';
    }
  } catch (_) {
    // ignore
  }

  return 'UNKNOWN';
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

exports.search = async (req, res, next) => {
  // workspaceId OUTER scope me — catch block bhi access kar sake
  let workspaceId = null;

  try {
    // Tenant/user data should not be stored by intermediaries.
    res.setHeader('Cache-Control', 'no-store');

    // 1. Input Extraction & Validation
    // Supports POST body, GET query, and route params.
    const rawGstin =
      req.body?.gstin ||
      req.query?.gstin ||
      req.params?.gstin;

    const gstin =
      typeof rawGstin === 'string'
        ? rawGstin.trim().toUpperCase()
        : '';

    if (!gstin) {
      throw ApiError.validationError('GSTIN is required.');
    }

    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin(
        'Invalid GSTIN format. Must be 15 alphanumeric characters.'
      );
    }

    // Paid GSP API protection: per-user/member/IP sliding window.
    const rateKey = String(
      req.user?._id ||
      req.memberId ||
      req.user?.memberId ||
      req.ip ||
      'anon'
    );

    enforceRateLimit(rateKey);

    // Resolve workspace context for audit logging.
    workspaceId = await resolveWorkspaceId(req).catch((e) => {
      logger.debug('workspaceId resolution skipped for GSTIN search', {
        error: safeErrorMessage(e)
      });

      return null;
    });

    const providerName = getProviderNameSafe();

    // 2. Shared cache-first lookup (memory + GstinCache + in-flight dedupe)
    const lookup = await searchGstinCached(gstin, { providerName });

    // 3. Audit Log
    writeAudit({
      workspaceId,
      userId: req.user?._id || null,
      memberId: req.memberId || req.user?.memberId || null,
      gstin,
      action: 'GSTIN_SEARCH',
      status: 'SUCCESS',
      ipAddress: req.ip || null,
      metadata: {
        provider: providerName,
        cached: Boolean(lookup.cached)
      }
    });

    // 4. Return Response — controlled keys AFTER spread.
    return res.status(200).json({
      ...lookup,
      success: true,
      source: lookup.source || (lookup.cached ? 'CACHE' : 'LIVE_API'),
      gstin,
      verified: lookup.verified !== false && Boolean(lookup.legalName || lookup.tradeName)
    });
  } catch (error) {
    // Log Failure with context
    const failedGstin = String(
      req.body?.gstin ||
      req.query?.gstin ||
      req.params?.gstin ||
      ''
    ).trim().toUpperCase();

    if (failedGstin) {
      writeAudit({
        workspaceId,
        userId: req.user?._id || null,
        memberId: req.memberId || req.user?.memberId || null,
        gstin: failedGstin,
        action: 'GSTIN_SEARCH',
        status: 'FAILURE',
        ipAddress: req.ip || null,
        metadata: {
          error: safeErrorMessage(error),
          errorCd: error.errorCd || undefined
        }
      });
    } else {
      logger.debug('GSTIN search rejected before provider call', {
        error: safeErrorMessage(error)
      });
    }

    next(error);
  }
};