const crypto = require('node:crypto');
const axios = require('axios');
const ApiError = require('../../utils/apiError');
const logger = require('../../utils/logger');
const { TaxProGspSession } = require('./taxproGspSession');
const { isValidGstin, isValidPeriod } = require('../../utils/gstin');
const { resolveGstnCatalogError } = require('./gstnErrorCatalog');

// Official TaxPro / GSTN error codes for an expired or invalid taxpayer auth token
const SESSION_ERROR_CODES = [
  'AUTH4038', 'AUTH4033', 'AUTH4042', 'GSP052', 'GSP052A',
  'TEC4002', 'GSP102', 'OTP0008', 'OTP0011', 'RET11407',
  'AUTH158', 'RET13001', 'PMT9015'
];

// Statutory safety: do not fabricate isnil Y unless explicitly enabled.
const TAXPRO_ALLOW_NIL_SUMMARY_FALLBACK =
  String(process.env.TAXPRO_ALLOW_NIL_SUMMARY_FALLBACK || 'false').toLowerCase() === 'true';

/**
 * GSTN success responses do NOT always carry status_cd.
 * Per the GSTN schemas the success bodies are:
 *   Save (GSTR-1 / 3B)  -> { reference_id }
 *   Submit GSTR-1       -> { reference_id }
 *   Proceed to File     -> { reference_id } or { isSync: 'Y' }
 *   File                -> { ack_num }
 *   Offset 3B           -> { message: 'Payment of tax successfully done' }
 *   RETSTATUS           -> { status_cd: 'P' | 'PE' | 'ER' | 'IP' } or TaxPro wrapper status_cd '1'
 * Each operation therefore declares what a successful body looks like.
 */
const SAVE_REF_ALIASES = ['reference_id', 'ref_id'];

/* -------------------------------------------------------------------------- */
/* Generic helpers                                                            */
/* -------------------------------------------------------------------------- */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Defensive GSTN Save payload cleaner.
 *
 * Official GSTR-1 Save request schema has additionalProperties: false and does
 * not allow chksum / null / undefined values in the save payload.
 *
 * This does NOT replace schema validation. It only removes clearly illegal
 * legacy artifacts before sending to TaxPro/GSTN.
 */
function cleanSaveValue(value) {
  if (value === undefined || value === null) return undefined;

  if (typeof value === 'string') {
    return value.trim();
  }

  if (Array.isArray(value)) {
    const out = [];

    for (const item of value) {
      const cleaned = cleanSaveValue(item);
      if (cleaned !== undefined) out.push(cleaned);
    }

    return out;
  }

  if (isPlainObject(value)) {
    const out = {};

    for (const [key, val] of Object.entries(value)) {
      // chksum is a summary/response concept, not allowed in Save request schema.
      if (key === 'chksum') continue;

      const cleaned = cleanSaveValue(val);
      if (cleaned !== undefined) out[key] = cleaned;
    }

    return out;
  }

  return value;
}

function safeParseJson(value) {
  if (isPlainObject(value) || Array.isArray(value)) return value;

  if (typeof value !== 'string') return null;

  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function getReferenceId(data, aliases = SAVE_REF_ALIASES) {
  for (const key of aliases) {
    const direct = data?.[key];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();

    const nested = data?.data?.[key];
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }

  return null;
}

const NEGATIVE_OFFSET_RESPONSE_RE = /\b(unsuccessful|fail\w*|invalid|insufficient|error\w*|reject\w*|denied|unable)\b|not\s+(successful|done)/i;

function isValidOffsetSuccessResponse(d) {
  if (!d || typeof d !== 'object') return false;

  const statusCd = d.status_cd ?? d.data?.status_cd;
  if (String(statusCd) === '0') return false;
  if (d.error || d.data?.error || d.error_cd || d.data?.error_cd || d.err_cd || d.data?.err_cd) {
    return false;
  }

  const rawMsg = d.message || d.Message || d.data?.message || d.data?.Message || '';
  const msg = typeof rawMsg === 'string' ? rawMsg.trim() : '';
  const lower = msg.toLowerCase();

  if (lower && NEGATIVE_OFFSET_RESPONSE_RE.test(lower)) {
    return false;
  }

  return Boolean(
    /^payment\s+of\s+tax\s+successfully\s+done$/i.test(msg) ||
    /\balready(?:\s+been)?\s+offset\b/i.test(lower) ||
    /\bsuccess(?:ful(?:ly)?)?\b/i.test(lower) ||
    String(statusCd) === '1'
  );
}

function requireReferenceId(data, label, aliases = SAVE_REF_ALIASES) {
  const refId = getReferenceId(data, aliases);

  if (!refId) {
    throw ApiError.providerError(
      `${label}: GSTN response did not include required reference_id. Operation was not confirmed.`,
      502
    );
  }

  return refId;
}

const OK_SHAPE = {
  saveGstr1: (d) => Boolean(getReferenceId(d)),
  saveGstr3b: (d) => Boolean(getReferenceId(d)),
  submitGstr1: (d) => Boolean(getReferenceId(d)),
  proceedToFile: (d) => Boolean(getReferenceId(d) || d?.isSync === 'Y' || d?.data?.isSync === 'Y'),
  fileGstr1: (d) => typeof (d?.ack_num || d?.data?.ack_num) === 'string' && (d?.ack_num || d?.data?.ack_num).trim(),
  fileGstr3b: (d) => typeof (d?.ack_num || d?.data?.ack_num) === 'string' && (d?.ack_num || d?.data?.ack_num).trim(),
  offsetGstr3b: (d) => isValidOffsetSuccessResponse(d),
  trackStatus: (d) => {
    const s = String(d?.data?.status_cd || d?.status_cd || '').toUpperCase();
    return ['P', 'PE', 'ER', 'IP', '1'].includes(s);
  },
  getCashItcBalance: (d) => Boolean(d?.cash_bal || d?.data?.cash_bal || d?.itc_bal || d?.data?.itc_bal),
  generateChallan: (d) => Boolean(d?.cpin || d?.data?.cpin || d?.status === 'CREATED' || d?.data?.status === 'CREATED'),
  getGstr3bAutoLiab: (d) => Boolean(
    d?.r3bautopop ||
    d?.data?.r3bautopop ||
    d?.liabitc ||
    d?.data?.liabitc ||
    d?.sec_sum ||
    d?.data?.sec_sum ||
    d?.itc_elg ||
    d?.data?.itc_elg ||
    d?.status_cd === '1'
  ),
  getGstr3bRetInt: (d) => Boolean(d?.ret_period || d?.data?.ret_period || d?.status_cd === '1'),
  validateGstr3bAutoCalculated: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    d?.val_res ||
    d?.isValid ||
    d?.error_message !== undefined
  ),
  recomputeGstr3bInterest: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    d?.ret_period ||
    d?.reference_id ||
    d?.ref_id ||
    d?.data?.reference_id ||
    d?.data?.ref_id
  ),
  getGstr3bItcReversalBalance: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    d?.clsbal ||
    d?.itc_bal
  ),
  getGstr3bOpeningBalance: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    Array.isArray(d?.tr) ||
    d?.opnbal ||
    d?.open_bal
  ),
  saveGstr3bOpeningBalance: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.acknum ||
    d?.ack_num ||
    d?.data?.acknum ||
    d?.data?.ack_num ||
    d?.reference_id ||
    d?.data?.reference_id
  ),
  getGstr3bLatestRcmBalance: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    d?.clsbal ||
    d?.rcm ||
    d?.rcm_bal
  ),
  getGstr3bRcmOpeningBalance: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.data ||
    Array.isArray(d?.tr) ||
    d?.opnbal ||
    d?.open_bal ||
    d?.rcm ||
    d?.rcm_bal
  ),
  saveGstr3bPastLiabilityBreakup: (d) => Boolean(
    d?.status_cd === '1' ||
    d?.reference_id ||
    d?.data?.reference_id ||
    d?.message ||
    d?.data?.message ||
    d?.data?.status_cd === '1'
  )
};

/**
 * One place to read the provider error code.
 * Works for axios errors AND ApiError objects thrown by checkTaxProResponse.
 */
function getErrCd(e) {
  if (!e) return undefined;
  if (typeof e.errorCd === 'string' && e.errorCd) return e.errorCd;

  let d = e.response?.data;

  if (typeof d === 'string') {
    try {
      d = JSON.parse(d);
    } catch {
      return undefined;
    }
  }

  if (d && typeof d === 'object') {
    return d.error?.error_cd || d.error_cd || undefined;
  }

  return undefined;
}

/**
 * Mask anything that looks like PAN / GSTIN / numeric secrets before logging.
 */
function maskSensitive(text) {
  if (typeof text !== 'string') return undefined;

  return text
    .replace(/[0-9]{2}[A-Za-z]{5}[0-9]{4}[A-Za-z][1-9A-Za-z][Zz1-9A-Ja-j][0-9A-Za-z]/gi, '[GSTIN]')
    .replace(/[A-Z]{5}[0-9]{4}[A-Z]/gi, '[PAN]')
    .replace(/\b\d{4,}\b/g, '[NUM]')
    .replace(/TESTPASS|TESTASP|TESTTOKEN/gi, '[REDACTED]')
    .replace(/(password|token|secret|authtoken|auth-token)\s*[:=]?\s*\S+/gi, '$1 [REDACTED]')
    .replace(/(?:aspid|password|authtoken)=[^&\s]+/gi, '$1=[REDACTED]')
    .slice(0, 200);
}

function safeErrorMessage(error) {
  if (!error) return 'unknown';

  const msg = typeof error.message === 'string' ? error.message : '';

  return maskSensitive(msg.replace(/https?:\/\/\S+/gi, '[URL_REDACTED]')) || 'unknown';
}

/**
 * Deterministic retry check: only retry on route/config errors.
 * Never retry on timeouts or 5xx to avoid duplicate mutating requests.
 */
function isSafeConfigRetryError(error) {
  const status = error?.response?.status;
  const code = error?.code;
  const errCd = getErrCd(error);

  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || !error?.response) return false;
  if (typeof status === 'number' && status >= 500) return false;

  return status === 404 || status === 405 || ['GEN5001', 'AUTH143'].includes(errCd);
}

function getValidErrorCd(errorCd) {
  if (typeof errorCd === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(errorCd)) {
    return errorCd;
  }

  return 'invalid';
}

function formatSafeHeaderDiagnostics(headers) {
  const summary = {};

  for (const [key, val] of Object.entries(headers || {})) {
    summary[key] = val !== undefined && val !== null && String(val).length > 0
      ? '[PRESENT]'
      : '[EMPTY]';
  }

  return summary;
}

function mapTaxProErrorCode(errorCd, operation = '', errorMessage = '') {
  let err = null;
  const isNoticeOperation = operation === 'getNoticeList' || operation === 'getNoticeDetails';

  if (SESSION_ERROR_CODES.includes(errorCd)) {
    err = ApiError.sessionExpired('Please verify OTP again.');
  } else if (errorCd === 'NOTC_002') {
    const rawMsg = typeof errorMessage === 'string' ? errorMessage : '';
    const indicatesEmptyList = /\b(no\s+notice|not\s+found|no\s+record)/i.test(rawMsg) &&
      !/\b(username|auth\s*token|token|session|invalid\s+user)\b/i.test(rawMsg);
    if (indicatesEmptyList) {
      err = ApiError.dataNotAvailable('No orders or notices found on the GST portal for this taxpayer/date (NOTC_002).');
    } else {
      err = ApiError.sessionExpired(
        'GST Portal rejected the saved Username or AuthToken (NOTC_002). Please verify OTP on GST Return Hub.'
      );
    }
  } else if (errorCd === 'NOTC_001') {
    err = ApiError.sessionExpired(
      'GST Portal Notice (NOTC_001): Unauthorized User. Please verify OTP on GST Return Hub.'
    );
  } else if (errorCd === 'NOTC_009') {
    err = ApiError.providerDown(
      'GST Portal Notice (NOTC_009): Government portal system failure. Please try again later.'
    );
  } else if (errorCd === 'NOTC_010') {
    err = ApiError.dataNotAvailable(
      'No orders or notices found on the GST portal for this taxpayer/date (NOTC_010).'
    );
  } else if (
    errorCd === 'NOTC_003' ||
    errorCd === 'NOTC_004' ||
    errorCd === 'NOTC_005' ||
    errorCd === 'NOTC_006' ||
    errorCd === 'NOTC_007' ||
    errorCd === 'NOTC_008' ||
    errorCd === 'NOTC_011' ||
    errorCd === 'NOTC_012'
  ) {
    const noticeValidationMessages = {
      NOTC_003: 'GST Portal Notice (NOTC_003): Date format entered is invalid. Please use DD/MM/YYYY.',
      NOTC_004: 'GST Portal Notice (NOTC_004): This taxpayer category is not allowed for the Notice API.',
      NOTC_005: 'GST Portal Notice (NOTC_005): Date entered must be within the past 60 days from the current date.',
      NOTC_006: 'GST Portal Notice (NOTC_006): Null or empty value passed for the request parameter.',
      NOTC_007: 'GST Portal Notice (NOTC_007): Invalid request parameters passed. Please verify the date filter (DD/MM/YYYY) or notice reference ID.',
      NOTC_008: 'GST Portal Notice (NOTC_008): All mandatory request parameters were not passed.',
      NOTC_011: 'GST Portal Notice (NOTC_011): Invalid Notice Reference ID (refId). Please check the reference ID and try again.',
      NOTC_012: 'GST Portal Notice (NOTC_012): You are not authorized to access this notice.'
    };
    err = ApiError.validationError(noticeValidationMessages[errorCd]);
  } else if (errorCd === 'GTR2B-002') {
    err = ApiError.dataNotAvailable(
      'GSTR-2B is not generated for this period yet (GTR2B-002). Click "Generate 2B On Demand" to request generation on the GST portal.'
    );
  } else if (
    errorCd === 'RET2B1023' ||
    errorCd === 'RET2B1007' ||
    errorCd === 'RET13509' ||
    errorCd === 'RT-R3BQ1004' ||
    errorCd === 'RT-3BGV1001' ||
    errorCd === 'RET11408' ||
    errorCd === 'RET11416'
  ) {
    err = ApiError.dataNotAvailable('Data for this period is not available yet. Try another month.');
  } else if (errorCd === 'OTP0001' || errorCd === 'OTP0005') {
    err = ApiError.invalidGstin('Taxpayer GSTIN not found or invalid on GST portal.');
  } else if (errorCd === 'OTP0007' || errorCd === 'TEC4001') {
    err = ApiError.providerDown('GST Portal Error: GST OTP server is temporarily unavailable. Please retry in a few moments.');
  } else if (errorCd === 'GSP053') {
    err = ApiError.otpInvalid('OTP request has expired or was not found. Please request a new OTP.');
  } else if (errorCd === 'AUTH4037') {
    err = ApiError.validationError('Portal user is not registered with this GSTIN. Please check your portal username and GSTIN.');
  } else if (errorCd === 'AUTH002') {
    err = ApiError.validationError('GST Portal Error (AUTH002): API access is disabled for this GSTIN or GSP is not authorized. Please login to gst.gov.in > My Profile > Manage API Access and enable API access.');
  } else if (errorCd === 'AUTH003') {
    err = ApiError.validationError('GST Portal Error (AUTH003): API access is restricted for this taxpayer status. Please verify GSTIN status on the GST portal.');
  } else if (errorCd === 'OTP0006') {
    err = ApiError.validationError('GST Portal Error (OTP0006): PAN entered does not match the Authorized Signatory registered on the GST portal. For Companies/LLPs, please enter the personal PAN of the designated Director/Partner (4th letter must be "P").');
  } else if (errorCd === 'OTP0010') {
    err = ApiError.validationError('GST Portal Error (OTP0010): Not Authorized Signatory. The PAN entered is not registered as an Authorized Signatory for this GSTIN on the portal. For Companies / LLPs, please enter the personal PAN of the designated Director / Partner (4th letter must be "P").');
  } else if (errorCd === 'RET01203' || errorCd === 'RET2B1013' || errorCd === 'RT-3BGV1003') {
    err = ApiError.validationError('GST Portal Error: The username does not match or is not authorized for this GSTIN on the portal. Please ensure API Access is enabled under My Profile > Manage API Access on gst.gov.in.');
  } else if (['OTP0002', 'OTP0003', 'OTP0004', 'OTP0009', 'GEN5001', 'GEN5007', 'AUTH4035'].includes(errorCd)) {
    err = ApiError.validationError(`GST Portal Error (${errorCd}): Invalid or missing request parameters. Please check entered details.`);
  } else if (errorCd === 'GSTNBadRequest') {
    err = ApiError.validationError(
      isNoticeOperation
        ? 'GST Portal Notice (GSTNBadRequest): The GST portal rejected the Notice API request. Please verify that your GST Portal OTP session is active, API Access is enabled on gst.gov.in (My Profile > Manage API Access), and any optional date filter uses DD-MM-YYYY or DD/MM/YYYY format.'
        : 'GST Portal Notice (GSTNBadRequest): The government portal rejected the request. Please verify that your GST Return Hub session is active with a valid OTP, the return period is open, and authorized signatory PAN is designated for this GSTIN.'
    );
  } else if (['GSP014', 'GSP018', 'GSP020', 'GSP020A', 'GSP021', 'GSP022', 'GSP023', 'GSP024', 'GSP024A', 'GSP061', 'AUTH001', 'AUT4031', 'AUT4032', 'AUT4033', 'AUT4034', 'RET11402'].includes(errorCd)) {
    err = ApiError.providerAuth('Could not complete the request. Please try again.');
  } else if (errorCd === 'GSP025') {
    err = ApiError.rateLimited('Too many requests. Please wait and try again.');
  } else if (['GSP027', 'GSP030', 'GSP031', 'GSP032', 'GSP099', 'GSP500'].includes(errorCd)) {
    err = ApiError.providerDown('GST service is unavailable. Please try again later.');
  } else if (errorCd === 'AUTH143') {
    err = ApiError.validationError('GST Portal Error (AUTH143): Invalid request parameters. Please verify the return period (MMYYYY) and ensure it is an active open tax period on the GST portal.');
  } else if (errorCd === 'AUTH4041') {
    err = ApiError.providerError('Could not complete the request. Please try again.', 502);
  } else if (errorCd === 'RET13507') {
    err = ApiError.validationError('GST Portal Error (RET13507): EVC signature mismatch. Please retry filing with a fresh EVC OTP.');
  } else if (errorCd === 'RT-3BAS1029') {
    err = ApiError.validationError('GST Portal Error (RT-3BAS1029): Cannot file Nil return as saved values or tax liabilities already exist in GSTR-3B (from filed GSTR-1), or signature mismatch. Please file regular GSTR-3B with tax payment/offset.');
  } else if (errorCd === 'RT-3BAS1009') {
    err = ApiError.validationError(
      'GST Portal Notice (RT-3BAS1009): No saved or auto-populated GSTR-3B data exists for this period, or the portal already has a Nil filing. ' +
      'If this return is not already filed as Nil, prepare the regular GSTR-3B from your records and save it on the portal before fetching its summary.'
    );
  } else if (errorCd === 'RT-3BAS1079' || errorCd === 'RT-3BAS1109') {
    err = ApiError.validationError('GST Portal Notice (' + errorCd + '): Tax liability has not been offset yet. Please click "Verify & File GSTR-3B" in the software to complete liability offset and file your return.');
  } else if (errorCd && String(errorCd).toUpperCase().startsWith('RTN-3BRCLM')) {
    err = ApiError.validationError(`GST Portal Notice (${errorCd}): Reclaimed ITC in Table 4(D)(1) exceeds the permissible limit in your Electronic Credit Reversal and Re-claimed Statement, or the Reclaim opening balance is not initialized. Please verify your Reclaim Ledger on gst.gov.in under Services > Ledgers or adjust Table 4(D)(1).`);
  } else if (errorCd === 'RT_FIL_10') {
    err = ApiError.validationError('GST Portal Error (RT_FIL_10): Return must be submitted / proceed-to-file before RETFILE.');
  } else if (errorCd === 'RET09001') {
    err = ApiError.providerError('GST portal summary is still being generated. Please try again in a few moments.', 502);
  } else if (errorCd === 'EXEC2003' || errorCd === 'GSTN-EXEC2003') {
    err = ApiError.providerDown('GST Portal Notice (GSTN-EXEC2003): The government portal encountered a temporary execution glitch or timeout. Please wait 1-2 minutes, reconnect your GST portal session, and retry.');
  } else {
    const catalogMatch = resolveGstnCatalogError(errorCd);

    if (catalogMatch) {
      err = catalogMatch;
    } else if (String(errorCd || '').toUpperCase().startsWith('RT-3BGC')) {
      err = ApiError.providerError(`GSTN did not confirm GSTR-3B offset (${errorCd}). The software will recheck the return status and can retry after a short wait. If the error persists, contact your GSP/GSTN support with the error code.`, 502, errorCd);
    } else if (String(errorCd || '').toUpperCase().startsWith('RT-3BAS')) {
      err = ApiError.providerError(`GST Portal Notice (${errorCd}): GST Portal background calculation or validation did not complete. Please verify GSTR-1/previous return status, wait 30-60 seconds, and retry.`, 502);
    } else if (errorCd) {
      err = ApiError.providerError('Could not complete the request. Please try again.', 502);
    }
  }

  if (err && errorCd) {
    err.errorCd = errorCd;
  }

  return err;
}

/**
 * Handle and map errors from TaxPro upstream calls.
 *
 * SECURITY RULE:
 * - Never log URL, params, request config, request headers or whole axios error object.
 * - Map errors using only error.response?.status, error.code and server-side error_cd.
 * - Never forward raw provider message to the client.
 */
function inferTaxProModule(operation = '') {
  const op = String(operation).toLowerCase();
  if (op.includes('3b') || op.includes('autoliab') || op.includes('retint') || op.includes('offset') || op.includes('bkp') || op.includes('rcm')) {
    return 'GSTR-3B';
  }
  if (op.includes('gstr1')) return 'GSTR-1';
  if (op.includes('gstr2b') || op.includes('2b')) return 'GSTR-2B';
  if (op.includes('otp') || op.includes('auth') || op.includes('token') || op.includes('evc')) return 'Authentication';
  if (op.includes('ledger') || op.includes('bal') || op.includes('cash') || op.includes('itc') || op.includes('challan')) {
    return 'Ledgers & Payments';
  }
  return 'GST Returns';
}

function isMutatingTaxProOperation(operation = '') {
  const op = String(operation).toLowerCase();
  return (
    op.includes('save') ||
    op.includes('offset') ||
    op.includes('file') ||
    op.includes('challan') ||
    op.includes('breakup') ||
    op.includes('submit') ||
    op.includes('reset')
  );
}

/**
 * Centralized error mapper for all TaxPro HTTP failures.
 *
 * SECURITY RULE:
 * - Never log URL, params, request config, request headers or whole axios error object.
 * - Map errors using only error.response?.status, error.code and server-side error_cd.
 * - Never forward raw provider message to the client.
 */
function handleTaxProError(error, operation) {
  const inferredModule = inferTaxProModule(operation);

  if (error instanceof ApiError) {
    return error.withContext({
      module: inferredModule,
      operation,
      provider: 'TaxPro'
    });
  }

  const status = error.response?.status;
  const code = error.code;

  let providerErrorCd = null;
  let providerMessage;
  let responseData = error.response?.data;

  if (typeof responseData === 'string') {
    try {
      responseData = JSON.parse(responseData);
    } catch {
      // responseData remains a string if unparseable
    }
  }

  if (responseData && typeof responseData === 'object') {
    providerErrorCd = responseData.error?.error_cd || responseData.error_cd;
    providerMessage =
      responseData.error?.message ||
      responseData.message ||
      responseData.Message ||
      responseData.data?.message ||
      responseData.data?.Message;
  }

  const isTimeout =
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'ERR_TIMED_OUT';

  let mappedError;

  if (providerErrorCd) {
    mappedError = mapTaxProErrorCode(providerErrorCd, operation, providerMessage);
  } else if (status === 412) {
    mappedError = ApiError.sessionExpired('Your GST Portal session has expired. Please verify OTP on GST Return Hub.');
    providerErrorCd = 'GSP102';
  } else if (status === 429) {
    mappedError = ApiError.rateLimited('Too many requests. Please wait and try again.');
  } else if (isTimeout && isMutatingTaxProOperation(operation)) {
    mappedError = ApiError.gatewayTimeout(
      "We couldn't confirm the status. Please check the return status before retrying.",
      {
        module: inferredModule,
        operation,
        provider: 'TaxPro',
        pendingVerification: true
      }
    );
  } else if (status >= 500) {
    mappedError = ApiError.providerDown('GST service is unavailable. Please try again later.');
  } else if (
    isTimeout ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ERR_NETWORK' ||
    !error.response
  ) {
    mappedError = ApiError.providerDown('GST service is unavailable. Please try again later.');
  } else if (status === 401 || status === 403) {
    mappedError = ApiError.providerAuth('Could not complete the request. Please try again.');
  } else {
    mappedError = ApiError.providerError('Could not complete the request. Please try again.', 502);
  }

  if (providerErrorCd && mappedError && !mappedError.errorCd) {
    mappedError.errorCd = providerErrorCd;
  }

  const errorCdForLog = providerErrorCd ? getValidErrorCd(providerErrorCd) : undefined;
  const sanitizedMsg = maskSensitive(providerMessage);

  mappedError.withContext({
    module: inferredModule,
    operation,
    provider: 'TaxPro',
    providerCode: errorCdForLog,
    sanitizedProviderMessage: sanitizedMsg
  });
  mappedError._providerLogged = true;

  logger.error(`TaxPro request failed during [${operation}]`, {
    module: inferredModule,
    operation,
    provider: 'TaxPro',
    statusCode: mappedError.statusCode,
    upstreamStatus: status,
    code: mappedError.code,
    net_code: typeof code === 'string' ? code : undefined,
    providerCode: errorCdForLog,
    error_cd: errorCdForLog,
    sanitizedProviderMessage: sanitizedMsg,
    ...(mappedError.pendingVerification ? { pendingVerification: true } : {})
  });

  return mappedError;
}

/**
 * Compute TaxPro EVC HMAC-SHA256 signature supporting standard GSTN & TaxPro encoding modes.
 */
function computeTaxProEvcSignature(
  step1RawResponse,
  pan,
  otp,
  mode = process.env.TAXPRO_EVC_ENCODING || 'double'
) {
  const cleanPan = String(pan || '').trim().toUpperCase();
  const cleanOtp = String(otp || '').trim();
  const rawString = String(step1RawResponse || '');

  const b64_1 = Buffer.from(rawString, 'utf8').toString('base64');
  const b64_2 = Buffer.from(b64_1, 'utf8').toString('base64');

  const keyRaw = `${cleanPan}|${cleanOtp}`;
  const keyB64 = Buffer.from(keyRaw, 'utf8').toString('base64');

  let key;
  let data;

  switch (mode) {
    case 'std':
    case 'single':
      key = keyRaw;
      data = b64_1;
      break;
    case 'raw':
      key = keyRaw;
      data = rawString;
      break;
    case 'double':
      key = keyB64;
      data = b64_2;
      break;
    case 'single_b64key':
      key = keyB64;
      data = b64_1;
      break;
    case 'raw_b64key':
      key = keyB64;
      data = rawString;
      break;
    default:
      logger.warn(`Unknown EVC signature mode '${mode}'. Falling back to standard GSTN 'std' mode.`);
      key = keyRaw;
      data = b64_1;
  }

  const hmac = crypto.createHmac('sha256', key);
  hmac.update(data, 'utf8');

  return hmac.digest('base64');
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/* -------------------------------------------------------------------------- */
/* GSTR-1 Summary validation                                                  */
/* -------------------------------------------------------------------------- */

const SEC_NM_ENUM = new Set([
  'AT', 'ATA', 'CDNUR', 'B2BA_4A', 'CDNURA', 'B2BA_4B', 'EXP', 'B2BA_6C', 'EXPA',
  'B2BA_SEZWOP', 'B2BA_SEZWP', 'B2B_4A', 'B2B_4B', 'B2B_6C', 'B2B_SEZWOP', 'B2B_SEZWP',
  'B2B_DE', 'B2BA_DE',
  'B2CL', 'B2CLA', 'B2CS', 'B2CSA',
  'HSN', 'HSN_B2B', 'HSN_B2C', 'HSN_B2BA', 'HSN_B2CA',
  'NIL', 'TTL_LIAB', 'TXPD', 'TXPDA',
  'DOC_ISSUE', 'CDNR', 'CDNRA', 'B2B', 'B2BA',
  'SUPECOM', 'SUPECOMA', 'SUPECOM_52', 'SUPECOM_95', 'SUPECOMA_52', 'SUPECOMA_95',
  'ECOM', 'ECOMA',
  'ECOM_REG', 'ECOM_DE', 'ECOM_SEZWOP', 'ECOM_SEZWP', 'ECOM_UNREG',
  'ECOMA_REG', 'ECOMA_DE', 'ECOMA_SEZWOP', 'ECOMA_SEZWP', 'ECOMA_UNREG'
]);

const SEC_NM_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;

function isMultipleOf01(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return false;

  const s = String(val);
  if (s.includes('e') || s.includes('E')) {
    const scaled = Math.round(val * 100);
    return Math.abs(val * 100 - scaled) < 1e-5;
  }

  if (!s.includes('.')) return true;

  const parts = s.split('.');
  const decimals = parts[1] || '';

  if (decimals.length <= 2) return true;

  const scaled = Math.round(val * 100);
  return Math.abs(val * 100 - scaled) < 1e-5;
}

function assertSummaryNumber(val, field, loc, { allowNegative = false } = {}) {
  if (val === undefined || val === null) return;

  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw ApiError.providerError(`Summary ${loc}: '${field}' must be finite number.`, 502);
  }

  if (!allowNegative && val < 0) {
    throw ApiError.providerError(`Summary ${loc}: '${field}' must be >= 0.`, 502);
  }

  if (!isMultipleOf01(val)) {
    throw ApiError.providerError(`Summary ${loc}: '${field}' must be multiple of 0.01.`, 502);
  }
}

function validateGstr1SummarySection(section, loc) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    throw ApiError.providerError(`Summary ${loc}: section must be object.`, 502);
  }

  if (section.sec_nm && !SEC_NM_ENUM.has(section.sec_nm)) {
    if (typeof section.sec_nm === 'string' && SEC_NM_PATTERN.test(section.sec_nm)) {
      logger.warn(`Summary ${loc}: unrecognized GSTN sec_nm '${section.sec_nm}', allowing.`);
    } else {
      throw ApiError.providerError(`Summary ${loc}: invalid sec_nm '${section.sec_nm}'.`, 502);
    }
  }

  if (section.chksum !== undefined && typeof section.chksum !== 'string') {
    throw ApiError.providerError(`Summary ${loc}: chksum must be string.`, 502);
  }

  if (section.ttl_rec !== undefined) {
    if (!Number.isInteger(section.ttl_rec) || section.ttl_rec < 0) {
      throw ApiError.providerError(`Summary ${loc}: ttl_rec must be integer >= 0.`, 502);
    }
  }

  for (const key of [
    'ttl_val', 'ttl_igst', 'ttl_sgst', 'ttl_cgst', 'ttl_cess', 'ttl_tax',
    'ttl_expt_amt', 'ttl_ngsup_amt', 'ttl_nilsup_amt', 'ttl_doc_issued',
    'ttl_doc_cancelled', 'net_doc_issued', 'act_tax', 'act_igst', 'act_sgst',
    'act_cgst', 'act_val', 'act_cess'
  ]) {
    if (section[key] !== undefined && section[key] !== null) {
      const num = Number(section[key]);
      if (Number.isFinite(num)) {
        section[key] = Math.round(num * 100) / 100;
      }
    }
    assertSummaryNumber(section[key], key, loc, { allowNegative: true });
  }
}

function validateGstr1SummaryResponse(data, gstin, period, isNil = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw ApiError.providerError('Invalid GSTR-1 summary response.', 502);
  }

  if (String(data.gstin || '').toUpperCase() !== String(gstin).toUpperCase()) {
    throw ApiError.providerError('Summary GSTIN mismatch.', 502);
  }

  if (String(data.ret_period || '').trim() !== String(period).trim()) {
    throw ApiError.providerError('Summary return period mismatch.', 502);
  }

  const isNilPortal = String(data.isnil || '').toUpperCase() === 'Y';

  if (isNil) {
    if (!isNilPortal) {
      throw ApiError.providerError(
        'GST portal did not explicitly confirm Nil return (isnil: "Y"). Nil filing aborted.',
        502
      );
    }

    return {
      gstin: String(data.gstin).toUpperCase(),
      ret_period: String(data.ret_period).trim(),
      isnil: 'Y'
    };
  }

  if (isNilPortal) {
    throw ApiError.providerError('Cannot file regular return: GST portal records confirm a Nil return.', 502);
  }

  if (typeof data.chksum !== 'string' || !data.chksum.trim()) {
    throw ApiError.providerError('Summary chksum is required for regular return.', 502);
  }

  if (!Array.isArray(data.sec_sum)) {
    throw ApiError.providerError('Summary sec_sum is required for regular return.', 502);
  }

  if (data.smryTyp !== undefined && data.smryTyp !== 'L') {
    throw ApiError.providerError('Summary smryTyp must be "L" when present.', 502);
  }

  if (data.newSumFlag !== undefined && typeof data.newSumFlag !== 'boolean') {
    throw ApiError.providerError('Summary newSumFlag must be boolean when present.', 502);
  }

  data.sec_sum.forEach((section, idx) => {
    validateGstr1SummarySection(section, `sec_sum #${idx + 1}`);
  });

  const body = {
    gstin: String(data.gstin).toUpperCase(),
    ret_period: String(data.ret_period).trim(),
    chksum: data.chksum,
    sec_sum: data.sec_sum
  };

  if (data.smryTyp !== undefined) body.smryTyp = data.smryTyp;
  if (data.newSumFlag !== undefined) body.newSumFlag = data.newSumFlag;

  return body;
}

function buildGstr1RetFileBody(rawSummary, gstin, period, isNil) {
  let summary;

  try {
    summary = typeof rawSummary === 'string' ? JSON.parse(rawSummary) : rawSummary;
  } catch {
    throw ApiError.providerError(
      'TaxPro GSTR-1 RETSUM did not return valid JSON required by the RETFILE schema.',
      502
    );
  }

  const data = summary?.data && typeof summary.data === 'object' ? summary.data : summary;
  const validated = validateGstr1SummaryResponse(data, gstin, period, isNil);

  return JSON.stringify(validated);
}

/* -------------------------------------------------------------------------- */
/* GSTR-3B RETFILE helpers                                                    */
/* -------------------------------------------------------------------------- */

const GSTR3B_FILE_FIELDS = [
  'gstin', 'ret_period', 'sup_details', 'inter_sup', 'eco_dtls',
  'itc_elg', 'inward_sup', 'tx_pmt', 'intr_ltfee', 'liab_breakup', 'chksum'
];

function hasPositivePaymentRows(value) {
  if (!value || typeof value !== 'object') return false;
  const rows = Array.isArray(value) ? value : [value];
  return rows.some(row =>
    isPlainObject(row) &&
    Object.entries(row).some(([k, v]) => k !== 'liab_ldg_id' && k !== 'trans_typ' && Number(v) > 0)
  );
}

const hasPositivePditc = hasPositivePaymentRows;

function buildGstr3bRetFileBody(summaryData, gstin, period, isNil, offsetPayload = null) {
  const cleanGstin = String(gstin || '').trim().toUpperCase();
  const cleanPeriod = String(period || '').trim();

  if (isNil) {
    return { gstin: cleanGstin, ret_period: cleanPeriod, isnil: 'Y' };
  }

  const src = summaryData?.data && typeof summaryData.data === 'object'
    ? summaryData.data
    : summaryData;

  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw ApiError.providerError(
      'GSTR-3B final summary is missing. Cannot build the RETFILE request.',
      502
    );
  }

  if (src.gstin && String(src.gstin).toUpperCase() !== String(gstin).toUpperCase()) {
    throw ApiError.providerError(
      'GSTR-3B final summary does not match the requested GSTIN.',
      502
    );
  }

  const body = {};

  for (const key of GSTR3B_FILE_FIELDS) {
    if (src[key] !== undefined) body[key] = src[key];
  }

  body.gstin = gstin;
  body.ret_period = period;

  // Ensure tx_pmt contains valid pditc and pdcash rows while preserving live final=Y RETSUM rows with portal liab_ldg_id
  if (!body.tx_pmt || typeof body.tx_pmt !== 'object') {
    body.tx_pmt = {};
  }

  const hasPortalPditc = Array.isArray(body.tx_pmt.pditc)
    ? body.tx_pmt.pditc.length > 0
    : Boolean(body.tx_pmt.pditc && typeof body.tx_pmt.pditc === 'object' && Object.keys(body.tx_pmt.pditc).length > 0);
  const hasPositiveItc = hasPositivePaymentRows(body.tx_pmt.pditc);

  const hasPortalPdcash = Array.isArray(body.tx_pmt.pdcash) && body.tx_pmt.pdcash.length > 0;
  const hasPositiveCash = hasPositivePaymentRows(body.tx_pmt.pdcash);

  // Preserve portal final=Y RETSUM tx_pmt structure verbatim when portal already recorded payment (e.g. cash-only offset without pditc);
  // only backfill synthetic zero pditc when neither pditc nor pdcash is present from portal or offsetPayload.
  if (offsetPayload?.pditc && (!hasPortalPditc || (!hasPositiveItc && hasPositivePaymentRows(offsetPayload.pditc)))) {
    body.tx_pmt.pditc = offsetPayload.pditc;
  } else if (!hasPortalPditc && !hasPortalPdcash) {
    body.tx_pmt.pditc = {
      liab_ldg_id: 0,
      trans_typ: 30002,
      i_pdi: 0,
      i_pdc: 0,
      i_pds: 0,
      c_pdi: 0,
      c_pdc: 0,
      s_pdi: 0,
      s_pds: 0,
      cs_pdcs: 0
    };
  }

  if (
    Array.isArray(offsetPayload?.pdcash) &&
    offsetPayload.pdcash.length > 0 &&
    (!hasPortalPdcash || (!hasPositiveCash && hasPositivePaymentRows(offsetPayload.pdcash)))
  ) {
    body.tx_pmt.pdcash = offsetPayload.pdcash;
  } else if (!hasPortalPdcash) {
    body.tx_pmt.pdcash = [
      {
        liab_ldg_id: 0,
        trans_typ: 30002,
        ipd: 0,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      },
      {
        liab_ldg_id: 0,
        trans_typ: 30003,
        ipd: 0,
        cpd: 0,
        spd: 0,
        cspd: 0,
        i_intrpd: 0,
        c_intrpd: 0,
        s_intrpd: 0,
        cs_intrpd: 0,
        c_lfeepd: 0,
        s_lfeepd: 0
      }
    ];
  }

  if (!body.sup_details || !body.itc_elg) {
    throw ApiError.providerError(
      'GSTR-3B final summary is incomplete (sup_details / itc_elg missing). Filing aborted.',
      502
    );
  }

  return body;
}

/* -------------------------------------------------------------------------- */
/* TaxPro response checker                                                    */
/* -------------------------------------------------------------------------- */

function checkTaxProResponse(data, operation) {
  if (!data || typeof data !== 'object') {
    logger.error(`TaxPro returned non-object response during [${operation}]`, {
      code: 'PROVIDER_ERROR'
    });

    throw ApiError.providerError('Could not complete the request. Please try again.', 502);
  }

  const statusCdRaw = data.status_cd;

  // Accept documented success body even without status_cd, but never if status_cd is explicit 0.
  const shape = OK_SHAPE[operation];

  if (
    shape &&
    shape(data) &&
    String(statusCdRaw ?? '') !== '0' &&
    !data.error?.error_cd
  ) {
    return data;
  }

  const statusCd = statusCdRaw === undefined || statusCdRaw === null
    ? undefined
    : String(statusCdRaw);

  if (statusCd === '0') {
    const errorCd = data.error?.error_cd;
    const mappedError = mapTaxProErrorCode(errorCd, operation, data.error?.message) ||
      ApiError.providerError('Could not complete the request. Please try again.', 502);
    if (errorCd && mappedError && !mappedError.errorCd) {
      mappedError.errorCd = errorCd;
    }

    const logNoticeListEmpty = operation === 'getNoticeList' && errorCd === 'NOTC_010';
    const logStatus = logNoticeListEmpty ? logger.info : logger.error;
    logStatus(`TaxPro returned ${logNoticeListEmpty ? 'empty notice list' : 'error status_cd:0'} during [${operation}]`, {
      status: 200,
      code: mappedError.code,
      error_cd: getValidErrorCd(errorCd),
      provider_msg: maskSensitive(data.error?.message)
    });

    throw mappedError;
  }

  if (statusCd !== '1') {
    const isReadOperation = operation && (
      operation.startsWith('get') ||
      operation.startsWith('gsp:') ||
      operation === 'searchGstin'
    );

    if (
      isReadOperation &&
      (
        (data.gstin && data.lgnm) ||
        Array.isArray(data.EFiledlist) ||
        Array.isArray(data.b2b) ||
        Array.isArray(data.sec_sum) ||
        Array.isArray(data.b2cs) ||
        Array.isArray(data.cdnr) ||
        Array.isArray(data.exp) ||
        Array.isArray(data.hsn) ||
        data.sup_details ||
        data.itc_elg ||
        data.inter_sup ||
        data.inward_sup ||
        data.docdata ||
        data.data ||
        data.itcsumm ||
        Array.isArray(data.itc_categories) ||
        Array.isArray(data.sections) ||
        data.isnil === 'Y' ||
        (!data.error)
      )
    ) {
      return data;
    }

    const rawUnexpectedMsg =
      data.error?.message ||
      data.message ||
      data.Message ||
      data.data?.message ||
      data.data?.Message;
    const sanitizedUnexpectedMsg = rawUnexpectedMsg ? maskSensitive(String(rawUnexpectedMsg)) : undefined;

    logger.error(`TaxPro returned unexpected status_cd during [${operation}] (type: ${typeof data.status_cd})`, {
      code: 'PROVIDER_ERROR',
      status_cd_type: typeof data.status_cd,
      keys: Object.keys(data).slice(0, 12),
      ...(sanitizedUnexpectedMsg ? { provider_msg: sanitizedUnexpectedMsg } : {})
    });

    throw ApiError.providerError('Could not complete the request. Please try again.', 502).withContext({
      ...(sanitizedUnexpectedMsg ? { sanitizedProviderMessage: sanitizedUnexpectedMsg } : {})
    });
  }

  return data;
}

const PERIOD_PLACEMENT = 'both';

/* -------------------------------------------------------------------------- */
/* GSTR-3B Statutory Validation Helpers                                       */
/* -------------------------------------------------------------------------- */

const TXAMT_MAX = 9999999999999.99;

function validateOpeningTxAmt(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw ApiError.validationError(`Opening balance opnbal.${field} must be a valid number.`);
  }
  if (value < 0) {
    throw ApiError.validationError(`Opening balance opnbal.${field} cannot be negative.`);
  }
  if (value > TXAMT_MAX) {
    throw ApiError.validationError(`Opening balance opnbal.${field} exceeds maximum allowed value.`);
  }
  if (!isMultipleOf01(value)) {
    throw ApiError.validationError(`Opening balance opnbal.${field} must have at most 2 decimal places.`);
  }
}

function validateGstr3bAutoCalculatedResponse(data, expectedGstin, expectedPeriod) {
  const inner = data?.data && typeof data.data === 'object' ? data.data : data;

  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
    throw ApiError.providerError('GSTR-3B validation response is missing or invalid.', 502);
  }

  const gstin = String(inner.gstin || '').trim().toUpperCase();
  if (gstin && expectedGstin && gstin !== String(expectedGstin).trim().toUpperCase()) {
    throw ApiError.providerError(
      `GSTR-3B validation response GSTIN (${gstin}) does not match requested GSTIN (${expectedGstin}).`,
      502
    );
  }

  const period = String(inner.ret_period || '').trim();
  if (period && expectedPeriod && period !== String(expectedPeriod).trim()) {
    throw ApiError.providerError(
      `GSTR-3B validation response period (${period}) does not match requested period (${expectedPeriod}).`,
      502
    );
  }

  const isValid = inner.isValid;
  if (isValid !== undefined && isValid !== null && isValid !== 'Y' && isValid !== 'N') {
    throw ApiError.providerError(
      `GSTR-3B validation response contains invalid isValid flag: ${isValid}. Expected 'Y' or 'N'.`,
      502
    );
  }

  return inner;
}

/**
 * Normalize GSTR-3B VALID request body to match gstr3b.validate.request.schema.json.
 * In particular, preparePayload constructs tx_pmt as an array for RETSAVE, whereas
 * GSTN VALID expects tx_pmt to be an optional object ({ pdcash: [...] }) and crashes
 * with GSTN-EXEC2003 if an array is supplied.
 */
function buildGstr3bValidateBody(payload, gstin, period) {
  const src = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload
    : {};
  const body = { ...src };

  if (!body.gstin && gstin) {
    body.gstin = gstin;
  }
  if (!body.ret_period && period) {
    body.ret_period = period;
  }

  if (body.tx_pmt !== undefined) {
    if (isPlainObject(body.tx_pmt) && Array.isArray(body.tx_pmt.pdcash)) {
      body.tx_pmt = { pdcash: body.tx_pmt.pdcash };
    } else {
      delete body.tx_pmt;
    }
  }

  return body;
}

/* -------------------------------------------------------------------------- */
/* Provider                                                                   */
/* -------------------------------------------------------------------------- */

class TaxProProvider {
  /**
   * @param {Object} options
   * @param {string} [options.baseURL]
   * @param {string} [options.aspid]
   * @param {string} [options.password]
   * @param {'legacy'|'current'} [options.apiProfile]
   * @param {'header'|'query'|'both'} [options.periodPlacement]
   * @param {string} [options.gstr1ActionRequired]
   * @param {Object} [options.httpClient] Injectable HTTP client for offline testing
   */
  constructor(options = {}) {
    this.baseURL = options.baseURL || process.env.TAXPRO_BASE_URL || 'https://gstsandbox.charteredinfo.com';

    let providerUrl;

    try {
      providerUrl = new URL(this.baseURL);
    } catch {
      throw new Error('TAXPRO_BASE_URL must be a valid HTTPS URL');
    }

    if (providerUrl.protocol !== 'https:') {
      throw new Error('TAXPRO_BASE_URL must use HTTPS');
    }

    if (
      providerUrl.username ||
      providerUrl.password ||
      providerUrl.port ||
      providerUrl.pathname !== '/' ||
      providerUrl.search ||
      providerUrl.hash
    ) {
      throw new Error('TAXPRO_BASE_URL must be an HTTPS origin without credentials, port, path, query, or fragment');
    }

    if (!['gstsandbox.charteredinfo.com', 'gstapi.charteredinfo.com'].includes(providerUrl.hostname.toLowerCase())) {
      throw new Error('TAXPRO_BASE_URL must use the official TaxPro sandbox or production host');
    }

    this.aspid = options.aspid !== undefined ? options.aspid : (process.env.TAXPRO_ASPID || '');
    this.password = options.password !== undefined ? options.password : (process.env.TAXPRO_PASSWORD || '');

    const hasExplicitApiProfile = options.apiProfile !== undefined;
    const rawProfile = (options.apiProfile || process.env.TAXPRO_API_PROFILE || 'legacy').trim().toLowerCase();
    this.apiProfile = rawProfile === 'lagency' ? 'legacy' : rawProfile;

    if (!['legacy', 'current'].includes(this.apiProfile)) {
      throw new Error('TAXPRO_API_PROFILE must be legacy or current');
    }

    const rawGstr3bProfile = options.gstr3bApiProfile !== undefined
      ? options.gstr3bApiProfile
      : (hasExplicitApiProfile
        ? this.apiProfile
        : (process.env.TAXPRO_GSTR3B_API_PROFILE || this.apiProfile));
    this.gstr3bApiProfile = String(rawGstr3bProfile).trim().toLowerCase();

    if (!['legacy', 'current'].includes(this.gstr3bApiProfile)) {
      throw new Error('TAXPRO_GSTR3B_API_PROFILE must be legacy or current');
    }

    const hasExplicitGstr3bProfile = options.gstr3bApiProfile !== undefined;
    const rawGstr3bVer = (
      options.gstr3bApiVersion !== undefined
        ? options.gstr3bApiVersion
        : (hasExplicitGstr3bProfile || !hasExplicitApiProfile
          ? (process.env.TAXPRO_GSTR3B_API_VERSION || '')
          : '')
    ).trim();

    if (rawGstr3bVer && !['0.3', '7.0', '7.1'].includes(rawGstr3bVer)) {
      throw new Error('TAXPRO_GSTR3B_API_VERSION must be 0.3, 7.0, or 7.1');
    }

    // Legacy TaxPro catalogue serves GSTR-3B on v0.3; current profile uses v7.0 unless explicitly overridden.
    // Prevent a stale TAXPRO_GSTR3B_API_VERSION=0.3 in .env from downgrading an explicit/current GSTR-3B profile.
    this.gstr3bApiVersion =
      options.gstr3bApiVersion === undefined &&
      this.gstr3bApiProfile === 'current' &&
      rawGstr3bVer === '0.3'
        ? ''
        : rawGstr3bVer;

    this.periodPlacement = (
      options.periodPlacement ||
      process.env.TAXPRO_PERIOD_PLACEMENT ||
      PERIOD_PLACEMENT
    ).trim().toLowerCase();

    if (!['header', 'query', 'both'].includes(this.periodPlacement)) {
      throw new Error('TAXPRO_PERIOD_PLACEMENT must be header, query, or both');
    }

    this.gstr1ActionRequired = (
      options.gstr1ActionRequired !== undefined
        ? options.gstr1ActionRequired
        : (process.env.TAXPRO_GSTR1_ACTION_REQUIRED || '')
    ).trim().toUpperCase();

    // RETFILE can be slow on the GST side; give it its own, longer timeout.
    this.fileTimeoutMs = Number(options.fileTimeoutMs || process.env.TAXPRO_FILE_TIMEOUT_MS) || 60000;

    // What the EVC signature is computed over for GSTR-1:
    // 'raw' = RETSUM raw string, 'body' = RETFILE request body.
    // Empty = profile-based default: current -> body, legacy -> raw.
    const signOver = (
      options.evcSignOver !== undefined
        ? options.evcSignOver
        : (process.env.TAXPRO_EVC_SIGN_OVER || '')
    ).trim().toLowerCase();

    if (!['', 'raw', 'body', 'reconstructed'].includes(signOver)) {
      throw new Error('TAXPRO_EVC_SIGN_OVER must be raw, body, or reconstructed');
    }

    this.evcSignOver = signOver;

    // Injectable HTTP client for network-free testing
    this.httpClient = options.httpClient || axios.create({
      baseURL: this.baseURL,
      timeout: 20000,
      maxRedirects: 0
    });

    this.aspCallerGstin = options.aspCallerGstin || process.env.TAXPRO_ASP_GSTIN || '';
    this.ipUsr = options.ipUsr !== undefined ? options.ipUsr : (process.env.TAXPRO_GSP_IP_USR || '');

    const sessionKey = options.gspSecret || process.env.TAXPRO_GSP_SECRET || this.password;

    this.gspSession = options.gspSession || new TaxProGspSession({
      aspid: this.aspid,
      password: sessionKey,
      privateKeyPath: options.privateKeyPath,
      privateKeyPassphrase: options.privateKeyPassphrase,
      ipUsr: this.ipUsr,
      httpClient: this.httpClient
    });

    this.activeTokens = new Map();
  }

  /* ---------------------------------------------------------------------- */
  /* Token cache                                                            */
  /* ---------------------------------------------------------------------- */

  _setActiveToken(gstin, username, token) {
    const key = `${String(gstin).toUpperCase()}:${String(username).trim()}`;
    const ttlMinutes = Number(process.env.TAXPRO_TOKEN_TTL_MINUTES) || 330;

    this.activeTokens.set(key, {
      token,
      expiresAt: Date.now() + (ttlMinutes * 60 * 1000)
    });

    if (this.activeTokens.size > 1000) {
      const now = Date.now();

      for (const [k, v] of this.activeTokens.entries()) {
        if (v.expiresAt < now) this.activeTokens.delete(k);
      }
    }
  }

  _getActiveToken(gstin, username) {
    const key = `${String(gstin).toUpperCase()}:${String(username).trim()}`;
    const entry = this.activeTokens.get(key);

    if (entry && entry.expiresAt > Date.now()) {
      return entry.token;
    }

    if (entry) this.activeTokens.delete(key);

    return null;
  }

  getAspid() {
    return this.aspid !== undefined ? this.aspid : (process.env.TAXPRO_ASPID || '');
  }

  getPassword() {
    return this.password !== undefined ? this.password : (process.env.TAXPRO_PASSWORD || '');
  }

  getIpUsr() {
    return this.ipUsr !== undefined && this.ipUsr !== ''
      ? this.ipUsr
      : (process.env.TAXPRO_GSP_IP_USR || '');
  }

  getActiveToken(gstin, username) {
    return this._getActiveToken(gstin, username);
  }

  _identity(options = {}, extra = {}) {
    const gstin = String(options.gstin || extra.gstin || '').trim().toUpperCase();

    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('A valid taxpayer GSTIN is required.');
    }

    const username = typeof options.username === 'string'
      ? options.username.trim()
      : (typeof extra.username === 'string' ? extra.username.trim() : '');

    if (!username && extra.requireUsername !== false) {
      throw ApiError.validationError('GST portal username is required.');
    }

    const token = options.token ||
      options.gstToken ||
      (username ? this._getActiveToken(gstin, username) : null);

    return { gstin, username, token };
  }

  _requireAsp() {
    const aspid = this.getAspid();
    const password = this.getPassword();

    if (!aspid || !password) {
      throw ApiError.providerError(
        'TaxPro ASP credentials (TAXPRO_ASPID, TAXPRO_PASSWORD) are not configured.',
        500
      );
    }

    return { aspid, password };
  }

  getGstr3bRouteConfig() {
    const apiVersion = this.gstr3bApiVersion || (this.gstr3bApiProfile === 'current' ? '7.0' : '0.3');
    return {
      apiVersion,
      path: `/taxpayerapi/dec/v${apiVersion}/returns/gstr3b`
    };
  }

  getCurrentGstr3bHeaders(gstin, username, token, extra = {}) {
    const ipUsr = this.getIpUsr();
    const { apiVersion } = this.getGstr3bRouteConfig();
    const { aspid, password } = this._requireAsp();

    if (!ipUsr) {
      logger.error('TaxPro GSTR-3B request failed: TAXPRO_GSP_IP_USR is required for current profile');
      throw ApiError.providerError('TAXPRO_GSP_IP_USR is required for TaxPro return requests.', 500);
    }

    return {
      username,
      'auth-token': token || '',
      aspid,
      password,
      'state-cd': gstin.slice(0, 2),
      'ip-usr': ipUsr,
      txn: crypto.randomUUID().replace(/-/g, ''),
      api_version: apiVersion,
      userrole: 'GSTR3B',
      rtn_typ: 'GSTR3B',
      'Content-Type': 'application/json',
      ...extra
    };
  }

  /**
   * Build legacy TaxPro GSTR-3B request headers (v0.3 default) with a unique 32-char transaction ID.
   */
  getLegacyGstr3bHeaders(gstin, period, token, extra = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const { apiVersion } = this.getGstr3bRouteConfig();
    return {
      'state-cd': cleanGstin.slice(0, 2),
      gstin: cleanGstin,
      ret_period: period,
      api_version: apiVersion,
      userrole: 'GSTR3B',
      rtn_typ: 'GSTR3B',
      password: this.getPassword(),
      aspid: this.getAspid(),
      'auth-token': token || '',
      txn: crypto.randomUUID().replace(/-/g, '').toLowerCase(),
      ...extra
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Public GSTIN search                                                    */
  /* ---------------------------------------------------------------------- */

  async searchGstin(gstin) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!isValidGstin(this.aspCallerGstin)) {
      throw ApiError.providerError('TaxPro taxpayer search is not configured.', 502);
    }

    const response = await this.requestGspPublicApi('/commonapi/v1.1/search', {
      action: 'TP',
      gstin: this.aspCallerGstin,
      searchgstin: gstin
    }, 'gsp:searchTaxpayer');

    if (
      typeof response.gstin !== 'string' ||
      response.gstin.toUpperCase() !== gstin.toUpperCase() ||
      typeof response.lgnm !== 'string' ||
      !response.lgnm.trim()
    ) {
      throw ApiError.providerError('TaxPro taxpayer-search response shape is not recognized.', 502);
    }

    return {
      gstin: gstin.toUpperCase(),
      legalName: response.lgnm,
      tradeName: typeof response.tradeNam === 'string' ? response.tradeNam : (response.tradeName || null),
      status: typeof response.sts === 'string' ? response.sts : null,
      businessType: typeof response.ctb === 'string' ? response.ctb : null,
      registeredDate: typeof response.rgdt === 'string' ? response.rgdt : null,
      natureOfBusiness: typeof response.nba === 'string' || Array.isArray(response.nba) ? response.nba : null,
      verified: true
    };
  }

  async requestGspPublicApi(path, params, operation) {
    let headers;

    try {
      headers = await this.gspSession.getHeaders();
    } catch (error) {
      if (error instanceof ApiError) throw error;

      const safeReason = error && typeof error.message === 'string'
        ? error.message
        : 'TaxPro GSP signing-key configuration is invalid.';

      logger.error(`TaxPro GSP signing-key error during [${operation}]`, {
        code: 'PROVIDER_ERROR',
        reason: safeReason
      });

      throw ApiError.providerError('TaxPro GSP signing-key configuration is invalid.', 502);
    }

    try {
      const targetGstin = params?.gstin || this.aspCallerGstin;

      const gspHeaders = {
        ...headers,
        ...(targetGstin ? { gstin: targetGstin, GSTIN: targetGstin } : {}),
        ...(this.password ? { password: this.password } : {})
      };

      const response = await this.httpClient.get(path, { params, headers: gspHeaders });

      return checkTaxProResponse(response.data, operation);
    } catch (error) {
      throw handleTaxProError(error, operation);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Auth / OTP / EVC OTP                                                   */
  /* ---------------------------------------------------------------------- */

  async requestOtp(gstin, username) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!username || typeof username !== 'string' || !username.trim()) {
      throw ApiError.validationError('Username is required.');
    }

    const { aspid, password } = this._requireAsp();
    const path = '/taxpayerapi/dec/v1.0/authenticate';

    const params = {
      action: 'OTPREQUEST',
      gstin: gstin.toUpperCase(),
      username: username.trim()
    };

    const headers = { aspid, password };

    try {
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'requestOtp');

      return {
        status_cd: data.status_cd,
        message: 'OTP has been dispatched successfully to the registered mobile/email on GST portal.'
      };
    } catch (error) {
      throw handleTaxProError(error, 'requestOtp');
    }
  }

  async verifyOtp(gstin, username, otp) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!username || typeof username !== 'string' || !username.trim()) {
      throw ApiError.validationError('Username is required.');
    }

    if (!otp || typeof otp !== 'string' || !/^[0-9]{4,8}$/.test(otp.trim())) {
      throw ApiError.validationError('OTP must be 4 to 8 digits.');
    }

    const { aspid, password } = this._requireAsp();
    const path = '/taxpayerapi/dec/v1.0/authenticate';

    const params = {
      action: 'AUTHTOKEN',
      gstin: gstin.toUpperCase(),
      username: username.trim(),
      OTP: otp.trim()
    };

    const headers = { aspid, password };

    try {
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'verifyOtp');

      if (typeof data.auth_token !== 'string' || !data.auth_token.trim()) {
        throw ApiError.providerError('Could not complete the request. Please try again.', 502);
      }

      this._setActiveToken(gstin, username, data.auth_token);

      return {
        token: data.auth_token
      };
    } catch (error) {
      const errorCd = getErrCd(error);
      const cachedToken = this._getActiveToken(gstin, username);

      if (errorCd === 'AUTH403' && cachedToken) {
        try {
          const refreshed = await this.refreshToken(gstin, username, cachedToken);

          if (refreshed?.token) {
            this._setActiveToken(gstin, username, refreshed.token);
            return { token: refreshed.token };
          }
        } catch {
          logger.warn('TaxPro AUTH403: refresh failed, reusing cached token');
          return { token: cachedToken };
        }
      }

      throw handleTaxProError(error, 'verifyOtp');
    }
  }

  async refreshToken(gstin, username, token) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!username || typeof username !== 'string' || !username.trim()) {
      throw ApiError.validationError('Username is required.');
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.validationError('Auth token is required to refresh session.');
    }

    const { aspid, password } = this._requireAsp();
    const cleanToken = token.trim();
    const path = '/taxpayerapi/dec/v1.0/authenticate';

    const params = {
      action: 'REFRESHTOKEN',
      gstin: gstin.toUpperCase(),
      username: username.trim(),
      authtoken: cleanToken
    };

    const headers = {
      aspid,
      password,
      'auth-token': cleanToken,
      AuthToken: cleanToken
    };

    try {
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'refreshToken');

      if (typeof data.auth_token !== 'string' || !data.auth_token.trim()) {
        throw ApiError.providerError('Could not complete the request. Please try again.', 502);
      }

      this._setActiveToken(gstin, username, data.auth_token);

      return {
        token: data.auth_token
      };
    } catch (error) {
      throw handleTaxProError(error, 'refreshToken');
    }
  }

  async requestEvcOtp(gstin, username, pan, formType, token, period) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!username || typeof username !== 'string' || !username.trim()) {
      throw ApiError.validationError('Username is required.');
    }

    if (!pan || typeof pan !== 'string' || !/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(pan.trim().toUpperCase())) {
      throw ApiError.validationError('Invalid PAN format. Must be 10 characters (e.g. ABCDE1234F).');
    }

    if (!formType || typeof formType !== 'string' || !formType.trim()) {
      throw ApiError.validationError('Form type is required for EVC OTP.');
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.validationError('Auth token is required for EVC OTP request.');
    }

    const { aspid, password } = this._requireAsp();

    const cleanToken = token.trim();
    const cleanGstin = gstin.trim().toUpperCase();
    const cleanUser = username.trim();
    const cleanPan = pan.trim().toUpperCase();
    const cleanPeriod = (period || '').trim();
    const ipUsr = this.getIpUsr();

    const isCurrentGstr1 = this.apiProfile === 'current' &&
      cleanPeriod &&
      (formType.trim().toUpperCase() === 'R1' || formType.trim().toUpperCase() === 'GSTR1');

    if (this.apiProfile === 'current' && formType.trim().toUpperCase() === 'R1' && !isValidPeriod(period)) {
      throw ApiError.validationError('Return period (MMYYYY) is required for GSTR-1 EVC OTP.');
    }

    let lastError = null;

    if (isCurrentGstr1) {
      try {
        const params = {
          action: 'EVCOTP',
          aspid,
          pan: cleanPan,
          gstin: cleanGstin,
          username: cleanUser,
          authtoken: cleanToken,
          ret_period: cleanPeriod,
          form_type: formType.trim().toUpperCase()
        };

        const response = await this.httpClient.get('/taxpayerapi/dec/v4.1/returns/gstr1', {
          params,
          headers: { password }
        });

        const data = checkTaxProResponse(response.data, 'requestEvcOtp');

        return {
          status_cd: data.status_cd,
          message: 'EVC OTP has been dispatched successfully to the registered mobile/email on GST portal.',
          token: cleanToken
        };
      } catch (error) {
        const errCd = getErrCd(error);

        if (
          errCd &&
          [
            'OTP0001', 'OTP0005', 'OTP0006', 'OTP0010',
            'AUTH002', 'AUTH003', 'AUTH4037', 'AUTH4038',
            'AUTH4033', 'EVC_REJECTED'
          ].includes(errCd)
        ) {
          throw handleTaxProError(error, 'requestEvcOtp');
        }

        logger.warn('GSTR-1 v4.1 EVCOTP route rejected upstream, falling back to universal authenticate endpoint', {
          error: safeErrorMessage(error),
          error_cd: errCd
        });

        lastError = error;
      }
    }

    const formTypeUpper = formType.trim().toUpperCase();

    const candidateTypes = isCurrentGstr1
      ? ['R1', 'GSTR1', 'GSTR-1']
      : (formTypeUpper === 'R3B' || formTypeUpper === 'GSTR3B' || formTypeUpper === 'GSTR-3B')
        ? ['R3B', 'GSTR3B', 'GSTR-3B']
        : (formTypeUpper === 'R2X' || formTypeUpper === 'GSTR2X' || formTypeUpper === 'GSTR-2X')
          ? ['GSTR2X', 'R2X']
          : [formTypeUpper];

    for (const cand of candidateTypes) {
      try {
        const authParams = {
          action: 'EVCOTP',
          gstin: cleanGstin,
          username: cleanUser,
          pan: cleanPan,
          form_type: cand
        };

        if (cleanPeriod) {
          authParams.ret_period = cleanPeriod;
        }

        const effectiveEvcProfile = ['R3B', 'GSTR3B', 'GSTR-3B'].includes(formTypeUpper)
          ? this.gstr3bApiProfile
          : this.apiProfile;
        if (effectiveEvcProfile !== 'current') {
          authParams.aspid = aspid;
          authParams.authtoken = cleanToken;
        }

        const headers = {
          aspid,
          password,
          'auth-token': cleanToken,
          authtoken: cleanToken,
          ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
          txn: crypto.randomUUID().replace(/-/g, '')
        };

        const response = await this.httpClient.get('/taxpayerapi/dec/v1.0/authenticate', {
          params: authParams,
          headers
        });

        const data = checkTaxProResponse(response.data, 'requestEvcOtp');

        return {
          status_cd: data.status_cd,
          message: 'EVC OTP has been dispatched successfully to the registered mobile/email on GST portal.',
          token: cleanToken
        };
      } catch (authErr) {
        lastError = authErr;

        logger.debug(`EVCOTP authenticate with form_type=${cand} failed`, {
          error_cd: getValidErrorCd(getErrCd(authErr))
        });

        const errCd = getErrCd(authErr);

        if (
          errCd &&
          [
            'OTP0001', 'OTP0005', 'OTP0006', 'OTP0010',
            'AUTH002', 'AUTH003', 'AUTH4037', 'AUTH4038',
            'AUTH4033', 'GSP052', 'GSP053', 'GEN5001'
          ].includes(errCd)
        ) {
          break;
        }

        const status = authErr?.response?.status;
        const isRouteError = status === 404 || status === 405 || errCd === 'GEN5001';

        if (!isRouteError) {
          break;
        }
      }
    }

    const errorCd = getErrCd(lastError);

    if (SESSION_ERROR_CODES.includes(errorCd) && cleanToken && cleanUser) {
      try {
        logger.info('TaxPro session token expired during EVCOTP. Attempting silent auto-refresh...', {
          error_cd: getValidErrorCd(errorCd)
        });

        const refreshRes = await this.refreshToken(cleanGstin, cleanUser, cleanToken);

        if (refreshRes?.token && refreshRes.token !== cleanToken) {
          this._setActiveToken(cleanGstin, cleanUser, refreshRes.token);
          return await this.requestEvcOtp(cleanGstin, cleanUser, cleanPan, formType, refreshRes.token, cleanPeriod);
        }
      } catch {
        // Fall through to error handler
      }
    }

    throw handleTaxProError(lastError, 'requestEvcOtp');
  }

  /* ---------------------------------------------------------------------- */
  /* Return tracking                                                        */
  /* ---------------------------------------------------------------------- */

  async getReturnsSummary(gstin, period, gstToken) {
    if (!isValidPeriod(period)) {
      throw ApiError.validationError('Return tracking requires a valid MMYYYY period.');
    }

    const month = Number(period.slice(0, 2));
    const year = Number(period.slice(2));
    const startYear = month >= 4 ? year : year - 1;
    const financialYear = `${startYear}-${String(startYear + 1).slice(-2)}`;

    const response = await this.requestGspPublicApi('/commonapi/v1.0/returns', {
      action: 'RETTRACK',
      gstin: gstin.toUpperCase(),
      fy: financialYear
    }, 'gsp:trackReturns');

    if (Array.isArray(response.EFiledlist)) {
      const filings = response.EFiledlist.map((item) => ({
        type: String(item.rtntype || '').toUpperCase(),
        arn: String(item.arn || ''),
        period: String(item.ret_prd || ''),
        date: String(item.dof || ''),
        status: String(item.status || 'Filed'),
        mode: String(item.mof || 'ONLINE')
      }));

      const periodMap = new Map();

      for (const f of filings) {
        if (!periodMap.has(f.period)) {
          periodMap.set(f.period, {
            period: f.period,
            financialYear,
            gstr1: 'NOT_FILED',
            gstr2b: 'GENERATED',
            gstr3b: 'NOT_FILED'
          });
        }

        const record = periodMap.get(f.period);

        if (f.type === 'GSTR1') record.gstr1 = f.status.toUpperCase();
        if (f.type === 'GSTR3B') record.gstr3b = f.status.toUpperCase();
      }

      return {
        gstin: gstin.toUpperCase(),
        financialYear,
        availablePeriods: Array.from(periodMap.values()),
        filings
      };
    }

    throw ApiError.providerError(
      `TaxPro return-tracking response received for ${financialYear}, but its mapper requires a sanitized provider sample.`,
      502
    );
  }

  async findFiledArn(gstin, period, returnType = 'GSTR1') {
    try {
      const summary = await this.getReturnsSummary(gstin, period);
      const hit = (summary.filings || []).find((f) =>
        f.type === String(returnType).toUpperCase() && f.period === period && f.arn
      );

      return hit ? hit.arn : null;
    } catch (err) {
      logger.warn('findFiledArn could not confirm filing status', {
        error_cd: getValidErrorCd(getErrCd(err))
      });

      return null;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Raw return fetch                                                       */
  /* ---------------------------------------------------------------------- */

  async getReturn(type, gstin, period, token, username = '', options = {}) {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired('Please verify OTP again to fetch live GST returns.');
    }

    const normType = (type || '').toUpperCase();
    const apiProfile = normType === 'GSTR3B' ? this.gstr3bApiProfile : this.apiProfile;

    let path;
    let action;
    let extraParams = {};

    const sendHeaderPeriod = this.periodPlacement === 'header' || this.periodPlacement === 'both';
    const sendQueryPeriod = this.periodPlacement === 'query' || this.periodPlacement === 'both';

    switch (normType) {
      case 'GSTR1':
        path = this.apiProfile === 'current'
          ? '/taxpayerapi/dec/v4.1/returns/gstr1'
          : '/taxpayerapi/dec/v2.0/returns/gstr1';
        action = 'B2B';
        extraParams = {};

        if (this.apiProfile === 'current') {
          if (sendQueryPeriod) extraParams.ret_period = period;
        } else {
          extraParams.ret_period = period;
        }

        break;

      case 'GSTR3B': {
        path = this.getGstr3bRouteConfig().path;
        action = 'RETSUM';
        extraParams = {};

        if (apiProfile === 'current') {
          if (sendQueryPeriod) extraParams.ret_period = period;
        } else {
          extraParams.ret_period = period;
        }

        break;
      }

      case 'GSTR2B':
        path = this.apiProfile === 'current'
          ? '/taxpayerapi/dec/v4.2/returns/gstr2b'
          : '/taxpayerapi/dec/v1.0/returns/gstr2b';
        action = 'GET2B';
        extraParams = {};

        if (this.apiProfile === 'current') {
          if (sendQueryPeriod) {
            extraParams.ret_period = period;
            extraParams.rtnprd = period;
          }
        } else {
          extraParams.ret_period = period;
          extraParams.rtnprd = period;
        }

        if (options?.fileNum && Number(options.fileNum) > 0) {
          extraParams.file_num = String(Math.floor(Number(options.fileNum)));
        }

        break;

      case 'GSTR2A':
        path = '/taxpayerapi/dec/v1.0/returns/gstr2a';
        action = 'B2B';
        extraParams = { ret_period: period };
        break;

      default:
        throw ApiError.validationError(`Unsupported return type: ${type}`);
    }

    const params = apiProfile === 'current'
      ? {
        action,
        gstin,
        ...(normType === 'GSTR1' ? { username: username || '' } : {}),
        ...extraParams
      }
      : {
        action,
        gstin,
        username: username || '',
        ...extraParams
      };

    const headers = apiProfile === 'current' && normType === 'GSTR3B'
      ? this.getCurrentGstr3bHeaders(gstin, username, token)
      : {
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': token
      };

    const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();

    if (apiProfile === 'current') {
      const stateCd = typeof gstin === 'string' && gstin.length >= 2 ? gstin.slice(0, 2) : '';
      const ipUsr = this.getIpUsr();

      if (!ipUsr) {
        logger.error('TaxPro return request failed: TAXPRO_GSP_IP_USR is required for current profile');
        throw ApiError.providerError('TAXPRO_GSP_IP_USR is required for TaxPro return requests.', 500);
      }

      if (normType !== 'GSTR3B') {
        Object.assign(headers, {
          gstin,
          username: username || '',
          'state-cd': stateCd,
          txn: safeTxn,
          'ip-usr': ipUsr
        });

        if (sendHeaderPeriod) {
          headers.ret_period = period;
        }
      }
    } else {
      Object.assign(headers, {
        txn: safeTxn
      });

      if (normType === 'GSTR3B') {
        const stateCd = typeof gstin === 'string' && gstin.length >= 2 ? gstin.slice(0, 2) : '';
        Object.assign(headers, {
          'state-cd': stateCd,
          gstin,
          ret_period: period,
          api_version: this.getGstr3bRouteConfig().apiVersion,
          userrole: 'GSTR3B',
          rtn_typ: 'GSTR3B'
        });
      }
    }

    try {
      logger.debug(`[TXN DEBUG] normType: ${normType} | txn: ${headers.txn} | Length: ${headers.txn?.length} | HasHyphen: ${headers.txn?.includes('-')}`);

      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, `getReturn:${normType}`);

      // Multi-file GSTR-2B support (only executes extra requests if portal splits response with fc > 1)
      if (normType === 'GSTR2B' && !options?.fileNum) {
        const fileCount = Number(data?.fc || data?.data?.fc || data?.docdata?.fc || 1);
        if (Number.isFinite(fileCount) && fileCount > 1) {
          const maxFiles = Math.min(25, Math.floor(fileCount));
          const merged = data && typeof data === 'object' ? { ...data } : {};
          const getDocRoot = (obj) => (obj?.data?.docdata ? obj.data.docdata : obj?.docdata ? obj.docdata : obj?.data || obj);
          const targetDoc = getDocRoot(merged);
          const mergeKeys = ['b2b', 'b2ba', 'cdnr', 'cdnra', 'cdnur', 'cdnura', 'isd', 'isda', 'impg', 'impgsez', 'imps', 'ecom', 'ecoma'];

          for (let f = 2; f <= maxFiles; f += 1) {
            const pageTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
            const pageParams = { ...params, file_num: String(f) };
            const pageHeaders = { ...headers, txn: pageTxn };
            const pageRes = await this.httpClient.get(path, { params: pageParams, headers: pageHeaders });
            const pageData = checkTaxProResponse(pageRes.data, `getReturn:${normType}:file_${f}`);
            const pageDoc = getDocRoot(pageData);

            if (targetDoc && pageDoc && typeof pageDoc === 'object') {
              for (const mk of mergeKeys) {
                if (Array.isArray(pageDoc[mk]) && pageDoc[mk].length > 0) {
                  targetDoc[mk] = Array.isArray(targetDoc[mk])
                    ? [...targetDoc[mk], ...pageDoc[mk]]
                    : [...pageDoc[mk]];
                }
              }
            }
          }
          return merged;
        }
      }

      return data;
    } catch (error) {
      const errorCd = getErrCd(error);

      if (SESSION_ERROR_CODES.includes(errorCd) && token && username) {
        try {
          logger.info('TaxPro session token expired. Attempting silent auto-refresh...', {
            error_cd: getValidErrorCd(errorCd)
          });

          const refreshRes = await this.refreshToken(gstin, username, token);

          if (refreshRes?.token) {
            headers['auth-token'] = refreshRes.token;
            this._setActiveToken(gstin, username, refreshRes.token);

            const retryRes = await this.httpClient.get(path, { params, headers });
            return checkTaxProResponse(retryRes.data, `getReturn:${normType}:retry`);
          }
        } catch {
          // Fall through to standard error handler
        }
      }

      if (normType === 'GSTR1' && action === 'B2B') {
        if (errorCd === 'RET13509' || errorCd === 'RET13510' || errorCd === 'RET09001') {
          try {
            const sumParams = { ...params, action: 'RETSUM' };

            logger.debug(`TaxPro GSTR-1 B2B empty (${errorCd}); attempting RETSUM`);

            const sumRes = await this.httpClient.get(path, { params: sumParams, headers });
            const sumData = checkTaxProResponse(sumRes.data, `getReturn:${normType}:RETSUM`);

            return sumData;
          } catch (sumErr) {
            try {
              if (token && typeof this.getGstr1RetSum === 'function') {
                const verifiedSumRaw = await this.getGstr1RetSum(gstin, period, username, token);
                const parsed = safeParseJson(verifiedSumRaw);

                if (parsed) {
                  const checked = checkTaxProResponse(parsed, `getReturn:${normType}:RETSUM`);
                  return checked?.data && typeof checked.data === 'object' ? checked.data : checked;
                }

                return { raw: verifiedSumRaw };
              }
            } catch {
              // fall through to clean empty shape
            }

            const sumErrorCd = getErrCd(sumErr);

            if (sumErrorCd === 'RET13509' || sumErrorCd === 'RET13510') {
              return { uiOnly: true, empty: true, gstin, fp: period, b2b: [], sec_sum: [] };
            }
          }
        }
      }

      if (normType === 'GSTR3B' && errorCd !== 'RT-3BAS1009') {
        try {
          if (token && typeof this.getGstr3bRetSum === 'function') {
            const sum3b = await this.getGstr3bRetSum(gstin, period, { username, token });
            return sum3b;
          }
        } catch {
          // fall through to standard error handler
        }
      }

      throw handleTaxProError(error, `getReturn:${normType}`);
    }
  }

  _buildGstr2bHeaders(gstin, username, token, apiVersion = '4.4') {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const stateCd = cleanGstin.slice(0, 2);
    const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
    const headers = {
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': token || '',
      authtoken: token || '',
      gstin: cleanGstin,
      username: username || '',
      'state-cd': stateCd,
      txn: safeTxn,
      api_version: apiVersion,
      userrole: 'GSTR2B',
      rtn_typ: 'GSTR2B'
    };

    if (this.apiProfile === 'current') {
      const ipUsr = this.getIpUsr();
      if (!ipUsr) {
        throw ApiError.providerError('TAXPRO_GSP_IP_USR is required for TaxPro GSTR-2B requests.', 500);
      }
      headers['ip-usr'] = ipUsr;
    }

    return headers;
  }

  async _dispatchGstr2bAction(method, operation, gstin, period, {
    candidates = [],
    preferredProp,
    query = {},
    body = null,
    options = {}
  }) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const cleanPeriod = String(period || '').trim();
    const username = typeof options.username === 'string' ? options.username.trim() : '';
    let token = options.token || options.gstToken || this._getActiveToken(cleanGstin, username);

    if (!isValidGstin(cleanGstin)) {
      throw ApiError.invalidGstin(`Valid taxpayer GSTIN is required for ${operation}.`);
    }
    if (!isValidPeriod(cleanPeriod)) {
      throw ApiError.validationError(`Valid MMYYYY return period is required for ${operation}.`);
    }
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required. Please verify OTP again.');
    }

    const ordered = [...candidates];
    const pref = preferredProp ? this[preferredProp] : null;
    if (pref) {
      const idx = ordered.findIndex((c) => c.path === pref);
      if (idx > 0) {
        const [hit] = ordered.splice(idx, 1);
        ordered.unshift(hit);
      }
    }

    let lastError = null;
    for (let i = 0; i < ordered.length; i += 1) {
      const cand = ordered[i];
      const hasNext = i < ordered.length - 1;
      const params = this.apiProfile === 'current'
        ? { gstin: cleanGstin, ret_period: cleanPeriod, ...query }
        : {
          aspid: this.getAspid(),
          password: this.getPassword(),
          username,
          authtoken: token,
          gstin: cleanGstin,
          ret_period: cleanPeriod,
          ...query
        };

      const headers = this._buildGstr2bHeaders(cleanGstin, username, token, cand.apiVersion);
      if (method === 'put') {
        headers['Content-Type'] = 'application/json';
      }

      const sendReq = (reqHeaders) =>
        (method === 'put'
          ? this.httpClient.put(cand.path, body, { params, headers: reqHeaders })
          : this.httpClient.get(cand.path, { params, headers: reqHeaders }));

      try {
        const response = await sendReq(headers);
        const data = checkTaxProResponse(response.data, operation);
        if (preferredProp) this[preferredProp] = cand.path;
        return data;
      } catch (error) {
        const errCd = getErrCd(error);
        const httpStatus = error?.response?.status || error?.statusCode;

        if (SESSION_ERROR_CODES.includes(errCd) && token && username) {
          try {
            const refreshRes = await this.refreshToken(cleanGstin, username, token);
            if (refreshRes?.token) {
              token = refreshRes.token;
              this._setActiveToken(cleanGstin, username, token);
              const retryHeaders = this._buildGstr2bHeaders(cleanGstin, username, token, cand.apiVersion);
              if (method === 'put') retryHeaders['Content-Type'] = 'application/json';
              const retryRes = await sendReq(retryHeaders);
              const retryData = checkTaxProResponse(retryRes.data, `${operation}:retry`);
              if (preferredProp) this[preferredProp] = cand.path;
              return retryData;
            }
          } catch {
            // fall through
          }
        }

        lastError = error;
        if (hasNext && (httpStatus === 404 || httpStatus === 405)) {
          continue;
        }
        throw handleTaxProError(error, operation);
      }
    }

    throw handleTaxProError(lastError, operation);
  }

  /**
   * Generate GSTR-2B on demand (`PUT .../returns/gstr2b?action=GEN2B`).
   */
  async generateGstr2bOnDemand(gstin, period, options = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const cleanPeriod = String(period || '').trim();
    const candidates = this.apiProfile === 'current'
      ? [
        { path: '/taxpayerapi/dec/v4.4/returns/gstr2b', apiVersion: '4.4' },
        { path: '/taxpayerapi/dec/v4.1/returns/gstr2b', apiVersion: '4.1' },
        { path: '/taxpayerapi/dec/v4.2/returns/gstr2b', apiVersion: '4.2' }
      ]
      : [
        { path: '/taxpayerapi/dec/v1.0/returns/gstr2b', apiVersion: '1.0' },
        { path: '/taxpayerapi/dec/v4.1/returns/gstr2b', apiVersion: '4.1' }
      ];

    const data = await this._dispatchGstr2bAction('put', 'generateGstr2bOnDemand', cleanGstin, cleanPeriod, {
      candidates,
      preferredProp: '_preferredGstr2bGenPath',
      query: { action: 'GEN2B', 'state-cd': cleanGstin.slice(0, 2) },
      body: { rtin: cleanGstin, itcprd: cleanPeriod },
      options
    });

    const refId = String(
      data?.reference_id ||
      data?.ref_id ||
      data?.int_tran_id ||
      data?.data?.reference_id ||
      data?.data?.int_tran_id ||
      ''
    ).trim();

    if (!refId) {
      throw ApiError.providerError('GSTR-2B on-demand generation did not return a reference_id.', 502);
    }

    return {
      success: true,
      reference_id: refId,
      ref_id: refId,
      int_tran_id: refId,
      data
    };
  }

  /**
   * Poll/check GSTR-2B on-demand generation status (`GET .../returns/gstr2b?action=GENSTS2B`).
   */
  async getGstr2bGenStatus(gstin, period, refId, options = {}) {
    const cleanRefId = String(refId || '').trim();
    if (!cleanRefId) {
      throw ApiError.validationError('Reference ID (int_tran_id) is required to check GSTR-2B generation status.');
    }

    const candidates = this.apiProfile === 'current'
      ? [
        { path: '/taxpayerapi/dec/v4.4/returns/gstr2b', apiVersion: '4.4' },
        { path: '/taxpayerapi/dec/v4.2/returns/gstr2b', apiVersion: '4.2' },
        { path: '/taxpayerapi/dec/v4.1/returns/gstr2b', apiVersion: '4.1' }
      ]
      : [
        { path: '/taxpayerapi/dec/v1.0/returns/gstr2b', apiVersion: '1.0' },
        { path: '/taxpayerapi/dec/v4.4/returns/gstr2b', apiVersion: '4.4' }
      ];

    const data = await this._dispatchGstr2bAction('get', 'getGstr2bGenStatus', gstin, period, {
      candidates,
      preferredProp: '_preferredGstr2bStatusPath',
      query: { action: 'GENSTS2B', int_tran_id: cleanRefId },
      options
    });

    const statusCd = String(data?.status_cd || data?.data?.status_cd || '').trim().toUpperCase() || 'P';
    return {
      success: true,
      status_cd: statusCd,
      status: statusCd,
      err_cd: String(data?.err_cd || data?.data?.err_cd || '').trim(),
      err_msg: String(data?.err_msg || data?.data?.err_msg || '').trim(),
      int_tran_id: cleanRefId,
      data
    };
  }

  /**
   * Fetch a specific GSTR-1 section live (e.g. NIL, SUPECOM, ECOM, RETSUM, B2CL, B2CS, HSN, DOC_ISSUE).
   * Returns null cleanly when the GST portal reports no records for that table.
   */
  async getGstr1Section(gstin, period, sectionAction, options = {}) {
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const action = String(sectionAction || '').trim().toUpperCase();
    const username = typeof options.username === 'string' ? options.username.trim() : '';
    let token = options.token || options.gstToken || this._getActiveToken(cleanGstin, username);

    if (!isValidGstin(cleanGstin)) {
      throw ApiError.invalidGstin('Valid taxpayer GSTIN is required to fetch GSTR-1 section.');
    }
    if (!isValidPeriod(period)) {
      throw ApiError.validationError('Valid MMYYYY period is required.');
    }
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired('Please verify OTP again to fetch live GSTR-1 sections.');
    }

    const path = this.apiProfile === 'current'
      ? '/taxpayerapi/dec/v4.1/returns/gstr1'
      : '/taxpayerapi/dec/v2.0/returns/gstr1';

    const sendHeaderPeriod = this.periodPlacement === 'header' || this.periodPlacement === 'both';
    const sendQueryPeriod = this.periodPlacement === 'query' || this.periodPlacement === 'both';

    const params = {
      action,
      gstin: cleanGstin,
      username,
      ...(this.apiProfile !== 'current' || sendQueryPeriod ? { ret_period: period } : {})
    };

    const makeHeaders = (authToken) => {
      const h = {
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': authToken,
        txn: crypto.randomUUID().replace(/-/g, '').toLowerCase()
      };
      if (this.apiProfile === 'current') {
        Object.assign(h, {
          gstin: cleanGstin,
          username,
          'state-cd': cleanGstin.slice(0, 2),
          'ip-usr': this.getIpUsr() || ''
        });
        if (sendHeaderPeriod) h.ret_period = period;
      }
      return h;
    };

    try {
      const response = await this.httpClient.get(path, { params, headers: makeHeaders(token) });
      return checkTaxProResponse(response.data, `getGstr1Section:${action}`);
    } catch (error) {
      const errorCd = getErrCd(error);
      if (SESSION_ERROR_CODES.includes(errorCd) && token && username) {
        try {
          const refreshRes = await this.refreshToken(cleanGstin, username, token);
          if (refreshRes?.token) {
            token = refreshRes.token;
            this._setActiveToken(cleanGstin, username, token);
            const retryRes = await this.httpClient.get(path, { params, headers: makeHeaders(token) });
            return checkTaxProResponse(retryRes.data, `getGstr1Section:${action}:retry`);
          }
        } catch {
          // Fall through to empty check
        }
      }

      if (['RET13509', 'RET13510', 'RET09001', 'GEN20001'].includes(errorCd)) {
        return null;
      }

      throw handleTaxProError(error, `getGstr1Section:${action}`);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-1 Save / Submit / Proceed / Status                                */
  /* ---------------------------------------------------------------------- */

  async saveGstr1(payload, options = {}) {
    const gstin = options.gstin || payload?.gstin;
    const username = typeof options.username === 'string' ? options.username.trim() : '';
    const period = options.period || payload?.fp;

    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('A valid taxpayer GSTIN is required to save GSTR-1.');
    }

    if (!username) {
      throw ApiError.validationError('GST portal username is required to save GSTR-1.');
    }

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to save GSTR-1.');
    }

    const cleaned = cleanSaveValue(payload);

    if (!isPlainObject(cleaned) || Object.keys(cleaned).length === 0) {
      throw ApiError.validationError('GSTR-1 payload must be a valid non-empty JSON object.');
    }

    if (cleaned.gstin && String(cleaned.gstin).toUpperCase() !== String(gstin).toUpperCase()) {
      throw ApiError.validationError('GSTR-1 payload GSTIN does not match request GSTIN.');
    }

    if (cleaned.fp && String(cleaned.fp).trim() !== String(period).trim()) {
      throw ApiError.validationError('GSTR-1 payload financial period does not match request period.');
    }

    const token = options.token ||
      options.gstToken ||
      this._getActiveToken(gstin, username.trim());

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired(
        'A current GST Portal auth token is required to save GSTR-1. Please verify OTP again.'
      );
    }

    const path = this.apiProfile === 'current'
      ? '/taxpayerapi/dec/v4.1/returns/gstr1'
      : '/taxpayerapi/dec/v2.0/returns/gstr1';

    const params = this.apiProfile === 'current'
      ? { action: 'RETSAVE', gstin, ret_period: period }
      : {
        action: 'RETSAVE',
        aspid: this.getAspid(),
        gstin,
        username,
        authtoken: token || '',
        ret_period: period
      };

    const headers = {
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': token || '',
      authtoken: token || '',
      gstin: gstin.toUpperCase(),
      ret_period: period,
      rtn_typ: 'GSTR1',
      userrole: 'GSTR1',
      api_version: this.apiProfile === 'current' ? '4.1' : '2.1',
      'state-cd': gstin.slice(0, 2),
      'Content-Type': 'application/json'
    };

    try {
      logger.debug(`TaxPro GSTR-1 RETSAVE dispatched for period ${period}`);

      const response = await this.httpClient.put(path, cleaned, { params, headers });
      const data = checkTaxProResponse(response.data, 'saveGstr1');
      const refId = requireReferenceId(data, 'TaxPro RETSAVE');

      return {
        success: true,
        reference_id: refId,
        ref_id: refId,
        data
      };
    } catch (error) {
      throw handleTaxProError(error, 'saveGstr1');
    }
  }

  async trackStatus(refId, options = {}) {
    const resolvedRefId = typeof refId === 'string' ? refId : (refId?.reference_id || refId?.ref_id);
    const effectiveRefId = resolvedRefId || options.reference_id || options.ref_id;

    if (!effectiveRefId) {
      throw ApiError.validationError('A reference id is required to track the return status.');
    }

    const { gstin, username, token } = this._identity(options);

    if (!token) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to track status.');
    }

    const cleanPeriod = String(options.ret_period || options.period || '').trim();
    const rtnTyp = String(options.returnType || options.rtn_typ || 'GSTR1').trim().toUpperCase();
    const isGstr3bStatus = rtnTyp === 'GSTR3B' || rtnTyp === 'R3B' || rtnTyp === 'GSTR-3B';

    // TaxPro's documented Return Status endpoint (other_apis.htm) uses /taxpayerapi/dec/v0.3/returns;
    // try v0.3 first for GSTR-3B with fallback to v1.1 if the upstream host serves v1.1.
    const candidates = isGstr3bStatus
      ? [
        { path: '/taxpayerapi/dec/v0.3/returns', apiVersion: '0.3' },
        { path: '/taxpayerapi/dec/v1.1/returns', apiVersion: this.gstr3bApiProfile === 'current' ? '1.1' : '0.3' }
      ]
      : [
        { path: '/taxpayerapi/dec/v1.1/returns', apiVersion: this.apiProfile === 'current' ? '1.1' : '0.3' }
      ];

    const params = {
      action: 'RETSTATUS',
      gstin,
      username,
      ref_id: effectiveRefId,
      reference_id: effectiveRefId,
      ...(cleanPeriod ? { ret_period: cleanPeriod } : {}),
      ...(options.isSync ? { isSync: options.isSync } : {})
    };

    const effectiveProfile = isGstr3bStatus ? this.gstr3bApiProfile : this.apiProfile;
    if (effectiveProfile !== 'current') {
      params.aspid = this.getAspid();
      params.authtoken = token;
    }

    const cleanGstin = gstin ? String(gstin).trim().toUpperCase() : '';
    const stateCd = cleanGstin.length >= 2 ? cleanGstin.slice(0, 2) : '';
    const ipUsr = this.getIpUsr();

    let response;
    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      const hasNext = i < candidates.length - 1;
      const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
      const headers = {
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': token,
        authtoken: token,
        'state-cd': stateCd,
        gstin: cleanGstin,
        username,
        ...(cleanPeriod ? { ret_period: cleanPeriod } : {}),
        ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
        api_version: cand.apiVersion,
        userrole: rtnTyp,
        rtn_typ: rtnTyp,
        txn: safeTxn
      };

      try {
        logger.debug(`TaxPro RETSTATUS dispatched via ${cand.path} (${rtnTyp})`);
        response = await this.httpClient.get(cand.path, { params, headers });
        break;
      } catch (candErr) {
        lastError = candErr;
        const status = candErr?.response?.status || candErr?.statusCode;
        if (hasNext && (status === 404 || status === 405)) {
          logger.warn(`TaxPro RETSTATUS ${cand.path} returned ${status}; falling back to ${candidates[i + 1].path}`);
          continue;
        }
        throw handleTaxProError(candErr, 'trackStatus');
      }
    }

    if (!response) {
      throw handleTaxProError(lastError, 'trackStatus');
    }

    try {
      const data = checkTaxProResponse(response.data, 'trackStatus');

      const innerData = data?.data && typeof data.data === 'object' ? data.data : data;

      const nestedStatus = String(innerData?.status_cd || '').toUpperCase();
      const topLevelStatus = String(data?.status_cd || '').toUpperCase();

      let statusCd = 'IP';

      if (nestedStatus === 'PE' || nestedStatus === 'ER' || nestedStatus === '0') {
        statusCd = nestedStatus === 'PE' ? 'PE' : 'ER';
      } else if (topLevelStatus === 'PE' || topLevelStatus === 'ER' || topLevelStatus === '0') {
        statusCd = topLevelStatus === 'PE' ? 'PE' : 'ER';
      } else if (innerData?.error_report || data?.error_report || innerData?.error?.error_cd || data?.error?.error_cd) {
        statusCd = 'ER';
      } else if (
        nestedStatus === 'P' ||
        topLevelStatus === 'P' ||
        nestedStatus === '1' ||
        topLevelStatus === '1'
      ) {
        statusCd = 'P';
      } else if (nestedStatus === 'IP' || topLevelStatus === 'IP') {
        statusCd = 'IP';
      }

      return {
        success: true,
        status_cd: statusCd,
        form_typ: innerData?.form_typ || data?.form_typ || 'GSTR1',
        error_report: innerData?.error_report || data?.error_report || null,
        error_cd: innerData?.error?.error_cd || data?.error?.error_cd || innerData?.error_cd || data?.error_cd || null,
        data
      };
    } catch (error) {
      throw handleTaxProError(error, 'trackStatus');
    }
  }

  async proceedToFile(period, options = {}) {
    const { gstin, username, token } = this._identity(options);

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to proceed with filing.');
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to proceed with filing.');
    }

    const rtnTyp = (options.returnType || 'GSTR1').toUpperCase();
    const cleanGstin = gstin.trim().toUpperCase();
    const cleanPeriod = period.trim();
    const cleanToken = token.trim();
    const stateCd = cleanGstin.slice(0, 2);

    const baseBody = {
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      ...(options.form_no ? { form_no: options.form_no, FormNo: options.form_no } : {}),
      ...(options.payload ? { jGSTR: options.payload } : {})
    };

    const candidateConfigs = [
      {
        path: '/taxpayerapi/dec/v1.1/returns/gstrptf',
        action: 'RETNEWPTF',
        apiVersion: '1.1',
        body: options.isNil === true ? { ...baseBody, isnil: 'Y' } : baseBody
      },
      ...(options.isNil === true
        ? [{
          path: '/taxpayerapi/dec/v1.1/returns/gstrptf',
          action: 'RETNEWPTF',
          apiVersion: '1.1',
          body: baseBody
        }]
        : []),
      {
        path: '/taxpayerapi/dec/v1.0/returns/gstr',
        action: 'PROCEEDFILE',
        apiVersion: '1.0',
        body: options.isNil === true ? { ...baseBody, isNil: 'Y' } : baseBody
      },
      {
        path: '/taxpayerapi/dec/v1.1/returns/gstr',
        action: 'PROCEEDFILE',
        apiVersion: '1.1',
        body: options.isNil === true ? { ...baseBody, isnil: 'Y' } : baseBody
      }
    ];

    let lastError = null;

    for (const config of candidateConfigs) {
      const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
      const path = config.path;
      const body = config.body;

      const params = {
        action: config.action,
        gstin: cleanGstin,
        username,
        ret_period: cleanPeriod,
        form_no: rtnTyp
      };

      if (this.apiProfile !== 'current') {
        params.aspid = this.getAspid();
        params.authtoken = cleanToken;
      }

      const ipUsr = this.getIpUsr();

      const headers = {
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': cleanToken,
        authtoken: cleanToken,
        gstin: cleanGstin,
        ret_period: cleanPeriod,
        rtn_typ: rtnTyp,
        userrole: rtnTyp,
        api_version: config.apiVersion,
        'state-cd': stateCd,
        txn: safeTxn,
        ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
        'Content-Type': 'application/json'
      };

      try {
        logger.debug(
          `TaxPro PROCEEDFILE dispatched via ${path} (action: ${config.action}, period: ${cleanPeriod}, FormNo: ${rtnTyp}, isNil: ${Boolean(options.isNil)})`
        );

        const response = await this.httpClient.post(path, body, { params, headers });
        const data = checkTaxProResponse(response.data, 'proceedToFile');

        const refId = getReferenceId(data);
        const isSync = data?.isSync || data?.data?.isSync || (data?.status_cd === '1' && !refId ? 'Y' : undefined);

        return {
          success: true,
          reference_id: refId,
          ref_id: refId,
          isSync: isSync === 'Y' ? 'Y' : undefined,
          data
        };
      } catch (error) {
        lastError = error;
        const errCd = getErrCd(error);

        logger.warn(`proceedToFile via ${path} (${config.action}) failed`, {
          error_cd: errCd,
          bodyKeys: Object.keys(body),
          message: safeErrorMessage(error)
        });

        // RET000083 is a pre-execution JSON schema validation rejection (no mutation occurred),
        // so trying the alternate payload shape / route candidate is safe.
        if (!isSafeConfigRetryError(error) && errCd !== 'RET000083') break;
      }
    }

    throw handleTaxProError(lastError, 'proceedToFile');
  }

  async submitGstr1(period, options = {}) {
    const { gstin, username, token } = this._identity(options);

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to submit GSTR-1.');
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to submit GSTR-1.');
    }

    const cleanPeriod = period.trim();
    const stateCd = gstin.slice(0, 2);
    const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();

    const path = this.apiProfile === 'current'
      ? '/taxpayerapi/dec/v4.1/returns/gstr1'
      : '/taxpayerapi/dec/v2.0/returns/gstr1';

    const baseParams = {
      gstin: gstin.toUpperCase(),
      username,
      ret_period: cleanPeriod,
      ...(this.apiProfile === 'current'
        ? {}
        : {
          aspid: this.getAspid(),
          authtoken: token
        })
    };

    const candidateParams = [
      { action: 'RETSUBMIT', ...baseParams },
      { ...baseParams }
    ];

    const requestBody = {
      gstin: gstin.toUpperCase(),
      ret_period: cleanPeriod
    };

    // Official Submit request schema allows generate_summary only as "Y".
    if (options.generate_summary !== undefined && options.generate_summary !== null) {
      const gen = String(options.generate_summary).trim().toUpperCase();

      if (gen !== 'Y') {
        throw ApiError.validationError('generate_summary must be "Y" when provided.');
      }

      requestBody.generate_summary = 'Y';
    } else {
      requestBody.generate_summary = 'Y';
    }

    const headers = {
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': token,
      authtoken: token,
      gstin: gstin.toUpperCase(),
      ret_period: cleanPeriod,
      rtn_typ: 'GSTR1',
      userrole: 'GSTR1',
      api_version: this.apiProfile === 'current' ? '4.1' : '2.1',
      'state-cd': stateCd,
      txn: safeTxn,
      'Content-Type': 'application/json'
    };

    let lastError = null;

    for (const params of candidateParams) {
      try {
        logger.debug(`TaxPro GSTR-1 Submit dispatched for period ${cleanPeriod} (action: ${params.action || 'none'})`);

        const response = await this.httpClient.post(path, requestBody, { params, headers });
        const data = checkTaxProResponse(response.data, 'submitGstr1');
        const refId = requireReferenceId(data, 'GSTR-1 submit');

        return {
          success: true,
          reference_id: refId,
          ref_id: refId,
          data
        };
      } catch (err) {
        lastError = err;

        logger.debug(`submitGstr1 attempt (action: ${params.action || 'none'}) returned: ${safeErrorMessage(err)}`);

        if (!isSafeConfigRetryError(err)) break;
      }
    }

    if (typeof this.proceedToFile === 'function') {
      try {
        logger.info(
          `Direct submit unconfirmed; invoking proceedToFile fallback for [${gstin} - ${cleanPeriod}] (isNil: ${Boolean(options.isNil)})...`
        );

        const procRes = await this.proceedToFile(cleanPeriod, {
          gstin,
          username,
          token,
          isNil: options.isNil
        });

        const fallbackRefId = procRes?.reference_id || procRes?.ref_id || null;

        if (!fallbackRefId && procRes?.isSync !== 'Y') {
          throw ApiError.providerError(
            'GSTR-1 submit fallback did not return reference_id and was not synchronous. Submit was not confirmed.',
            502
          );
        }

        return {
          success: true,
          reference_id: fallbackRefId,
          ref_id: fallbackRefId,
          isSync: procRes?.isSync,
          data: procRes?.data
        };
      } catch (procErr) {
        logger.debug(`proceedToFile fallback after submit error note: ${safeErrorMessage(procErr)}`);

        const fallbackMapped = handleTaxProError(procErr, 'proceedToFile');
        if (
          fallbackMapped?.errorCd &&
          fallbackMapped.errorCd !== 'GSTNBadRequest'
        ) {
          throw fallbackMapped;
        }
      }
    }

    throw handleTaxProError(lastError, 'submitGstr1');
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-1 RETSUM                                                          */
  /* ---------------------------------------------------------------------- */

  async _getGstr1RetSumRaw(gstin, period, username, token, isNil = false) {
    if (!isValidGstin(gstin)) {
      throw ApiError.invalidGstin('Invalid GSTIN format. Must be 15 alphanumeric characters.');
    }

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('Return period must be MMYYYY format.');
    }

    if (!username || typeof username !== 'string' || !username.trim()) {
      throw ApiError.validationError('Username is required.');
    }

    if (!token || typeof token !== 'string' || !token.trim()) {
      throw ApiError.validationError('Auth token is required for GSTR-1 summary.');
    }

    const { aspid, password } = this._requireAsp();

    const cleanToken = token.trim();
    const cleanGstin = gstin.trim().toUpperCase();
    const cleanUser = username.trim();
    const cleanPeriod = period.trim();
    const stateCd = cleanGstin.slice(0, 2);

    const path = this.apiProfile === 'current'
      ? '/taxpayerapi/dec/v4.1/returns/gstr1'
      : '/taxpayerapi/dec/v2.0/returns/gstr1';

    const params = {
      action: 'RETSUM',
      gstin: cleanGstin,
      username: cleanUser,
      ret_period: cleanPeriod,
      ...(this.apiProfile === 'current'
        ? { smrytyp: 'L' }
        : {
          aspid,
          authtoken: cleanToken
        })
    };

    const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();

    const headers = {
      aspid,
      password,
      'auth-token': cleanToken,
      authtoken: cleanToken,
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      'state-cd': stateCd,
      userrole: 'GSTR1',
      rtn_typ: 'GSTR1',
      api_version: this.apiProfile === 'current' ? '4.1' : '2.1',
      txn: safeTxn,
      'Content-Type': 'application/json'
    };

    try {
      logger.debug(`TaxPro GSTR-1 RETSUM dispatched via ${path} for period ${cleanPeriod}`);

      const response = await this.httpClient.get(path, {
        params,
        headers,
        responseType: 'text',
        timeout: this.fileTimeoutMs
      });

      const rawBody = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);

      try {
        const parsed = JSON.parse(rawBody);

        if (parsed && (String(parsed.status_cd) === '0' || parsed.error?.error_cd)) {
          checkTaxProResponse(parsed, 'getGstr1RetSum');
        }
      } catch (parseErr) {
        if (parseErr instanceof ApiError) throw parseErr;
      }

      return rawBody;
    } catch (error) {
      const errorCd = getErrCd(error);

      if (errorCd === 'RET09001') {
        logger.info(
          `GST portal summary generation in progress (RET09001) for [${cleanGstin} - ${cleanPeriod}]. Waiting 4 seconds for GSTN to calculate summary and retrying...`
        );

        try {
          await new Promise((resolve) => setTimeout(resolve, 4000));

          const retryRes = await this.httpClient.get(path, {
            params,
            headers,
            responseType: 'text',
            timeout: this.fileTimeoutMs
          });

          const retryRaw = typeof retryRes.data === 'string' ? retryRes.data : JSON.stringify(retryRes.data);

          try {
            const parsed = JSON.parse(retryRaw);

            if (parsed && (String(parsed.status_cd) === '0' || parsed.error?.error_cd)) {
              checkTaxProResponse(parsed, 'getGstr1RetSum');
            }
          } catch (pErr) {
            if (pErr instanceof ApiError) throw pErr;
          }

          return retryRaw;
        } catch {
          // Fall through to standard error handler if retry also fails
        }
      }

      if (SESSION_ERROR_CODES.includes(errorCd) && cleanToken && cleanUser) {
        try {
          logger.info('TaxPro session token expired during RETSUM. Attempting silent auto-refresh...', {
            error_cd: getValidErrorCd(errorCd)
          });

          const refreshRes = await this.refreshToken(cleanGstin, cleanUser, cleanToken);

          if (refreshRes?.token) {
            headers['auth-token'] = refreshRes.token;
            headers.authtoken = refreshRes.token;
            this._setActiveToken(cleanGstin, cleanUser, refreshRes.token);

            const retryRes = await this.httpClient.get(path, {
              params,
              headers,
              responseType: 'text',
              timeout: this.fileTimeoutMs
            });

            return typeof retryRes.data === 'string' ? retryRes.data : JSON.stringify(retryRes.data);
          }
        } catch {
          // Fall through to standard error handler
        }
      }

      throw handleTaxProError(error, 'getGstr1RetSum');
    }
  }

  /**
   * Backward-compatible raw RETSUM.
   * Supports both positional and options-based calls.
   */
  async getGstr1RetSum(gstin, period, usernameOrOptions, token, isNil) {
    if (usernameOrOptions && typeof usernameOrOptions === 'object' && !Array.isArray(usernameOrOptions)) {
      const opts = usernameOrOptions;

      return this._getGstr1RetSumRaw(
        gstin,
        period,
        opts.username || '',
        opts.token || opts.gstToken,
        opts.isNil === true
      );
    }

    return this._getGstr1RetSumRaw(gstin, period, usernameOrOptions, token, isNil === true);
  }

  /**
   * Parsed GSTR-1 summary for nil confirmation / UI / validation.
   * Returns validated summary object, not raw string.
   */
  async getGstr1Summary(gstin, period, options = {}) {
    const opts = options || {};

    const username = typeof opts === 'string' ? '' : (opts.username || '');
    const token = typeof opts === 'string' ? '' : (opts.token || opts.gstToken);
    const isNil = typeof opts === 'object' && opts.isNil === true;

    const raw = await this._getGstr1RetSumRaw(gstin, period, username, token, isNil);
    const parsed = safeParseJson(raw);

    if (!parsed) {
      throw ApiError.providerError('TaxPro GSTR-1 RETSUM did not return valid JSON.', 502);
    }

    const data = parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed;

    return validateGstr1SummaryResponse(data, gstin, period, isNil);
  }

  async fetchGstr1Summary(gstin, period, options = {}) {
    return this.getGstr1Summary(gstin, period, options);
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-1 RETFILE                                                         */
  /* ---------------------------------------------------------------------- */

  async fileGstr1(period, options = {}) {
    const { gstin, username, token: initialToken } = this._identity(options);
    let token = initialToken;

    const cleanPan = options.pan ? String(options.pan).trim().toUpperCase() : '';
    const cleanOtp = options.otp ? String(options.otp).trim() : '';

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to file GSTR-1.');
    }

    if (!cleanPan || !cleanOtp) {
      throw ApiError.validationError('PAN and EVC OTP are required to file GSTR-1 with the configured RETFILE schema.');
    }

    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan) || !/^[A-Za-z0-9]{4,8}$/.test(cleanOtp)) {
      throw ApiError.validationError('Invalid PAN or EVC OTP format for GSTR-1 filing.');
    }

    const { aspid, password } = this._requireAsp();

    if (!token) {
      throw ApiError.sessionExpired('Auth token is required to file GSTR-1. Please verify OTP again.');
    }

    try {
      let step1Raw = options.step1Response;

      if (!step1Raw) {
        try {
          step1Raw = await this.getGstr1RetSum(gstin, period, username, token, options.isNil === true);

          const refreshedToken = this._getActiveToken(gstin, username);
          if (refreshedToken) {
            token = refreshedToken;
          }
        } catch (sumErr) {
          if (options.isNil === true && TAXPRO_ALLOW_NIL_SUMMARY_FALLBACK) {
            logger.info(
              `Nil GSTR-1 summary call note: ${sumErr.message}. Falling back to canonical Nil payload for RETFILE because TAXPRO_ALLOW_NIL_SUMMARY_FALLBACK=true.`
            );

            step1Raw = JSON.stringify({
              status_cd: '1',
              gstin: gstin.toUpperCase(),
              ret_period: period,
              isnil: 'Y'
            });
          } else {
            throw sumErr;
          }
        }
      }

      const rawString = typeof step1Raw === 'string' ? step1Raw : JSON.stringify(step1Raw);

      const path = this.apiProfile === 'current'
        ? '/taxpayerapi/dec/v4.1/returns/gstr1'
        : '/taxpayerapi/dec/v2.0/returns/gstr1';

      const isNilReturn = options.isNil === true;

      let requestBody;
      let signedString;

      if (isNilReturn) {
        requestBody = buildGstr1RetFileBody(rawString, gstin, period, true);
        signedString = requestBody;
      } else {
        const validatedBody = buildGstr1RetFileBody(rawString, gstin, period, false);

        let hasWrapper = false;

        try {
          const parsed = JSON.parse(rawString);

          if (parsed && (
            parsed.status_cd !== undefined ||
            parsed.data !== undefined ||
            parsed.isnil !== undefined
          )) {
            hasWrapper = true;
          }
        } catch {
          // ignore parse issue; rawString already validated by buildGstr1RetFileBody
        }

        const effectiveSignOver = this.evcSignOver || (this.apiProfile === 'current' ? 'body' : 'raw');

        if (effectiveSignOver === 'body' || effectiveSignOver === 'reconstructed' || hasWrapper) {
          requestBody = validatedBody;
          signedString = validatedBody;
        } else {
          requestBody = rawString;
          signedString = rawString;
        }
      }

      const sid = `${cleanPan}|${cleanOtp}`;
      const stateCd = gstin.slice(0, 2);

      logger.debug('TaxPro RETFILE fingerprint', {
        profile: this.apiProfile,
        isNil: isNilReturn,
        bodyHash: shortHash(requestBody),
        signedHash: shortHash(signedString),
        bodyEqualsRaw: requestBody === rawString
      });

      const safeTxn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
      const ipUsr = this.getIpUsr();

      const headers = this.apiProfile === 'current' ? {
        aspid,
        password,
        'auth-token': token || '',
        authtoken: token || '',
        gstin,
        username,
        ret_period: period,
        'state-cd': stateCd,
        api_version: '4.1',
        userrole: 'GSTR1',
        rtn_typ: 'GSTR1',
        txn: safeTxn,
        ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
        'Content-Type': 'application/json'
      } : {
        'state-cd': stateCd,
        gstin,
        ret_period: period,
        api_version: '2.1',
        userrole: 'GSTR1',
        rtn_typ: 'GSTR1',
        password,
        aspid,
        'auth-token': token || '',
        'Content-Type': 'application/json'
      };

      const envMode = process.env.TAXPRO_EVC_ENCODING || process.env.TAXPRO_EVC_SIGN_MODE;

      const candidateModes = options.evcMode
        ? [options.evcMode]
        : (envMode ? [envMode] : ['double', 'std', 'raw', 'single_b64key', 'raw_b64key']);

      let lastError;
      let hasAutoSubmitted = false;

      for (let modeIdx = 0; modeIdx < candidateModes.length; modeIdx++) {
        const mode = candidateModes[modeIdx];
        const sign = computeTaxProEvcSignature(signedString, cleanPan, cleanOtp, mode);
        if (this.apiProfile === 'current' && modeIdx > 0) {
          headers.txn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
        }

        const params = this.apiProfile === 'current'
          ? {
            action: 'RETFILE',
            gstin,
            ret_period: period,
            st: options.mode || 'EVC',
            sid,
            sign
          }
          : {
            action: 'RETFILE',
            aspid,
            gstin,
            username,
            ret_period: period,
            authtoken: token || '',
            st: options.mode || 'EVC',
            sid,
            sign
          };

        logger.debug(`TaxPro GSTR-1 RETFILE EVC dispatched (mode: ${mode}, period: ${period}, Nil: ${isNilReturn})`);

        try {
          const httpMethod = this.apiProfile === 'current' ? 'put' : 'post';

          let response;
          try {
            response = await this.httpClient[httpMethod](path, requestBody, {
              params,
              headers,
              timeout: this.fileTimeoutMs,
              transformRequest: [(data) => data]
            });
          } catch (methodErr) {
            if (this.apiProfile === 'current' && httpMethod === 'put' && methodErr?.response?.status === 405) {
              logger.warn('TaxPro GSTR-1 RETFILE PUT returned 405; retrying with POST');
              response = await this.httpClient.post(path, requestBody, {
                params,
                headers,
                timeout: this.fileTimeoutMs,
                transformRequest: [(data) => data]
              });
            } else {
              throw methodErr;
            }
          }

          const data = checkTaxProResponse(response.data, 'fileGstr1');

          const ackNum = (
            typeof (data?.ack_num || data?.data?.ack_num) === 'string'
              ? (data?.ack_num || data?.data?.ack_num)
              : ''
          ).trim();

          if (!ackNum) {
            const unconfirmed = ApiError.providerError(
              'TaxPro RETFILE response did not include the required acknowledgement number. Filing was not confirmed.',
              502
            );

            unconfirmed.pendingVerification = true;
            throw unconfirmed;
          }

          return {
            success: true,
            arn: ackNum,
            ack_num: ackNum,
            data
          };
        } catch (postErr) {
          const mapped = handleTaxProError(postErr, 'fileGstr1:EVC');
          lastError = mapped;

          if (mapped.errorCd === 'RT_FIL_10' && !hasAutoSubmitted) {
            hasAutoSubmitted = true;

            logger.info(
              `GST portal requires GSTR-1 submit step (RT_FIL_10) for [${gstin} - ${period}]. Auto-submitting return before filing...`
            );

            try {
              const activeToken = this._getActiveToken(gstin, username) || token;

              const subRes = await this.submitGstr1(period, {
                gstin,
                username,
                token: activeToken,
                isNil: options.isNil
              });

              logger.info(`Auto-submit succeeded (ref: ${subRes?.reference_id || 'OK'}). Waiting 2s for GSTN to freeze summary...`);
              await new Promise((resolve) => setTimeout(resolve, 2000));

              modeIdx--;
              continue;
            } catch (subErr) {
              logger.warn(`Auto-submit after RT_FIL_10 failed: ${safeErrorMessage(subErr)}`);
            }
          }

          if (mapped.errorCd === 'RET13507' && modeIdx < candidateModes.length - 1) {
            logger.warn(
              `TaxPro RETFILE mode [${mode}] resulted in RET13507 (Mismatch of signed data). Seamlessly trying mode [${candidateModes[modeIdx + 1]}]...`
            );

            continue;
          }

          const netCode = postErr?.code;
          const status = postErr?.response?.status;

          const unknownOutcome =
            netCode === 'ECONNABORTED' ||
            netCode === 'ETIMEDOUT' ||
            (typeof status === 'number' && status >= 500);

          if (unknownOutcome || postErr?.pendingVerification) {
            mapped.pendingVerification = true;
          }

          throw mapped;
        }
      }

      throw lastError;
    } catch (evcErr) {
      const mapped = handleTaxProError(evcErr, 'fileGstr1:EVC');

      const netCode = evcErr?.code;
      const status = evcErr?.response?.status;

      const unknownOutcome =
        netCode === 'ECONNABORTED' ||
        netCode === 'ETIMEDOUT' ||
        (typeof status === 'number' && status >= 500);

      if (unknownOutcome || evcErr?.pendingVerification) {
        mapped.pendingVerification = true;
      }

      throw mapped;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-3B Save / Summary / Offset / File                                 */
  /* ---------------------------------------------------------------------- */

  async saveGstr3b(payload, options = {}) {
    const { gstin, username, token } = this._identity(options, { gstin: payload?.gstin });
    const period = options.period || payload?.ret_period;

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to save GSTR-3B.');
    }

    if (!token) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to save GSTR-3B. Please verify OTP again.');
    }

    const { path } = this.getGstr3bRouteConfig();

    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RETSAVE', gstin, ret_period: period }
      : {
        action: 'RETSAVE',
        aspid: this.getAspid(),
        gstin,
        username,
        authtoken: token,
        ret_period: period
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(gstin, username, token, { gstin, ret_period: period })
      : this.getLegacyGstr3bHeaders(gstin, period, token, { 'Content-Type': 'application/json' });

    try {
      logger.debug(`TaxPro GSTR-3B RETSAVE dispatched for period ${period}`);

      const cleanedPayload = cleanSaveValue(payload);

      if (!isPlainObject(cleanedPayload) || Object.keys(cleanedPayload).length === 0) {
        throw ApiError.validationError('GSTR-3B payload must be a valid non-empty JSON object.');
      }

      if (cleanedPayload.gstin && String(cleanedPayload.gstin).toUpperCase() !== String(gstin).toUpperCase()) {
        throw ApiError.validationError('GSTR-3B payload GSTIN does not match request GSTIN.');
      }

      if (cleanedPayload.ret_period && String(cleanedPayload.ret_period).trim() !== String(period).trim()) {
        throw ApiError.validationError('GSTR-3B payload return period does not match request period.');
      }

      let response;
      try {
        response = await this.httpClient.put(path, cleanedPayload, { params, headers });
      } catch (putErr) {
        if (putErr?.response?.status === 405) {
          logger.warn('TaxPro GSTR-3B RETSAVE PUT returned 405; retrying with POST');
          response = await this.httpClient.post(path, cleanedPayload, { params, headers });
        } else {
          throw putErr;
        }
      }
      const data = checkTaxProResponse(response.data, 'saveGstr3b');
      const refId = requireReferenceId(data, 'TaxPro GSTR-3B RETSAVE');

      return {
        success: true,
        reference_id: refId,
        ref_id: refId,
        data
      };
    } catch (error) {
      throw handleTaxProError(error, 'saveGstr3b');
    }
  }

  async getGstr3bRetSum(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    if (!isValidPeriod(cleanPeriod)) {
      throw ApiError.validationError('A valid MMYYYY return period is required for the GSTR-3B summary.');
    }

    const isFinal = options.final === 'Y' || options.final === true;

    const { path } = this.getGstr3bRouteConfig();

    const params = this.gstr3bApiProfile === 'current'
      ? {
        action: 'RETSUM',
        gstin: cleanGstin,
        ret_period: cleanPeriod,
        ...(isFinal ? { final: 'Y' } : {})
      }
      : {
        action: 'RETSUM',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || '',
        ...(isFinal ? { final: 'Y' } : {})
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      if (options.raw) {
        const response = await this.httpClient.get(path, {
          params,
          headers,
          responseType: 'text',
          timeout: this.fileTimeoutMs
        });

        const rawBody = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);

        let parsed;

        try {
          parsed = JSON.parse(rawBody);
        } catch {
          throw ApiError.providerError('TaxPro GSTR-3B RETSUM did not return valid JSON.', 502);
        }

        const checked = checkTaxProResponse(parsed, 'getGstr3bRetSum');
        const inner = checked?.data && typeof checked.data === 'object' ? checked.data : checked;

        return { raw: rawBody, data: inner };
      }

      const response = await this.httpClient.get(path, { params, headers });

      return checkTaxProResponse(response.data, 'getGstr3bRetSum');
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bRetSum');
    }
  }

  async offsetGstr3b(period, options = {}) {
    const { gstin, username, token } = this._identity(options);

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to offset GSTR-3B liability.');
    }

    if (!token) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to offset liability. Please verify OTP again.');
    }

    const body = options.body && typeof options.body === 'object' ? options.body : null;

    const hasPaymentDetails = body && ['pdcash', 'pditc', 'pdnls', 'nettaxpay'].some((key) => {
      const v = body[key];
      return Array.isArray(v) ? v.length > 0 : (v && typeof v === 'object' && Object.keys(v).length > 0);
    });

    if (!hasPaymentDetails) {
      throw ApiError.validationError('Offset payload (pdcash / pditc / pdnls / nettaxpay) is required to offset GSTR-3B liability.');
    }

    const { path } = this.getGstr3bRouteConfig();

    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RETOFFSET', gstin, ret_period: period }
      : {
        action: 'RETOFFSET',
        aspid: this.getAspid(),
        gstin,
        username,
        authtoken: token,
        ret_period: period
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(gstin, username, token, { gstin, ret_period: period })
      : this.getLegacyGstr3bHeaders(gstin, period, token, { 'Content-Type': 'application/json' });

    // RETOFFSET takes GSTIN/period through request parameters and the offset
    // JSON body contains only the ledger allocation fields from its schema.
    const payload = { ...body };

    try {
      logger.info(`TaxPro GSTR-3B RETOFFSET dispatched for period ${period}`, {
        payload_keys: Object.keys(payload || {})
      });

      let response;
      try {
        response = await this.httpClient.put(path, payload, { params, headers });
      } catch (putErr) {
        if (putErr?.response?.status === 405) {
          logger.warn('TaxPro GSTR-3B RETOFFSET PUT returned 405; retrying with POST');
          response = await this.httpClient.post(path, payload, { params, headers });
        } else {
          throw putErr;
        }
      }
      const data = checkTaxProResponse(response.data, 'offsetGstr3b');
      const msg = String(
        data?.message ||
        data?.Message ||
        data?.data?.message ||
        data?.data?.Message ||
        ''
      ).trim();

      if (!isValidOffsetSuccessResponse(data)) {
        throw ApiError.providerError(
          msg || 'GSTR-3B liability offset was not confirmed by the GST portal.',
          502
        );
      }

      return {
        success: true,
        message: msg || 'Payment of tax successfully done',
        data
      };
    } catch (error) {
      logger.warn('TaxPro offsetGstr3b error details', {
        status: error.response?.status,
        data: error.response?.data ? maskSensitive(error.response.data) : undefined,
        ...(error?.sanitizedProviderMessage ? { provider_msg: error.sanitizedProviderMessage } : {}),
        payload_keys: Object.keys(payload || {})
      });
      throw handleTaxProError(error, 'offsetGstr3b');
    }
  }

  async fileGstr3b(period, options = {}) {
    const { gstin, username, token } = this._identity(options);

    const cleanPan = options.pan ? String(options.pan).trim().toUpperCase() : '';
    const cleanOtp = options.otp ? String(options.otp).trim() : '';

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to file GSTR-3B.');
    }

    if (!cleanPan || !cleanOtp) {
      throw ApiError.validationError('PAN and EVC OTP are required to file GSTR-3B.');
    }

    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan) || !/^[A-Za-z0-9]{4,8}$/.test(cleanOtp)) {
      throw ApiError.validationError('Invalid PAN or EVC OTP format for GSTR-3B filing.');
    }

    if (!token) {
      throw ApiError.sessionExpired('Auth token is required to file GSTR-3B. Please verify OTP again.');
    }

    const { path } = this.getGstr3bRouteConfig();

    let summaryRaw = options.finalSummaryRaw;
    let summaryData = options.finalSummaryData;

    if (!summaryRaw || !summaryData || Object.keys(summaryData).length === 0) {
      const res = await this.getGstr3bRetSum(gstin, period, {
        username,
        gstToken: token,
        final: 'Y',
        raw: true
      });

      summaryRaw = res.raw;
      summaryData = res.data;
    }

    const isNilReturn = options.isNil === true;
    const payload = buildGstr3bRetFileBody(summaryData, gstin, period, isNilReturn, options.offsetPayload);
    const validatedBody = typeof payload === 'string' ? payload : JSON.stringify(payload);

    let hasWrapper = false;
    try {
      const parsed = typeof summaryRaw === 'string' ? JSON.parse(summaryRaw) : summaryRaw;
      if (parsed && typeof parsed === 'object' && (parsed.status_cd !== undefined || parsed.data !== undefined || parsed.ret_status !== undefined)) {
        hasWrapper = true;
      }
    } catch {
      // ignore
    }

    const effectiveSignOver = isNilReturn
      ? 'body'
      : (this.evcSignOver || (this.gstr3bApiProfile === 'current' ? 'body' : 'raw'));

    const rawParsed = typeof summaryRaw === 'string'
      ? (() => { try { return JSON.parse(summaryRaw); } catch { return null; } })()
      : summaryRaw;
    const rawTxPmt = rawParsed?.tx_pmt || rawParsed?.data?.tx_pmt;
    const rawHasPayment = Boolean(rawTxPmt?.pditc || (Array.isArray(rawTxPmt?.pdcash) && rawTxPmt.pdcash.length > 0));
    const hasEnvelope = Boolean(rawParsed && typeof rawParsed === 'object' && (rawParsed.status_cd !== undefined || rawParsed.data !== undefined));

    const shouldUseBody =
      isNilReturn ||
      effectiveSignOver === 'body' ||
      effectiveSignOver === 'reconstructed' ||
      hasWrapper ||
      !summaryRaw ||
      !rawHasPayment;

    const payloadVariants = [];
    const seenBodies = new Set();
    const pushVariant = (name, candidateStr) => {
      if (typeof candidateStr !== 'string' || !candidateStr.trim() || seenBodies.has(candidateStr)) return;
      seenBodies.add(candidateStr);
      payloadVariants.push({ name, body: candidateStr, signTarget: candidateStr });
    };

    const rawCleanStr = (() => {
      if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) return null;
      const innerObj = rawParsed.data && typeof rawParsed.data === 'object' ? rawParsed.data : rawParsed;
      if (!innerObj || typeof innerObj !== 'object' || Array.isArray(innerObj)) return null;
      const cloned = { ...innerObj };
      delete cloned.ret_status;
      delete cloned.status_cd;
      return JSON.stringify(cloned);
    })();

    if (shouldUseBody) {
      pushVariant('body', validatedBody);
      if (!isNilReturn) {
        pushVariant('raw_clean', rawCleanStr);
        if (!hasEnvelope && typeof summaryRaw === 'string') {
          pushVariant('raw_exact', summaryRaw);
        }
      }
    } else {
      if (typeof summaryRaw === 'string') {
        pushVariant('raw_exact', summaryRaw);
      }
      if (!isNilReturn) {
        pushVariant('raw_clean', rawCleanStr);
      }
      pushVariant('body', validatedBody);
    }

    const requestBody = payloadVariants[0]?.body || validatedBody;
    const signedString = payloadVariants[0]?.signTarget || validatedBody;

    logger.debug('TaxPro GSTR-3B RETFILE fingerprint', {
      profile: this.gstr3bApiProfile,
      isNil: isNilReturn,
      bodyHash: shortHash(requestBody),
      signedHash: shortHash(signedString),
      bodyEqualsRaw: requestBody === signedString,
      variantCount: payloadVariants.length,
      summaryKeys: summaryData && typeof summaryData === 'object' ? Object.keys(summaryData).slice(0, 14) : []
    });

    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RETFILE', gstin, ret_period: period }
      : {
        action: 'RETFILE',
        aspid: this.getAspid(),
        gstin,
        username,
        authtoken: token,
        ret_period: period
      };

    params.st = options.mode || 'EVC';
    params.sid = `${cleanPan}|${cleanOtp}`;

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(gstin, username, token, { gstin, ret_period: period })
      : this.getLegacyGstr3bHeaders(gstin, period, token, { 'Content-Type': 'application/json' });

    const envMode = process.env.TAXPRO_EVC_ENCODING || process.env.TAXPRO_EVC_SIGN_MODE;
    const defaultModes = this.gstr3bApiProfile === 'current'
      ? ['std', 'double', 'raw', 'single_b64key', 'raw_b64key']
      : ['double', 'std', 'raw', 'single_b64key', 'raw_b64key'];

    const candidateModes = options.evcMode
      ? [options.evcMode]
      : (envMode ? [envMode] : defaultModes);

    let lastError;

    for (let variantIdx = 0; variantIdx < payloadVariants.length; variantIdx++) {
      const variant = payloadVariants[variantIdx];
      let retryNextVariantOnChecksum = false;

      for (let modeIdx = 0; modeIdx < candidateModes.length; modeIdx++) {
        const mode = candidateModes[modeIdx];
        const sign = computeTaxProEvcSignature(variant.signTarget, cleanPan, cleanOtp, mode);
        if (variantIdx > 0 || modeIdx > 0) {
          headers.txn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
        }

        params.sign = sign;

        try {
          logger.debug(`TaxPro GSTR-3B RETFILE dispatched for period ${period} (mode: ${mode}, variant: ${variant.name}, Nil: ${isNilReturn})`);

          let response;
          try {
            response = await this.httpClient.post(path, variant.body, {
              params,
              headers,
              timeout: this.fileTimeoutMs,
              transformRequest: [(data) => data]
            });
          } catch (postErr) {
            if (this.gstr3bApiProfile === 'current' && postErr?.response?.status === 405) {
              logger.warn('TaxPro GSTR-3B RETFILE POST returned 405; retrying with PUT');
              response = await this.httpClient.put(path, variant.body, {
                params,
                headers,
                timeout: this.fileTimeoutMs,
                transformRequest: [(data) => data]
              });
            } else {
              throw postErr;
            }
          }

          const data = checkTaxProResponse(response.data, 'fileGstr3b');

          const ackNum = (
            typeof (data?.ack_num || data?.data?.ack_num) === 'string'
              ? (data?.ack_num || data?.data?.ack_num)
              : ''
          ).trim();

          if (!ackNum) {
            const unconfirmed = ApiError.providerError(
              'TaxPro RETFILE response did not include the required acknowledgement number. Filing was not confirmed.',
              502
            );

            unconfirmed.pendingVerification = true;
            throw unconfirmed;
          }

          return {
            success: true,
            arn: ackNum,
            ack_num: ackNum,
            data
          };
        } catch (error) {
          lastError = error;

          const mapped = handleTaxProError(error, 'fileGstr3b');
          if (isNilReturn && mapped.errorCd === 'RT-3BAS1079') {
            mapped.message =
              'GST portal rejected Nil GSTR-3B because it found saved values or outstanding liability for this period. ' +
              'Nil returns do not require offset; check the portal GSTR-3B summary. If any liability or saved non-zero values exist, ' +
              'file a regular GSTR-3B and complete its offset before retrying.';
          }

          if (mapped.errorCd === 'RT-3BAS1027' && variantIdx < payloadVariants.length - 1) {
            logger.warn(`TaxPro GSTR-3B RETFILE variant '${variant.name}' returned RT-3BAS1027 (checksum mismatch); retrying with next payload variant '${payloadVariants[variantIdx + 1].name}'...`);
            retryNextVariantOnChecksum = true;
            break;
          }

          if ((mapped.errorCd === 'RET13507' || mapped.errorCd === 'RT-3BAS1029' || mapped.errorCd === 'RT-3BAS-9018') && modeIdx < candidateModes.length - 1) {
            logger.warn(`TaxPro GSTR-3B RETFILE mode '${mode}' returned ${mapped.errorCd}. Waiting 3s for portal 3BGC to settle and trying next candidate mode '${candidateModes[modeIdx + 1]}'...`);
            await new Promise((resolve) => setTimeout(resolve, 3000));
            continue;
          }

          const netCode = error?.code;
          const status = error?.response?.status;

          if (
            netCode === 'ECONNABORTED' ||
            netCode === 'ETIMEDOUT' ||
            (typeof status === 'number' && status >= 500) ||
            error?.pendingVerification
          ) {
            mapped.pendingVerification = true;
          }

          throw mapped;
        }
      }

      if (!retryNextVariantOnChecksum) {
        break;
      }
    }

    const finalMapped = handleTaxProError(lastError, 'fileGstr3b');
    throw finalMapped;
  }

  /* ---------------------------------------------------------------------- */
  /* File details                                                           */
  /* ---------------------------------------------------------------------- */

  async getFileDetails(period, options = {}) {
    const { gstin, token } = this._identity(options, { requireUsername: false });

    const path = '/taxpayerapi/dec/v1.1/returns';

    const params = {
      action: 'FILEDET',
      aspid: this.getAspid(),
      password: this.getPassword(),
      gstin,
      ret_period: period,
      token: token || ''
    };

    const headers = {
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': token || ''
    };

    try {
      logger.debug(`TaxPro FILEDET dispatched for period ${period}`);

      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getFileDetails');

      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getFileDetails');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-3B Auto Calculations & Balance APIs (v0.3 legacy / v7.x current)  */
  /* ---------------------------------------------------------------------- */

  async getGstr3bAutoLiab(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'AUTOLIAB', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'AUTOLIAB',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B AUTOLIAB dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bAutoLiab');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bAutoLiab');
    }
  }

  async getGstr3bRetInt(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RETINT', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'RETINT',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B RETINT dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bRetInt');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bRetInt');
    }
  }

  async validateGstr3bAutoCalculated(gstin, period, payload = {}, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'VALID', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'VALID',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken, { gstin: cleanGstin, ret_period: cleanPeriod })
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    const validateBody = buildGstr3bValidateBody(payload, cleanGstin, cleanPeriod);

    try {
      logger.debug(`TaxPro GSTR-3B VALID dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.post(path, validateBody, { params, headers });
      const data = checkTaxProResponse(response.data, 'validateGstr3bAutoCalculated');
      const validated = validateGstr3bAutoCalculatedResponse(data, cleanGstin, cleanPeriod);
      return { success: true, data: validated };
    } catch (error) {
      throw handleTaxProError(error, 'validateGstr3bAutoCalculated');
    }
  }

  async recomputeGstr3bInterest(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'CMPINT', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'CMPINT',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken, { 'Content-Type': 'application/json' });

    const requestBody = {
      gstin: cleanGstin,
      ret_period: cleanPeriod
    };

    try {
      logger.debug(`TaxPro GSTR-3B CMPINT dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.post(path, requestBody, { params, headers });
      const data = checkTaxProResponse(response.data, 'recomputeGstr3bInterest');
      const inner = data?.data && typeof data.data === 'object' ? data.data : data;
      const refId = getReferenceId(data, ['reference_id', 'ref_id']) || getReferenceId(inner, ['reference_id', 'ref_id']);

      if (!refId) {
        throw ApiError.providerError(
          'GSTR-3B recompute interest response did not include required reference_id.',
          502
        );
      }

      return {
        success: true,
        reference_id: refId,
        ref_id: refId,
        data: inner
      };
    } catch (error) {
      throw handleTaxProError(error, 'recomputeGstr3bInterest');
    }
  }

  async getGstr3bItcReversalBalance(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'CLOSINGBAL', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'CLOSINGBAL',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B CLOSINGBAL dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bItcReversalBalance');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bItcReversalBalance');
    }
  }

  async getGstr3bOpeningBalance(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'OPENINGBAL', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'OPENINGBAL',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B OPENINGBAL dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bOpeningBalance');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bOpeningBalance');
    }
  }

  async saveGstr3bOpeningBalance(gstin, period, payload = {}, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw ApiError.validationError('GSTR-3B opening balance payload must be a valid JSON object.');
    }

    const action = String(payload.action || 'S').toUpperCase();
    if (!['S', 'A'].includes(action)) {
      throw ApiError.validationError("Opening balance action must be 'S' or 'A'.");
    }

    const opnbalSrc = payload.opnbal || payload.open_bal || {};
    if (!opnbalSrc || typeof opnbalSrc !== 'object' || Array.isArray(opnbalSrc)) {
      throw ApiError.validationError('Opening balance opnbal must be a valid JSON object.');
    }

    const opnbal = {
      igst: Number(opnbalSrc.igst ?? 0),
      cgst: Number(opnbalSrc.cgst ?? 0),
      sgst: Number(opnbalSrc.sgst ?? 0),
      cess: Number(opnbalSrc.cess ?? 0)
    };

    for (const key of ['igst', 'cgst', 'sgst', 'cess']) {
      validateOpeningTxAmt(opnbal[key], key);
    }

    const normalizedPayload = {
      gstin: cleanGstin,
      opnbal,
      action
    };

    const { path } = this.getGstr3bRouteConfig();
    const evcSid = String(options.sid || options.signId || '').trim();
    const evcSign = String(options.sign || '').trim();
    const evcAuthParams = (evcSid || evcSign)
      ? {
        st: options.st || options.signType || 'EVC',
        ...(evcSid ? { sid: evcSid } : {}),
        ...(evcSign ? { sign: evcSign } : {})
      }
      : {};

    const params = this.gstr3bApiProfile === 'current'
      ? {
        action: 'SAVEOB',
        gstin: cleanGstin,
        ...(cleanPeriod ? { ret_period: cleanPeriod } : {}),
        ...evcAuthParams
      }
      : {
        action: 'SAVEOB',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || '',
        ...evcAuthParams
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken, { gstin: cleanGstin, ret_period: cleanPeriod })
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B SAVEOB dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.post(path, normalizedPayload, { params, headers });
      const data = checkTaxProResponse(response.data, 'saveGstr3bOpeningBalance');
      const inner = data?.data && typeof data.data === 'object' ? data.data : data;

      const ackNum = String(
        inner.acknum ??
        inner.ack_num ??
        data.acknum ??
        data.ack_num ??
        inner.reference_id ??
        data.reference_id ??
        ''
      ).trim();

      if (!ackNum) {
        throw ApiError.providerError(
          'GSTR-3B opening balance save response did not include required acknum/reference_id.',
          502
        );
      }

      return {
        success: true,
        acknum: ackNum,
        reference_id: ackNum,
        ref_id: ackNum,
        data: inner
      };
    } catch (error) {
      throw handleTaxProError(error, 'saveGstr3bOpeningBalance');
    }
  }

  async getGstr3bLatestRcmBalance(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RCMCLOSINGBAL', gstin: cleanGstin }
      : {
        action: 'RCMCLOSINGBAL',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ...(cleanPeriod ? { ret_period: cleanPeriod } : {}),
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B RCMCLOSINGBAL dispatched for GSTIN ${cleanGstin}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bLatestRcmBalance');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bLatestRcmBalance');
    }
  }

  async getGstr3bRcmOpeningBalance(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RCMOPNBAL', gstin: cleanGstin }
      : {
        action: 'RCMOPNBAL',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ...(cleanPeriod ? { ret_period: cleanPeriod } : {}),
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken)
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B RCMOPNBAL dispatched for GSTIN ${cleanGstin}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getGstr3bRcmOpeningBalance');
      return { success: true, data };
    } catch (error) {
      throw handleTaxProError(error, 'getGstr3bRcmOpeningBalance');
    }
  }

  async saveGstr3bPastLiabilityBreakup(gstin, period, payload = {}, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const rawBreakup = Array.isArray(payload?.breakup)
      ? payload.breakup
      : (Array.isArray(payload?.liab_breakup)
        ? payload.liab_breakup
        : (Array.isArray(payload) ? payload : []));

    const normalizedBreakup = rawBreakup.map((item) => {
      const retPeriod = item.ret_period || item.liab_period || cleanPeriod;
      const liab = item.liability || item;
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

    const normalizedPayload = {
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      breakup: normalizedBreakup
    };

    const { path } = this.getGstr3bRouteConfig();
    const params = this.gstr3bApiProfile === 'current'
      ? { action: 'RETBKP', gstin: cleanGstin, ret_period: cleanPeriod }
      : {
        action: 'RETBKP',
        aspid: this.getAspid(),
        password: this.getPassword(),
        gstin: cleanGstin,
        username: cleanUser,
        ret_period: cleanPeriod,
        authtoken: cleanToken || ''
      };

    const headers = this.gstr3bApiProfile === 'current'
      ? this.getCurrentGstr3bHeaders(cleanGstin, cleanUser, cleanToken, { gstin: cleanGstin, ret_period: cleanPeriod })
      : this.getLegacyGstr3bHeaders(cleanGstin, cleanPeriod, cleanToken);

    try {
      logger.debug(`TaxPro GSTR-3B RETBKP dispatched for period ${cleanPeriod}`);
      const response = await this.httpClient.put(path, normalizedPayload, { params, headers });
      const data = checkTaxProResponse(response.data, 'saveGstr3bPastLiabilityBreakup');
      const inner = data?.data && typeof data.data === 'object' ? data.data : data;
      const refId = getReferenceId(data, ['reference_id', 'ref_id']) || getReferenceId(inner, ['reference_id', 'ref_id']);

      if (!refId) {
        throw ApiError.providerError(
          'GSTR-3B past liability breakup save response did not include required reference_id.',
          502
        );
      }

      return {
        success: true,
        reference_id: refId,
        ref_id: refId,
        data: inner
      };
    } catch (error) {
      throw handleTaxProError(error, 'saveGstr3bPastLiabilityBreakup');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Ledger & Payments (Challan)                                             */
  /* ---------------------------------------------------------------------- */

  _formatLedgerDateRange(period, options = {}) {
    const frExplicit = typeof options.frDt === 'string' ? options.frDt.trim() : '';
    const toExplicit = typeof options.toDt === 'string' ? options.toDt.trim() : '';
    if (frExplicit && toExplicit) {
      return { frDt: frExplicit, toDt: toExplicit };
    }
    const cleanPeriod = String(period || '').trim();
    if (!isValidPeriod(cleanPeriod)) {
      throw ApiError.validationError('A valid MMYYYY period is required for ledger date range resolution.');
    }
    const month = Number(cleanPeriod.slice(0, 2));
    const year = Number(cleanPeriod.slice(2));
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const mm = String(month).padStart(2, '0');
    return {
      frDt: frExplicit || `01/${mm}/${year}`,
      toDt: toExplicit || `${String(lastDay).padStart(2, '0')}/${mm}/${year}`
    };
  }

  _buildLedgerHeaders(cleanGstin, cleanUser, cleanToken, apiVersion, extra = {}) {
    const ipUsr = this.getIpUsr();
    return {
      'state-cd': cleanGstin.slice(0, 2),
      gstin: cleanGstin,
      username: cleanUser || '',
      api_version: apiVersion,
      password: this.getPassword(),
      aspid: this.getAspid(),
      'auth-token': cleanToken || '',
      txn: crypto.randomUUID().replace(/-/g, '').toLowerCase(),
      ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
      ...extra
    };
  }

  async getCashItcBalance(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    const path = '/taxpayerapi/dec/v0.3/ledgers';

    const params = {
      action: 'BAL',
      gstin: cleanGstin,
      ...(cleanPeriod && isValidPeriod(cleanPeriod) ? { ret_period: cleanPeriod } : {})
    };
    if (this.apiProfile !== 'current') {
      params.aspid = this.getAspid();
      params.username = cleanUser;
      params.authtoken = cleanToken || '';
    }

    const headers = this._buildLedgerHeaders(
      cleanGstin,
      cleanUser,
      cleanToken,
      '0.3',
      cleanPeriod && isValidPeriod(cleanPeriod) ? { ret_period: cleanPeriod } : {}
    );

    try {
      logger.debug(`TaxPro Get Cash & ITC Balance dispatched for GSTIN ${cleanGstin}`);
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getCashItcBalance');
      const payload = data?.data && typeof data.data === 'object' ? data.data : data;

      return {
        success: true,
        data: payload
      };
    } catch (error) {
      throw handleTaxProError(error, 'getCashItcBalance');
    }
  }

  async getCashLedgerDetails(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    if (!cleanToken) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to fetch the electronic cash ledger.');
    }

    const { frDt, toDt } = this._formatLedgerDateRange(period, options);
    const path = '/taxpayerapi/dec/v0.3/ledgers';
    const params = {
      action: 'CASH',
      gstin: cleanGstin,
      fr_dt: frDt,
      to_dt: toDt
    };
    if (this.apiProfile !== 'current') {
      params.aspid = this.getAspid();
      params.username = cleanUser;
      params.authtoken = cleanToken;
    }

    const headers = this._buildLedgerHeaders(cleanGstin, cleanUser, cleanToken, '0.3', {
      fr_dt: frDt,
      to_dt: toDt
    });

    try {
      logger.debug(`TaxPro Get Cash Ledger Details (CASH v0.3) dispatched for GSTIN ${cleanGstin}`, { frDt, toDt });
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getCashLedgerDetails');
      const payload = data?.data && typeof data.data === 'object' ? data.data : data;
      return { success: true, data: payload };
    } catch (error) {
      throw handleTaxProError(error, 'getCashLedgerDetails');
    }
  }

  async getItcLedgerDetails(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    if (!cleanToken) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to fetch the electronic credit ledger.');
    }

    const { frDt, toDt } = this._formatLedgerDateRange(period, options);
    const path = '/taxpayerapi/dec/v0.3/ledgers';
    const params = {
      action: 'ITC',
      gstin: cleanGstin,
      fr_dt: frDt,
      to_dt: toDt
    };
    if (this.apiProfile !== 'current') {
      params.aspid = this.getAspid();
      params.username = cleanUser;
      params.authtoken = cleanToken;
    }

    const headers = this._buildLedgerHeaders(cleanGstin, cleanUser, cleanToken, '0.3', {
      fr_dt: frDt,
      to_dt: toDt
    });

    try {
      logger.debug(`TaxPro Get ITC Ledger Details (ITC v0.3) dispatched for GSTIN ${cleanGstin}`, { frDt, toDt });
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getItcLedgerDetails');
      const payload = data?.data && typeof data.data === 'object' ? data.data : data;
      return { success: true, data: payload };
    } catch (error) {
      throw handleTaxProError(error, 'getItcLedgerDetails');
    }
  }

  async getLiabilityLedgerDetails(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });
    const cleanPeriod = (period || '').trim();

    if (!isValidPeriod(cleanPeriod) && !(options.frDt && options.toDt)) {
      throw ApiError.validationError('A valid MMYYYY period is required to fetch the GSTR-3B liability ledger.');
    }
    if (!cleanToken) {
      throw ApiError.sessionExpired('A current GST Portal auth token is required to fetch the liability ledger. Please verify OTP again.');
    }

    const { frDt, toDt } = this._formatLedgerDateRange(cleanPeriod, options);
    const path = '/taxpayerapi/dec/v2.0/ledgers';
    const params = {
      action: 'TAX',
      gstin: cleanGstin,
      fr_dt: frDt,
      to_dt: toDt,
      ...(cleanPeriod && isValidPeriod(cleanPeriod) ? { ret_period: cleanPeriod } : {})
    };
    if (this.apiProfile !== 'current') {
      params.aspid = this.getAspid();
      params.username = cleanUser;
      params.authtoken = cleanToken;
    }

    const headers = this._buildLedgerHeaders(cleanGstin, cleanUser, cleanToken, '2.0', {
      fr_dt: frDt,
      to_dt: toDt,
      ...(cleanPeriod && isValidPeriod(cleanPeriod) ? { ret_period: cleanPeriod } : {})
    });

    try {
      logger.debug(`TaxPro Get Liability Ledger Details (TAX v2.0) dispatched for GSTIN ${cleanGstin}`, {
        period: cleanPeriod,
        frDt,
        toDt
      });
      const response = await this.httpClient.get(path, { params, headers });
      const data = checkTaxProResponse(response.data, 'getLiabilityLedgerDetails');
      const payload = data?.data && typeof data.data === 'object' ? data.data : data;

      return { success: true, data: payload };
    } catch (error) {
      throw handleTaxProError(error, 'getLiabilityLedgerDetails');
    }
  }

  async generateChallan(payload = {}, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin: payload?.gstin });

    if (!cleanToken) {
      throw ApiError.sessionExpired('Auth token is required to generate a challan. Please verify portal OTP first.');
    }

    const path = '/taxpayerapi/dec/v0.2/payment';

    const params = {
      action: 'GENERATE',
      aspid: this.getAspid(),
      gstin: cleanGstin,
      username: cleanUser,
      authtoken: cleanToken
    };

    const ipUsr = this.getIpUsr();
    const headers = {
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': cleanToken,
      gstin: cleanGstin,
      username: cleanUser || '',
      api_version: '0.2',
      'state-cd': cleanGstin.slice(0, 2),
      ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
      txn: crypto.randomUUID().replace(/-/g, '').toLowerCase(),
      'Content-Type': 'application/json'
    };

    const numChallanAmt = (v) => Math.max(0, Math.round(Number(v || 0)));
    const buildChallanHeadFields = (prefix, { allowFee = false } = {}) => {
      const intr = numChallanAmt(payload[`${prefix}_intr_amt`] ?? payload[`${prefix}_int_amt`]);
      const fee = allowFee ? numChallanAmt(payload[`${prefix}_fee_amt`]) : 0;
      const pen = numChallanAmt(payload[`${prefix}_pen_amt`]);
      const oth = numChallanAmt(payload[`${prefix}_oth_amt`]);
      const explicitMinorSum = intr + fee + pen + oth;
      const tax =
        payload[`${prefix}_tax_amt`] !== undefined
          ? numChallanAmt(payload[`${prefix}_tax_amt`])
          : Math.max(0, numChallanAmt(payload[`${prefix}_tot_amt`]) - explicitMinorSum);
      const tot = tax + explicitMinorSum;
      return {
        tot,
        fields: {
          [`${prefix}_tax_amt`]: tax,
          ...(intr > 0 ? { [`${prefix}_intr_amt`]: intr } : {}),
          ...(fee > 0 ? { [`${prefix}_fee_amt`]: fee } : {}),
          ...(pen > 0 ? { [`${prefix}_pen_amt`]: pen } : {}),
          ...(oth > 0 ? { [`${prefix}_oth_amt`]: oth } : {}),
          [`${prefix}_tot_amt`]: tot
        }
      };
    };

    const cgstHead = buildChallanHeadFields('cgst', { allowFee: true });
    const sgstHead = buildChallanHeadFields('sgst', { allowFee: true });
    const igstHead = buildChallanHeadFields('igst', { allowFee: false });
    const cessHead = buildChallanHeadFields('cess', { allowFee: false });
    const headSum = cgstHead.tot + sgstHead.tot + igstHead.tot + cessHead.tot;
    if (!Number.isFinite(headSum) || headSum <= 0) {
      throw ApiError.validationError('Challan amount must be greater than ₹0.');
    }
    if (payload.total_amt !== undefined && Math.round(Number(payload.total_amt)) !== headSum) {
      throw ApiError.validationError('Challan total_amt must equal the sum of CGST, SGST, IGST, and Cess amounts.');
    }
    const totalAmt = headSum;

    const requestBody = {
      gstin: cleanGstin,
      payment_mod: payload.payment_mod || 'NER',
      chln_rsn: payload.chln_rsn || 'AOP',
      ...(payload.chln_prd ? { chln_prd: payload.chln_prd } : {}),
      ...cgstHead.fields,
      ...sgstHead.fields,
      ...igstHead.fields,
      ...cessHead.fields,
      total_amt: totalAmt
    };

    try {
      logger.debug(`TaxPro Generate Challan dispatched for GSTIN ${cleanGstin}, total: ${totalAmt}`);
      const response = await this.httpClient.post(path, requestBody, { params, headers });
      const data = checkTaxProResponse(response.data, 'generateChallan');
      const inner = data?.data && typeof data.data === 'object' ? data.data : data;

      return {
        success: true,
        cpin: inner.cpin || inner.CPIN || data.cpin,
        chln_cre_dt: inner.chln_cre_dt || data.chln_cre_dt,
        chln_exp_dt: inner.chln_exp_dt || data.chln_exp_dt,
        status: inner.status || data.status || 'CREATED',
        total_amt: inner.total_amt || data.total_amt || totalAmt,
        total_amt_word: inner.total_amt_word || data.total_amt_word || '',
        data: inner
      };
    } catch (error) {
      throw handleTaxProError(error, 'generateChallan');
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Notices: TaxPro Notice API v1.0 (NOTCELIST & NOTCEDETAILS)             */
  /* ---------------------------------------------------------------------- */

  _buildNoticeRequestConfig(gstin, action, options = {}, extraParams = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: cleanToken } = this._identity(options, { gstin });

    if (!cleanToken) {
      throw ApiError.sessionExpired('Active GST Portal session is required to fetch notices. Please verify OTP first.');
    }

    const params = {
      action,
      aspid: this.getAspid(),
      password: this.getPassword(),
      gstin: cleanGstin,
      username: cleanUser,
      authtoken: cleanToken,
      ...extraParams
    };

    const txn = crypto.randomUUID().replace(/-/g, '').toLowerCase();
    const stateCd = cleanGstin.slice(0, 2);
    const ipUsr = this.getIpUsr();

    const headers = this.apiProfile === 'current'
      ? {
        'state-cd': stateCd,
        gstin: cleanGstin,
        username: cleanUser,
        api_version: '1.0',
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': cleanToken,
        txn,
        ...(ipUsr ? { 'ip-usr': ipUsr } : {})
      }
      : {
        aspid: this.getAspid(),
        password: this.getPassword(),
        'auth-token': cleanToken,
        txn
      };

    return { cleanGstin, cleanUser, cleanToken, stateCd, ipUsr, extraParams, action, params, headers };
  }

  async _dispatchNoticeGet(configOrParams, maybeHeadersOrOp, maybeOperationName) {
    const config = configOrParams && configOrParams.params && configOrParams.headers
      ? configOrParams
      : {
        cleanGstin: String(configOrParams?.gstin || '').trim().toUpperCase(),
        cleanUser: String(configOrParams?.username || '').trim(),
        cleanToken: String(maybeHeadersOrOp?.['auth-token'] || configOrParams?.authtoken || '').trim(),
        stateCd: String(configOrParams?.gstin || '').trim().slice(0, 2),
        ipUsr: this.getIpUsr(),
        extraParams: {},
        action: configOrParams?.action || 'NOTCELIST',
        params: configOrParams,
        headers: maybeHeadersOrOp || {}
      };
    const operationName = typeof maybeHeadersOrOp === 'string'
      ? maybeHeadersOrOp
      : (maybeOperationName || 'getNoticeList');

    const { cleanGstin, cleanUser, cleanToken, stateCd, ipUsr, extraParams, action, params, headers } = config;
    const isCurrentProfile = this.apiProfile === 'current';
    const buildTxn = () => crypto.randomUUID().replace(/-/g, '').toLowerCase();

    const buildLedgerStyleHeaders = () => ({
      'state-cd': stateCd,
      gstin: cleanGstin,
      api_version: '1.0',
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': cleanToken,
      txn: buildTxn()
    });

    const buildFullHeaders = () => ({
      'state-cd': stateCd,
      gstin: cleanGstin,
      username: cleanUser,
      api_version: '1.0',
      aspid: this.getAspid(),
      password: this.getPassword(),
      'auth-token': cleanToken,
      txn: buildTxn(),
      ...(ipUsr ? { 'ip-usr': ipUsr } : {})
    });

    const candidates = [
      {
        label: 'table-v1-notices',
        path: '/taxpayerapi/v1.0/notices',
        buildRequest: async () => {
          if (this.gspSession && typeof this.gspSession.getHeaders === 'function' && this.gspSession.privateKeyPath) {
            try {
              const gspHeaders = await this.gspSession.getHeaders();
              return {
                params: {
                  action,
                  ...extraParams
                },
                headers: {
                  ...gspHeaders,
                  'state-cd': stateCd,
                  gstin: cleanGstin,
                  username: cleanUser,
                  api_version: '1.0',
                  'auth-token': cleanToken
                }
              };
            } catch (gspErr) {
              logger.warn(`TaxPro ${operationName} GSP session unavailable for /taxpayerapi/v1.0/notices: ${gspErr.message}`);
            }
          }
          return { params, headers: buildFullHeaders() };
        }
      },
      {
        label: 'dec-returns-primary',
        path: '/taxpayerapi/dec/v1.0/returns/notices',
        buildRequest: async () => ({ params, headers })
      },
      {
        label: 'dec-notices-alt',
        path: '/taxpayerapi/dec/v1.0/notices',
        buildRequest: async () => ({
          params,
          headers: isCurrentProfile ? buildFullHeaders() : buildLedgerStyleHeaders()
        })
      }
    ];

    if (this._preferredNoticeCandidateLabel) {
      const idx = candidates.findIndex((c) => c.label === this._preferredNoticeCandidateLabel);
      if (idx > 0) {
        const [preferred] = candidates.splice(idx, 1);
        candidates.unshift(preferred);
      }
    }

    let lastError = null;
    const failedPaths = new Set();

    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      if (failedPaths.has(candidate.path)) {
        continue;
      }

      let reqConfig = null;
      try {
        reqConfig = await candidate.buildRequest();
        const response = await this.httpClient.get(candidate.path, reqConfig);
        const data = checkTaxProResponse(response.data, operationName);
        this._preferredNoticeCandidateLabel = candidate.label;
        const payload = data?.data && typeof data.data === 'object' ? data.data : data;
        return { success: true, data: payload, raw: data };
      } catch (error) {
        lastError = error;
        const status = error?.response?.status;
        const errCd = getErrCd(error);
        const isPathMissing = status === 404 || status === 405 || errCd === 'GEN4040';
        const isGatewayOrHeaderMismatch =
          isPathMissing ||
          errCd === 'GEN5001' ||
          errCd === 'GSTNBadRequest';

        // Business/data responses from GSTN confirm this route & headers work — lock it in and do not probe fallbacks.
        const effectiveStatus = status || error?.statusCode;
        if (!isGatewayOrHeaderMismatch && effectiveStatus && effectiveStatus < 500) {
          this._preferredNoticeCandidateLabel = candidate.label;
        }

        if (isPathMissing) {
          failedPaths.add(candidate.path);
          if (this._preferredNoticeCandidateLabel === candidate.label) {
            this._preferredNoticeCandidateLabel = null;
          }
        }

        const alreadyConfirmedPreferred =
          errCd === 'GSTNBadRequest' &&
          this._preferredNoticeCandidateLabel === candidate.label;

        const hasRemaining = candidates.slice(i + 1).some((c) => !failedPaths.has(c.path));
        if (isGatewayOrHeaderMismatch && !alreadyConfirmedPreferred && hasRemaining) {
          logger.warn(
            `TaxPro ${operationName} candidate [${candidate.label}] ${candidate.path} rejected (${errCd || status}); trying fallback`,
            {
              headersSent: formatSafeHeaderDiagnostics(reqConfig?.headers),
              paramKeys: Object.keys(reqConfig?.params || {})
            }
          );
          continue;
        }
        throw handleTaxProError(error, operationName);
      }
    }

    throw handleTaxProError(lastError, operationName);
  }

  /**
   * Fetch GST Portal notices (GET action=NOTCELIST; optional DD/MM/YYYY date filter).
   */
  async getNoticeList(gstin, options = {}) {
    const rawDate = options.date !== undefined && options.date !== null ? String(options.date).trim() : '';
    if (rawDate && !/^\d{2}[-/]\d{2}[-/]\d{4}$/.test(rawDate)) {
      throw ApiError.validationError('Notice filter date must be in DD-MM-YYYY or DD/MM/YYYY format.');
    }

    const config = this._buildNoticeRequestConfig(
      gstin,
      'NOTCELIST',
      options,
      rawDate ? { date: rawDate.replace(/-/g, '/') } : {}
    );

    logger.debug(`TaxPro getNoticeList (NOTCELIST) dispatched for GSTIN ${config.cleanGstin}`);
    return this._dispatchNoticeGet(config, 'getNoticeList');
  }

  /**
   * Fetch full details for a single GST Portal notice (GET action=NOTCEDETAILS, mandatory refid).
   */
  async getNoticeDetails(gstin, refid, options = {}) {
    const cleanRefId = String(refid ?? options.refid ?? '').trim();
    if (!cleanRefId || !/^[A-Za-z0-9_./:-]{1,100}$/.test(cleanRefId)) {
      throw ApiError.validationError('A valid notice reference ID (refid) is required to fetch notice details.');
    }

    const config = this._buildNoticeRequestConfig(
      gstin,
      'NOTCEDETAILS',
      options,
      { refId: cleanRefId }
    );

    logger.debug(`TaxPro getNoticeDetails (NOTCEDETAILS) dispatched for GSTIN ${config.cleanGstin}`);
    return this._dispatchNoticeGet(config, 'getNoticeDetails');
  }

  /* ---------------------------------------------------------------------- */
  /* GSTR-2X (TDS & TCS Credit Received)                                    */
  /* ---------------------------------------------------------------------- */

  _buildGstr2xHeaders(gstin, period, username, token, apiVersion = '2.1') {
    const { aspid, password } = this._requireAsp();
    const cleanGstin = String(gstin || '').trim().toUpperCase();
    const stateCd = cleanGstin.slice(0, 2);
    const ipUsr = this.getIpUsr();
    const txn = crypto.randomUUID().replace(/-/g, '').toLowerCase();

    return {
      aspid,
      password,
      'auth-token': token,
      authtoken: token,
      gstin: cleanGstin,
      ...(username ? { username } : {}),
      ret_period: period,
      'state-cd': stateCd,
      api_version: apiVersion,
      userrole: 'GSTR2X',
      rtn_typ: 'GSTR2X',
      txn,
      ...(ipUsr ? { 'ip-usr': ipUsr } : {}),
      'Content-Type': 'application/json'
    };
  }

  async getGstr2xData(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token: initialToken } = this._identity(options, { gstin });

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to fetch GSTR-2X TDS/TCS credit.');
    }

    let token = initialToken;
    if (!token) {
      throw ApiError.sessionExpired('Active GST Portal OTP session is required to fetch TDS/TCS credit (GSTR-2X).');
    }

    const cleanPeriod = String(period).trim();
    const recType = options.recType || options.rec_type ? String(options.recType || options.rec_type).trim().toUpperCase() : '';
    const fromTime = options.fromTime || options.from_time ? String(options.fromTime || options.from_time).trim() : '';

    if (recType && !['TDS', 'TCS'].includes(recType)) {
      throw ApiError.validationError('GSTR-2X rec_type must be either TDS or TCS.');
    }

    const candidates = [
      { path: '/taxpayerapi/dec/v2.1/returns/tdstcscredit', apiVersion: '2.1' },
      { path: '/taxpayerapi/dec/v2.0/returns/tdstcscredit', apiVersion: '2.0' }
    ];
    if (this._preferredGstr2xReadPath) {
      const idx = candidates.findIndex((c) => c.path === this._preferredGstr2xReadPath);
      if (idx > 0) {
        const [pref] = candidates.splice(idx, 1);
        candidates.unshift(pref);
      }
    }

    const buildParams = (authToken) => ({
      action: 'TDSTCS',
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      ...(recType ? { rec_type: recType } : {}),
      ...(fromTime ? { from_time: fromTime } : {}),
      ...(this.apiProfile === 'current'
        ? {}
        : {
          aspid: this.getAspid(),
          username: cleanUser,
          authtoken: authToken
        })
    });

    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      let retriedTokenRefresh = false;

      while (true) {
        try {
          logger.debug(`TaxPro GSTR-2X TDSTCS dispatched via ${cand.path} for ${cleanPeriod}`);
          const response = await this.httpClient.get(cand.path, {
            params: buildParams(token),
            headers: this._buildGstr2xHeaders(cleanGstin, cleanPeriod, cleanUser, token, cand.apiVersion)
          });
          const data = checkTaxProResponse(response.data, 'getGstr2xData');
          this._preferredGstr2xReadPath = cand.path;
          const payload = data?.data && typeof data.data === 'object' ? data.data : data;
          return {
            success: true,
            empty: false,
            data: payload,
            raw: data
          };
        } catch (error) {
          lastError = error;
          const status = error?.response?.status;
          const errCd = getErrCd(error);

          if (!retriedTokenRefresh && SESSION_ERROR_CODES.includes(errCd) && cleanUser && token) {
            retriedTokenRefresh = true;
            try {
              const refreshRes = await this.refreshToken(cleanGstin, cleanUser, token);
              if (refreshRes?.token && refreshRes.token !== token) {
                token = refreshRes.token;
                this._setActiveToken(cleanGstin, cleanUser, token);
                continue;
              }
            } catch {
              // Fall through to error handling
            }
          }

          if (['RET13509', 'RET13510', 'RET09001', 'GEN20001', 'RT-2X001', 'RT-2X002'].includes(errCd)) {
            this._preferredGstr2xReadPath = cand.path;
            return {
              success: true,
              empty: true,
              data: {
                req_time: '',
                tds: [],
                tdsa: [],
                tcs: [],
                tcsa: [],
                summary: null
              },
              raw: error?.response?.data || null
            };
          }

          const isMissingRoute = status === 404 || status === 405 || errCd === 'GEN4040';
          if (isMissingRoute && i < candidates.length - 1) {
            break;
          }

          throw handleTaxProError(error, 'getGstr2xData');
        }
      }
    }

    throw handleTaxProError(lastError, 'getGstr2xData');
  }

  async saveGstr2x(payload, options = {}) {
    const period = options.period || payload?.fp;
    const { gstin: cleanGstin, username: cleanUser, token } = this._identity(options, { gstin: payload?.gstin });

    if (!isValidPeriod(period)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to save GSTR-2X.');
    }

    if (!token) {
      throw ApiError.sessionExpired('Active GST Portal OTP session is required to save GSTR-2X.');
    }

    const cleaned = cleanSaveValue(payload);
    if (!isPlainObject(cleaned) || Object.keys(cleaned).length === 0) {
      throw ApiError.validationError('GSTR-2X save payload must be a valid JSON object.');
    }

    if (cleaned.gstin && String(cleaned.gstin).toUpperCase() !== cleanGstin) {
      throw ApiError.validationError('GSTR-2X payload GSTIN does not match active GSTIN.');
    }
    if (cleaned.fp && String(cleaned.fp).trim() !== String(period).trim()) {
      throw ApiError.validationError('GSTR-2X payload financial period (fp) does not match return period.');
    }

    const cleanPeriod = String(period).trim();
    const candidates = [
      { path: '/taxpayerapi/dec/v2.1/returns/gstr2x', apiVersion: '2.1' },
      { path: '/taxpayerapi/dec/v2.0/returns/gstr2x', apiVersion: '2.0' }
    ];
    if (this._preferredGstr2xSavePath) {
      const idx = candidates.findIndex((c) => c.path === this._preferredGstr2xSavePath);
      if (idx > 0) {
        const [pref] = candidates.splice(idx, 1);
        candidates.unshift(pref);
      }
    }

    const params = {
      action: 'RETSAVE',
      gstin: cleanGstin,
      ret_period: cleanPeriod,
      ...(this.apiProfile === 'current'
        ? {}
        : {
          aspid: this.getAspid(),
          username: cleanUser,
          authtoken: token
        })
    };

    let lastError = null;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      const headers = this._buildGstr2xHeaders(cleanGstin, cleanPeriod, cleanUser, token, cand.apiVersion);
      try {
        logger.debug(`TaxPro GSTR-2X RETSAVE dispatched via ${cand.path} for period ${cleanPeriod}`);
        let response;
        try {
          response = await this.httpClient.put(cand.path, cleaned, { params, headers, timeout: this.saveTimeoutMs });
        } catch (putErr) {
          if (putErr?.response?.status === 405) {
            response = await this.httpClient.post(cand.path, cleaned, { params, headers, timeout: this.saveTimeoutMs });
          } else {
            throw putErr;
          }
        }
        const data = checkTaxProResponse(response.data, 'saveGstr2x');
        const refId = requireReferenceId(data, 'TaxPro GSTR-2X RETSAVE');
        this._preferredGstr2xSavePath = cand.path;
        return {
          success: true,
          reference_id: refId,
          ref_id: refId,
          data
        };
      } catch (error) {
        lastError = error;
        const status = error?.response?.status;
        const errCd = getErrCd(error);
        const isMissingRoute = status === 404 || status === 405 || errCd === 'GEN4040';
        if (isMissingRoute && i < candidates.length - 1) {
          continue;
        }
        throw handleTaxProError(error, 'saveGstr2x');
      }
    }

    throw handleTaxProError(lastError, 'saveGstr2x');
  }

  async fileGstr2x(gstin, period, options = {}) {
    const { gstin: cleanGstin, username: cleanUser, token } = this._identity(options, { gstin });
    const cleanPeriod = String(period || '').trim();

    if (!isValidPeriod(cleanPeriod)) {
      throw ApiError.validationError('A valid MMYYYY return period is required to file GSTR-2X.');
    }

    if (!token) {
      throw ApiError.sessionExpired('Active GST Portal OTP session is required to file GSTR-2X.');
    }

    const cleanPan = String(options.pan || '').trim().toUpperCase();
    const cleanOtp = String(options.otp || '').trim();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(cleanPan)) {
      throw ApiError.validationError('A valid 10-character PAN is required for GSTR-2X EVC filing.');
    }
    if (!/^[A-Za-z0-9]{4,8}$/.test(cleanOtp)) {
      throw ApiError.validationError('A valid 4-8 character EVC OTP is required for GSTR-2X filing.');
    }

    let summaryData = options.summaryData || options.summary || null;
    if (!summaryData) {
      const liveData = await this.getGstr2xData(cleanGstin, cleanPeriod, {
        username: cleanUser,
        token
      });
      summaryData = liveData?.data;
    }

    const bodyObj = buildGstr2xRetFileBody(summaryData, cleanGstin, cleanPeriod);
    const requestBody = JSON.stringify(bodyObj);

    const routes = [
      { path: '/taxpayerapi/dec/v2.1/returns/gstr2x/file', method: 'post', apiVersion: '2.1' },
      { path: '/taxpayerapi/dec/v2.1/returns/gstr2x', method: 'post', apiVersion: '2.1' },
      { path: '/taxpayerapi/dec/v2.0/returns/gstr2x', method: 'post', apiVersion: '2.0' }
    ];
    if (this._preferredGstr2xFileRoute) {
      const idx = routes.findIndex((r) => r.path === this._preferredGstr2xFileRoute);
      if (idx > 0) {
        const [pref] = routes.splice(idx, 1);
        routes.unshift(pref);
      }
    }

    const envMode = process.env.TAXPRO_EVC_ENCODING || process.env.TAXPRO_EVC_SIGN_MODE;
    const candidateModes = options.evcMode
      ? [options.evcMode]
      : (envMode ? [envMode] : ['double', 'raw']);

    const { aspid } = this._requireAsp();
    const sid = `${cleanPan}|${cleanOtp}`;

    const preFileStep = String(process.env.TAXPRO_GSTR2X_PRE_FILE_STEP || 'auto').trim().toLowerCase();
    let hasAutoProceeded = false;

    const runGstr2xProceed = async () => {
      const procRes = await this.proceedToFile(cleanPeriod, {
        gstin: cleanGstin,
        username: cleanUser,
        token,
        returnType: 'GSTR2X',
        form_no: 'GSTR2X',
        payload: bodyObj
      });
      const procRefId = procRes?.reference_id || procRes?.ref_id;
      if (procRefId && procRes?.isSync !== 'Y' && typeof this.trackStatus === 'function') {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await this.trackStatus(procRefId, {
          gstin: cleanGstin,
          username: cleanUser,
          token,
          period: cleanPeriod,
          returnType: 'GSTR2X'
        }).catch(() => null);
      }
      hasAutoProceeded = true;
    };

    if (preFileStep === 'proceed') {
      await runGstr2xProceed();
    }

    let lastError = null;
    for (let rIdx = 0; rIdx < routes.length; rIdx += 1) {
      const route = routes[rIdx];
      for (let mIdx = 0; mIdx < candidateModes.length; mIdx += 1) {
        const mode = candidateModes[mIdx];
        const sign = computeTaxProEvcSignature(requestBody, cleanPan, cleanOtp, mode);
        const params = {
          action: 'RETFILE',
          gstin: cleanGstin,
          ret_period: cleanPeriod,
          st: options.mode || 'EVC',
          sid,
          sign,
          ...(this.apiProfile === 'current'
            ? {}
            : {
              aspid,
              username: cleanUser,
              authtoken: token
            })
        };
        const headers = this._buildGstr2xHeaders(cleanGstin, cleanPeriod, cleanUser, token, route.apiVersion);

        try {
          logger.debug(`TaxPro GSTR-2X RETFILE dispatched via ${route.path} (period: ${cleanPeriod}, mode: ${mode})`);
          const response = await this.httpClient[route.method](route.path, requestBody, {
            params,
            headers,
            timeout: this.fileTimeoutMs,
            transformRequest: [(data) => data]
          });
          const data = checkTaxProResponse(response.data, 'fileGstr2x');
          const ackNum = String(data?.ack_num || data?.data?.ack_num || data?.arn || data?.data?.arn || '').trim();
          if (!ackNum) {
            const unconfirmed = ApiError.providerError(
              'TaxPro GSTR-2X RETFILE response did not include the required acknowledgement number.',
              502
            );
            unconfirmed.pendingVerification = true;
            throw unconfirmed;
          }

          this._preferredGstr2xFileRoute = route.path;
          return {
            success: true,
            arn: ackNum,
            ack_num: ackNum,
            data
          };
        } catch (error) {
          lastError = error;
          const status = error?.response?.status;
          const errCd = getErrCd(error);
          const isMissingRoute = status === 404 || status === 405 || errCd === 'GEN4040';
          if (isMissingRoute && rIdx < routes.length - 1) {
            break;
          }

          const mapped = handleTaxProError(error, 'fileGstr2x');
          if (mapped.errorCd === 'RT_FIL_10' && !hasAutoProceeded) {
            logger.info(`GST portal requested GSTR-2X proceed step (RT_FIL_10) for [${cleanGstin} - ${cleanPeriod}]. Running RETNEWPTF before retry...`);
            await runGstr2xProceed();
            mIdx -= 1;
            continue;
          }
          if ((mapped.errorCd === 'RET13507' || mapped.errorCd === 'RT-2X007') && mIdx < candidateModes.length - 1) {
            continue;
          }

          const netCode = error?.code;
          if (
            netCode === 'ECONNABORTED' ||
            netCode === 'ETIMEDOUT' ||
            (typeof status === 'number' && status >= 500) ||
            error?.pendingVerification
          ) {
            mapped.pendingVerification = true;
          }
          throw mapped;
        }
      }
    }

    throw handleTaxProError(lastError, 'fileGstr2x');
  }
}

function buildGstr2xRetFileBody(summaryData, gstin, period) {
  const cleanGstin = String(gstin || summaryData?.gstin || '').trim().toUpperCase();
  const cleanPeriod = String(period || summaryData?.ret_period || '').trim();

  const normalizeBucket = (bucket = {}) => ({
    tot_count: Number(bucket?.tot_count || 0),
    tot_samt: Number(bucket?.tot_samt || 0),
    tot_camt: Number(bucket?.tot_camt || 0),
    tot_amt: Number(bucket?.tot_amt || 0),
    tot_iamt: Number(bucket?.tot_iamt || 0)
  });

  const normalizeSection = (sec) => ({
    rejected: normalizeBucket(sec?.rejected),
    accepted: normalizeBucket(sec?.accepted)
  });

  const src = summaryData?.summary && typeof summaryData.summary === 'object'
    ? summaryData.summary
    : (summaryData || {});
  const chksum = String(src.chksum || summaryData?.chksum || '').trim();

  return {
    ret_period: cleanPeriod,
    tds: normalizeSection(src.tds),
    tcs: normalizeSection(src.tcs),
    tdsa: normalizeSection(src.tdsa),
    tcsa: normalizeSection(src.tcsa),
    gstin: cleanGstin,
    ...(chksum ? { chksum } : {})
  };
}

const defaultTaxProInstance = new TaxProProvider();

defaultTaxProInstance.TaxProProvider = TaxProProvider;
defaultTaxProInstance.SESSION_ERROR_CODES = SESSION_ERROR_CODES;
defaultTaxProInstance.PERIOD_PLACEMENT = PERIOD_PLACEMENT;
defaultTaxProInstance.OK_SHAPE = OK_SHAPE;
defaultTaxProInstance.checkTaxProResponse = checkTaxProResponse;
defaultTaxProInstance.mapTaxProErrorCode = mapTaxProErrorCode;
defaultTaxProInstance.handleTaxProError = handleTaxProError;
defaultTaxProInstance.getErrCd = getErrCd;
defaultTaxProInstance.formatSafeHeaderDiagnostics = formatSafeHeaderDiagnostics;
defaultTaxProInstance.computeTaxProEvcSignature = computeTaxProEvcSignature;
defaultTaxProInstance.buildGstr1RetFileBody = buildGstr1RetFileBody;
defaultTaxProInstance.buildGstr2xRetFileBody = buildGstr2xRetFileBody;
defaultTaxProInstance.buildGstr3bRetFileBody = buildGstr3bRetFileBody;
defaultTaxProInstance.cleanSaveValue = cleanSaveValue;
defaultTaxProInstance.validateGstr1SummaryResponse = validateGstr1SummaryResponse;
defaultTaxProInstance.maskSensitive = maskSensitive;
defaultTaxProInstance.hasPositivePditc = hasPositivePditc;

module.exports = defaultTaxProInstance;
module.exports.TaxProProvider = TaxProProvider;
module.exports.SESSION_ERROR_CODES = SESSION_ERROR_CODES;
module.exports.PERIOD_PLACEMENT = PERIOD_PLACEMENT;
module.exports.OK_SHAPE = OK_SHAPE;
module.exports.checkTaxProResponse = checkTaxProResponse;
module.exports.mapTaxProErrorCode = mapTaxProErrorCode;
module.exports.handleTaxProError = handleTaxProError;
module.exports.getErrCd = getErrCd;
module.exports.formatSafeHeaderDiagnostics = formatSafeHeaderDiagnostics;
module.exports.computeTaxProEvcSignature = computeTaxProEvcSignature;
module.exports.buildGstr2xRetFileBody = buildGstr2xRetFileBody;
module.exports.buildGstr3bRetFileBody = buildGstr3bRetFileBody;
module.exports.maskSensitive = maskSensitive;
module.exports.hasPositivePditc = hasPositivePditc;
