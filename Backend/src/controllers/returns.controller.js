const crypto = require('node:crypto');
const ReturnService = require('../services/return.service');
const { shouldSimulateDown } = require('../utils/testHooks');
const { resolveWorkspaceId } = require('../utils/workspaceHelper');
const Workspace = require('../models/Workspace');
const Invoice = require('../models/Invoice');
const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const { isValidGstin, isValidEvcOtp } = require('../utils/gstin');
const { isLiveFilingEnabled } = require('../utils/filingMode');
const { extractPortalErrorReportDetails } = require('../utils/portalErrorReport');

/* -------------------------------------------------------------------------- */
/* Config                                                                     */
/* -------------------------------------------------------------------------- */

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const PERIOD_REGEX = /^(0[1-9]|1[0-2])(19|20)\d{2}$/;
const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;

// GSTN Save/Submit/Proceed are asynchronous. Poll RETSTATUS until processed.
// Default: 20 attempts * 3s = 60s.
// IMPORTANT: Filing routes must have HTTP timeout > this value, e.g. 90-120s.
const POLL_TRIES = Math.max(1, Number(process.env.GST_FILING_POLL_TRIES || 20));
const POLL_DELAY_MS = Math.max(500, Number(process.env.GST_FILING_POLL_DELAY_MS || 3000));

const TZ_OFFSET_MIN = Number(process.env.GST_TZ_OFFSET_MIN || 330);
const TZ_OFFSET_MS = TZ_OFFSET_MIN * 60 * 1000;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeErrorMessage(error) {
  if (!error) return 'unknown';

  const msg = typeof error.message === 'string' ? error.message : '';

  return (
    msg
      .replace(/https?:\/\/\S+/gi, '[URL_REDACTED]')
      .replace(/[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z][1-9A-Za-z][Zz1-9A-Ja-j][0-9A-Za-z]/gi, '[GSTIN]')
      .replace(/[A-Z]{5}[0-9]{4}[A-Z]/gi, '[PAN]')
      .replace(/\b\d{4,}\b/g, '[NUM]')
      .replace(
        /(password|token|secret|authtoken|auth-token|OTP|sid|sign|aspid|arn|reference_id)\s*[:=]\s*\S+/gi,
        '$1=[REDACTED]'
      )
      .slice(0, 220) || 'unknown'
  );
}

function getUsername(req) {
  return (
    req.body?.username ||
    req.query?.username ||
    req.username ||
    req.session?.username ||
    ''
  ).trim();
}

function errCdOf(err) {
  return (
    err?.errorCd ||
    err?.response?.data?.error?.error_cd ||
    err?.response?.data?.error_cd ||
    undefined
  );
}

function requirePeriod(value, label = 'period') {
  const period = String(value || '').trim();

  if (!period || !PERIOD_REGEX.test(period)) {
    throw ApiError.validationError(`A valid ${label} (MMYYYY) is required.`);
  }

  return period;
}

function currentIstPeriod() {
  const d = new Date(Date.now() + TZ_OFFSET_MS);
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const year = d.getUTCFullYear();
  return `${month}${year}`;
}

/**
 * Parses and validates excluded invoice IDs.
 * Accepts array, comma-separated string, or single value.
 */
function parseExcludedIds(value, label = 'excludedInvoiceIds') {
  if (value === undefined || value === null || value === '') {
    return [];
  }

  let raw;

  if (Array.isArray(value)) {
    raw = value;
  } else if (typeof value === 'string') {
    raw = value.split(',');
  } else {
    raw = [value];
  }

  const seen = new Set();
  const out = [];

  for (const item of raw) {
    const id = String(item ?? '').trim();

    if (!id) continue;

    if (!OBJECT_ID_REGEX.test(id)) {
      throw ApiError.validationError(
        `${label} contains invalid ObjectId: ${id}. Invoice IDs must be 24-character MongoDB ObjectIds.`
      );
    }

    if (seen.has(id)) continue;

    seen.add(id);
    out.push(id);
  }

  return out;
}

/**
 * Canonical JSON stringify with sorted object keys.
 * Used for stable payload hashing across prepare-filing and file-evc.
 */
function canonicalJsonStringify(value) {
  return JSON.stringify(value, function replacer(key, val) {
    if (val === undefined) return undefined;

    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const sorted = {};
      for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) {
          sorted[k] = val[k];
        }
      }
      return sorted;
    }

    return val;
  });
}

function normalizeBreakupForHash(rawBreakup, period) {
  const arr = Array.isArray(rawBreakup)
    ? rawBreakup
    : (Array.isArray(rawBreakup?.breakup)
      ? rawBreakup.breakup
      : (Array.isArray(rawBreakup?.liab_breakup)
        ? rawBreakup.liab_breakup
        : []));

  return arr.map((item) => {
    const retPeriod = item.ret_period || item.liab_period || period || '';
    const liab = item.liability || item || {};
    return {
      ret_period: retPeriod,
      liability: {
        iamt: Number(liab.iamt || 0),
        camt: Number(liab.camt || 0),
        samt: Number(liab.samt || 0),
        csamt: Number(liab.csamt || 0)
      }
    };
  });
}

function hashPayload(payload) {
  return crypto
    .createHash('sha256')
    .update(canonicalJsonStringify(payload ?? null))
    .digest('hex');
}

function hashGstr3BPrepared(prepared, extras = {}) {
  return hashPayload({
    payload: prepared?.payload ?? null,
    offsetPayload: prepared?.offsetPayload ?? null,
    liabilityBreakup: normalizeBreakupForHash(extras.liabilityBreakup, extras.period),
    openingBalance: extras.openingBalance ?? null,
    recomputeInterest: Boolean(extras.recomputeInterest)
  });
}

/**
 * Prevents sending duplicate responses if HTTP connection timed out while
 * processing continues in background.
 */
function sendJson(res, status, body) {
  if (res.headersSent) {
    logger.warn('Response already sent (likely HTTP timeout) — skipping duplicate response', {
      status
    });
    return;
  }

  res.status(status).json(body);
}

function forwardError(res, next, error) {
  if (res.headersSent) {
    logger.error('Request already responded (timeout?) — logging error instead of forwarding', {
      error_cd: errCdOf(error),
      code: error?.code,
      message: safeErrorMessage(error)
    });
    return;
  }

  next(error);
}

/**
 * GSTIN comes from a TRUSTED source only (workspace, or GST session set by auth middleware).
 * A GSTIN sent in query / body / header is accepted only if it equals the trusted one.
 * No silent TEST_GSTIN fallback outside NODE_ENV=test.
 */
async function resolveContext(req) {
  const workspaceId = await resolveWorkspaceId(req).catch((e) => {
    logger.debug('workspaceId resolution skipped', {
      error: safeErrorMessage(e)
    });
    return null;
  });

  const ws = workspaceId
    ? await Workspace.findById(workspaceId).lean().catch(() => null)
    : null;

  const trusted = ws?.gstin || req.gstin;
  const requested =
    req.query?.gstin ||
    req.body?.gstin ||
    req.headers?.['x-gstin'];

  let gstin = trusted;

  if (!gstin) {
    const env = process.env.NODE_ENV;

    if (env === 'test') {
      gstin = requested || process.env.TEST_GSTIN;
    } else if (env !== 'production') {
      gstin = requested; // local development convenience only
    }
  }

  if (!gstin) {
    throw ApiError.validationError(
      'Active workspace does not have a linked GSTIN. Please link your GSTIN in Settings or log in via GSTIN OTP first.'
    );
  }

  gstin = String(gstin).trim().toUpperCase();

  if (!isValidGstin(gstin)) {
    throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
  }

  if (trusted && requested) {
    const requestedNorm = String(requested).trim().toUpperCase();

    if (requestedNorm && requestedNorm !== gstin) {
      throw ApiError.validationError('The requested GSTIN does not belong to the active workspace.');
    }
  }

  return {
    workspaceId: workspaceId || req.workspaceId || null,
    gstin
  };
}

/**
 * AuditLog compatibility helper.
 * Copies metadata/details depending on model schema and drops unknown top-level fields.
 */
async function writeAudit(entry) {
  try {
    const AuditLog = require('../models/AuditLog');
    const paths = AuditLog.schema?.paths || {};
    const payload = { ...entry };

    if (paths.details && !payload.details && payload.metadata) {
      payload.details = typeof payload.metadata === 'string'
        ? payload.metadata
        : JSON.stringify(payload.metadata);
    }

    if (payload.details && typeof payload.details !== 'string') {
      payload.details = JSON.stringify(payload.details);
    }

    if (paths.metadata && !payload.metadata && payload.details) {
      payload.metadata = payload.details;
    }

    if (Object.keys(paths).length > 0) {
      for (const key of Object.keys(payload)) {
        if (!paths[key]) delete payload[key];
      }
    }

    await AuditLog.create(payload);
  } catch (e) {
    logger.error('AuditLog write failed', {
      action: entry?.action,
      reason: safeErrorMessage(e)
    });
  }
}

/**
 * In-process guard against double submit (single instance only).
 * For multiple instances use a distributed lock (Redis SET NX EX or DB unique index).
 */
const inFlight = new Set();

function acquireLock(key) {
  if (inFlight.has(key)) {
    throw ApiError.validationError(
      'A filing for this return period is already in progress. Please wait for it to finish.'
    );
  }

  inFlight.add(key);

  return () => inFlight.delete(key);
}

async function assertNotAlreadyFiled(workspaceId, type, period) {
  const Filing = require('../models/Filing');

  const existing = await Filing.findOne({
    workspaceId,
    type,
    period,
    arn: { $type: 'string', $nin: [null, ''] }
  }).lean();

  if (existing) {
    throw ApiError.conflict(
      `${type} for ${period} already has a filing ARN. Check filing history instead of preparing or filing it again.`
    );
  }
}

/**
 * Centralized reference_id resolver:
 * Official GSTN Save/Submit response schema requires `reference_id`.
 * Tolerates legacy `ref_id` too.
 */
function getRequiredRefId(res, label) {
  const refId = res?.reference_id || res?.ref_id;

  if (!refId || typeof refId !== 'string' || !refId.trim()) {
    throw ApiError.providerError(
      `${label}: GSTN response did not include required reference_id. Operation was not confirmed.`,
      502
    );
  }

  return refId.trim();
}

function getGstr1PreFileStep(provider) {
  const configured = String(process.env.TAXPRO_GSTR1_PRE_FILE_STEP || '').trim().toLowerCase();
  const fallback = provider?.apiProfile === 'current' ? 'none' : 'proceed';

  if (['none', 'proceed', 'retsubmit'].includes(configured)) {
    return configured;
  }

  return fallback;
}

function assertLiveProvider(provider, methods, label) {
  if (!provider || methods.some((m) => typeof provider[m] !== 'function')) {
    throw ApiError.providerError(
      `Active GST provider does not support the complete ${label} filing flow.`,
      502
    );
  }
}

function assertGstr1ProviderForStep(provider, step) {
  const required = ['saveGstr1', 'fileGstr1', 'trackStatus'];

  if (step === 'proceed') required.push('proceedToFile');
  if (step === 'retsubmit') required.push('submitGstr1');

  assertLiveProvider(provider, required, 'GSTR-1');
}

/**
 * Save / Submit / Proceed are asynchronous on the GST side.
 * Poll RETSTATUS until processed.
 *
 * GSTN status codes:
 * P  = processed
 * PE = processed with errors
 * ER = error
 * IP = in progress
 */
async function waitForProcessed(provider, refId, ctx, label, { req } = {}) {
  if (typeof provider.trackStatus !== 'function') {
    throw ApiError.providerError('Active GST provider cannot track processing status.', 502);
  }

  if (!refId) {
    throw ApiError.providerError(`${label}: reference id missing, cannot track processing.`, 502);
  }

  let timeoutWarned = false;
  let missingStatusCount = 0;

  for (let attempt = 1; attempt <= POLL_TRIES; attempt += 1) {
    const res = await provider.trackStatus(refId, {
      gstin: ctx.gstin,
      username: ctx.username,
      token: ctx.gstToken,
      gstToken: ctx.gstToken,
      period: ctx.period,
      ret_period: ctx.period,
      returnType: label.toUpperCase().includes('2X')
        ? 'GSTR2X'
        : label.toUpperCase().includes('3B')
          ? 'GSTR3B'
          : 'GSTR1'
    });

    const st = String(res?.status_cd || '').toUpperCase();

    logger.info(`${label}: status poll ${attempt}/${POLL_TRIES}`, {
      status: st
    });

    if (!st) {
      missingStatusCount += 1;

      logger.warn(`${label}: status_cd missing in trackStatus response`, {
        attempt,
        responseKeys: Object.keys(res || {})
      });

      if (missingStatusCount >= 3) {
        throw ApiError.providerError(
          `${label}: GST portal status response is malformed (missing status_cd).`,
          502
        );
      }
    } else {
      missingStatusCount = 0;
    }

    if (req?.timedout && !timeoutWarned) {
      timeoutWarned = true;
      logger.warn(`${label}: HTTP request timed out — continuing processing in background`, {
        attempt
      });
    }

    if (st === 'P') return res;

    if (st === 'PE' || st === 'ER') {
      const report = res?.error_report || res?.data?.error_report || null;
      const parsedReport = extractPortalErrorReportDetails(report);
      const reportMsg =
        report?.error_msg ||
        report?.message ||
        res?.data?.error?.message ||
        res?.data?.message ||
        parsedReport.summaryText ||
        (typeof report === 'string' ? report : null);
      const reportCd =
        res?.error_cd ||
        report?.error_cd ||
        res?.data?.error?.error_cd ||
        parsedReport.firstCode ||
        (st === 'PE' ? 'PROCESSED_WITH_ERRORS' : 'PROCESSING_ERROR');

      let serializedReport = null;
      if (report && typeof report === 'object') {
        try {
          serializedReport = JSON.stringify(report);
        } catch {
          serializedReport = null;
        }
      }

      logger.error(`${label}: GST portal reported ${st}`, {
        status: st,
        error_cd: reportCd,
        error_msg: reportMsg,
        error_report: serializedReport || report
      });

      const detailMsg = reportMsg
        ? `${label}: GST portal error (${reportCd}): ${reportMsg}`
        : `${label}: the GST portal reported processing errors (${reportCd}). Please review the error report and correct the data.`;

      const err = ApiError.validationError(detailMsg);

      err.errorCd = reportCd;
      err.errorReport = report;
      if (report) {
        err.details = {
          error_report: report,
          ...(parsedReport.items.length > 0 ? { items: parsedReport.items } : {})
        };
      }

      throw err;
    }

    await sleep(POLL_DELAY_MS);
  }

  throw ApiError.providerError(
    `${label}: the GST portal is still processing. Please try again in a few minutes.`,
    504
  );
}

/**
 * GSTR-1: Save -> poll -> (pre-file step) -> poll.
 *
 * TAXPRO_GSTR1_PRE_FILE_STEP = retsubmit | proceed | none
 * Default: legacy -> proceed, current -> none.
 */
async function runGstr1PrepareSteps(provider, prepared, ctx, req, preFileStep) {
  const { gstin, period, username, gstToken } = ctx;

  const saved = await provider.saveGstr1(prepared.payload, {
    gstin,
    period,
    username,
    token: gstToken,
    gstToken
  });

  const saveRefId = getRequiredRefId(saved, 'GSTR-1 save');
  await waitForProcessed(provider, saveRefId, ctx, 'GSTR-1 save', { req });

  const step = preFileStep || getGstr1PreFileStep(provider);

  if (step === 'proceed' && typeof provider.proceedToFile === 'function') {
    try {
      const proceeded = await provider.proceedToFile(period, {
        gstin,
        username,
        token: gstToken,
        gstToken,
        returnType: 'GSTR1'
      });

      if (proceeded?.isSync === 'Y') {
        return saveRefId;
      }

      const proceedRefId = getRequiredRefId(proceeded, 'GSTR-1 proceed to file');
      await waitForProcessed(provider, proceedRefId, ctx, 'GSTR-1 proceed to file', { req });

      return saveRefId;
    } catch (procErr) {
      logger.warn('GSTR-1 proceedToFile failed, attempting RETSUBMIT fallback', {
        error: safeErrorMessage(procErr)
      });

      if (typeof provider.submitGstr1 === 'function') {
        const submitted = await provider.submitGstr1(period, {
          gstin,
          username,
          token: gstToken,
          gstToken
        });

        const submitRefId = getRequiredRefId(submitted, 'GSTR-1 submit');
        await waitForProcessed(provider, submitRefId, ctx, 'GSTR-1 submit', { req });

        return saveRefId;
      }

      throw procErr;
    }
  }

  if (step === 'retsubmit' && typeof provider.submitGstr1 === 'function') {
    const submitted = await provider.submitGstr1(period, {
      gstin,
      username,
      token: gstToken,
      gstToken
    });

    const submitRefId = getRequiredRefId(submitted, 'GSTR-1 submit');
    await waitForProcessed(provider, submitRefId, ctx, 'GSTR-1 submit', { req });
  }

  return saveRefId;
}

function hasPositiveAmounts(obj, excludeKeys = ['liab_ldg_id', 'trans_typ']) {
  if (!obj || typeof obj !== 'object') return false;

  return Object.entries(obj).some(([key, value]) => {
    if (excludeKeys.includes(key)) return false;
    const num = Number(value);
    return Number.isFinite(num) && num > 0.000001;
  });
}

/**
 * Detects whether GSTR-3B liability is actually offset on GST portal.
 * Checks for actual non-zero tax payment amounts in pditc or pdcash.
 * Note: tx_pmt.tx_py is merely the tax payable liability calculation table, NOT proof of offset!
 */
function hasActualPortalOffset(txPmt) {
  if (!txPmt || typeof txPmt !== 'object') return false;

  const pditc = txPmt.pditc;
  if (pditc && typeof pditc === 'object') {
    const itcRows = Array.isArray(pditc) ? pditc : [pditc];
    if (itcRows.some((row) => hasPositiveAmounts(row))) return true;
  }

  const pdcash = txPmt.pdcash;
  if (Array.isArray(pdcash)) {
    const hasCash = pdcash.some((row) => hasPositiveAmounts(row));
    if (hasCash) return true;
  }

  return false;
}

function amountsMatch(a, b, tolerance = 0.01) {
  return Math.abs(Number(a || 0) - Number(b || 0)) <= tolerance;
}

function isSameGstr3bCoreData(portal, prepared) {
  if (!portal || !prepared) return false;

  const pSup = portal.sup_details;
  const qSup = prepared.sup_details;
  if (!pSup || !qSup) return false;

  const od1 = pSup.osup_det || {};
  const od2 = qSup.osup_det || {};
  const outwardMatch =
    amountsMatch(od1.txval, od2.txval) &&
    amountsMatch(od1.iamt, od2.iamt) &&
    amountsMatch(od1.camt, od2.camt) &&
    amountsMatch(od1.samt, od2.samt) &&
    amountsMatch(od1.csamt, od2.csamt);

  if (!outwardMatch) return false;

  // Zero-rated & nil/exempt & non-GST
  const oz1 = pSup.osup_zero || {};
  const oz2 = qSup.osup_zero || {};
  if (!amountsMatch(oz1.txval, oz2.txval) || !amountsMatch(oz1.iamt, oz2.iamt) || !amountsMatch(oz1.csamt, oz2.csamt)) return false;

  const on1 = pSup.osup_nil_exmp || {};
  const on2 = qSup.osup_nil_exmp || {};
  if (!amountsMatch(on1.txval, on2.txval)) return false;

  const ng1 = pSup.osup_nongst || {};
  const ng2 = qSup.osup_nongst || {};
  if (!amountsMatch(ng1.txval, ng2.txval)) return false;

  const rev1 = pSup.isup_rev || {};
  const rev2 = qSup.isup_rev || {};
  if (
    !amountsMatch(rev1.txval, rev2.txval) ||
    !amountsMatch(rev1.iamt, rev2.iamt) ||
    !amountsMatch(rev1.camt, rev2.camt) ||
    !amountsMatch(rev1.samt, rev2.samt) ||
    !amountsMatch(rev1.csamt, rev2.csamt)
  ) return false;

  // Table 3.1.1 ECO u/s 9(5)
  const ecoSup1 = portal.eco_dtls?.eco_sup || {};
  const ecoSup2 = prepared.eco_dtls?.eco_sup || {};
  if (
    !amountsMatch(ecoSup1.txval, ecoSup2.txval) ||
    !amountsMatch(ecoSup1.iamt, ecoSup2.iamt) ||
    !amountsMatch(ecoSup1.camt, ecoSup2.camt) ||
    !amountsMatch(ecoSup1.samt, ecoSup2.samt) ||
    !amountsMatch(ecoSup1.csamt, ecoSup2.csamt)
  ) return false;

  const ecoReg1 = portal.eco_dtls?.eco_reg_sup || {};
  const ecoReg2 = prepared.eco_dtls?.eco_reg_sup || {};
  if (!amountsMatch(ecoReg1.txval, ecoReg2.txval)) return false;

  // Compare itc_elg net ITC
  const itc1 = portal.itc_elg?.itc_net || {};
  const itc2 = prepared.itc_elg?.itc_net || {};
  const itcMatch =
    amountsMatch(itc1.iamt, itc2.iamt) &&
    amountsMatch(itc1.camt, itc2.camt) &&
    amountsMatch(itc1.samt, itc2.samt) &&
    amountsMatch(itc1.csamt, itc2.csamt);

  return itcMatch;
}

function extractPortalNetTaxPay(summary) {
  const Gstr3bService = require('../services/gstr3b.service');
  return Gstr3bService.resolvePortalNetTaxPay(summary);
}

function hasPortalNetPayableOrFee(portalNetTaxPay) {
  if (!Array.isArray(portalNetTaxPay)) return false;
  return portalNetTaxPay.some((row) =>
    Number(row?.igst?.tx || 0) > 0 ||
    Number(row?.igst?.intr || 0) > 0 ||
    Number(row?.cgst?.tx || 0) > 0 ||
    Number(row?.cgst?.intr || 0) > 0 ||
    Number(row?.cgst?.fee || 0) > 0 ||
    Number(row?.sgst?.tx || 0) > 0 ||
    Number(row?.sgst?.intr || 0) > 0 ||
    Number(row?.sgst?.fee || 0) > 0 ||
    Number(row?.cess?.tx || 0) > 0 ||
    Number(row?.cess?.intr || 0) > 0
  );
}

function hasPortalSavedItc(summary) {
  const itcNet = summary?.data?.itc_elg?.itc_net || summary?.itc_elg?.itc_net;
  if (!itcNet || typeof itcNet !== 'object') return false;
  return ['iamt', 'camt', 'samt', 'csamt'].some((key) => Number(itcNet[key] || 0) > 0);
}

function requiresGstr3bOffset(prepared, portalNetTaxPay, portalSummary = null) {
  if (!prepared || prepared.isNil) return false;

  const summary = prepared.summary || {};
  const totalLiability =
    Number(summary.outwardTax ?? summary.totalTax ?? 0) +
    Number(summary.rcmLiability ?? summary.rcmTax ?? 0) +
    Number(summary.totalInterest ?? 0) +
    Number(summary.totalLateFee ?? 0);

  return (
    totalLiability > 0 ||
    Number(summary.netCashPayable ?? 0) > 0 ||
    Number(summary.eligibleItc ?? 0) > 0 ||
    hasPortalNetPayableOrFee(portalNetTaxPay) ||
    hasPortalSavedItc(portalSummary)
  );
}

function isZeroLiabilityItcOffsetCase(prepared) {
  const summary = prepared?.summary || {};
  const totalLiability =
    Number(summary.outwardTax ?? summary.totalTax ?? 0) +
    Number(summary.rcmLiability ?? summary.rcmTax ?? 0) +
    Number(summary.totalInterest ?? 0) +
    Number(summary.totalLateFee ?? 0);
  const { cashPaid, itcUsed } = require('../services/gstr3b.service')
    .summarizeOffsetAmounts(prepared?.offsetPayload);

  return (
    totalLiability <= 0 &&
    Number(summary.netCashPayable ?? 0) <= 0 &&
    Number(summary.eligibleItc ?? 0) > 0 &&
    cashPaid <= 0 &&
    itcUsed <= 0 &&
    !hasPortalNetPayableOrFee(prepared?.offsetPayload?.nettaxpay)
  );
}

function applyPortalNetTaxPayToPrepared(prepared, portalNetTaxPay, options = {}) {
  if (!prepared?.offsetPayload || !portalNetTaxPay) return prepared;
  const Gstr3bService = require('../services/gstr3b.service');
  return {
    ...prepared,
    offsetPayload: Gstr3bService.alignOffsetPayloadWithPortalNetTaxPay(
      prepared.offsetPayload,
      portalNetTaxPay,
      {
        availableItc: options.availableItc ?? prepared.availableItcPool ?? null,
        blockedItc: options.blockedItc ?? prepared.blockedItc ?? null
      }
    )
  };
}

function buildFilingOffsetDetails(ctx, prepared, saveRefId, cashLedger) {
  const Gstr3bService = require('../services/gstr3b.service');
  const totals =
    ctx?.offsetTotals ||
    (ctx?.didRunOffset === false && !ctx?.effectiveOffsetPayload
      ? { cashPaid: 0, itcUsed: 0 }
      : Gstr3bService.summarizeOffsetAmounts(ctx?.effectiveOffsetPayload || prepared?.offsetPayload));

  return {
    offsetId: saveRefId,
    offsetDate: new Date(),
    cashPaid: totals.cashPaid,
    itcUsed: totals.itcUsed,
    cashLedger: cashLedger || null
  };
}

/**
 * GSTR-3B: Save -> poll -> Offset.
 * Offset is skipped when there is no liability/ITC utilization.
 */
async function runGstr3bPrepareSteps(provider, prepared, ctx, req) {
  if (!prepared || prepared.isNil || !prepared.payload) {
    throw ApiError.validationError(
      'Nil GSTR-3B cannot be prepared through the regular filing flow. Use the Nil Return filing endpoint.'
    );
  }

  // 1. Pre-check: Check if GST portal already has liability offset completed.
  // If already offset on gst.gov.in, DO NOT re-save (RETSAVE wipes portal offsets back to draft).
  let alreadyOffsetOnPortal = false;
  let liveSum = null;
  try {
    liveSum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
      username: ctx.username,
      token: ctx.gstToken,
      gstToken: ctx.gstToken
    });
    const txPmt = liveSum?.data?.tx_pmt || liveSum?.tx_pmt;
    const retStatus = String(liveSum?.data?.ret_status || liveSum?.ret_status || '').toUpperCase();

    logger.info('Live portal GSTR-3B summary check', {
      gstin: ctx.gstin,
      period: ctx.period,
      retStatus,
      hasTxPmt: Boolean(txPmt),
      txPmt: JSON.stringify(txPmt)
    });

    alreadyOffsetOnPortal = hasActualPortalOffset(txPmt) || retStatus === 'OFFSET' || retStatus === 'FILED';
  } catch {
    // Non-fatal pre-check
  }

  if (alreadyOffsetOnPortal) {
    logger.info('GSTR-3B liability is already offset on GST portal; skipping RETSAVE and RETOFFSET steps.', {
      gstin: ctx.gstin,
      period: ctx.period
    });
    return 'PORTAL-ALREADY-OFFSET';
  }

  const runAdvisoryChecks =
    req?.body?.runAdvisoryChecks === false
      ? false
      : Boolean(
        req?.body?.runAdvisoryChecks === true ||
        String(process.env.GST_GSTR3B_AUTO_ADVISORY_CHECKS || 'false').toLowerCase() === 'true'
      );

  // --- Step 3: GET – AUTOLIAB (Optional advisory check; opt-in to conserve GSP quota) ---
  if (runAdvisoryChecks && typeof provider.getGstr3bAutoLiab === 'function') {
    try {
      const autoLiab = await provider.getGstr3bAutoLiab(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      logger.info('TaxPro Step 3: AUTOLIAB auto-calculated details fetched', {
        gstin: ctx.gstin,
        period: ctx.period,
        hasData: Boolean(autoLiab)
      });
    } catch (autoErr) {
      logger.debug('TaxPro Step 3 AUTOLIAB check non-fatal error', { error: autoErr.message });
    }
  }

  // --- Step 4: GET – RETINT (Optional advisory check; opt-in to conserve GSP quota) ---
  if (runAdvisoryChecks && typeof provider.getGstr3bRetInt === 'function') {
    try {
      const retInt = await provider.getGstr3bRetInt(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      logger.info('TaxPro Step 4: RETINT system calculated interest fetched', {
        gstin: ctx.gstin,
        period: ctx.period,
        hasData: Boolean(retInt)
      });
    } catch (intErr) {
      logger.debug('TaxPro Step 4 RETINT check non-fatal error', { error: intErr.message, errorCd: intErr.errorCd });
    }
  }

  // --- Step 5: GET – OPENINGBAL / CLOSINGBAL (opt-in) & SAVEOB (when openingBalance supplied) ---
  if (runAdvisoryChecks && typeof provider.getGstr3bOpeningBalance === 'function' && typeof provider.getGstr3bItcReversalBalance === 'function') {
    const [opnBal, clsBal] = await Promise.allSettled([
      provider.getGstr3bOpeningBalance(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      }),
      provider.getGstr3bItcReversalBalance(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      })
    ]);

    if (opnBal.status === 'rejected') {
      logger.debug('TaxPro Step 5 OPENINGBAL check non-fatal error', { error: opnBal.reason?.message });
    }
    if (clsBal.status === 'rejected') {
      logger.debug('TaxPro Step 5 CLOSINGBAL check non-fatal error', { error: clsBal.reason?.message });
    }

    logger.info('TaxPro Step 5: OPENINGBAL and CLOSINGBAL balances checked', {
      gstin: ctx.gstin,
      period: ctx.period,
      opnStatus: opnBal.status,
      clsStatus: clsBal.status
    });
  }

  if (req?.body?.openingBalance && typeof provider.saveGstr3bOpeningBalance === 'function') {
    try {
      await provider.saveGstr3bOpeningBalance(ctx.gstin, ctx.period, req.body.openingBalance, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      logger.info('TaxPro Step 5 (SAVEOB): Opening balance saved to GST portal', {
        gstin: ctx.gstin,
        period: ctx.period
      });
    } catch (saveObErr) {
      logger.warn('TaxPro Step 5 SAVEOB non-fatal error', { error: saveObErr.message });
    }
  }

  // --- Step 6: PUT – RETSAVE (Check if identical return data is already saved on GST portal) ---
  let saveRefId = 'PORTAL-ALREADY-SAVED';
  let didRunSave = false;
  const portalPayload = liveSum?.data || liveSum;
  const liveRetStatus = String(portalPayload?.ret_status || liveSum?.ret_status || '').trim().toUpperCase();
  const isPortalSavedStatus = liveRetStatus === 'SAVED' || liveRetStatus === 'SAV';
  const isAlreadySavedOnPortal =
    isPortalSavedStatus && isSameGstr3bCoreData(portalPayload, prepared.payload);

  if (isAlreadySavedOnPortal) {
    logger.info('GSTR-3B return data is already saved on GST portal with matching values; skipping RETSAVE to preserve settled 3BGC calculation.', {
      gstin: ctx.gstin,
      period: ctx.period
    });
  } else {
    // Fast-fail before RETSAVE if live Cash Ledger already cannot cover prepared cash tax payable
    if (ctx.cashLedger) {
      const Gstr3bService = require('../services/gstr3b.service');
      Gstr3bService.validatePreOffsetSufficiency({
        offsetPayload: prepared.offsetPayload,
        cashLedger: ctx.cashLedger,
        availableItc: prepared.availableItcPool || null
      });
    }

    logger.info('TaxPro Step 6: RETSAVE dispatching prepared return payload', {
      gstin: ctx.gstin,
      period: ctx.period
    });
    const saved = await provider.saveGstr3b(prepared.payload, {
      gstin: ctx.gstin,
      period: ctx.period,
      username: ctx.username,
      token: ctx.gstToken,
      gstToken: ctx.gstToken
    });

    didRunSave = true;
    saveRefId = getRequiredRefId(saved, 'GSTR-3B save');
    await waitForProcessed(provider, saveRefId, ctx, 'GSTR-3B save', { req });
    void ReturnService.invalidateSummaryCache(ctx.gstin, ctx.period);
    // Settle pause only when a fresh save actually happened
    await pauseMs(4000);
  }

  // --- Step 7: GET – RETSUM (Fetch post-save summary only when RETSAVE ran or liveSum missing) ---
  let latestPortalSum = liveSum;
  let portalNetTaxPay = extractPortalNetTaxPay(liveSum);
  if (didRunSave || !liveSum) {
    try {
      const postSaveSum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      latestPortalSum = postSaveSum;
      const freshNetTaxPay = extractPortalNetTaxPay(postSaveSum);
      if (freshNetTaxPay) portalNetTaxPay = freshNetTaxPay;
      const postStatus = String(postSaveSum?.data?.ret_status || postSaveSum?.ret_status || '').toUpperCase();
      logger.info('TaxPro Step 7: RETSUM verified post-save return status', {
        gstin: ctx.gstin,
        period: ctx.period,
        status: postStatus,
        hasPortalNetTaxPay: Boolean(portalNetTaxPay),
        portalNetTaxPay
      });
    } catch (postSaveErr) {
      logger.debug('TaxPro Step 7 RETSUM post-save check non-fatal error', { error: postSaveErr.message });
    }
  }

  // --- Step 8: POST – VALID (Optional advisory check; opt-in to conserve GSP quota) ---
  if (runAdvisoryChecks && typeof provider.validateGstr3bAutoCalculated === 'function') {
    try {
      const valRes = await provider.validateGstr3bAutoCalculated(ctx.gstin, ctx.period, prepared.payload, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      logger.info('TaxPro Step 8: VALID return validated against GSTN auto-calculated data', {
        gstin: ctx.gstin,
        period: ctx.period,
        valRes: valRes?.data?.val_res || valRes?.val_res || 'VALID'
      });
    } catch (valErr) {
      logger.warn('TaxPro Step 8 VALID non-fatal advisory error', { error: valErr.message });
    }
  }

  // --- Step 9: POST – CMPINT (Interest recompute karo if applicable) ---
  let didRecomputeInterest = false;
  if (req?.body?.recomputeInterest && typeof provider.recomputeGstr3bInterest === 'function') {
    try {
      await provider.recomputeGstr3bInterest(ctx.gstin, ctx.period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      didRecomputeInterest = true;
      if (typeof provider.getGstr3bRetInt === 'function') {
        await provider.getGstr3bRetInt(ctx.gstin, ctx.period, {
          username: ctx.username,
          token: ctx.gstToken,
          gstToken: ctx.gstToken
        });
      }
      logger.info('TaxPro Step 9: CMPINT interest recomputed and refreshed', {
        gstin: ctx.gstin,
        period: ctx.period
      });
    } catch (cmpErr) {
      logger.warn('TaxPro Step 9 CMPINT non-fatal error', { error: cmpErr.message });
    }
  }

  // --- Step 10: Cash / ITC Ledger Balance APIs (Calculated in prepared.offsetPayload & Rule 88A) ---
  const totalOutwardTax = Number(prepared.summary?.outwardTax ?? prepared.summary?.totalTax ?? 0);
  const totalRcmTax = Number(prepared.summary?.rcmLiability ?? prepared.summary?.rcmTax ?? 0);
  const totalInterest = Number(prepared.summary?.totalInterest ?? 0);
  const totalLateFee = Number(prepared.summary?.totalLateFee ?? 0);
  const netCashPayable = Number(prepared.summary?.netCashPayable ?? 0);
  const totalLiab = totalOutwardTax + totalRcmTax + totalInterest + totalLateFee;
  const requiresOffset = requiresGstr3bOffset(prepared, portalNetTaxPay, latestPortalSum);

  // --- Step 11: PUT – RETOFFSET (Liability ko available cash/ITC se offset karo) ---
  if (!requiresOffset) {
    ctx.didRunOffset = false;
    ctx.effectiveOffsetPayload = null;
    ctx.offsetTotals = { cashPaid: 0, itcUsed: 0 };
    logger.info('GSTR-3B has no payable liability or ITC utilization; skipping RETOFFSET.', {
      gstin: ctx.gstin,
      period: ctx.period,
      totalLiab,
      netCashPayable
    });
  } else if (prepared.offsetPayload) {
    // Reuse latest RETSUM snapshot unless missing or CMPINT recomputed interest
    let isAlreadyOffset = false;
    let preOffsetSum = latestPortalSum;
    if (!preOffsetSum || didRecomputeInterest) {
      try {
        preOffsetSum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
          username: ctx.username,
          token: ctx.gstToken,
          gstToken: ctx.gstToken
        });
      } catch {
        // Non-fatal pre-check
      }
    }
    let preOffsetTxPmt = null;
    if (preOffsetSum) {
      const midNetTaxPay = extractPortalNetTaxPay(preOffsetSum);
      if (midNetTaxPay) portalNetTaxPay = midNetTaxPay;
      const midStatus = String(preOffsetSum?.data?.ret_status || preOffsetSum?.ret_status || '').toUpperCase();
      const midTxPmt = preOffsetSum?.data?.tx_pmt || preOffsetSum?.tx_pmt;
      preOffsetTxPmt = midTxPmt;
      if (midStatus === 'OFFSET' || midStatus === 'FILED' || hasActualPortalOffset(midTxPmt)) {
        isAlreadyOffset = true;
      }
    }

    if (isAlreadyOffset) {
      const Gstr3bService = require('../services/gstr3b.service');
      const midTotals = Gstr3bService.summarizeOffsetAmounts(preOffsetTxPmt);
      const hasMidTotals = midTotals.cashPaid > 0 || midTotals.itcUsed > 0;
      ctx.didRunOffset = false;
      ctx.effectiveOffsetPayload = hasMidTotals ? preOffsetTxPmt : prepared.offsetPayload;
      ctx.offsetTotals = hasMidTotals
        ? midTotals
        : Gstr3bService.summarizeOffsetAmounts(prepared.offsetPayload);
      logger.info('GSTR-3B return is confirmed OFFSET on GST portal; skipping RETOFFSET dispatch.', {
        gstin: ctx.gstin,
        period: ctx.period
      });
    } else {
      await pauseMs(2500);

      // Payment of Tax stage: fetch fresh Cash & ITC Ledger balance (BAL v0.3) BEFORE
      // building/aligning the RETOFFSET split so live PMT-02 + Table 4 ITC drives Rule 88A.
      if (typeof provider.getCashItcBalance === 'function') {
        const freshPreOffsetLedger = await resolveLiveGstr3bCashLedger(
          provider,
          ctx.gstin,
          ctx.period,
          { ...ctx, forceLedgerSync: true, strictLiveLedger: true },
          req?.body,
          'Payment of Tax pre-offset check'
        );
        if (freshPreOffsetLedger) {
          ctx.cashLedger = freshPreOffsetLedger;
        }
      }

      const Gstr3bService = require('../services/gstr3b.service');
      const livePortalSummaryForItc = preOffsetSum || latestPortalSum;
      const { availableItc: effectiveAvailableItc, blockedItc: effectiveBlockedItc } =
        Gstr3bService.computePortalAvailableItcPool(
          ctx.cashLedger || null,
          livePortalSummaryForItc,
          prepared.availableItcPool || null,
          prepared.blockedItc || null
        );
      ctx.effectiveAvailableItc = effectiveAvailableItc;
      ctx.effectiveBlockedItc = effectiveBlockedItc;

      let offsetPrepared = applyPortalNetTaxPayToPrepared(prepared, portalNetTaxPay, {
        availableItc: effectiveAvailableItc,
        blockedItc: effectiveBlockedItc
      });

      if (
        portalNetTaxPay &&
        hasPortalNetPayableOrFee(portalNetTaxPay) &&
        (ctx.cashLedger || req?.body?.usePortalSummary)
      ) {
        const liveBuiltOffsetPayload = Gstr3bService.buildOffsetPayloadFromPortalNetTaxPay(portalNetTaxPay, {
          availableItc: effectiveAvailableItc,
          blockedItc: effectiveBlockedItc
        });
        if (liveBuiltOffsetPayload) {
          offsetPrepared = {
            ...offsetPrepared,
            offsetPayload: liveBuiltOffsetPayload
          };
        }
      }

      if (portalNetTaxPay) {
        logger.info('Using live RETSUM net_tax_pay rows in RETOFFSET request.', {
          gstin: ctx.gstin,
          period: ctx.period,
          rowCount: portalNetTaxPay.length
        });
      } else {
        logger.warn('Live RETSUM net_tax_pay rows unavailable; using locally prepared RETOFFSET net tax amounts.', {
          gstin: ctx.gstin,
          period: ctx.period
        });
      }

      Gstr3bService.validatePreOffsetSufficiency({
        offsetPayload: offsetPrepared.offsetPayload,
        cashLedger: ctx.cashLedger || null,
        availableItc: effectiveAvailableItc,
        blockedItc: effectiveBlockedItc
      });

      await dispatchOffsetWithRetry(provider, ctx, offsetPrepared, req);
      require('../services/finagg.service').invalidateCashLedgerCache(ctx.gstin, ctx.period);
      // Settle pause for GSTN 3BGC ledger posting
      await pauseMs(4000);
    }
  }

  // --- Step 12: PUT – RETBKP (Past liability breakup - strictly AFTER RETOFFSET and BEFORE RETFILE) ---
  const rawBreakup = req?.body?.liabilityBreakup || req?.body?.breakup || prepared?.liabilityBreakup || prepared?.breakup;
  if (rawBreakup) {
    if (typeof provider.saveGstr3bPastLiabilityBreakup !== 'function') {
      throw ApiError.providerError(
        'The active GST provider cannot save the supplied GSTR-3B past liability breakup. Filing was stopped.',
        502
      );
    }

    try {
      logger.info('TaxPro Step 12: RETBKP dispatching past liability breakup POST-OFFSET per March 2026 guidelines', {
        gstin: ctx.gstin,
        period: ctx.period
      });
      await provider.saveGstr3bPastLiabilityBreakup(ctx.gstin, ctx.period, rawBreakup, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
      // Step 13: Final Data refresh (RETSUM final=Y) after RETBKP so saved breakup is verified before RETFILE
      if (typeof provider.getGstr3bRetSum === 'function') {
        try {
          await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
            username: ctx.username,
            token: ctx.gstToken,
            gstToken: ctx.gstToken,
            final: 'Y',
            raw: true
          });
        } catch (finalSumErr) {
          logger.debug('TaxPro Step 13 post-RETBKP RETSUM final=Y check non-fatal error', { error: finalSumErr.message });
        }
      }
      logger.info('TaxPro Step 12: RETBKP past liability breakup saved successfully', {
        gstin: ctx.gstin,
        period: ctx.period
      });
    } catch (bkpErr) {
      logger.error('TaxPro Step 12 RETBKP failed post-offset; GSTR-3B preparation stopped', {
        gstin: ctx.gstin,
        period: ctx.period,
        error: bkpErr.message
      });
      throw bkpErr;
    }
  }

  return saveRefId;
}

function summarizeOffsetPayload(payload = {}) {
  const cashFields = [
    'ipd', 'cpd', 'spd', 'cspd', 'i_intrpd', 'c_intrpd', 's_intrpd',
    'cs_intrpd', 'c_lfeepd', 's_lfeepd'
  ];
  const itcFields = [
    'i_pdi', 'i_pdc', 'i_pds', 'c_pdi', 'c_pdc', 's_pdi', 's_pds', 'cs_pdcs'
  ];
  const heads = ['igst', 'cgst', 'sgst', 'cess'];

  return {
    pdcash: Array.isArray(payload.pdcash)
      ? payload.pdcash.map((row) => ({
        liab_ldg_id: row?.liab_ldg_id,
        trans_typ: row?.trans_typ,
        amounts: Object.fromEntries(cashFields.map((key) => [key, row?.[key]]))
      }))
      : undefined,
    pditc: payload.pditc && typeof payload.pditc === 'object'
      ? {
        liab_ldg_id: payload.pditc.liab_ldg_id,
        trans_typ: payload.pditc.trans_typ,
        amounts: Object.fromEntries(itcFields.map((key) => [key, payload.pditc[key]]))
      }
      : undefined,
    pdnls: Array.isArray(payload.pdnls)
      ? payload.pdnls.map((row) => ({
        liab_ldg_id: row?.liab_ldg_id,
        trans_typ: row?.trans_typ,
        amounts: Object.fromEntries(['ipd', 'cpd', 'spd', 'cspd'].map((key) => [key, row?.[key]]))
      }))
      : undefined,
    nettaxpay: Array.isArray(payload.nettaxpay)
      ? payload.nettaxpay.map((row) => ({
        liab_ldg_id: row?.liab_ldg_id,
        trans_typ: row?.trans_typ,
        trans_desc: row?.trans_desc,
        amounts: Object.fromEntries(heads.map((head) => [head, row?.[head]]))
      }))
      : undefined
  };
}

function createOffsetFailureError(offsetErr, maxAttempts, netCashPayable) {
  const errorCd = offsetErr?.errorCd || offsetErr?.error_cd || 'RT-3BGC-9017';
  const providerMessage = String(offsetErr?.message || '').trim();
  const cashGuidance = Number(netCashPayable) > 0
    ? ' If the software shows additional cash required, use its challan flow to fund the cash ledger before retrying.'
    : ' The software checked the return status after each attempt; wait briefly, then retry from the software.';
  const supportGuidance = ' If the error persists, contact your GSP/GSTN support with this error code.';

  return ApiError.providerError(
    `GST Portal did not confirm GSTR-3B offset after ${maxAttempts} attempts (${errorCd}).${providerMessage ? ` Last response: ${providerMessage}` : ''}${cashGuidance}${supportGuidance}`,
    502,
    errorCd
  );
}

function pauseMs(ms) {
  return sleep(process.env.NODE_ENV === 'test' ? Math.min(ms, 10) : ms);
}

function hasPortalAssignedLedgerIds(netTaxPayRows) {
  return Array.isArray(netTaxPayRows) && netTaxPayRows.some((row) => {
    const id = Number(row?.liab_ldg_id);
    return Number.isInteger(id) && id > 0 && id !== 30002 && id !== 30003;
  });
}

function normalizeOffsetPayloadForPortalRetry(offsetPayload, variant = 'withoutNetTaxPay') {
  if (!offsetPayload || typeof offsetPayload !== 'object') return offsetPayload;

  const normalizedPdcash = Array.isArray(offsetPayload.pdcash)
    ? offsetPayload.pdcash.map((row) => ({ ...row, liab_ldg_id: 0 }))
    : undefined;
  const normalizedPditc = offsetPayload.pditc && typeof offsetPayload.pditc === 'object'
    ? { ...offsetPayload.pditc, liab_ldg_id: 0 }
    : undefined;
  const pdnls = Array.isArray(offsetPayload.pdnls) ? offsetPayload.pdnls : [];

  if (variant === 'pditcOnly') {
    const hasPositiveCash = Array.isArray(normalizedPdcash) && normalizedPdcash.some((row) =>
      hasPositiveAmounts(row)
    );
    const hasPositiveItc = normalizedPditc && hasPositiveAmounts(normalizedPditc);
    if (!hasPositiveCash && hasPositiveItc) {
      return {
        pditc: normalizedPditc,
        pdnls
      };
    }
  }

  return {
    ...(normalizedPdcash ? { pdcash: normalizedPdcash } : {}),
    ...(normalizedPditc ? { pditc: normalizedPditc } : {}),
    pdnls
  };
}

async function runWorkspaceRpaOffset({
  req = null,
  workspaceId,
  gstin,
  period,
  fallbackUsername = null,
  fallbackCookies = null,
  explicitHeadless = undefined,
  maxDurationMs = 85000
}) {
  const Workspace = require('../models/Workspace');
  const Gstr3bOffsetBot = require('../services/rpa/gstr3bOffsetBot');

  let portalCookies =
    fallbackCookies ||
    req?.body?.cookies ||
    req?.headers?.['x-gst-portal-cookies'] ||
    req?.cookies?.portalCookies ||
    null;
  let portalUser = req?.body?.username || null;
  let portalPass = null;

  if (workspaceId) {
    try {
      const ws = await Workspace.findById(workspaceId);
      if (ws) {
        if (!portalUser) {
          portalUser = ws.gstPortalCredentials?.username || ws.gstPortalSession?.username || fallbackUsername || null;
        }
        portalPass = ws.getPortalPassword();
        if (!portalCookies && Array.isArray(ws.gstPortalSession?.cookies) && ws.gstPortalSession.cookies.length > 0) {
          portalCookies = ws.gstPortalSession.cookies;
        }
      }
    } catch (wsErr) {
      logger.warn('Could not read workspace portal credentials for RPA', { error: wsErr.message });
    }
  } else if (!portalUser) {
    portalUser = fallbackUsername || null;
  }

  const hasAuthSource = Boolean(
    (Array.isArray(portalCookies) ? portalCookies.length > 0 : Boolean(portalCookies)) ||
    (portalUser && portalPass)
  );

  if (!Gstr3bOffsetBot.isAvailable() || !hasAuthSource) {
    return { attempted: false, success: false, available: Gstr3bOffsetBot.isAvailable(), hasAuthSource };
  }

  const isHeadlessServer =
    process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const hasCachedCookies = Array.isArray(portalCookies) ? portalCookies.length > 0 : Boolean(portalCookies);
  const initialHeadless = isHeadlessServer
    ? true
    : typeof explicitHeadless === 'boolean'
      ? explicitHeadless
      : (hasCachedCookies || !portalPass);

  const persistCookies = async (freshCookies) => {
    if (workspaceId && Array.isArray(freshCookies) && freshCookies.length > 0) {
      await Workspace.findByIdAndUpdate(workspaceId, {
        $set: { 'gstPortalSession.cookies': freshCookies }
      }).catch(() => {});
      logger.info('Workspace portal session cookies persisted from RPA bot.');
    }
  };

  logger.info('Triggering Gstr3bOffsetBot RPA for Table 6.1...', {
    gstin,
    period,
    hasCookies: hasCachedCookies,
    hasCredentials: Boolean(portalUser && portalPass),
    headless: initialHeadless
  });

  let result;
  try {
    result = await Gstr3bOffsetBot.executeZeroTaxOffset({
      gstin,
      period,
      cookies: portalCookies,
      username: portalUser,
      password: portalPass,
      headless: initialHeadless,
      maxDurationMs,
      onCookies: persistCookies
    });
  } catch (rpaErr) {
    if (
      initialHeadless === true &&
      !isHeadlessServer &&
      explicitHeadless !== true &&
      rpaErr?.code === 'CAPTCHA_REQUIRED' &&
      portalUser &&
      portalPass
    ) {
      logger.info('Cached RPA cookies expired; reopening interactive Chrome window for user CAPTCHA entry...');
      result = await Gstr3bOffsetBot.executeZeroTaxOffset({
        gstin,
        period,
        cookies: portalCookies,
        username: portalUser,
        password: portalPass,
        headless: false,
        maxDurationMs,
        onCookies: persistCookies
      });
    } else {
      throw rpaErr;
    }
  }

  if (result?.cookies?.length) {
    await persistCookies(result.cookies);
  }

  return {
    attempted: true,
    success: Boolean(result?.success),
    result
  };
}

async function dispatchOffsetWithRetry(provider, ctx, prepared, req = null) {
  const maxAttempts = 3;
  const netCashPayable = Number(prepared.summary?.netCashPayable ?? 0);
  // These indicate that GSTN's RETOFFSET path failed during execution or
  // ledger processing. After API retries, the portal UI can perform the same
  // Table 6.1 action for both cash and ITC liabilities. Do not use browser RPA
  // for business validation errors such as LG9017 or ledger shortfalls.
  const portalFallbackErrorCodes = new Set([
    'LG9053',
    'RT-3BGC-9017',
    'GSTN-EXEC1003',
    'EXEC1003'
  ]);
  let activeOffsetPayload = prepared.offsetPayload;
  let lastRpaOutcome = null;
  let retriedLg9053PditcOnly = false;
  let retriedRt3bas1070 = false;
  const Gstr3bService = require('../services/gstr3b.service');
  const recordCommittedOffset = (payloadForTotals) => {
    ctx.didRunOffset = true;
    ctx.effectiveOffsetPayload = payloadForTotals;
    ctx.offsetTotals = Gstr3bService.summarizeOffsetAmounts(payloadForTotals);
  };
  const runRpaAndConfirmOffset = async () => {
    let rpaOutcome;
    try {
      rpaOutcome = await runWorkspaceRpaOffset({
        req,
        workspaceId: ctx.workspaceId || req?.workspaceId,
        gstin: ctx.gstin,
        period: ctx.period,
        fallbackUsername: ctx.username,
        fallbackCookies: ctx.portalCookies,
        explicitHeadless: typeof req?.body?.headless === 'boolean' ? req.body.headless : undefined,
        maxDurationMs: 75000
      });
      lastRpaOutcome = rpaOutcome || null;
    } catch (rpaErr) {
      lastRpaOutcome = {
        attempted: true,
        success: false,
        errorCode: rpaErr?.code || null,
        error: rpaErr.message
      };
      logger.warn('Gstr3bOffsetBot RPA fallback encountered error', {
        code: rpaErr?.code || null,
        error: rpaErr.message
      });
      return false;
    }

    if (!rpaOutcome?.success) {
      logger.warn('Gstr3bOffsetBot did not confirm the Table 6.1 offset action.', {
        gstin: ctx.gstin,
        period: ctx.period,
        attempted: rpaOutcome?.attempted ?? false,
        available: rpaOutcome?.available ?? null,
        hasAuthSource: rpaOutcome?.hasAuthSource ?? null,
        status: rpaOutcome?.result?.status ?? null,
        message: rpaOutcome?.result?.message ?? null
      });
      return false;
    }

    logger.info('Gstr3bOffsetBot completed Table 6.1 workflow; confirming OFFSET via live RETSUM...', {
      gstin: ctx.gstin,
      period: ctx.period
    });
    await pauseMs(2000);

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const verifySum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
          username: ctx.username,
          token: ctx.gstToken,
          gstToken: ctx.gstToken
        });
        const verifyStatus = String(verifySum?.data?.ret_status || verifySum?.ret_status || '').toUpperCase();
        const verifyPmt = verifySum?.data?.tx_pmt || verifySum?.tx_pmt;
        if (verifyStatus === 'OFFSET' || verifyStatus === 'FILED' || hasActualPortalOffset(verifyPmt)) {
          logger.info('GSTR-3B return is confirmed OFFSET on GST portal.', {
            gstin: ctx.gstin,
            period: ctx.period
          });
          recordCommittedOffset(hasActualPortalOffset(verifyPmt) ? verifyPmt : activeOffsetPayload);
          return true;
        }
      } catch (verifyErr) {
        logger.warn('Unable to verify GSTR-3B offset via RETSUM after RPA.', {
          gstin: ctx.gstin,
          period: ctx.period,
          attempt,
          error: verifyErr.message
        });
      }

      if (attempt === 1) await pauseMs(2500);
    }

    return false;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const offsetPayloadHash = crypto
        .createHash('sha256')
        .update(canonicalJsonStringify(activeOffsetPayload ?? null))
        .digest('hex')
        .slice(0, 16);

      logger.info('Dispatching GSTR-3B RETOFFSET payload', {
        gstin: ctx.gstin,
        period: ctx.period,
        attempt,
        offsetPayloadHash,
        offsetKeys: Object.keys(activeOffsetPayload || {}),
        offsetAmounts: JSON.stringify(summarizeOffsetPayload(activeOffsetPayload))
      });

      await provider.offsetGstr3b(ctx.period, {
        gstin: ctx.gstin,
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken,
        body: activeOffsetPayload
      });
      recordCommittedOffset(activeOffsetPayload);
      return true;
    } catch (offsetErr) {
      const errCd = String(offsetErr?.errorCd || offsetErr?.error_cd || '').toUpperCase();
      const msg = String(offsetErr?.message || offsetErr?.provider_msg || '').toLowerCase();

      if (msg.includes('already') || msg.includes('no liability') || errCd === 'RT-3BAS1001') {
        logger.info('GSTR-3B liability already offset or not required on portal; proceeding.', {
          gstin: ctx.gstin,
          period: ctx.period
        });
        recordCommittedOffset(activeOffsetPayload);
        return true;
      }

      // LG9017 is a rejected ledger breakdown, not a transient execution/3BGC error.
      // Surface the provider's validation detail without repeating the request.
      if (errCd === 'LG9017') {
        throw offsetErr;
      }

      if (errCd === 'LG9053' && isZeroLiabilityItcOffsetCase(prepared)) {
        if (await runRpaAndConfirmOffset()) return true;

        const missingPortalAuth = Boolean(lastRpaOutcome && lastRpaOutcome.attempted === false && !lastRpaOutcome.hasAuthSource);
        const rpaReason = lastRpaOutcome?.errorCode || (missingPortalAuth ? 'PORTAL_CREDENTIALS_MISSING' : 'CAPTCHA_REQUIRED');
        const rpaOffsetErr = ApiError.validationError(
          missingPortalAuth
            ? 'GST portal rejected the zero-value RETOFFSET (LG9053). Complete Portal Login (CAPTCHA) in the modal (or save GST Portal credentials in Settings) and retry to complete Table 6.1 offset.'
            : 'GST portal rejected the zero-value RETOFFSET (LG9053), and your GST Portal session requires fresh CAPTCHA login. Complete Portal Login (CAPTCHA) and retry to complete Table 6.1 offset.'
        );
        rpaOffsetErr.errorCd = 'LG9053';
        rpaOffsetErr.details = {
          zeroLiabilityItc: true,
          portalAuthRequired: true,
          reason: rpaReason,
          rpaAvailable: lastRpaOutcome?.available ?? true
        };
        throw rpaOffsetErr;
      }

      // If full tax liability is settled by ITC (cashPaid === 0, itcUsed > 0) and GSTN rejects
      // the zero-row pdcash payload with LG9053, retry once via API with pditcOnly (no zero pdcash / nettaxpay).
      if (errCd === 'LG9053' && !retriedLg9053PditcOnly && attempt < maxAttempts) {
        const currentTotals = Gstr3bService.summarizeOffsetAmounts(activeOffsetPayload);
        if (currentTotals.cashPaid <= 0 && currentTotals.itcUsed > 0) {
          retriedLg9053PditcOnly = true;
          activeOffsetPayload = normalizeOffsetPayloadForPortalRetry(activeOffsetPayload, 'pditcOnly');
          logger.warn('LG9053 on full-ITC zero-cash offset; retrying once via API with pditc-only payload (omitting zero pdcash)', {
            gstin: ctx.gstin,
            period: ctx.period,
            attempt
          });
          await pauseMs(2000);
          continue;
        }
      }

      if (errCd === 'LG9053' && typeof provider.getCashItcBalance === 'function') {
        try {
          const latestLedger = await resolveLiveGstr3bCashLedger(
            provider,
            ctx.gstin,
            ctx.period,
            { ...ctx, forceLedgerSync: true },
            req?.body,
            'LG9053 cash validation check'
          );
          if (latestLedger) {
            Gstr3bService.validatePreOffsetSufficiency({
              offsetPayload: activeOffsetPayload,
              cashLedger: latestLedger,
              availableItc: ctx.effectiveAvailableItc ?? prepared.availableItcPool ?? null,
              blockedItc: ctx.effectiveBlockedItc ?? prepared.blockedItc ?? null
            });
          }
        } catch (diagErr) {
          if (
            diagErr?.errorCd === 'CASH_LEDGER_SHORTFALL' ||
            diagErr?.errorCd === 'ITC_LEDGER_SHORTFALL' ||
            diagErr?.errorCd === 'RULE_86A_BLOCKED_ITC' ||
            diagErr?.errorCd === 'OFFSET_LIABILITY_MISMATCH'
          ) {
            throw diagErr;
          }
        }
      }

      if (errCd === 'RT-3BAS1070' && !retriedRt3bas1070 && attempt < maxAttempts) {
        retriedRt3bas1070 = true;
        logger.warn('RT-3BAS1070 received during GSTR-3B RETOFFSET; refreshing live RETSUM and BAL to reconcile.', {
          gstin: ctx.gstin,
          period: ctx.period,
          attempt
        });
        await pauseMs(2500);

        let checkSum = null;
        try {
          checkSum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
            username: ctx.username,
            token: ctx.gstToken,
            gstToken: ctx.gstToken
          });
          const tPmt = checkSum?.data?.tx_pmt || checkSum?.tx_pmt;
          const cStatus = String(checkSum?.data?.ret_status || checkSum?.ret_status || '').toUpperCase();
          if (cStatus === 'OFFSET' || cStatus === 'FILED' || hasActualPortalOffset(tPmt)) {
            logger.info('GSTR-3B liability verified offset on GST portal after RT-3BAS1070; proceeding.', {
              gstin: ctx.gstin,
              period: ctx.period
            });
            recordCommittedOffset(hasActualPortalOffset(tPmt) ? tPmt : activeOffsetPayload);
            return true;
          }
        } catch {
          // Non-fatal: fall through to surface original RT-3BAS1070 if RETSUM cannot be fetched
        }

        let latestLedger = ctx.cashLedger || null;
        if (typeof provider.getCashItcBalance === 'function') {
          try {
            const refreshedLedger = await resolveLiveGstr3bCashLedger(
              provider,
              ctx.gstin,
              ctx.period,
              { ...ctx, forceLedgerSync: true },
              req?.body,
              'RT-3BAS1070 reconciliation'
            );
            if (refreshedLedger) {
              latestLedger = refreshedLedger;
              ctx.cashLedger = refreshedLedger;
            }
          } catch {
            // Keep existing ledger snapshot if refresh fails
          }
        }

        const freshNetTaxPay = checkSum ? extractPortalNetTaxPay(checkSum) : null;
        if (freshNetTaxPay && hasPortalNetPayableOrFee(freshNetTaxPay)) {
          const { availableItc: freshAvailableItc, blockedItc: freshBlockedItc } =
            Gstr3bService.computePortalAvailableItcPool(
              latestLedger,
              checkSum,
              ctx.effectiveAvailableItc ?? prepared.availableItcPool ?? null,
              ctx.effectiveBlockedItc ?? prepared.blockedItc ?? null
            );
          ctx.effectiveAvailableItc = freshAvailableItc;
          ctx.effectiveBlockedItc = freshBlockedItc;

          const rebuiltPayload = Gstr3bService.buildOffsetPayloadFromPortalNetTaxPay(freshNetTaxPay, {
            availableItc: freshAvailableItc,
            blockedItc: freshBlockedItc
          });

          if (rebuiltPayload) {
            if (latestLedger) {
              Gstr3bService.validatePreOffsetSufficiency({
                offsetPayload: rebuiltPayload,
                cashLedger: latestLedger,
                availableItc: freshAvailableItc,
                blockedItc: freshBlockedItc
              });
            }
            activeOffsetPayload = rebuiltPayload;
            continue;
          }
        }
      }

      const isTransientOffsetError =
        errCd === 'RT-3BGC-9017' ||
        errCd === 'GSTN-EXEC1003' ||
        errCd === 'EXEC1003';

      if (isTransientOffsetError) {
        logger.warn(`${errCd} received during GSTR-3B offset (attempt ${attempt}/${maxAttempts}). Checking portal state...`, {
          gstin: ctx.gstin,
          period: ctx.period
        });

        let freshNetTaxPay = null;
        try {
          const checkSum = await provider.getGstr3bRetSum(ctx.gstin, ctx.period, {
            username: ctx.username,
            token: ctx.gstToken,
            gstToken: ctx.gstToken
          });
          const tPmt = checkSum?.data?.tx_pmt || checkSum?.tx_pmt;
          const cStatus = String(checkSum?.data?.ret_status || checkSum?.ret_status || '').toUpperCase();
          if (cStatus === 'OFFSET' || cStatus === 'FILED' || hasActualPortalOffset(tPmt)) {
            logger.info('GSTR-3B liability verified offset on GST portal; proceeding.', {
              gstin: ctx.gstin,
              period: ctx.period
            });
            recordCommittedOffset(hasActualPortalOffset(tPmt) ? tPmt : activeOffsetPayload);
            return true;
          }
          freshNetTaxPay = extractPortalNetTaxPay(checkSum);
        } catch {
          // Non-fatal
        }

        if (attempt < maxAttempts) {
          if (errCd === 'RT-3BGC-9017') {
            try {
              const latestLedger = typeof provider.getCashItcBalance === 'function'
                ? await resolveLiveGstr3bCashLedger(
                  provider,
                  ctx.gstin,
                  ctx.period,
                  { ...ctx, forceLedgerSync: true },
                  req?.body,
                  'RETOFFSET retry pre-check'
                )
                : (ctx.cashLedger || null);

              const alignedRetry = freshNetTaxPay
                ? applyPortalNetTaxPayToPrepared(
                  { ...prepared, offsetPayload: activeOffsetPayload },
                  freshNetTaxPay,
                  {
                    availableItc: prepared.availableItcPool || null,
                    blockedItc: prepared.blockedItc || null
                  }
                ).offsetPayload
                : activeOffsetPayload;

              if (latestLedger) {
                Gstr3bService.validatePreOffsetSufficiency({
                  offsetPayload: alignedRetry,
                  cashLedger: latestLedger,
                  availableItc: ctx.effectiveAvailableItc ?? prepared.availableItcPool ?? null,
                  blockedItc: ctx.effectiveBlockedItc ?? prepared.blockedItc ?? null
                });
              }
              activeOffsetPayload = alignedRetry;
            } catch (shortfallOrMismatchErr) {
              if (
                shortfallOrMismatchErr?.errorCd === 'CASH_LEDGER_SHORTFALL' ||
                shortfallOrMismatchErr?.errorCd === 'ITC_LEDGER_SHORTFALL' ||
                shortfallOrMismatchErr?.errorCd === 'RULE_86A_BLOCKED_ITC' ||
                shortfallOrMismatchErr?.errorCd === 'OFFSET_LIABILITY_MISMATCH'
              ) {
                throw shortfallOrMismatchErr;
              }
            }
          }

          if (errCd === 'GSTN-EXEC1003' || errCd === 'EXEC1003' || errCd === 'RT-3BGC-9017') {
            if (attempt === 1) {
              const basePrepared = freshNetTaxPay
                ? applyPortalNetTaxPayToPrepared(
                  { ...prepared, offsetPayload: activeOffsetPayload },
                  freshNetTaxPay,
                  {
                    availableItc: prepared.availableItcPool || null,
                    blockedItc: prepared.blockedItc || null
                  }
                )
                : { ...prepared, offsetPayload: activeOffsetPayload };
              activeOffsetPayload = hasPortalAssignedLedgerIds(freshNetTaxPay)
                ? {
                  ...basePrepared.offsetPayload,
                  pdcash: Array.isArray(basePrepared.offsetPayload?.pdcash)
                    ? basePrepared.offsetPayload.pdcash.map((row) => ({ ...row, liab_ldg_id: 0 }))
                    : undefined,
                  pditc: basePrepared.offsetPayload?.pditc
                    ? { ...basePrepared.offsetPayload.pditc, liab_ldg_id: 0 }
                    : undefined,
                  pdnls: Array.isArray(basePrepared.offsetPayload?.pdnls) ? basePrepared.offsetPayload.pdnls : []
                }
                : normalizeOffsetPayloadForPortalRetry(basePrepared.offsetPayload, 'withoutNetTaxPay');
            } else {
              activeOffsetPayload = normalizeOffsetPayloadForPortalRetry(
                activeOffsetPayload,
                netCashPayable === 0 ? 'pditcOnly' : 'withoutNetTaxPay'
              );
            }
          }
          await pauseMs(attempt * 5000);
          continue;
        }

        if (netCashPayable === 0 || portalFallbackErrorCodes.has(errCd)) {
          if (await runRpaAndConfirmOffset()) return true;

          throw createOffsetFailureError(offsetErr, maxAttempts, netCashPayable);
        }

        throw createOffsetFailureError(offsetErr, maxAttempts, netCashPayable);
      }

      throw offsetErr;
    }
  }
  ctx.didRunOffset = true;
  ctx.effectiveOffsetPayload = activeOffsetPayload;
  ctx.offsetTotals = require('../services/gstr3b.service').summarizeOffsetAmounts(activeOffsetPayload);
  return true;
}

// Local display format only (DD/MM/YYYY). GSTN upload payload uses DD-MM-YYYY in services.
function formatDate(date) {
  if (!date) return '';

  const d = new Date(date);
  if (isNaN(d.getTime())) return '';

  const local = new Date(d.getTime() + TZ_OFFSET_MS);

  const day = String(local.getUTCDate()).padStart(2, '0');
  const month = String(local.getUTCMonth() + 1).padStart(2, '0');
  const year = local.getUTCFullYear();

  return `${day}/${month}/${year}`;
}

function maskPan(pan) {
  const s = String(pan || '');
  if (s.length < 4) return '****';
  return s.slice(0, 2) + '******' + s.slice(-2);
}

function mapGstr1FilingSummary(summary) {
  return {
    taxable: summary?.totalTaxable ?? 0,
    igst: summary?.totalIgst ?? 0,
    cgst: summary?.totalCgst ?? 0,
    sgst: summary?.totalSgst ?? 0,
    cess: summary?.totalCess ?? 0,
    totalTax: summary?.totalTax ?? 0
  };
}

function mapGstr3BFilingSummary(summary) {
  return {
    taxable: summary?.outwardTaxable ?? 0,
    igst: summary?.salesIgst ?? 0,
    cgst: summary?.salesCgst ?? 0,
    sgst: summary?.salesSgst ?? 0,
    cess: summary?.salesCess ?? 0,
    totalTax: summary?.outwardTax ?? 0,
    rcmTax: summary?.rcmLiability ?? 0,
    eligibleItc: summary?.eligibleItc ?? 0,
    netCashPayable: summary?.netCashPayable ?? 0
  };
}

function getIdempotencyKey(req) {
  return (
    req.idempotencyKey ||
    req.get?.('X-Idempotency-Key') ||
    req.body?.idempotencyKey ||
    null
  );
}

/* -------------------------------------------------------------------------- */
/* Read endpoints                                                             */
/* -------------------------------------------------------------------------- */

exports.getSummary = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);

    const period = req.query.period ? requirePeriod(req.query.period, 'period') : undefined;
    const simulateDown = shouldSimulateDown(req);

    const summary = await ReturnService.getReturnsSummary(gstin, period, req.gstToken, {
      simulateDown,
      forceSync: req.query.forceSync === 'true',
      fetchRetTrack: req.query.fetchRetTrack === 'true',
      username: getUsername(req),
      workspaceId,
      sessionId: req.session?._id
    });

    sendJson(res, 200, {
      ...summary,
      success: true,
      gstin,
      period: period || summary.period || null
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getGstr1 = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');
    const simulateDown = shouldSimulateDown(req);

    const data = await ReturnService.getReturn('GSTR1', gstin, period, req.gstToken, {
      simulateDown,
      forceSync: req.query.forceSync === 'true',
      username: getUsername(req),
      workspaceId,
      sessionId: req.session?._id
    });

    sendJson(res, 200, {
      ...data,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getGstr2b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');
    const simulateDown = shouldSimulateDown(req);

    const data = await ReturnService.getReturn('GSTR2B', gstin, period, req.gstToken, {
      simulateDown,
      forceSync: req.query.forceSync === 'true',
      username: getUsername(req),
      workspaceId,
      sessionId: req.session?._id
    });

    sendJson(res, 200, {
      ...data,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.generateGstr2b = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period || req.query?.period, 'period');

    const result = await FinaggService.generateGstr2bOnDemand(gstin, period, {
      username: getUsername(req),
      token: req.gstToken,
      gstToken: req.gstToken
    });

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getGstr2bStatus = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query?.period, 'period');
    const refId = String(req.query?.refId || req.query?.int_tran_id || '').trim();

    if (!refId) {
      throw ApiError.validationError('refId (int_tran_id) is required to check GSTR-2B generation status.');
    }

    const result = await FinaggService.getGstr2bGenStatus(gstin, period, refId, {
      username: getUsername(req),
      token: req.gstToken,
      gstToken: req.gstToken
    });

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getGstr3b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');
    const simulateDown = shouldSimulateDown(req);

    const data = await ReturnService.getReturn('GSTR3B', gstin, period, req.gstToken, {
      simulateDown,
      forceSync: req.query.forceSync === 'true',
      username: getUsername(req),
      workspaceId,
      sessionId: req.session?._id
    });

    sendJson(res, 200, {
      ...data,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/* -------------------------------------------------------------------------- */
/* GSTR-1 prepare / save                                                      */
/* -------------------------------------------------------------------------- */

exports.prepareGstr1 = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const Gstr1Service = require('../services/gstr1.service');
    const excludedInvoiceIds = parseExcludedIds(
      req.body?.excludedInvoiceIds || req.query?.excludedInvoiceIds
    );
    const ecomPlatform = req.body?.ecomPlatform || req.query?.ecomPlatform || undefined;

    const result = await Gstr1Service.preparePayload(workspaceId, gstin, period, {
      excludedInvoiceIds,
      ecomPlatform
    });

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.saveGstr1 = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const Gstr1Service = require('../services/gstr1.service');
    const excludedInvoiceIds = parseExcludedIds(
      req.body?.excludedInvoiceIds || req.query?.excludedInvoiceIds
    );
    const ecomPlatform = req.body?.ecomPlatform || req.query?.ecomPlatform || undefined;

    const result = await Gstr1Service.savePayload(workspaceId, gstin, period, {
      username: getUsername(req),
      gstToken: req.gstToken,
      token: req.gstToken,
      excludedInvoiceIds,
      ecomPlatform,
      memberId: req.member?._id || req.user?._id || null,
      idempotencyKey: getIdempotencyKey(req)
    });

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.generateSummary = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const username = getUsername(req);
    const requestedNil = req.body?.isNil === true;
    const returnType = String(req.body?.returnType || req.query.returnType || 'GSTR1').toUpperCase();

    if (returnType !== 'GSTR1') {
      throw ApiError.validationError('This endpoint currently generates GSTR-1 summary only.');
    }

    logger.info(`Summary generation requested for [${gstin} - ${period}] (${returnType})`);

    const Gstr1Service = require('../services/gstr1.service');
    const excludedInvoiceIds = parseExcludedIds(
      req.body?.excludedInvoiceIds || req.query?.excludedInvoiceIds
    );

    const prepared = await Gstr1Service.preparePayload(workspaceId, gstin, period, {
      excludedInvoiceIds
    });

    const hasTransactions = Number(prepared?.summary?.includedInvoices || 0) > 0;

    if (requestedNil && hasTransactions) {
      throw ApiError.validationError(
        'Nil return cannot be generated because outward transactions exist. Remove transactions or file regular GSTR-1.'
      );
    }

    if (!hasTransactions) {
      return sendJson(res, 200, {
        success: true,
        isNil: true,
        gstin,
        period,
        message:
          'No outward transactions found. Nil return can be filed directly using "File Nil Return" with EVC OTP.'
      });
    }

    const saveRes = await Gstr1Service.savePayload(workspaceId, gstin, period, {
      username,
      gstToken: req.gstToken,
      token: req.gstToken,
      excludedInvoiceIds,
      memberId: req.member?._id || req.user?._id || null,
      idempotencyKey: getIdempotencyKey(req),
      prepared
    });

    sendJson(res, 200, {
      ...saveRes,
      success: true,
      gstin,
      period,
      message:
        'Invoices uploaded to GST Portal. Government portal is now calculating the official return summary.'
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/* -------------------------------------------------------------------------- */
/* Nil return                                                                 */
/* -------------------------------------------------------------------------- */

exports.checkNilEligibility = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');
    const type = String(req.query.type || req.body?.type || 'GSTR1').toUpperCase();

    if (!['GSTR1', 'GSTR3B'].includes(type)) {
      throw ApiError.validationError('Nil eligibility can be checked only for GSTR1 or GSTR3B.');
    }

    const NilReturnService = require('../services/nilReturn.service');

    const result = await NilReturnService.checkEligibility(
      workspaceId,
      gstin,
      period,
      type
    );

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period,
      type
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.preflightNilGstr3b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');
    const NilReturnService = require('../services/nilReturn.service');
    const result = await NilReturnService.preflightNilGstr3b(
      workspaceId,
      gstin,
      period,
      {
        username: getUsername(req),
        token: req.gstToken,
        gstToken: req.gstToken
      }
    );

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period,
      returnType: 'GSTR3B'
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/**
 * Files a statutory Nil return under CGST Rule 67A.
 * Enforces concurrency locking, duplicate checks, server-side eligibility, and audit logging.
 */
exports.fileNilReturn = async (req, res, next) => {
  let release = () => { };
  let ctxForAudit = {};
  let returnType = 'GSTR1';

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live Nil return filing is disabled outside production. No return was filed.',
        503
      );
    }

    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');

    returnType = String(req.body?.returnType || req.body?.type || 'GSTR1').toUpperCase();
    ctxForAudit = { workspaceId, gstin, period, returnType };

    if (!['GSTR1', 'GSTR3B'].includes(returnType)) {
      throw ApiError.validationError('Nil return can only be filed for GSTR1 or GSTR-3B.');
    }

    if (req.body?.declarationAccepted !== true) {
      throw ApiError.validationError(
        'Statutory declaration per CGST Rule 67A must be accepted before filing a Nil return.'
      );
    }

    const verificationMode = String(req.body?.verificationMode || 'EVC').trim().toUpperCase();

    if (verificationMode !== 'EVC') {
      throw ApiError.validationError(
        'Nil return filing currently requires EVC verification. DSC/other modes are not supported by this provider flow.'
      );
    }

    if (!isValidEvcOtp(req.body?.otp)) {
      throw ApiError.validationError('Invalid EVC OTP format. Must be 4 to 8 letters or digits.');
    }

    const cleanPan = String(req.body?.pan || '').trim().toUpperCase();
    if (!PAN_REGEX.test(cleanPan)) {
      throw ApiError.validationError(
        'A valid authorised signatory PAN is required to file with EVC.'
      );
    }

    if (!req.gstToken) {
      throw ApiError.validationError(
        'Active GST Portal session token is required. Please verify OTP on the GST Return Hub first.'
      );
    }

    const lockKey = `${workspaceId || gstin}:${returnType}:${period}`;
    release = acquireLock(lockKey);

    await assertNotAlreadyFiled(workspaceId, returnType, period);

    const NilReturnService = require('../services/nilReturn.service');

    const result = await NilReturnService.fileNilReturn(
      workspaceId,
      gstin,
      period,
      returnType,
      {
        declarationAccepted: true,
        verificationMode: 'EVC',
        memberId: req.member?._id || req.user?._id || null,
        username: getUsername(req),
        gstToken: req.gstToken,
        token: req.gstToken,
        otp: String(req.body.otp || '').trim(),
        pan: cleanPan,
        idempotencyKey: getIdempotencyKey(req)
      }
    );

    void ReturnService.invalidateSummaryCache(gstin, period);

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period,
      returnType
    });
  } catch (error) {
    await writeAudit({
      ...ctxForAudit,
      action: `${returnType}_NIL_FILE`,
      status: 'FAILED',
      metadata: {
        period: ctxForAudit.period,
        errorCd: errCdOf(error),
        code: error?.code,
        error: safeErrorMessage(error)
      }
    });

    logger.error('Nil return filing pipeline error', {
      error_cd: errCdOf(error),
      code: error?.code,
      message: safeErrorMessage(error)
    });

    forwardError(res, next, error);
  } finally {
    release();
  }
};



/* -------------------------------------------------------------------------- */
/* Demo data (never in production)                                            */
/* -------------------------------------------------------------------------- */

exports.seedSampleInvoices = async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_SEED !== 'true') {
      throw ApiError.validationError('Demo data seeding is disabled in production.');
    }

    const { workspaceId, gstin } = await resolveContext(req);

    if (!workspaceId) {
      throw ApiError.validationError('Active workspace context is required.');
    }

    const period = requirePeriod(
      req.body?.period || req.query?.period || currentIstPeriod(),
      'period'
    );

    const month = parseInt(period.slice(0, 2), 10);
    const year = parseInt(period.slice(2), 10);

    const supplierState = gstin.slice(0, 2);
    const otherState = supplierState === '29' ? '27' : '29';

    const d1 = new Date(Date.UTC(year, month - 1, 5, 10, 0, 0));
    const d2 = new Date(Date.UTC(year, month - 1, 15, 14, 30, 0));
    const d3 = new Date(Date.UTC(year, month - 1, 22, 11, 0, 0));

    const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

    const intraTaxable = 150000;
    const intraTax = round2(intraTaxable * 0.18);
    const intraCgst = round2(intraTax / 2);
    const intraSgst = round2(intraTax - intraCgst);

    const interTaxable = 250000;
    const interIgst = round2(interTaxable * 0.18);

    const unregTaxable = 12000;
    const unregTax = round2(unregTaxable * 0.18);
    const unregCgst = round2(unregTax / 2);
    const unregSgst = round2(unregTax - unregCgst);

    const sampleInvoices = [
      {
        workspaceId,
        gstin,
        supplierGstin: gstin,
        invoiceNumber: `INV-${period}-001`,
        invoiceDate: d1,
        dueDate: new Date(d1.getTime() + 15 * 86400000),
        customerName: 'Registered Buyer - Intra State',
        customerGstin: `${supplierState}AAACR7197Q1ZV`,
        placeOfSupply: `${supplierState}-Intra State`,
        status: 'Sent',
        documentType: 'INVOICE',
        invoiceType: 'INVOICE',
        sourceType: 'I',
        irn: `SAMPLEIRN-${period}-001`,
        irnGenDate: d1,
        isReverseCharge: false,
        subTotal: intraTaxable,
        totalIgst: 0,
        totalCgst: intraCgst,
        totalSgst: intraSgst,
        totalTax: intraTax,
        grandTotal: round2(intraTaxable + intraTax),
        lineItems: [
          {
            name: 'Cloud Computing Infrastructure Services',
            description: 'Monthly cloud hosting servers',
            hsnCode: '998313',
            hsnSac: '998313',
            unit: 'PCS',
            quantity: 1,
            rate: intraTaxable,
            taxableAmount: intraTaxable,
            gstRate: 18,
            igstAmount: 0,
            cgstAmount: intraCgst,
            sgstAmount: intraSgst,
            totalTax: intraTax,
            totalAmount: round2(intraTaxable + intraTax)
          }
        ]
      },
      {
        workspaceId,
        gstin,
        supplierGstin: gstin,
        invoiceNumber: `INV-${period}-002`,
        invoiceDate: d2,
        dueDate: new Date(d2.getTime() + 15 * 86400000),
        customerName: 'Registered Buyer - Inter State',
        customerGstin: `${otherState}AAAAT1234A1Z5`,
        placeOfSupply: `${otherState}-Inter State`,
        status: 'Paid',
        documentType: 'INVOICE',
        invoiceType: 'INVOICE',
        sourceType: 'I',
        irn: `SAMPLEIRN-${period}-002`,
        irnGenDate: d2,
        isReverseCharge: false,
        subTotal: interTaxable,
        totalIgst: interIgst,
        totalCgst: 0,
        totalSgst: 0,
        totalTax: interIgst,
        grandTotal: round2(interTaxable + interIgst),
        lineItems: [
          {
            name: 'Enterprise ERP Implementation',
            description: 'GST filing automation module',
            hsnCode: '998314',
            hsnSac: '998314',
            unit: 'PCS',
            quantity: 1,
            rate: interTaxable,
            taxableAmount: interTaxable,
            gstRate: 18,
            igstAmount: interIgst,
            cgstAmount: 0,
            sgstAmount: 0,
            totalTax: interIgst,
            totalAmount: round2(interTaxable + interIgst)
          }
        ]
      },
      {
        workspaceId,
        gstin,
        supplierGstin: gstin,
        invoiceNumber: `INV-${period}-003`,
        invoiceDate: d3,
        dueDate: new Date(d3.getTime() + 15 * 86400000),
        customerName: 'Retail Walk-in Consumer',
        customerGstin: '',
        placeOfSupply: `${supplierState}-Intra State`,
        status: 'Paid',
        documentType: 'INVOICE',
        invoiceType: 'INVOICE',
        sourceType: 'I',
        isReverseCharge: false,
        subTotal: unregTaxable,
        totalIgst: 0,
        totalCgst: unregCgst,
        totalSgst: unregSgst,
        totalTax: unregTax,
        grandTotal: round2(unregTaxable + unregTax),
        lineItems: [
          {
            name: 'Tax Compliance Software License',
            description: 'Single user desktop key',
            hsnCode: '997331',
            hsnSac: '997331',
            unit: 'PCS',
            quantity: 1,
            rate: unregTaxable,
            taxableAmount: unregTaxable,
            gstRate: 18,
            igstAmount: 0,
            cgstAmount: unregCgst,
            sgstAmount: unregSgst,
            totalTax: unregTax,
            totalAmount: round2(unregTaxable + unregTax)
          }
        ]
      }
    ];

    const inserted = [];

    for (const inv of sampleInvoices) {
      const exists = await Invoice.findOne({
        workspaceId,
        invoiceNumber: inv.invoiceNumber
      });

      if (!exists) {
        const created = await Invoice.create(inv);
        inserted.push(created);
      }
    }

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      message:
        inserted.length > 0
          ? `Successfully generated ${inserted.length} demo invoices for ${period}!`
          : `Sample invoices for ${period} already exist in this workspace.`,
      count: inserted.length
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/* -------------------------------------------------------------------------- */
/* GSTR-1 filing                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Run Save -> poll -> pre-file step BEFORE the user is asked for the EVC OTP,
 * so the OTP is used within seconds of being typed.
 *
 * UI flow:
 *   1) POST /returns/gstr1/prepare-filing
 *   2) request the EVC OTP
 *   3) POST /returns/gstr1/file-evc with { alreadyPrepared: true, otp, pan, period }
 */
exports.prepareGstr1Filing = async (req, res, next) => {
  let release = () => { };
  let ctxForAudit = {};
  let preparedForRetry = null;

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live GSTR-1 filing is disabled outside production. No return was filed.',
        503
      );
    }

    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');

    ctxForAudit = { workspaceId, gstin, period };

    if (!req.gstToken) {
      throw ApiError.validationError(
        'Active GST Portal session token is required. Please verify OTP on the GST Return Hub first.'
      );
    }

    const lockKey = `${workspaceId || gstin}:GSTR1:${period}`;
    release = acquireLock(lockKey);

    await assertNotAlreadyFiled(workspaceId, 'GSTR1', period);

    const FinaggService = require('../services/finagg.service');
    const Gstr1Service = require('../services/gstr1.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();

    const step = getGstr1PreFileStep(provider);
    assertGstr1ProviderForStep(provider, step);

    const excludedInvoiceIds = parseExcludedIds(req.body?.excludedInvoiceIds);
    const ecomPlatform = req.body?.ecomPlatform || undefined;
    const idempotencyKey = getIdempotencyKey(req);

    const prepared = await Gstr1Service.prepareAndValidate(workspaceId, gstin, period, {
      excludedInvoiceIds,
      ecomPlatform
    });
    preparedForRetry = prepared;

    if (prepared.summary?.includedInvoices === 0 || prepared.isNil) {
      throw ApiError.validationError(
        'No outward transactions exist for this tax period. Please use the statutory Nil Return filing workflow (CGST Rule 67A) instead of regular filing.'
      );
    }

    const payloadHash = hashPayload(prepared.payload);
    const Filing = require('../models/Filing');
    const previousFailure = await Filing.findOne({
      workspaceId,
      type: 'GSTR1',
      period,
      status: 'Failed',
      payloadHash,
      'errorLog.errorCd': 'PROCESSED_WITH_ERRORS'
    })
      .select('errorLog')
      .lean();

    if (previousFailure) {
      const cachedError = ApiError.validationError(
        'The GST portal already rejected this unchanged GSTR-1 payload. Correct the rejected invoice or HSN data before retrying.'
      );
      cachedError.errorCd = previousFailure.errorLog?.errorCd || 'PROCESSED_WITH_ERRORS';
      cachedError.errorReport = previousFailure.errorLog?.errorReport || null;
      throw cachedError;
    }

    const saveRefId = await runGstr1PrepareSteps(
      provider,
      prepared,
      {
        gstin,
        period,
        username: getUsername(req),
        gstToken: req.gstToken
      },
      req,
      step
    );

    await Filing.findOneAndUpdate(
      { workspaceId, type: 'GSTR1', period },
      {
        $set: {
          workspaceId,
          gstin,
          type: 'GSTR1',
          period,
          status: 'ReadyToEVC',
          referenceId: saveRefId,
          payloadHash,
          excludedInvoiceIds,
          idempotencyKey,
          errorLog: {},
          summary: mapGstr1FilingSummary(prepared.summary)
        },
        $setOnInsert: {
          createdAt: new Date()
        }
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true
      }
    );

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR1_PREPARE_FILING',
      status: 'SUCCESS',
      metadata: {
        period,
        provider: providerName,
        ref_id: saveRefId,
        excludedInvoiceIds,
        idempotencyKey
      }
    });

    sendJson(res, 200, {
      success: true,
      ready: true,
      period,
      gstin,
      reference_id: saveRefId,
      summary: prepared.summary,
      message: 'GSTR-1 is saved and ready. You can now request the EVC OTP and file.'
    });
  } catch (error) {
    if (
      preparedForRetry?.payload &&
      String(error?.errorCd || '').toUpperCase() === 'PROCESSED_WITH_ERRORS'
    ) {
      try {
        const Filing = require('../models/Filing');
        await Filing.findOneAndUpdate(
          {
            workspaceId: ctxForAudit.workspaceId,
            type: 'GSTR1',
            period: ctxForAudit.period
          },
          {
            $set: {
              workspaceId: ctxForAudit.workspaceId,
              gstin: ctxForAudit.gstin,
              type: 'GSTR1',
              period: ctxForAudit.period,
              status: 'Failed',
              payloadHash: hashPayload(preparedForRetry.payload),
              errorLog: {
                errorCode: error.code,
                errorMessage: error.message,
                errorCd: error.errorCd,
                errorReport: error.errorReport
              }
            },
            $setOnInsert: {
              createdAt: new Date()
            }
          },
          {
            upsert: true,
            new: true,
            runValidators: true,
            setDefaultsOnInsert: true
          }
        );
      } catch (persistError) {
        logger.error('Failed to cache rejected GSTR-1 payload', {
          name: persistError.name,
          code: persistError.code
        });
      }
    }

    await writeAudit({
      ...ctxForAudit,
      action: 'GSTR1_PREPARE_FILING',
      status: 'FAILED',
      metadata: {
        period: ctxForAudit.period || req.body?.period,
        errorCd: errCdOf(error),
        code: error?.code,
        error: safeErrorMessage(error)
      }
    });

    forwardError(res, next, error);
  } finally {
    release();
  }
};



/**
 * File GSTR-1 with Electronic Verification Code (EVC).
 */
exports.fileGstr1WithEvc = async (req, res, next) => {
  let release = () => { };
  let ctxForAudit = {};

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live GSTR-1 filing is disabled outside production. No return was filed.',
        503
      );
    }

    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');

    const { pan, otp, alreadyPrepared } = req.body;
    ctxForAudit = { workspaceId, gstin, period };

    if (!otp || typeof otp !== 'string' || !otp.trim()) {
      throw ApiError.validationError('EVC OTP is required.');
    }

    const cleanOtp = otp.trim();
    if (!isValidEvcOtp(cleanOtp)) {
      throw ApiError.validationError('Invalid EVC OTP format. Must be 4 to 8 letters or digits.');
    }

    const cleanPan = String(pan || '').trim().toUpperCase();
    if (!PAN_REGEX.test(cleanPan)) {
      throw ApiError.validationError(
        'A valid authorised signatory PAN is required to file with EVC.'
      );
    }

    if (!req.gstToken) {
      throw ApiError.validationError(
        'Active GST Portal session token is required to file GSTR-1 on the Government Portal. Please verify OTP on the GST Return Hub first.'
      );
    }

    const lockKey = `${workspaceId || gstin}:GSTR1:${period}`;
    release = acquireLock(lockKey);

    await assertNotAlreadyFiled(workspaceId, 'GSTR1', period);

    const Filing = require('../models/Filing');
    const Gstr1Service = require('../services/gstr1.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();

    const step = getGstr1PreFileStep(provider);
    assertGstr1ProviderForStep(provider, step);

    const idempotencyKey = getIdempotencyKey(req);
    const requestedExcludedIds = parseExcludedIds(req.body?.excludedInvoiceIds);

    let effectiveExcludedIds = requestedExcludedIds;
    let readyFiling = null;

    if (alreadyPrepared) {
      readyFiling = await Filing.findOne({ workspaceId, type: 'GSTR1', period }).lean();

      if (
        !readyFiling ||
        readyFiling.status !== 'ReadyToEVC' ||
        !readyFiling.payloadHash
      ) {
        throw ApiError.validationError(
          'Prepare-filing state not found. Please run prepare-filing again before filing.'
        );
      }

      if (!readyFiling.referenceId && !readyFiling.ref_id) {
        throw ApiError.validationError(
          'Prepare-filing reference id is missing. Please run prepare-filing again before filing.'
        );
      }

      // Critical: when alreadyPrepared=true, use the exact exclusions persisted during prepare-filing.
      // Do not allow client to change exclusions at EVC stage.
      effectiveExcludedIds = Array.isArray(readyFiling.excludedInvoiceIds)
        ? readyFiling.excludedInvoiceIds.map(String)
        : [];
    }

    const username = getUsername(req);
    const ecomPlatform = req.body?.ecomPlatform || undefined;
    const ctx = { gstin, period, username, gstToken: req.gstToken };

    const prepared = await Gstr1Service.prepareAndValidate(workspaceId, gstin, period, {
      excludedInvoiceIds: effectiveExcludedIds,
      ecomPlatform
    });

    if (prepared.summary?.includedInvoices === 0 || prepared.isNil) {
      throw ApiError.validationError(
        'No outward transactions exist for this tax period. Please use the statutory Nil Return filing workflow (CGST Rule 67A) instead of regular filing.'
      );
    }

    const currentHash = hashPayload(prepared.payload);

    if (alreadyPrepared) {
      if (readyFiling.payloadHash !== currentHash) {
        throw ApiError.validationError(
          'Return data changed after prepare-filing. Please prepare filing again.'
        );
      }
    } else {
      const saveRefId = await runGstr1PrepareSteps(provider, prepared, ctx, req, step);

      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR1', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR1',
            period,
            status: 'ReadyToEVC',
            referenceId: saveRefId,
            payloadHash: currentHash,
            excludedInvoiceIds: effectiveExcludedIds,
            idempotencyKey,
            errorLog: {},
            summary: mapGstr1FilingSummary(prepared.summary)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        {
          upsert: true,
          new: true,
          runValidators: true,
          setDefaultsOnInsert: true
        }
      );
    }

    // File with EVC
    let arn;

    try {
      const fileRes = await provider.fileGstr1(period, {
        gstin,
        username,
        token: req.gstToken,
        gstToken: req.gstToken,
        otp: cleanOtp,
        pan: cleanPan,
        mode: 'EVC'
      });

      arn = fileRes?.arn;
    } catch (fileErr) {
      // RETFILE outcome can be unknown (timeout / 5xx / missing ack_num).
      // Before reporting failure, ask the portal whether the return is already filed.
      if (fileErr?.pendingVerification) {
        arn = await FinaggService.findFiledArn(gstin, period, 'GSTR1');

        if (!arn) {
          await writeAudit({
            workspaceId,
            gstin,
            action: 'GSTR1_FILE_EVC',
            status: 'FAILED',
            metadata: {
              period,
              provider: providerName,
              errorCd: errCdOf(fileErr),
              outcome: 'UNCONFIRMED',
              idempotencyKey,
              error: safeErrorMessage(fileErr)
            }
          });

          void ReturnService.invalidateSummaryCache(gstin, period);

          return sendJson(res, 202, {
            success: false,
            pending: true,
            period,
            gstin,
            message:
              'The GST portal did not confirm the filing yet. Please check the filing status in a few minutes before trying again.'
          });
        }

        logger.warn('GSTR-1 RETFILE unconfirmed but portal shows the return as filed');
      } else {
        throw fileErr;
      }
    }

    if (!arn) {
      throw ApiError.providerError('GSTR-1 filing was not confirmed by the GST provider.', 502);
    }

    const filingDate = new Date();
    const dateStr = formatDate(filingDate);

    let filingSaved = true;

    try {
      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR1', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR1',
            period,
            arn,
            status: 'Filed',
            mode: 'EVC',
            isNil: false,
            filingDate,
            dateStr,
            declarationAccepted: true,
            payloadHash: currentHash,
            excludedInvoiceIds: effectiveExcludedIds,
            idempotencyKey,
            summary: mapGstr1FilingSummary(prepared.summary)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        {
          upsert: true,
          new: true,
          runValidators: true,
          setDefaultsOnInsert: true
        }
      );
    } catch (dbErr) {
      filingSaved = false;

      logger.error('GSTR-1 filed successfully on GST portal but local Filing record update failed', {
        arn,
        period,
        gstin,
        message: safeErrorMessage(dbErr)
      });
    }

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR1_FILE_EVC',
      status: 'SUCCESS',
      metadata: {
        arn,
        period,
        provider: providerName,
        pan: maskPan(cleanPan),
        localRecordSaved: filingSaved,
        idempotencyKey
      }
    });

    void ReturnService.invalidateSummaryCache(gstin, period);

    sendJson(res, 200, {
      success: true,
      arn,
      period,
      gstin,
      status: 'Filed',
      mode: 'EVC',
      filingDate: dateStr,
      summary: prepared.summary,
      localRecordSaved: filingSaved,
      message: filingSaved
        ? `GSTR-1 for ${period} successfully filed with EVC verification! Official ARN: ${arn}`
        : `GSTR-1 for ${period} was filed on GST portal (ARN: ${arn}), but local record sync failed. Please contact support before retrying.`
    });
  } catch (error) {
    await writeAudit({
      ...ctxForAudit,
      action: 'GSTR1_FILE_EVC',
      status: 'FAILED',
      metadata: {
        period: ctxForAudit.period,
        errorCd: errCdOf(error),
        code: error?.code,
        error: safeErrorMessage(error)
      }
    });

    logger.error('Live GSTR-1 filing pipeline error', {
      error_cd: errCdOf(error),
      code: error?.code,
      message: safeErrorMessage(error)
    });

    forwardError(res, next, error);
  } finally {
    release();
  }
};



/* -------------------------------------------------------------------------- */
/* GSTR-3B                                                                    */
/* -------------------------------------------------------------------------- */

exports.prepareGstr3b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const Gstr3bService = require('../services/gstr3b.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();

    let cashLedger = req.body?.cashLedger || req.query?.cashLedger || null;
    if (!cashLedger && req.gstToken) {
      try {
        const ledgerRes = await FinaggService.getCashItcBalance(gstin, period, {
          username: getUsername(req),
          token: req.gstToken,
          gstToken: req.gstToken
        });
        cashLedger = ledgerRes?.data || ledgerRes;
      } catch {
        // Non-fatal
      }
    }

    const result = await Gstr3bService.preparePayload(workspaceId, gstin, period, {
      gstToken: req.gstToken,
      username: getUsername(req),
      provider,
      cashLedger,
      body: req.body
    });

    sendJson(res, 200, {
      ...result,
      success: true,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.saveGstr3b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const explicitPayload = req.body?.payload || req.body?.jsonPayload || req.body?.jGSTR3B;
    const { mapGstr3bSaveResponse } = require('../services/gstr3b.mappers');

    if (explicitPayload) {
      if (!req.gstToken) {
        throw ApiError.sessionExpired('Active GST Portal session is required to save GSTR-3B payload.');
      }
      const FinaggService = require('../services/finagg.service');
      const Gstr3bService = require('../services/gstr3b.service');
      let payloadObj;
      try {
        payloadObj = typeof explicitPayload === 'string' ? JSON.parse(explicitPayload) : explicitPayload;
      } catch {
        throw ApiError.validationError('Explicit GSTR-3B payload must be valid JSON.');
      }

      if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
        throw ApiError.validationError('GSTR-3B payload must be a valid JSON object.');
      }

      if (payloadObj.gstin && String(payloadObj.gstin).trim().toUpperCase() !== gstin) {
        throw ApiError.validationError('GSTR-3B payload GSTIN does not match active workspace GSTIN.');
      }

      if (payloadObj.ret_period && String(payloadObj.ret_period).trim() !== period) {
        throw ApiError.validationError('GSTR-3B payload return period does not match requested period.');
      }

      payloadObj.gstin = gstin;
      payloadObj.ret_period = period;

      Gstr3bService.validatePayload(payloadObj);

      const saveResult = await FinaggService.saveGstr3b(payloadObj, {
        gstin,
        period,
        username: getUsername(req),
        token: req.gstToken,
        gstToken: req.gstToken
      });

      const mapped = mapGstr3bSaveResponse(saveResult);
      let portalStatus = null;

      if (mapped.reference_id && typeof FinaggService.trackStatus === 'function') {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const statusRes = await FinaggService.trackStatus(mapped.reference_id, {
              gstin,
              period,
              ret_period: period,
              username: getUsername(req),
              token: req.gstToken,
              gstToken: req.gstToken,
              returnType: 'GSTR3B'
            });
            portalStatus = String(statusRes?.status_cd || '').toUpperCase() || null;
            if (portalStatus === 'P') break;
            if (portalStatus === 'PE' || portalStatus === 'ER') {
              const report = statusRes?.error_report || statusRes?.data?.error_report || null;
              const parsedReport = extractPortalErrorReportDetails(report);
              const errMsg =
                report?.error_msg ||
                report?.message ||
                statusRes?.data?.error?.message ||
                statusRes?.data?.message ||
                parsedReport.summaryText ||
                (typeof report === 'string' ? report : null);
              const err = ApiError.providerError(
                `GSTR-3B RETSAVE rejected by GST portal (${portalStatus})${errMsg ? `: ${errMsg}` : '.'}`,
                400
              );
              err.errorCd = parsedReport.firstCode || portalStatus;
              throw err;
            }
          } catch (trackErr) {
            if (trackErr?.statusCode === 400) throw trackErr;
          }
          if (attempt < 3) {
            await new Promise((resolve) => setTimeout(resolve, 1200));
          }
        }
      }

      void ReturnService.invalidateSummaryCache(gstin, period);

      await writeAudit({
        workspaceId,
        gstin,
        action: 'GSTR3B_RETSAVE',
        status: 'SUCCESS',
        metadata: { period, ref_id: mapped.reference_id, portalStatus }
      });

      return sendJson(res, 200, {
        ...mapped,
        portalStatus,
        gstin,
        period
      });
    }

    const Gstr3bService = require('../services/gstr3b.service');

    const result = await Gstr3bService.savePayload(workspaceId, gstin, period, {
      username: getUsername(req),
      gstToken: req.gstToken,
      token: req.gstToken,
      memberId: req.member?._id || req.user?._id || null,
      idempotencyKey: getIdempotencyKey(req)
    });

    void ReturnService.invalidateSummaryCache(gstin, period);

    const mapped = mapGstr3bSaveResponse(result);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_RETSAVE',
      status: 'SUCCESS',
      metadata: { period, ref_id: mapped.reference_id }
    });

    sendJson(res, 200, {
      ...result,
      ...mapped,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.offsetGstr3b = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    const Gstr3bService = require('../services/gstr3b.service');

    const result = await Gstr3bService.offsetLiabilities(workspaceId, gstin, period, {
      username: getUsername(req),
      gstToken: req.gstToken,
      token: req.gstToken,
      memberId: req.member?._id || req.user?._id || null,
      body: req.body?.offsetPayload,
      usePortalSummary: req.body?.usePortalSummary === true,
      idempotencyKey: getIdempotencyKey(req)
    });

    void ReturnService.invalidateSummaryCache(gstin, period);

    if (workspaceId && result?.offsetTotals && !result?.skipped) {
      try {
        const mongoose = require('mongoose');
        if (mongoose.connection?.readyState === 1) {
          const Filing = require('../models/Filing');
          await Filing.findOneAndUpdate(
            { workspaceId, type: 'GSTR3B', period, status: { $ne: 'Filed' } },
            {
              $set: {
                'offsetDetails.offsetDate': new Date(),
                'offsetDetails.cashPaid': result.offsetTotals.cashPaid,
                'offsetDetails.itcUsed': result.offsetTotals.itcUsed
              }
            }
          );
        }
      } catch (syncErr) {
        logger.warn('Could not sync Filing offsetDetails after GSTR-3B offset', {
          gstin,
          period,
          error: syncErr?.message || String(syncErr)
        });
      }
    }

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      message:
        result?.skipped
          ? 'No GSTR-3B liability or ITC utilization requires offset.'
          : 'Tax liability offset completed successfully.',
      result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getCashLedgerBalance = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = req.query.period ? requirePeriod(req.query.period, 'period') : '';

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to view cash ledger balance. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const forceSync = req.query.forceSync === 'true' || req.query.forceSync === '1';
    const result = await FinaggService.getCashItcBalance(gstin, period, {
      token: req.gstToken,
      username: getUsername(req),
      forceSync
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data || result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getCashLedgerDetails = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to view cash ledger transactions. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const result = await FinaggService.getCashLedgerDetails(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req),
      frDt: req.query.fr_dt || req.query.frDt,
      toDt: req.query.to_dt || req.query.toDt
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data || result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getItcLedgerDetails = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to view ITC ledger transactions. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const result = await FinaggService.getItcLedgerDetails(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req),
      frDt: req.query.fr_dt || req.query.frDt,
      toDt: req.query.to_dt || req.query.toDt
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data || result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.getLiabilityLedgerDetails = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to view liability ledger details. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    if (typeof provider.getLiabilityLedgerDetails !== 'function') {
      throw ApiError.providerError('The configured GST provider does not support liability ledger details.', 501);
    }

    const result = await provider.getLiabilityLedgerDetails(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req),
      frDt: req.query.fr_dt || req.query.frDt,
      toDt: req.query.to_dt || req.query.toDt
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data || result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.generateChallan = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to generate a challan. Please connect portal session first.');
    }

    const payload = req.body || {};
    const numAmt = (v) => Math.max(0, Math.round(Number(v || 0)));
    const headSumFor = (prefix) => {
      const tax = numAmt(payload[`${prefix}_tax_amt`]);
      const intr = numAmt(payload[`${prefix}_intr_amt`] ?? payload[`${prefix}_int_amt`]);
      const fee = numAmt(payload[`${prefix}_fee_amt`]);
      const pen = numAmt(payload[`${prefix}_pen_amt`]);
      const oth = numAmt(payload[`${prefix}_oth_amt`]);
      const sum = tax + intr + fee + pen + oth;
      return sum > 0 ? sum : numAmt(payload[`${prefix}_tot_amt`]);
    };

    const cgstAmt = headSumFor('cgst');
    const sgstAmt = headSumFor('sgst');
    const igstAmt = headSumFor('igst');
    const cessAmt = headSumFor('cess');
    const headSum = cgstAmt + sgstAmt + igstAmt + cessAmt;

    if (!Number.isFinite(headSum) || headSum <= 0) {
      throw ApiError.validationError('Challan tax amount must be greater than ₹0.');
    }
    if (payload.total_amt !== undefined && Math.round(Number(payload.total_amt)) !== headSum) {
      throw ApiError.validationError(`Challan total_amt (₹${payload.total_amt}) must equal the sum of CGST+SGST+IGST+Cess (₹${headSum}).`);
    }

    const FinaggService = require('../services/finagg.service');

    const result = await FinaggService.generateChallan({
      ...payload,
      gstin,
      total_amt: headSum
    }, {
      token: req.gstToken,
      username: getUsername(req)
    });

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_GENERATE_CHALLAN',
      status: 'SUCCESS',
      metadata: {
        totalAmt: headSum,
        cpin: result?.cpin || result?.data?.cpin || null,
        paymentMod: payload.payment_mod || 'NER'
      }
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      ...result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/* -------------------------------------------------------------------------- */
/* GSTR-3B Phase 1 READ APIs                                                  */
/* -------------------------------------------------------------------------- */

const {
  mapGstr3bRetSumResponse,
  mapGstr3bOpeningBalanceResponse,
  mapGstr3bClosingBalanceResponse,
  mapGstr3bAutoLiabResponse,
  mapGstr3bRetIntResponse
} = require('../services/gstr3b.mappers');

/**
 * 1. RETSUM: Get GSTR-3B Details from GSTN
 * Action: RETSUM
 * Endpoint: GET /api/returns/gstr3b/retsum
 */
exports.getGstr3bRetSum = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch GSTR-3B return summary.');
    }

    const FinaggService = require('../services/finagg.service');
    const isFinal = req.query.final === 'Y' || req.query.final === 'true';

    const rawResult = await FinaggService.getGstr3bRetSum(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req),
      final: isFinal ? 'Y' : undefined,
      raw: true
    });

    const mapped = mapGstr3bRetSumResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_RETSUM',
      status: 'SUCCESS',
      metadata: { period, final: isFinal }
    });

    sendJson(res, 200, mapped);
  } catch (error) {
    forwardError(res, next, error);
  }
};

/**
 * 2. OPENINGBAL: Get Opening Balance for Credit Reversal
 * Action: OPENINGBAL
 * Endpoint: GET /api/returns/gstr3b/opening-balance
 */
exports.getGstr3bOpeningBalance = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch opening balance.');
    }

    const FinaggService = require('../services/finagg.service');
    const rawResult = await FinaggService.getGstr3bOpeningBalance(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    const mapped = mapGstr3bOpeningBalanceResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_OPENINGBAL',
      status: 'SUCCESS',
      metadata: { period }
    });

    sendJson(res, 200, mapped);
  } catch (error) {
    const errCd = error?.errorCd || error?.error_cd;
    const msg = String(error?.message || '').toLowerCase();
    if (errCd === 'RT-3BB0014' || errCd === 'RET11406' || msg.includes('not applicable') || msg.includes('no record')) {
      return sendJson(res, 200, {
        success: true,
        gstin,
        period,
        applicable: false,
        openingBalance: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
        message: 'Opening balance is not applicable for this tax period.'
      });
    }
    forwardError(res, next, error);
  }
};

/**
 * 3. CLOSINGBAL: Get ITC Reversal Balance
 * Action: CLOSINGBAL
 * Endpoint: GET /api/returns/gstr3b/closing-balance (and /itc-reversal-balance)
 */
exports.getGstr3bClosingBalance = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch closing balance.');
    }

    const FinaggService = require('../services/finagg.service');
    const rawResult = await FinaggService.getGstr3bItcReversalBalance(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    const mapped = mapGstr3bClosingBalanceResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_CLOSINGBAL',
      status: 'SUCCESS',
      metadata: { period }
    });

    sendJson(res, 200, mapped);
  } catch (error) {
    const errCd = error?.errorCd || error?.error_cd;
    const msg = String(error?.message || '').toLowerCase();
    if (errCd === 'RT-3BB0014' || errCd === 'RET11406' || msg.includes('not applicable') || msg.includes('no record')) {
      return sendJson(res, 200, {
        success: true,
        gstin: req.query.gstin || '',
        period: req.query.period || '',
        applicable: false,
        closingBalance: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
        message: 'ITC reversal balance is not applicable for this tax period.'
      });
    }
    forwardError(res, next, error);
  }
};

/**
 * 4. AUTOLIAB: Get GSTR-1 Liability and ITC Auto-calc Details
 * Action: AUTOLIAB
 * Endpoint: GET /api/returns/gstr3b/auto-liab
 */
exports.getGstr3bAutoLiab = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch auto liability. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const rawResult = await FinaggService.getGstr3bAutoLiab(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    const mapped = mapGstr3bAutoLiabResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_AUTOLIAB',
      status: 'SUCCESS',
      metadata: { period }
    });

    sendJson(res, 200, mapped);
  } catch (error) {
    const errCd = error?.errorCd || error?.error_cd;
    const msg = String(error?.message || '').toLowerCase();
    if (errCd === 'RT-3BB0014' || errCd === 'RET11406' || msg.includes('not applicable') || msg.includes('no record')) {
      return sendJson(res, 200, {
        success: true,
        gstin: req.query.gstin || '',
        period: req.query.period || '',
        applicable: false,
        sections: [],
        message: 'Auto liability calculation is not applicable or not available for this tax period.'
      });
    }
    forwardError(res, next, error);
  }
};

/**
 * 5. RETINT: Get System Calculated Interest
 * Action: RETINT
 * Endpoint: GET /api/returns/gstr3b/ret-int
 */
exports.getGstr3bRetInt = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch system interest. Please connect portal session first.');
    }

    const FinaggService = require('../services/finagg.service');
    const rawResult = await FinaggService.getGstr3bRetInt(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    const mapped = mapGstr3bRetIntResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_RETINT',
      status: 'SUCCESS',
      metadata: { period }
    });

    sendJson(res, 200, mapped);
  } catch (error) {
    const errCd = error?.errorCd || error?.error_cd;
    const msg = String(error?.message || '').toLowerCase();
    if (errCd === 'RT-3BB0014' || errCd === 'RET11406' || msg.includes('not applicable') || msg.includes('no record') || msg.includes('not generated')) {
      return sendJson(res, 200, {
        success: true,
        gstin,
        period,
        applicable: false,
        interest: {},
        breakup: {},
        message: 'System interest is not applicable for this tax period.'
      });
    }
    forwardError(res, next, error);
  }
};

exports.validateGstr3bAutoCalculated = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to validate auto-calculated data.');
    }

    const FinaggService = require('../services/finagg.service');
    let payload = req.body?.payload;

    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        throw ApiError.validationError('Invalid JSON payload for GSTR-3B validation.');
      }
    }

    // If payload not provided or empty, auto-prepare from workspace data / Return cache
    if (!payload || (typeof payload === 'object' && Object.keys(payload).length === 0)) {
      const Gstr3bService = require('../services/gstr3b.service');
      const provider = FinaggService.getProvider();

      let cashLedger = null;
      if (req.gstToken) {
        try {
          const ledgerRes = await provider.getCashItcBalance(gstin, period, {
            username: getUsername(req),
            token: req.gstToken,
            gstToken: req.gstToken
          });
          cashLedger = ledgerRes?.data || ledgerRes;
        } catch {
          // non-fatal
        }
      }

      const prepared = await Gstr3bService.preparePayload(workspaceId, gstin, period, {
        gstToken: req.gstToken,
        username: getUsername(req),
        provider,
        cashLedger,
        body: req.body
      });
      payload = prepared.payload || {};
    }

    payload = {
      ...payload,
      gstin,
      ret_period: period
    };

    const result = await FinaggService.validateGstr3bAutoCalculated(gstin, period, payload, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data ? { data: result.data } : result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.recomputeGstr3bInterest = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to recompute interest.');
    }

    const FinaggService = require('../services/finagg.service');
    const result = await FinaggService.recomputeGstr3bInterest(gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data ? { data: result.data } : result)
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

async function fetchGstr3bRcmBalanceWithFallback(req, res, next, { method, sessionErrorMsg, emptyBody }) {
  let resolvedGstin = req.gstin;
  let resolvedPeriod = req.query.period;
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period, 'period');
    resolvedGstin = gstin;
    resolvedPeriod = period;

    if (!req.gstToken) {
      throw ApiError.sessionExpired(sessionErrorMsg);
    }

    const FinaggService = require('../services/finagg.service');
    const result = await FinaggService[method](gstin, period, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      ...(result?.data ? { data: result.data } : result)
    });
  } catch (error) {
    const errCd = error?.errorCd || error?.error_cd;
    const msg = String(error?.message || '').toLowerCase();
    if (errCd === 'RT-3BB0014' || errCd === 'RET11406' || msg.includes('not applicable') || msg.includes('no record')) {
      return sendJson(res, 200, {
        success: true,
        gstin: resolvedGstin,
        period: resolvedPeriod,
        applicable: false,
        ...emptyBody
      });
    }
    forwardError(res, next, error);
  }
}

exports.getGstr3bLatestRcmBalance = async (req, res, next) =>
  fetchGstr3bRcmBalanceWithFallback(req, res, next, {
    method: 'getGstr3bLatestRcmBalance',
    sessionErrorMsg: 'Active GST Portal session is required to fetch latest RCM balance.',
    emptyBody: {
      rcm_bal: 0,
      clsbal: { igst: 0, cgst: 0, sgst: 0, cess: 0 },
      message: 'RCM liability ledger is not applicable for this tax period.'
    }
  });

exports.getGstr3bRcmOpeningBalance = async (req, res, next) =>
  fetchGstr3bRcmBalanceWithFallback(req, res, next, {
    method: 'getGstr3bRcmOpeningBalance',
    sessionErrorMsg: 'Active GST Portal session is required to fetch RCM opening balance.',
    emptyBody: {
      tr: [],
      message: 'RCM opening balance ledger is not applicable for this tax period.'
    }
  });


exports.saveGstr3bOpeningBalance = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to save opening balance.');
    }

    const { mapGstr3bSaveOpeningBalanceResponse } = require('../services/gstr3b.mappers');
    const FinaggService = require('../services/finagg.service');
    const rawPayload = typeof req.body?.payload === 'string'
      ? JSON.parse(req.body.payload)
      : (req.body?.payload || req.body || {});

    const src = rawPayload.opnbal || rawPayload.open_bal;
    const hasFlatAmounts =
      rawPayload.igst !== undefined ||
      rawPayload.cgst !== undefined ||
      rawPayload.sgst !== undefined ||
      rawPayload.cess !== undefined ||
      rawPayload.iamt !== undefined ||
      rawPayload.camt !== undefined ||
      rawPayload.samt !== undefined ||
      rawPayload.csamt !== undefined;

    if (!src && !hasFlatAmounts) {
      throw ApiError.validationError(
        'Opening balance payload is required. Provide opnbal: { igst, cgst, sgst, cess } or flat igst/cgst/sgst/cess fields.'
      );
    }

    const opnbalSource = src || rawPayload;
    const opnbal = {
      igst: Number(opnbalSource.igst ?? opnbalSource.iamt ?? 0),
      cgst: Number(opnbalSource.cgst ?? opnbalSource.camt ?? 0),
      sgst: Number(opnbalSource.sgst ?? opnbalSource.samt ?? 0),
      cess: Number(opnbalSource.cess ?? opnbalSource.csamt ?? 0)
    };

    for (const key of ['igst', 'cgst', 'sgst', 'cess']) {
      const value = opnbal[key];
      if (!Number.isFinite(value)) {
        throw ApiError.validationError(`Opening balance ${key} must be a finite number.`);
      }
      if (value < 0) {
        throw ApiError.validationError(`Opening balance ${key} cannot be negative.`);
      }
      const scaled = Math.round(value * 100);
      if (Math.abs(value * 100 - scaled) >= 1e-8) {
        throw ApiError.validationError(`Opening balance ${key} must have at most 2 decimal places.`);
      }
    }

    const action = String(rawPayload.action || '').trim().toUpperCase();
    if (!['S', 'A'].includes(action)) {
      throw ApiError.validationError("Opening balance action must be 'S' (declare) or 'A' (amendment).");
    }

    const payload = {
      gstin,
      opnbal,
      action
    };

    const saveObOptions = {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    };

    if (req.body?.st || req.body?.signType) saveObOptions.st = req.body.st || req.body.signType;
    if (req.body?.sid || req.body?.signId) saveObOptions.sid = req.body.sid || req.body.signId;
    if (req.body?.sign) saveObOptions.sign = req.body.sign;

    const rawResult = await FinaggService.saveGstr3bOpeningBalance(gstin, period, payload, saveObOptions);

    const mapped = mapGstr3bSaveOpeningBalanceResponse(rawResult);

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_SAVEOB',
      status: 'SUCCESS',
      metadata: { period, action, acknum: mapped.acknum || mapped.reference_id }
    });

    sendJson(res, 200, {
      ...mapped,
      gstin,
      period
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.saveGstr3bLiabilityBreakup = async (req, res, next) => {
  try {
    const { gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    if (!req.gstToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to save liability breakup.');
    }

    const FinaggService = require('../services/finagg.service');
    const rawPayload = typeof req.body?.payload === 'string'
      ? JSON.parse(req.body.payload)
      : (req.body?.payload || req.body || {});

    const rawBreakup = Array.isArray(rawPayload.breakup)
      ? rawPayload.breakup
      : (Array.isArray(rawPayload.liab_breakup) ? rawPayload.liab_breakup : (Array.isArray(rawPayload) ? rawPayload : []));

    if (!rawBreakup.length) {
      throw ApiError.validationError('Liability breakup array cannot be empty.');
    }

    const normalizedBreakup = rawBreakup.map((item) => {
      const retPeriod = item.ret_period || item.liab_period || period;
      const liab = item.liability || item;

      const iamt = Number(liab.iamt || 0);
      const camt = Number(liab.camt || 0);
      const samt = Number(liab.samt || 0);
      const csamt = Number(liab.csamt || 0);

      for (const [key, value] of Object.entries({ iamt, camt, samt, csamt })) {
        if (!Number.isFinite(value)) {
          throw ApiError.validationError(`Liability breakup ${key} must be a finite number.`);
        }
        if (value < 0) {
          throw ApiError.validationError(`Liability breakup ${key} cannot be negative.`);
        }
        const scaled = Math.round(value * 100);
        if (Math.abs(value * 100 - scaled) >= 1e-8) {
          throw ApiError.validationError(`Liability breakup ${key} must have at most 2 decimal places.`);
        }
      }

      return {
        ret_period: retPeriod,
        liability: { iamt, camt, samt, csamt }
      };
    });

    const payload = {
      gstin,
      ret_period: period,
      breakup: normalizedBreakup
    };

    const result = await FinaggService.saveGstr3bPastLiabilityBreakup(gstin, period, payload, {
      token: req.gstToken,
      gstToken: req.gstToken,
      username: getUsername(req)
    });

    const referenceId =
      result?.reference_id ||
      result?.data?.reference_id ||
      result?.ref_id ||
      result?.data?.ref_id ||
      null;

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      reference_id: referenceId,
      data: result?.data || result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/**
 * GSTR-3B pre-filing handler (Save -> Poll -> Offset) executed before requesting EVC OTP.
 *
 * UI flow:
 *   1) POST /returns/gstr3b/prepare-filing
 *   2) request the EVC OTP
 *   3) POST /returns/gstr3b/file-evc with { alreadyPrepared: true, otp, pan, period }
 */
/**
 * Resolves fresh Cash & ITC Ledger balances from GSTN when available, falling back to
 * request body snapshots if live fetch fails or is unsupported by the active provider.
 */
async function resolveLiveGstr3bCashLedger(provider, gstin, period, ctx, reqBody, stageLabel) {
  const fallbackLedger = ctx?.strictLiveLedger ? null : (reqBody?.cashLedger || reqBody?.creditLedger || null);
  const FinaggService = require('../services/finagg.service');
  const useCachedService = provider === FinaggService.getProvider();
  const forceSync = Boolean(ctx?.forceLedgerSync);

  if (!provider || typeof provider.getCashItcBalance !== 'function') {
    return fallbackLedger;
  }

  try {
    const ledgerRes = useCachedService
      ? await FinaggService.getCashItcBalance(gstin, period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken,
        forceSync
      })
      : await provider.getCashItcBalance(gstin, period, {
        username: ctx.username,
        token: ctx.gstToken,
        gstToken: ctx.gstToken
      });
    const liveLedger = ledgerRes?.data || ledgerRes;
    if (liveLedger && typeof liveLedger === 'object') {
      return liveLedger;
    }
  } catch (ledgerErr) {
    logger.warn(`Could not fetch Cash & ITC Ledger balance during ${stageLabel}; using fallback if provided`, {
      gstin,
      period,
      error: ledgerErr.message
    });
  }

  return fallbackLedger;
}

exports.prepareGstr3bFiling = async (req, res, next) => {
  let release = () => { };
  let ctxForAudit = {};

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live GSTR-3B filing is disabled outside production. No return was filed.',
        503
      );
    }

    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');

    ctxForAudit = { workspaceId, gstin, period };

    if (!req.gstToken) {
      throw ApiError.validationError(
        'Active GST Portal session token is required. Please verify OTP on the GST Return Hub first.'
      );
    }

    const lockKey = `${workspaceId || gstin}:GSTR3B:${period}`;
    release = acquireLock(lockKey);

    await assertNotAlreadyFiled(workspaceId, 'GSTR3B', period);

    const Gstr3bService = require('../services/gstr3b.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();

    assertLiveProvider(
      provider,
      ['saveGstr3b', 'offsetGstr3b', 'getGstr3bRetSum', 'fileGstr3b', 'trackStatus'],
      'GSTR-3B'
    );

    const ctx = {
      workspaceId,
      gstin,
      period,
      username: getUsername(req),
      gstToken: req.gstToken,
      forceLedgerSync: true
    };

    const idempotencyKey = getIdempotencyKey(req);

    // Always fetch live Cash & ITC Ledger balance during prepare-filing so newly paid PMT-06 challans are seen
    const cashLedger = await resolveLiveGstr3bCashLedger(
      provider,
      gstin,
      period,
      ctx,
      req.body,
      'GSTR-3B prepare filing'
    );
    ctx.cashLedger = cashLedger;

    const prepared = await Gstr3bService.preparePayload(workspaceId, gstin, period, {
      gstToken: req.gstToken,
      username: getUsername(req),
      provider,
      cashLedger,
      body: req.body
    });

    if (prepared.isNil) {
      throw ApiError.validationError(
        'Nil GSTR-3B must be filed using the Nil Return endpoint, not regular GSTR-3B filing.'
      );
    }

    const saveRefId = await runGstr3bPrepareSteps(provider, prepared, ctx, req);
    const payloadHash = hashGstr3BPrepared(prepared, {
      period,
      liabilityBreakup: req.body?.liabilityBreakup || req.body?.breakup || prepared?.liabilityBreakup || prepared?.breakup,
      openingBalance: req.body?.openingBalance || null,
      recomputeInterest: req.body?.recomputeInterest || false
    });

    const Filing = require('../models/Filing');

    await Filing.findOneAndUpdate(
      { workspaceId, type: 'GSTR3B', period },
      {
        $set: {
          workspaceId,
          gstin,
          type: 'GSTR3B',
          period,
          status: 'ReadyToEVC',
          referenceId: saveRefId,
          payloadHash,
          idempotencyKey,
          summary: mapGstr3BFilingSummary(prepared.summary),
          offsetDetails: buildFilingOffsetDetails(ctx, prepared, saveRefId, cashLedger)
        },
        $setOnInsert: {
          createdAt: new Date()
        }
      },
      {
        upsert: true,
        new: true,
        runValidators: true,
        setDefaultsOnInsert: true
      }
    );

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_PREPARE_FILING',
      status: 'SUCCESS',
      metadata: {
        period,
        provider: providerName,
        ref_id: saveRefId,
        idempotencyKey
      }
    });

    sendJson(res, 200, {
      success: true,
      ready: true,
      period,
      gstin,
      reference_id: saveRefId,
      summary: prepared.summary,
      cashLedger,
      message:
        'GSTR-3B is saved and liability offset is done. You can now request the EVC OTP and file.'
    });
  } catch (error) {
    await writeAudit({
      ...ctxForAudit,
      action: 'GSTR3B_PREPARE_FILING',
      status: 'FAILED',
      metadata: {
        period: ctxForAudit.period || req.body?.period,
        errorCd: errCdOf(error),
        code: error?.code,
        error: safeErrorMessage(error)
      }
    });

    forwardError(res, next, error);
  } finally {
    release();
  }
};



/**
 * File GSTR-3B with EVC.
 *
 * Flow:
 *   (Save -> poll -> Offset) -> final summary (final=Y, RAW) -> File (EVC)
 *
 * Heavy steps skip ho jate hain jab alreadyPrepared = true, but hash verification compulsory hai.
 */
exports.fileGstr3bWithEvc = async (req, res, next) => {
  let release = () => { };
  let ctxForAudit = {};

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live GSTR-3B filing is disabled outside production. No return was filed.',
        503
      );
    }

    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period, 'period');

    const { pan, otp, alreadyPrepared } = req.body;
    ctxForAudit = { workspaceId, gstin, period };

    if (!otp || typeof otp !== 'string' || !otp.trim()) {
      throw ApiError.validationError('EVC OTP is required.');
    }

    const cleanOtp = otp.trim();
    if (!isValidEvcOtp(cleanOtp)) {
      throw ApiError.validationError('Invalid EVC OTP format. Must be 4 to 8 letters or digits.');
    }

    const cleanPan = String(pan || '').trim().toUpperCase();
    if (!PAN_REGEX.test(cleanPan)) {
      throw ApiError.validationError(
        'A valid authorised signatory PAN is required to file with EVC.'
      );
    }

    if (!req.gstToken) {
      throw ApiError.validationError(
        'Active GST Portal session token is required to file GSTR-3B on the Government Portal. Please verify OTP on the GST Return Hub first.'
      );
    }

    const lockKey = `${workspaceId || gstin}:GSTR3B:${period}`;
    release = acquireLock(lockKey);

    await assertNotAlreadyFiled(workspaceId, 'GSTR3B', period);

    const Filing = require('../models/Filing');
    const Gstr3bService = require('../services/gstr3b.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();

    assertLiveProvider(
      provider,
      ['saveGstr3b', 'offsetGstr3b', 'getGstr3bRetSum', 'fileGstr3b', 'trackStatus'],
      'GSTR-3B'
    );

    const username = getUsername(req);
    const ctx = { gstin, period, username, gstToken: req.gstToken };
    const idempotencyKey = getIdempotencyKey(req);

    // Reuse the pre-offset ledger snapshot when alreadyPrepared=true (synced from prepareGstr3bFiling)
    // so post-offset portal debits cannot cause a false payloadHash mismatch; otherwise always fetch live.
    let readyFiling = null;
    if (alreadyPrepared) {
      readyFiling = await Filing.findOne({ workspaceId, type: 'GSTR3B', period }).lean();

      if (
        !readyFiling ||
        readyFiling.status !== 'ReadyToEVC' ||
        !readyFiling.payloadHash
      ) {
        throw ApiError.validationError(
          'Prepare-filing state not found. Please run prepare-filing again before filing.'
        );
      }
    }

    const cashLedger = alreadyPrepared
      ? (readyFiling?.offsetDetails?.cashLedger ||
        req.body?.cashLedger ||
        req.body?.creditLedger ||
        await resolveLiveGstr3bCashLedger(
          provider,
          gstin,
          period,
          { ...ctx, forceLedgerSync: true },
          req.body,
          'GSTR-3B filing with EVC'
        ))
      : await resolveLiveGstr3bCashLedger(
        provider,
        gstin,
        period,
        { ...ctx, forceLedgerSync: true },
        req.body,
        'GSTR-3B filing with EVC'
      );
    ctx.cashLedger = cashLedger;

    const prepared = await Gstr3bService.preparePayload(workspaceId, gstin, period, {
      gstToken: req.gstToken,
      username,
      provider,
      cashLedger,
      body: req.body
    });

    if (prepared.isNil) {
      throw ApiError.validationError(
        'Nil GSTR-3B must be filed using the Nil Return endpoint, not regular GSTR-3B filing.'
      );
    }

    const currentHash = hashGstr3BPrepared(prepared, {
      period,
      liabilityBreakup: req.body?.liabilityBreakup || req.body?.breakup || prepared?.liabilityBreakup || prepared?.breakup,
      openingBalance: req.body?.openingBalance || null,
      recomputeInterest: req.body?.recomputeInterest || false
    });

    if (alreadyPrepared) {
      if (readyFiling.payloadHash !== currentHash) {
        throw ApiError.validationError(
          'GSTR-3B payload/offset data changed after prepare-filing. Please prepare filing again.'
        );
      }
    } else {
      const saveRefId = await runGstr3bPrepareSteps(provider, prepared, ctx, req);

      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR3B', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR3B',
            period,
            status: 'ReadyToEVC',
            referenceId: saveRefId,
            payloadHash: currentHash,
            idempotencyKey,
            summary: mapGstr3BFilingSummary(prepared.summary),
            offsetDetails: buildFilingOffsetDetails(ctx, prepared, saveRefId, cashLedger)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        {
          upsert: true,
          new: true,
          runValidators: true,
          setDefaultsOnInsert: true
        }
      );
    }

    // Step: post-offset FINAL summary (final=Y), RAW string needed for the signature.
    // Always fresh — stale liability ids fail on the portal.
    let finalSummary = await provider.getGstr3bRetSum(gstin, period, {
      username,
      token: req.gstToken,
      gstToken: req.gstToken,
      final: 'Y',
      raw: true
    });

    if (!finalSummary?.raw || !finalSummary?.data) {
      throw ApiError.providerError(
        'GSTR-3B final summary (final=Y) could not be fetched. Filing aborted.',
        502
      );
    }

    // Safety net: Verify that liability offset actually succeeded on GST portal before calling fileGstr3b.
    // Under TaxPro SDK workflow rule: "if Offset Liability", returns with ₹0 tax liability do not require RETOFFSET.
    const finalTxPmt = finalSummary?.data?.tx_pmt || finalSummary?.tx_pmt || null;
    const finalRetStatus = String(finalSummary?.data?.ret_status || finalSummary?.ret_status || '').toUpperCase();

    const totalOutwardTax = Number(prepared.summary?.outwardTax ?? prepared.summary?.totalTax ?? 0);
    const totalRcmTax = Number(prepared.summary?.rcmLiability ?? prepared.summary?.rcmTax ?? 0);
    const totalInterest = Number(prepared.summary?.totalInterest || 0);
    const totalLateFee = Number(prepared.summary?.totalLateFee || 0);
    const netCashPayable = Number(prepared.summary?.netCashPayable || 0);
    const portalNetTaxPay = extractPortalNetTaxPay(finalSummary);
    const totalLiab = totalOutwardTax + totalRcmTax + totalInterest + totalLateFee;
    const eligibleItc = Number(prepared.summary?.eligibleItc || 0);
    const requiresOffset = requiresGstr3bOffset(prepared, portalNetTaxPay, finalSummary);

    const isActuallyOffset =
      !requiresOffset ||
      hasActualPortalOffset(finalTxPmt) ||
      finalRetStatus === 'OFFSET' ||
      finalRetStatus === 'FILED';

    let effectiveOffsetPayload = prepared.offsetPayload;

    if (!isActuallyOffset) {
      if (prepared.offsetPayload) {
        logger.info('Portal summary indicates liability is not yet offset; executing RETOFFSET before RETFILE...', {
          gstin,
          period
        });
        const liveSafetyLedger = await resolveLiveGstr3bCashLedger(
          provider,
          gstin,
          period,
          { ...ctx, forceLedgerSync: true },
          req.body,
          'GSTR-3B safety-net offset'
        );
        const offsetCtx = {
          workspaceId,
          gstin,
          period,
          username,
          gstToken: req.gstToken,
          cashLedger: liveSafetyLedger
        };
        const offsetPrepared = applyPortalNetTaxPayToPrepared(prepared, portalNetTaxPay, {
          availableItc: prepared.availableItcPool || null,
          blockedItc: prepared.blockedItc || null
        });
        effectiveOffsetPayload = offsetPrepared.offsetPayload || prepared.offsetPayload;

        Gstr3bService.validatePreOffsetSufficiency({
          offsetPayload: effectiveOffsetPayload,
          cashLedger: liveSafetyLedger || cashLedger,
          availableItc: prepared.availableItcPool || null,
          blockedItc: prepared.blockedItc || null
        });

        await dispatchOffsetWithRetry(provider, offsetCtx, offsetPrepared, req);
        FinaggService.invalidateCashLedgerCache(gstin, period);

        // Pause to allow GST portal 3BGC to settle and post credit to ledger
        await pauseMs(4000);

        const refreshedSummary = await provider.getGstr3bRetSum(gstin, period, {
          username,
          token: req.gstToken,
          gstToken: req.gstToken,
          final: 'Y',
          raw: true
        });

        if (refreshedSummary?.raw && refreshedSummary?.data) {
          finalSummary = refreshedSummary;
        }
      } else {
        const itcAvail = Number(prepared.summary?.eligibleItc || 0);
        throw ApiError.validationError(
          `GST Portal Requirement (Table 6.1): This return has ₹0 tax liability and ₹${itcAvail.toLocaleString('en-IN', { minimumFractionDigits: 2 })} eligible ITC. Return status on GST portal is currently "${finalRetStatus || 'SAVED'}". Please execute prepare-filing to establish statutory zero-offset before proceeding with EVC filing.`
        );
      }
    }

    // TaxPro Step 12: PUT – RETBKP (if liability breakup provided, strictly post-offset and pre-file)
    const rawBreakup = req.body?.liabilityBreakup || req.body?.breakup || prepared?.liabilityBreakup || prepared?.breakup;
    if (rawBreakup) {
      if (typeof provider.saveGstr3bPastLiabilityBreakup !== 'function') {
        throw ApiError.providerError(
          'The active GST provider cannot save the supplied GSTR-3B past liability breakup. Filing was stopped.',
          502
        );
      }

      try {
        logger.info('TaxPro Step 12: RETBKP saving past liability breakup post-offset before RETFILE', { gstin, period });
        await provider.saveGstr3bPastLiabilityBreakup(gstin, period, rawBreakup, {
          username,
          token: req.gstToken,
          gstToken: req.gstToken
        });
        // TaxPro Step 13: Refresh post-breakup final summary with final=Y for EVC signing
        const postBkpSummary = await provider.getGstr3bRetSum(gstin, period, {
          username,
          token: req.gstToken,
          gstToken: req.gstToken,
          final: 'Y',
          raw: true
        });
        if (postBkpSummary?.raw && postBkpSummary?.data) {
          finalSummary = postBkpSummary;
        }
      } catch (bkpErr) {
        logger.error('TaxPro Step 12 RETBKP failed; GSTR-3B RETFILE was not attempted', {
          gstin,
          period,
          error: safeErrorMessage(bkpErr)
        });
        throw bkpErr;
      }
    }

    // Step 14: File with EVC (RETFILE)
    let arn;

    try {
      const fileRes = await provider.fileGstr3b(period, {
        ...ctx,
        token: req.gstToken,
        gstToken: req.gstToken,
        otp: cleanOtp,
        pan: cleanPan,
        mode: 'EVC',
        finalSummaryRaw: finalSummary.raw,
        finalSummaryData: finalSummary.data,
        offsetPayload: effectiveOffsetPayload
      });

      arn = fileRes?.arn;
    } catch (fileErr) {
      if (fileErr?.pendingVerification) {
        arn = await FinaggService.findFiledArn(gstin, period, 'GSTR3B');

        if (!arn) {
          await writeAudit({
            workspaceId,
            gstin,
            action: 'GSTR3B_FILE_EVC',
            status: 'FAILED',
            metadata: {
              period,
              provider: providerName,
              errorCd: errCdOf(fileErr),
              outcome: 'UNCONFIRMED',
              idempotencyKey,
              error: safeErrorMessage(fileErr)
            }
          });

          void ReturnService.invalidateSummaryCache(gstin, period);

          return sendJson(res, 202, {
            success: false,
            pending: true,
            period,
            gstin,
            message:
              'The GST portal did not confirm the filing yet. Please check the filing status in a few minutes before trying again.'
          });
        }

        logger.warn('GSTR-3B RETFILE unconfirmed but portal shows the return as filed');
      } else {
        throw fileErr;
      }
    }

    if (!arn) {
      throw ApiError.providerError('GSTR-3B filing was not confirmed by the GST provider.', 502);
    }

    // Step: Save Filing Record & Audit Log (non-fatal DB update)
    const filingDate = new Date();
    const dateStr = formatDate(filingDate);

    let filingSaved = true;

    try {
      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR3B', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR3B',
            period,
            arn,
            status: 'Filed',
            mode: 'EVC',
            isNil: false,
            filingDate,
            dateStr,
            declarationAccepted: true,
            payloadHash: currentHash,
            idempotencyKey,
            summary: mapGstr3BFilingSummary(prepared.summary)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        {
          upsert: true,
          new: true,
          runValidators: true,
          setDefaultsOnInsert: true
        }
      );
    } catch (dbErr) {
      filingSaved = false;

      logger.error('GSTR-3B filed successfully on GST portal but local Filing record update failed', {
        arn,
        period,
        gstin,
        message: safeErrorMessage(dbErr)
      });
    }

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_FILE_EVC',
      status: 'SUCCESS',
      metadata: {
        arn,
        period,
        provider: providerName,
        pan: maskPan(cleanPan),
        localRecordSaved: filingSaved,
        idempotencyKey
      }
    });

    void ReturnService.invalidateSummaryCache(gstin, period);

    sendJson(res, 200, {
      success: true,
      arn,
      period,
      gstin,
      status: 'Filed',
      mode: 'EVC',
      filingDate: dateStr,
      summary: prepared.summary,
      localRecordSaved: filingSaved,
      message: filingSaved
        ? `GSTR-3B for ${period} successfully filed with EVC verification! Official ARN: ${arn}`
        : `GSTR-3B for ${period} was filed on GST portal (ARN: ${arn}), but local record sync failed. Please contact support before retrying.`
    });
  } catch (error) {
    await writeAudit({
      ...ctxForAudit,
      action: 'GSTR3B_FILE_EVC',
      status: 'FAILED',
      metadata: {
        period: ctxForAudit.period,
        errorCd: errCdOf(error),
        code: error?.code,
        error: safeErrorMessage(error)
      }
    });

    logger.error('Live GSTR-3B filing pipeline error', {
      error_cd: errCdOf(error),
      code: error?.code,
      message: safeErrorMessage(error)
    });

    forwardError(res, next, error);
  } finally {
    release();
  }
};

/**
 * POST /api/returns/gstr3b/rpa-offset
 * Automated Headless RPA for Table 6.1 Post Credit to Ledger
 */
exports.executeGstr3bRpaOffset = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query.period || req.body?.period, 'period');

    await assertNotAlreadyFiled(workspaceId, 'GSTR3B', period);

    const Gstr3bOffsetBot = require('../services/rpa/gstr3bOffsetBot');
    if (!Gstr3bOffsetBot.isAvailable()) {
      throw ApiError.providerError('Playwright RPA automation engine is not installed on server.', 503);
    }

    let rpaOutcome;
    try {
      rpaOutcome = await runWorkspaceRpaOffset({
        req,
        workspaceId,
        gstin,
        period,
        fallbackUsername: getUsername(req),
        explicitHeadless: typeof req.body?.headless === 'boolean' ? req.body.headless : undefined,
        maxDurationMs: 100000
      });
    } catch (rpaErr) {
      const code = rpaErr?.code || 'RPA_FAILED';
      const err = ApiError.validationError(
        code === 'CAPTCHA_REQUIRED' || code === 'PORTAL_CREDENTIALS_MISSING'
          ? 'GST Portal session expired or requires interactive CAPTCHA login. Please sign in via the Portal Login modal and retry Table 6.1 offset.'
          : (rpaErr?.message || 'GSTR-3B Table 6.1 portal automation failed.')
      );
      err.errorCd = code;
      err.details = {
        zeroLiabilityItc: true,
        portalAuthRequired: code === 'CAPTCHA_REQUIRED' || code === 'PORTAL_CREDENTIALS_MISSING',
        reason: code
      };
      throw err;
    }

    if (!rpaOutcome?.attempted) {
      const err = ApiError.validationError(
        'No active GST portal cookies or saved GST Portal credentials found for this workspace. Connect GST Portal via CAPTCHA login first.'
      );
      err.errorCd = 'PORTAL_CREDENTIALS_MISSING';
      err.details = {
        zeroLiabilityItc: true,
        portalAuthRequired: true,
        reason: 'PORTAL_CREDENTIALS_MISSING'
      };
      throw err;
    }

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR3B_RPA_OFFSET',
      status: rpaOutcome.success ? 'SUCCESS' : 'FAILED',
      metadata: { period }
    });

    if (!rpaOutcome.success) {
      throw ApiError.providerError(
        'GSTR-3B Table 6.1 RPA offset did not confirm completion on GST portal.',
        502
      );
    }

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      message: 'GSTR-3B Table 6.1 credit successfully posted to ledger via RPA bot.',
      data: rpaOutcome.result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

/* -------------------------------------------------------------------------- */
/* GSTR-2X (TDS & TCS Credit Received)                                        */
/* -------------------------------------------------------------------------- */

exports.getGstr2x = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.query?.period);
    const recType = req.query?.recType || req.query?.rec_type || '';
    const fromTime = req.query?.fromTime || req.query?.from_time || '';
    const forceSync = ['1', 'true', 'yes'].includes(String(req.query?.forceSync || '').toLowerCase());

    const Gstr2xService = require('../services/gstr2x.service');
    const data = await Gstr2xService.getGstr2xData(gstin, period, {
      username: getUsername(req),
      token: req.gstToken,
      gstToken: req.gstToken,
      recType: recType ? String(recType).trim().toUpperCase() : undefined,
      fromTime: fromTime ? String(fromTime).trim() : undefined,
      forceSync
    });

    let filing = null;
    if (workspaceId && require('mongoose').connection?.readyState === 1) {
      const Filing = require('../models/Filing');
      filing = await Filing.findOne({ workspaceId, type: 'GSTR2X', period })
        .select('status arn ackNumber referenceId filedAt updatedAt')
        .lean()
        .catch(() => null);
    }

    sendJson(res, 200, {
      success: true,
      ...data,
      filing: filing || null
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.saveGstr2x = async (req, res, next) => {
  let workspaceId = null;
  let gstin = null;
  let period = null;

  try {
    ({ workspaceId, gstin } = await resolveContext(req));
    period = requirePeriod(req.body?.period || req.body?.fp || req.query?.period);

    if (workspaceId && require('mongoose').connection?.readyState === 1) {
      await assertNotAlreadyFiled(workspaceId, 'GSTR2X', period);
    }

    const Gstr2xService = require('../services/gstr2x.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();
    const username = getUsername(req);

    // Pre-validate locally against official TDS TCS Schema before calling TaxPro
    const savePayload = Gstr2xService.buildSavePayload(gstin, period, req.body);

    const saved = await FinaggService.saveGstr2x(savePayload, {
      gstin,
      period,
      username,
      token: req.gstToken,
      gstToken: req.gstToken
    });

    const saveRefId = getRequiredRefId(saved, 'GSTR-2X save');
    if (providerName === 'taxpro' && typeof provider?.trackStatus === 'function') {
      const ctx = { gstin, period, username, gstToken: req.gstToken };
      await waitForProcessed(provider, saveRefId, ctx, 'GSTR-2X save', { req });
    }

    Gstr2xService.clearCache(gstin, period);

    if (workspaceId && require('mongoose').connection?.readyState === 1) {
      const Filing = require('../models/Filing');
      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR2X', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR2X',
            period,
            status: 'ReadyToEVC',
            referenceId: saveRefId,
            idempotencyKey: getIdempotencyKey(req)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
      ).catch(() => null);
    }

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR2X_SAVE',
      status: 'SUCCESS',
      metadata: {
        period,
        referenceId: saveRefId,
        counts: {
          tds: savePayload.tds?.length || 0,
          tdsa: savePayload.tdsa?.length || 0,
          tcs: savePayload.tcs?.length || 0,
          tcsa: savePayload.tcsa?.length || 0
        }
      }
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      reference_id: saveRefId,
      ref_id: saveRefId,
      message: 'GSTR-2X TDS/TCS accept/reject decisions saved on GST Portal.'
    });
  } catch (error) {
    if (gstin) {
      await writeAudit({
        workspaceId,
        gstin,
        action: 'GSTR2X_SAVE',
        status: 'FAILED',
        metadata: { period, error: safeErrorMessage(error) }
      });
    }
    forwardError(res, next, error);
  }
};

exports.fileGstr2xWithEvc = async (req, res, next) => {
  let release = null;
  let workspaceId = null;
  let gstin = null;
  let period = null;

  try {
    if (!isLiveFilingEnabled()) {
      throw ApiError.providerError(
        'Live GSTR-2X filing is disabled outside production. No return was filed.',
        503
      );
    }

    ({ workspaceId, gstin } = await resolveContext(req));
    period = requirePeriod(req.body?.period || req.body?.fp);

    const pan = String(req.body?.pan || '').trim().toUpperCase();
    const otp = String(req.body?.otp || '').trim();
    if (!PAN_REGEX.test(pan)) {
      throw ApiError.validationError('A valid 10-character PAN is required for EVC filing.');
    }
    if (!isValidEvcOtp(otp)) {
      throw ApiError.validationError('A valid 4 to 8 character EVC OTP is required.');
    }

    const lockKey = `${workspaceId || gstin}:GSTR2X:${period}`;
    release = acquireLock(lockKey);

    if (workspaceId && require('mongoose').connection?.readyState === 1) {
      await assertNotAlreadyFiled(workspaceId, 'GSTR2X', period);
    }

    const Gstr2xService = require('../services/gstr2x.service');
    const FinaggService = require('../services/finagg.service');
    const provider = FinaggService.getProvider();
    const providerName = FinaggService.getProviderNameSafe();
    assertLiveProvider(provider, ['getGstr2xData', 'saveGstr2x', 'fileGstr2x'], 'GSTR-2X');

    const username = getUsername(req);
    const ctx = { gstin, period, username, gstToken: req.gstToken };

    const hasDecisionArrays =
      (Array.isArray(req.body?.tds) && req.body.tds.some((r) => r?.flag === 'A' || r?.flag === 'R')) ||
      (Array.isArray(req.body?.tdsa) && req.body.tdsa.some((r) => r?.flag === 'A' || r?.flag === 'R')) ||
      (Array.isArray(req.body?.tcs) && req.body.tcs.some((r) => r?.flag === 'A' || r?.flag === 'R')) ||
      (Array.isArray(req.body?.tcsa) && req.body.tcsa.some((r) => r?.flag === 'A' || r?.flag === 'R'));

    let summaryData = req.body?.summaryData || null;

    if (hasDecisionArrays && !req.body?.alreadyPrepared) {
      const savePayload = Gstr2xService.buildSavePayload(gstin, period, req.body);
      const saved = await FinaggService.saveGstr2x(savePayload, {
        gstin,
        period,
        username,
        token: req.gstToken,
        gstToken: req.gstToken
      });
      const saveRefId = getRequiredRefId(saved, 'GSTR-2X save');
      if (providerName === 'taxpro' && typeof provider.trackStatus === 'function') {
        await waitForProcessed(provider, saveRefId, ctx, 'GSTR-2X save', { req });
      }
      Gstr2xService.clearCache(gstin, period);
      summaryData = null; // Force single fresh TDSTCS read below to obtain updated portal summary & chksum
    }

    if (!summaryData) {
      const fresh = await Gstr2xService.getGstr2xData(gstin, period, {
        username,
        token: req.gstToken,
        gstToken: req.gstToken,
        forceSync: true
      });
      summaryData = fresh?.summary ? { summary: fresh.summary, gstin, ret_period: period } : fresh;
    }

    const fileResult = await FinaggService.fileGstr2x(gstin, period, {
      username,
      token: req.gstToken,
      gstToken: req.gstToken,
      pan,
      otp,
      summaryData
    });

    const arn = String(fileResult?.ack_num || fileResult?.arn || '').trim();
    Gstr2xService.clearCache(gstin, period);
    if (typeof FinaggService.invalidateCashLedgerCache === 'function') {
      FinaggService.invalidateCashLedgerCache(gstin, period);
    }

    if (workspaceId && require('mongoose').connection?.readyState === 1) {
      const Filing = require('../models/Filing');
      await Filing.findOneAndUpdate(
        { workspaceId, type: 'GSTR2X', period },
        {
          $set: {
            workspaceId,
            gstin,
            type: 'GSTR2X',
            period,
            status: 'Filed',
            arn,
            ackNumber: arn,
            verificationMode: 'EVC',
            filedAt: new Date(),
            idempotencyKey: getIdempotencyKey(req)
          },
          $setOnInsert: {
            createdAt: new Date()
          }
        },
        { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true }
      ).catch(() => null);
    }

    await writeAudit({
      workspaceId,
      gstin,
      action: 'GSTR2X_FILE',
      status: 'SUCCESS',
      metadata: { period, arn, mode: 'EVC' }
    });

    sendJson(res, 200, {
      success: true,
      gstin,
      period,
      arn,
      ack_num: arn,
      message: `GSTR-2X filed successfully with EVC (ARN: ${arn}). Accepted TCS/TDS credits are posted to your Electronic Cash Ledger.`
    });
  } catch (error) {
    if (gstin) {
      await writeAudit({
        workspaceId,
        gstin,
        action: 'GSTR2X_FILE',
        status: 'FAILED',
        metadata: { period, error: safeErrorMessage(error) }
      });
    }
    forwardError(res, next, error);
  } finally {
    if (release) release();
  }
};

/* -------------------------------------------------------------------------- */
/* GSTR-3B In-App Portal Browser E2E Filing (Password + CAPTCHA + EVC)        */
/* -------------------------------------------------------------------------- */

exports.startGstr3bPortalFiling = async (req, res, next) => {
  try {
    const { workspaceId, gstin } = await resolveContext(req);
    const period = requirePeriod(req.body?.period || req.query?.period, 'period');
    const isNil = Boolean(req.body?.isNil);

    const Gstr3bPortalFilingService = require('../services/rpa/gstr3bPortalFiling.service');
    const result = await Gstr3bPortalFilingService.startFilingSession({
      workspaceId,
      userId: req.userId || req.user?._id || null,
      sessionId: req.session?._id || null,
      gstin,
      period,
      isNil
    });

    sendJson(res, 200, {
      success: true,
      ...result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.requestGstr3bPortalEvc = async (req, res, next) => {
  try {
    const { workspaceId } = await resolveContext(req);
    const Gstr3bPortalFilingService = require('../services/rpa/gstr3bPortalFiling.service');
    const result = await Gstr3bPortalFilingService.requestEvcOtp({
      filingSessionId: req.body?.filingSessionId,
      workspaceId,
      userId: req.userId || req.user?._id || null,
      sessionId: req.session?._id || null,
      signatoryValue: req.body?.signatoryValue || '',
      declarationAccepted: req.body?.declarationAccepted !== false
    });

    sendJson(res, 200, {
      success: true,
      ...result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.verifyGstr3bPortalEvc = async (req, res, next) => {
  try {
    const { workspaceId } = await resolveContext(req);
    const Gstr3bPortalFilingService = require('../services/rpa/gstr3bPortalFiling.service');
    const result = await Gstr3bPortalFilingService.verifyEvcAndFile({
      filingSessionId: req.body?.filingSessionId,
      workspaceId,
      userId: req.userId || req.user?._id || null,
      sessionId: req.session?._id || null,
      otp: req.body?.otp || ''
    });

    sendJson(res, 200, result);
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports.cancelGstr3bPortalFiling = async (req, res, next) => {
  try {
    const { workspaceId } = await resolveContext(req);
    const Gstr3bPortalFilingService = require('../services/rpa/gstr3bPortalFiling.service');
    const result = await Gstr3bPortalFilingService.cancelFilingSession({
      filingSessionId: req.body?.filingSessionId,
      workspaceId,
      userId: req.userId || req.user?._id || null,
      sessionId: req.session?._id || null
    });

    sendJson(res, 200, {
      success: true,
      ...result
    });
  } catch (error) {
    forwardError(res, next, error);
  }
};

exports._test = {
  hasPositiveAmounts,
  hasActualPortalOffset,
  amountsMatch,
  isSameGstr3bCoreData,
  canonicalJsonStringify,
  normalizeBreakupForHash,
  hashGstr3BPrepared,
  safeErrorMessage,
  runWorkspaceRpaOffset,
  dispatchOffsetWithRetry,
  requiresGstr3bOffset,
  runGstr3bPrepareSteps
};
