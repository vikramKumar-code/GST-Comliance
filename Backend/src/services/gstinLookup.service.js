const mongoose = require('mongoose');
const GstinCache = require('../models/GstinCache');
const ApiError = require('../utils/apiError');
const { isValidGstin } = require('../utils/gstin');
const logger = require('../utils/logger');

const DEFAULT_TTL_MS =
  (Number(process.env.GSTIN_CACHE_TTL_HOURS) || 168) * 60 * 60 * 1000; // 7 days default

const MOCK_SOURCES = new Set(['mock', 'demo', 'stub', 'fake']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const inFlightSearches = new Map();
const memoryCache = new Map();

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepTrim(val) {
  if (typeof val === 'string') return val.trim();

  if (Array.isArray(val)) {
    return val.map(deepTrim);
  }

  if (isPlainObject(val)) {
    const copy = {};
    for (const [k, v] of Object.entries(val)) {
      const key = typeof k === 'string' ? k.trim() : k;
      if (UNSAFE_KEYS.has(key)) continue;
      copy[key] = deepTrim(v);
    }
    return copy;
  }

  return val;
}

function sanitizeSearchResult(result) {
  if (!isPlainObject(result)) return result;

  const clean = deepTrim(result);
  if (clean.gstin) clean.gstin = String(clean.gstin).toUpperCase();
  if (clean.status) clean.status = String(clean.status).toUpperCase();
  if (clean.businessType) clean.businessType = String(clean.businessType).toUpperCase();
  return clean;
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

function getFinaggService() {
  return require('./finagg.service');
}

function getProviderNameSafe() {
  try {
    const FinaggService = getFinaggService();
    if (FinaggService && typeof FinaggService.getProviderName === 'function') {
      return FinaggService.getProviderName() || 'UNKNOWN';
    }
  } catch {
    // ignore
  }
  return 'UNKNOWN';
}

function cacheEntryProblem(cached, gstin, providerName) {
  if (!isPlainObject(cached?.result)) {
    return 'INVALID_SHAPE';
  }

  const storedGstin = String(cached.result.gstin || '').toUpperCase();
  if (storedGstin && storedGstin !== gstin) {
    return 'GSTIN_MISMATCH';
  }

  if (!cached.result.legalName && !cached.result.tradeName) {
    return 'MISSING_NAMES';
  }

  const expiresAt = new Date(cached.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) {
    return 'INVALID_EXPIRY';
  }

  const src = String(cached.source || '').toLowerCase();
  const live = String(providerName || '').toLowerCase();

  if (MOCK_SOURCES.has(src)) {
    if (live && !MOCK_SOURCES.has(live)) {
      return 'MOCK_SOURCE_IN_LIVE';
    }
    return 'LEGACY_MOCK';
  }

  if (
    cached.result.tradeName === 'Demo Traders' ||
    cached.result.legalName === 'Demo Traders Pvt Ltd'
  ) {
    return 'LEGACY_MOCK';
  }

  return null;
}

async function purgeCache(gstin) {
  try {
    await GstinCache.deleteOne({ gstin });
  } catch (e) {
    logger.debug('Failed to purge GSTIN cache entry', {
      gstin,
      error: safeErrorMessage(e)
    });
  }
}

/**
 * Shared cache-first, in-flight-deduplicated GSTIN search so callers never
 * bypass GstinCache or fire duplicate paid `action=TP` TaxPro calls.
 */
async function searchGstinCached(rawGstin, options = {}) {
  const gstin = String(rawGstin || '').trim().toUpperCase();
  if (!gstin) {
    throw ApiError.validationError('GSTIN is required.');
  }
  if (!isValidGstin(gstin)) {
    throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
  }

  const isTestEnv = process.env.NODE_ENV === 'test';
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const providerName = options.providerName || getProviderNameSafe();
  const forceSync = options.forceSync === true;

  if (!forceSync && !isTestEnv) {
    const mem = memoryCache.get(gstin);
    if (mem && Date.now() < mem.expiresAtMs && !cacheEntryProblem(mem.entry, gstin, providerName)) {
      return {
        ...mem.entry.result,
        source: 'CACHE',
        cached: true,
        verified: mem.entry.result.verified !== false && Boolean(mem.entry.result.legalName || mem.entry.result.tradeName)
      };
    }
    memoryCache.delete(gstin);
  }

  if (!forceSync && mongoose.connection?.readyState === 1) {
    try {
      const cached = await GstinCache.findOne({ gstin }).lean();
      if (cached) {
        const problem = cacheEntryProblem(cached, gstin, providerName);
        if (problem) {
          logger.info('Purging unusable GSTIN cache entry', { gstin, reason: problem });
          await purgeCache(gstin);
        } else if (new Date() < new Date(cached.expiresAt)) {
          GstinCache.updateOne({ gstin }, { $inc: { hitCount: 1 } }).catch(() => {});
          const clean = sanitizeSearchResult(cached.result);
          const verified = clean.verified !== false && Boolean(clean.legalName || clean.tradeName);
          if (!isTestEnv) {
            memoryCache.set(gstin, {
              expiresAtMs: Math.min(new Date(cached.expiresAt).getTime(), Date.now() + 6 * 60 * 60 * 1000),
              entry: { result: clean, expiresAt: cached.expiresAt, source: cached.source }
            });
          }
          return {
            ...clean,
            source: 'CACHE',
            cached: true,
            verified
          };
        } else {
          await purgeCache(gstin);
        }
      }
    } catch (cacheErr) {
      logger.warn('GstinCache read error, falling through to live API', {
        gstin,
        error: safeErrorMessage(cacheErr)
      });
    }
  }

  const FinaggService = getFinaggService();
  if (!FinaggService || typeof FinaggService.searchGstin !== 'function') {
    throw ApiError.providerError('Active GST provider does not support GSTIN search.', 502);
  }

  let searchPromise = inFlightSearches.get(gstin);
  if (!searchPromise) {
    searchPromise = (async () => {
      const rawResult = await FinaggService.searchGstin(gstin);
      if (!isPlainObject(rawResult)) {
        throw ApiError.providerError('GST provider returned an invalid response for GSTIN search.', 502);
      }

      const result = sanitizeSearchResult(rawResult);
      if (!result.legalName && !result.tradeName) {
        throw ApiError.providerError('GST portal did not return registration details for this GSTIN.', 502);
      }

      const verified = result.verified !== false && Boolean(result.legalName || result.tradeName);
      const isCacheable = Boolean(result.legalName || result.tradeName) && result.verified !== false;
      const expiresAt = new Date(Date.now() + ttlMs);

      if (isCacheable && !isTestEnv) {
        memoryCache.set(gstin, {
          expiresAtMs: Math.min(expiresAt.getTime(), Date.now() + 6 * 60 * 60 * 1000),
          entry: { result, expiresAt, source: providerName }
        });
      }

      if (isCacheable && mongoose.connection?.readyState === 1) {
        try {
          await GstinCache.findOneAndUpdate(
            { gstin },
            {
              $set: {
                result,
                expiresAt,
                source: providerName
              },
              $setOnInsert: { hitCount: 0 }
            },
            { upsert: true, new: true }
          );
        } catch (cacheErr) {
          logger.warn('Failed to cache GSTIN search result', {
            gstin,
            error: safeErrorMessage(cacheErr)
          });
        }
      }

      return {
        ...result,
        source: 'LIVE_API',
        cached: false,
        verified
      };
    })().finally(() => {
      inFlightSearches.delete(gstin);
    });

    inFlightSearches.set(gstin, searchPromise);
  }

  return searchPromise;
}

function clearGstinMemoryCache() {
  memoryCache.clear();
}

module.exports = {
  searchGstinCached,
  clearGstinMemoryCache,
  sanitizeSearchResult,
  cacheEntryProblem,
  safeErrorMessage,
  getProviderNameSafe,
  DEFAULT_TTL_MS
};

