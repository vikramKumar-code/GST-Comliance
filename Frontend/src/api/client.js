import axios from 'axios';

/* -------------------------------------------------------------------------- */
/* Base URL config                                                            */
/* -------------------------------------------------------------------------- */

const envBaseUrl =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL;

const pageOrigin =
  typeof window !== 'undefined' ? window.location?.origin : '';
const isRemotePage =
  Boolean(
    pageOrigin &&
    !['localhost', '127.0.0.1'].includes(window.location.hostname)
  );
const isLoopbackApi =
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(envBaseUrl || '');

const rawBaseUrl =
  isRemotePage && isLoopbackApi
    ? pageOrigin
    : envBaseUrl || (isRemotePage ? pageOrigin : 'http://localhost:4000');

export const BACKEND_BASE_URL = rawBaseUrl.replace(/\/api\/?$/, '');
export const API_BASE_URL = `${BACKEND_BASE_URL}/api`;

/* -------------------------------------------------------------------------- */
/* Timeout config                                                             */
/* -------------------------------------------------------------------------- */

function toPositiveNumber(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

/**
 * General API timeout.
 * Keep this reasonable for normal CRUD/list APIs.
 */
export const DEFAULT_TIMEOUT_MS = toPositiveNumber(
  import.meta.env.VITE_API_TIMEOUT_MS,
  90000
);

/**
 * GST filing/save/offset/nil timeout.
 * Must be greater than backend GST_FILING_ROUTE_TIMEOUT_MS.
 *
 * Backend default filing timeout is commonly 120000 ms.
 * Frontend default is kept 180000 ms for safety.
 */
export const FILING_TIMEOUT_MS = toPositiveNumber(
  import.meta.env.VITE_GST_FILING_TIMEOUT_MS,
  180000
);

/**
 * Upload/import timeout.
 * Excel/CSV bulk imports can be heavier than normal JSON APIs.
 */
export const UPLOAD_TIMEOUT_MS = toPositiveNumber(
  import.meta.env.VITE_UPLOAD_TIMEOUT_MS,
  180000
);

/* -------------------------------------------------------------------------- */
/* Friendly error messages                                                    */
/* -------------------------------------------------------------------------- */

const FRIENDLY_ERROR_MESSAGES = {
  INVALID_GSTIN: 'Please enter a valid 15-character GSTIN (e.g., 27AABCU9603R1ZM).',
  VALIDATION_ERROR: 'Please review the highlighted fields and check your entries.',
  BAD_REQUEST: 'Some information appears invalid or incomplete. Please check your entries and try again.',
  OTP_INVALID: 'That OTP appears invalid or has expired. Please check the digits or request a new OTP.',
  SESSION_EXPIRED: 'Your session has expired. Please log in or verify OTP again to continue.',
  UNAUTHORIZED: 'Your session has expired. Please log in again to continue.',
  FORBIDDEN: 'You do not have permission to perform this action. Contact your workspace administrator.',
  NOT_FOUND: 'The requested record could not be found.',
  CONFLICT: 'This entry conflicts with an existing record. Please review and try again.',
  DATA_NOT_AVAILABLE: 'Return data for this tax period is not available yet. Try another month.',
  RATE_LIMITED: 'Too many requests in a short time. Please wait a moment before trying again.',
  PROVIDER_AUTH:
    'Unable to authorize with the GST portal. Please confirm your GST portal username matches this GSTIN and API access is enabled.',
  PROVIDER_ERROR:
    'The GST portal could not complete this request right now. Please verify the return status or try again shortly.',
  PROVIDER_DOWN: 'The GST portal service is temporarily unavailable. Please try again in a few minutes.',
  SERVER_ERROR: 'We ran into a temporary server issue. Please wait a moment and try again.',
  REQUEST_TIMEOUT:
    'The request took longer than expected to respond. Please check the current status before retrying.',
  TIMEOUT: 'The request timed out. Please try again.',
  NETWORK_ERROR: 'Unable to connect to the server. Please check your internet connection and try again.',
  REQUEST_CANCELED: 'The request was canceled.'
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Generate a request id compatible with backend X-Request-Id.
 */
export function newRequestId() {
  if (
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Generate backend-valid idempotency key.
 *
 * Backend regex:
 * /^[A-Za-z0-9:_-]{8,128}$/
 *
 * Usage:
 * makeIdempotencyKey('gstr1-file', period, userId)
 */
export function makeIdempotencyKey(prefix, ...parts) {
  const safePart = (value) =>
    String(value ?? '')
      .trim()
      .replace(/[^A-Za-z0-9:_-]/g, '')
      .slice(0, 40);

  const segments = [safePart(prefix), ...parts.map(safePart)].filter(Boolean);

  if (!segments.length) {
    segments.push('gst');
  }

  const uniqueSuffix = `${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;

  let key = [...segments, uniqueSuffix].join(':');

  if (key.length < 8) {
    key = `${key}:${uniqueSuffix}`;
  }

  if (key.length > 128) {
    key = key.slice(0, 128);
  }

  return key;
}

/**
 * Extract rate-limit metadata from response headers.
 */
function getRateLimitInfo(headers = {}) {
  const getHeader = (name) => {
    const lower = String(name).toLowerCase();
    return (
      headers?.[lower] ??
      headers?.[name] ??
      headers?.get?.(lower) ??
      headers?.get?.(name) ??
      undefined
    );
  };

  const retryAfterRaw = getHeader('retry-after');
  const limitRaw =
    getHeader('ratelimit-limit') ??
    getHeader('x-ratelimit-limit');
  const remainingRaw =
    getHeader('ratelimit-remaining') ??
    getHeader('x-ratelimit-remaining');
  const resetRaw =
    getHeader('ratelimit-reset') ??
    getHeader('x-ratelimit-reset');

  const toNumberOrNull = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  return {
    retryAfterSeconds: toNumberOrNull(retryAfterRaw),
    limit: toNumberOrNull(limitRaw),
    remaining: toNumberOrNull(remainingRaw),
    resetUnixSeconds: toNumberOrNull(resetRaw)
  };
}

/**
 * URL patterns that should use longer filing timeout.
 */
const FILING_URL_RE =
  /\/returns\/(?:gstr1|gstr3b)\/(?:prepare-filing|file-evc)|\/returns\/nil-file|\/returns\/(?:gstr1|gstr3b)\/(?:save|offset)|\/returns\/generate-summary/i;

const UPLOAD_URL_RE =
  /\/(?:invoices|bills|items)\/import|\/(?:upload|excel)|\/imports?\//i;

function resolveRequestTimeout(config) {
  if (config?.timeout !== undefined && config.timeout !== null) {
    return config.timeout;
  }

  const url = String(config?.url || '');

  if (FILING_URL_RE.test(url)) {
    return FILING_TIMEOUT_MS;
  }

  if (UPLOAD_URL_RE.test(url)) {
    return UPLOAD_TIMEOUT_MS;
  }

  return DEFAULT_TIMEOUT_MS;
}

function mapProviderErrorMessage(errorData, fallbackMessage) {
  const providerMessage = errorData?.message;
  const genericProviderMessage =
    'Could not complete the request. Please try again.';

  const errCd = errorData?.error_cd || errorData?.errorCd;

  if (errCd === 'AUTH4038' || errCd === 'GSP052A' || errCd === 'GSP102') {
    return 'Your GST Portal session has expired or was not found. Please reconnect your portal session with a fresh OTP.';
  }

  if (errCd === 'AUTH4033') {
    return 'Your GST Portal OTP session has expired or is invalid. Please request a fresh OTP and verify again.';
  }

  if (errCd === 'OTP0010') {
    return 'This PAN does not belong to an authorized signatory for the GSTIN. Please enter the personal PAN of a designated Director or Partner.';
  }

  if (errCd === 'RET11406' || errCd === 'RET11404') {
    return 'The GST portal is still preparing your return summary. Please wait 1–2 minutes and try again.';
  }

  if (errCd === 'RETFILE01' || errCd === 'RET11407') {
    return 'The EVC OTP entered is incorrect. Please check the 6-digit code sent to your registered mobile and try again.';
  }

  if (errCd === 'RETFILE02') {
    return 'Your EVC OTP has expired. Please request a fresh EVC OTP to complete filing.';
  }

  if (errCd === 'RET01202') {
    return 'The previous period return is still pending on the GST portal. GST rules require filing earlier periods first.';
  }

  if (errCd === 'GSP101') {
    return 'The GST portal could not accept these return parameters. Please review your period and filing details.';
  }

  if (errCd === 'AUTH4037') {
    return 'API Access is not enabled for this GST portal username. Enable it under My Profile > Manage API Access on gst.gov.in.';
  }

  if (errCd === 'GSP500' || errCd === 'SYS500') {
    return 'The government GST portal is temporarily undergoing maintenance. Please retry in a few minutes.';
  }

  if (errCd === 'GSTNBadRequest') {
    if (providerMessage && providerMessage !== genericProviderMessage) {
      return providerMessage;
    }
    return 'The GST portal could not process this request. Please verify your active OTP session, API Access, and return period.';
  }

  if (errCd === 'EXEC2003' || errCd === 'GSTN-EXEC2003') {
    return 'The government GST portal timed out while processing this step. Please wait 1–2 minutes, verify your session, and try again.';
  }

  const preserveSpecificOffsetMessage = new Set([
    'RT-3BAS1029',
    'RT-3BAS1069',
    'RT-3BAS1070',
    'RT-3BAS1079',
    'RT-3BAS1108',
    'RT-3BAS1109',
    'RT-3BGC-9017',
    'LG9017',
    'CASH_LEDGER_SHORTFALL',
    'ITC_LEDGER_SHORTFALL',
    'OFFSET_LIABILITY_MISMATCH',
    'RULE_88A_VIOLATION',
    'RULE_86A_BLOCKED_ITC'
  ]);

  if (errCd && preserveSpecificOffsetMessage.has(String(errCd)) && providerMessage && providerMessage !== genericProviderMessage) {
    return providerMessage;
  }

  if (errCd && (String(errCd).startsWith('RT-3BAS') || String(errCd).startsWith('RT-3BGC'))) {
    return 'The GST portal reported a temporary GSTR-3B offset processing issue. Please wait 1–2 minutes, check whether tax offset succeeded on the portal, and retry.';
  }

  if (errCd) {
    return providerMessage && providerMessage !== genericProviderMessage
      ? providerMessage
      : 'The GST portal could not complete this request right now. Please try again shortly.';
  }

  if (providerMessage && providerMessage !== genericProviderMessage) {
    return providerMessage;
  }

  return (
    fallbackMessage ||
    'The government GST service could not complete this request. Please check your return status or reconnect your portal session.'
  );
}

/* -------------------------------------------------------------------------- */
/* Axios client                                                               */
/* -------------------------------------------------------------------------- */

const client = axios.create({
  baseURL: API_BASE_URL,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json'
  },
  timeout: DEFAULT_TIMEOUT_MS
});

/* -------------------------------------------------------------------------- */
/* Request interceptor                                                        */
/* -------------------------------------------------------------------------- */

client.interceptors.request.use(
  (config) => {
    config.headers = config.headers || {};

    // 1. X-Request-Id
    if (!config.headers['X-Request-Id']) {
      config.headers['X-Request-Id'] = newRequestId();
    }

    // 2. Attach active workspace ID for strict multi-tenant isolation
    if (!config.headers['X-Workspace-Id']) {
      try {
        const activeWs = typeof window !== 'undefined' ? localStorage.getItem('active_workspace_id') : null;
        if (activeWs && activeWs !== 'undefined' && activeWs !== 'null') {
          config.headers['X-Workspace-Id'] = String(activeWs).trim();
        }
      } catch {
        // Local storage unavailable in restricted browser context
      }
    }

    // 3. Optional X-Idempotency-Key from custom axios config.
    //
    // Usage:
    // client.post('/returns/gstr1/file-evc', body, {
    //   idempotencyKey: makeIdempotencyKey('gstr1-file', period, userId)
    // });
    if (config.idempotencyKey && !config.headers['X-Idempotency-Key']) {
      config.headers['X-Idempotency-Key'] = String(config.idempotencyKey).trim();
    }

    // 3. Resolve timeout automatically for filing/upload endpoints.
    config.timeout = resolveRequestTimeout(config);

    // 4. Avoid sending Content-Type on body-less requests.
    const method = String(config.method || 'get').toLowerCase();
    if (['get', 'delete', 'head'].includes(method)) {
      delete config.headers['Content-Type'];
    }

    return config;
  },
  (error) => Promise.reject(error)
);

/* -------------------------------------------------------------------------- */
/* Response interceptor                                                       */
/* -------------------------------------------------------------------------- */

client.interceptors.response.use(
  (response) => {
    const data = response.data;
    const requestId =
      response.headers?.['x-request-id'] ||
      response.config?.headers?.['X-Request-Id'] ||
      null;

    /**
     * Attach requestId to response body when possible.
     * This helps UI show trace id in error/info toasts.
     */
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (!data.requestId && requestId) {
        data.requestId = requestId;
      }

      /**
       * Backend may return 202 for pending/unconfirmed filing.
       * Ensure UI can reliably detect it.
       */
      if (response.status === 202) {
        data.pending = data.pending ?? true;
        data.success = data.success ?? false;
      }
    }

    return data;
  },

  (error) => {
    const config = error.config || {};
    const response = error.response;
    const status = response?.status;
    const rawBody = response?.data;
    const errorData =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};

    const url = String(config?.url || '');
    const isGstPortalUrl =
      url.includes('/returns') || url.includes('/otp') || url.includes('/taxpayer') || url.includes('/e-invoice');

    const requestId =
      config.headers?.['X-Request-Id'] ||
      response?.headers?.['x-request-id'] ||
      null;

    const rateLimit = getRateLimitInfo(response?.headers);

    let code = errorData?.code;
    let message = typeof errorData?.message === 'string' ? errorData.message : '';

    /* ---------------------------------------------------------------------- */
    /* Canceled / timeout / network                                           */
    /* ---------------------------------------------------------------------- */

    if (error.code === 'ERR_CANCELED') {
      code = code || 'REQUEST_CANCELED';
      message = message || FRIENDLY_ERROR_MESSAGES.REQUEST_CANCELED;
    } else if (
      status === 504 ||
      error.code === 'ECONNABORTED' ||
      error.code === 'ETIMEDOUT'
    ) {
      code = code || 'REQUEST_TIMEOUT';
      message =
        message ||
        FRIENDLY_ERROR_MESSAGES.REQUEST_TIMEOUT;
    }

    /* ---------------------------------------------------------------------- */
    /* Infer code from status if backend did not send one                     */
    /* ---------------------------------------------------------------------- */

    if (!code) {
      if (status === 401) {
        code = 'SESSION_EXPIRED';
      } else if (status === 403) {
        code = 'FORBIDDEN';
      } else if (status === 404) {
        code = isGstPortalUrl ? 'DATA_NOT_AVAILABLE' : 'NOT_FOUND';
      } else if (status === 409) {
        code = 'CONFLICT';
      } else if (status === 429) {
        code = 'RATE_LIMITED';
      } else if (status === 502) {
        code = isGstPortalUrl ? 'PROVIDER_AUTH' : 'SERVER_ERROR';
      } else if (status === 503) {
        code = isGstPortalUrl ? 'PROVIDER_DOWN' : 'SERVER_ERROR';
      } else if (status === 504) {
        code = 'REQUEST_TIMEOUT';
      } else if (status >= 500) {
        code = 'SERVER_ERROR';
      } else if (status >= 400) {
        code = 'VALIDATION_ERROR';
      } else if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
        code = 'REQUEST_TIMEOUT';
      } else {
        code = 'NETWORK_ERROR';
      }
    }

    /* ---------------------------------------------------------------------- */
    /* Human-friendly messages (never leak raw Axios / HTML strings)          */
    /* ---------------------------------------------------------------------- */

    const looksLikeRawTechError = (txt) =>
      !txt ||
      /^request failed with status code \d+/i.test(txt) ||
      /^network error$/i.test(txt) ||
      /^timeout of \d+ms exceeded/i.test(txt) ||
      /<html|<!doctype/i.test(txt);

    if (looksLikeRawTechError(message)) {
      message = '';
    }

    if (code === 'RATE_LIMITED') {
      const retryAfter = rateLimit.retryAfterSeconds;

      message =
        retryAfter && retryAfter > 0
          ? `Too many requests. Please wait ${retryAfter} seconds and try again.`
          : message || FRIENDLY_ERROR_MESSAGES.RATE_LIMITED;
    } else if (code === 'REQUEST_TIMEOUT') {
      message =
        message ||
        (FILING_URL_RE.test(url)
          ? 'The GST portal took too long to respond. Please check the filing status before submitting again.'
          : 'The server took too long to respond. Please try again in a moment.');
    } else if (
      code === 'PROVIDER_AUTH' ||
      code === 'PROVIDER_ERROR' ||
      errorData?.error_cd ||
      errorData?.errorCd
    ) {
      message = mapProviderErrorMessage(errorData, message);
    } else if (code === 'PROVIDER_DOWN') {
      message = message || FRIENDLY_ERROR_MESSAGES.PROVIDER_DOWN;
    } else if (code === 'SESSION_EXPIRED' && !message) {
      message = isGstPortalUrl
        ? 'Your GST Portal session has expired. Please verify OTP again to reconnect.'
        : FRIENDLY_ERROR_MESSAGES.UNAUTHORIZED;
    } else if (!message) {
      message =
        FRIENDLY_ERROR_MESSAGES[code] ||
        'We could not complete your request right now. Please try again.';
    }

    /* ---------------------------------------------------------------------- */
    /* Session redirect                                                       */
    /* ---------------------------------------------------------------------- */

    if (
      code === 'SESSION_EXPIRED' &&
      typeof config.url === 'string' &&
      config.url.includes('/auth/me')
    ) {
      const publicPaths = ['/login', '/signup', '/register', '/otp', '/', '/privacy', '/terms'];

      if (
        typeof window !== 'undefined' &&
        !publicPaths.includes(window.location.pathname)
      ) {
        window.location.href = '/login';
      }
    }

    /* ---------------------------------------------------------------------- */
    /* Normalized rejection object                                            */
    /* ---------------------------------------------------------------------- */

    return Promise.reject({
      code,
      message,
      status: status ?? null,
      sessionScope: isGstPortalUrl ? 'portal' : 'app',
      data: errorData,
      requestId,
      rateLimit,
      validationDetails: errorData?.validationDetails || null,
      details: errorData?.details || null,
      errorCd: errorData?.error_cd || errorData?.errorCd || null,
      errorReport: errorData?.error_report || errorData?.errorReport || null,
      pending: false
    });
  }
);

/* -------------------------------------------------------------------------- */
/* Convenience helpers for callers                                            */
/* -------------------------------------------------------------------------- */

/**
 * Use this for filing/save/offset/nil requests:
 *
 * client.post('/returns/gstr1/file-evc', body, filingRequestConfig(key));
 */
export function filingRequestConfig(idempotencyKey) {
  return {
    timeout: FILING_TIMEOUT_MS,
    idempotencyKey: idempotencyKey || makeIdempotencyKey('gst-filing')
  };
}

/**
 * Use this for upload/import requests:
 *
 * client.post('/invoices/import', formData, uploadRequestConfig());
 */
export function uploadRequestConfig() {
  return {
    timeout: UPLOAD_TIMEOUT_MS
  };
}

/**
 * Helper to detect pending/unconfirmed filing from a successful 202 response.
 *
 * Example:
 * const res = await returnsApi.fileGstr1WithEvc(...);
 * if (isPendingFilingResponse(res)) { ... }
 */
export function isPendingFilingResponse(response) {
  return Boolean(
    response &&
    typeof response === 'object' &&
    (response.pending === true || response.status === 'PENDING')
  );
}

export default client;