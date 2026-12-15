export const UNCERTAIN_FILING_MESSAGE =
  "We couldn't confirm the status. Please check the return status before retrying.";

export const FRIENDLY_ERROR_MESSAGES = {
  INVALID_GSTIN: 'Please enter a valid GSTIN.',
  VALIDATION_ERROR: 'Please check the entered details.',
  GST_VALIDATION_ERROR: 'Some GST details are invalid. Please check and try again.',
  BAD_REQUEST: 'Please check the entered details.',
  OTP_INVALID: 'The OTP is invalid or expired. Please try again.',
  SESSION_EXPIRED: 'Your session has expired. Please log in again.',
  UNAUTHORIZED: 'Your session has expired. Please log in again.',
  FORBIDDEN: "You don't have permission to perform this action.",
  NOT_FOUND: 'Requested information could not be found.',
  CONFLICT: 'This action conflicts with existing data.',
  DUPLICATE_KEY_ERROR: 'This action conflicts with existing data.',
  PAYLOAD_TOO_LARGE: 'The uploaded file or request data is too large. Please upload a smaller file.',
  DATA_NOT_AVAILABLE: 'Return data for this tax period is not available yet. Try another month.',
  RATE_LIMITED: 'Too many requests. Please try again shortly.',
  PROVIDER_AUTH:
    'Your GST portal session has expired or needs re-verification. Please authenticate again.',
  PROVIDER_ERROR:
    'The GST portal could not complete this request right now. Please try again shortly.',
  PROVIDER_DOWN: 'GST service is temporarily unavailable. Please try again later.',
  SERVICE_UNAVAILABLE: 'GST service is temporarily unavailable. Please try again later.',
  SERVER_ERROR: 'Something went wrong. Please try again later.',
  GATEWAY_TIMEOUT:
    'The request is taking longer than expected. Please check the status before retrying.',
  REQUEST_TIMEOUT:
    'The request is taking longer than expected. Please check the status before retrying.',
  TIMEOUT: 'The request is taking longer than expected. Please check the status before retrying.',
  NETWORK_ERROR: 'Unable to connect. Please try again.',
  REQUEST_CANCELED: 'The request was canceled.'
};

const RAW_TECH_PATTERN =
  /^request failed with status code \d+|^network error$|^timeout of \d+ms exceeded|<html|<!doctype|MongoError|MongoServerError|MongoNetworkError|Mongoose|CastError|E11000|TypeError:|ReferenceError:|SyntaxError:|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|AxiosError|node_modules|\.js:\d+:\d+|services\.gst\.gov\.in|charteredinfo\.com|taxpayerapi\//i;

export function looksLikeRawTechError(value) {
  if (!value) return true;
  const text = String(value).trim();
  if (!text) return true;
  if (text.startsWith('{') && text.endsWith('}')) return true;
  return RAW_TECH_PATTERN.test(text);
}

export function sanitizeUserMessage(rawMessage, fallback = FRIENDLY_ERROR_MESSAGES.SERVER_ERROR) {
  if (rawMessage && typeof rawMessage === 'object') {
    rawMessage = rawMessage.message || '';
  }
  const text = String(rawMessage || '').trim();
  if (!text || looksLikeRawTechError(text)) {
    return fallback;
  }
  return text
    .replace(/^GST Portal (?:Error|Notice)\s*\([^)]+\)\s*:\s*/i, '')
    .replace(/^GSTN Error:\s*/i, '')
    .replace(/^\[[A-Z0-9_-]+\]\s*/, '')
    .trim() || fallback;
}

export function sanitizeValidationDetails(details) {
  if (!Array.isArray(details)) return null;
  const cleaned = details
    .slice(0, 5)
    .map((item) => {
      if (typeof item === 'string') {
        return sanitizeUserMessage(item, 'Please check this value.');
      }
      if (item && typeof item === 'object') {
        const msg = sanitizeUserMessage(item.message, 'Please check this value.');
        return item.field ? { field: String(item.field), message: msg } : { message: msg };
      }
      return null;
    })
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : null;
}

export function getFriendlyErrorMessage({
  code,
  status,
  rawMessage,
  errorData,
  isGstPortalUrl = false,
  isMutatingFiling = false,
  rateLimit = {},
  providerMapper = null
}) {
  if (errorData?.pendingVerification) {
    return UNCERTAIN_FILING_MESSAGE;
  }

  if (code === 'RATE_LIMITED' || status === 429) {
    const retryAfter = rateLimit?.retryAfterSeconds;
    if (retryAfter && retryAfter > 0) {
      return `Too many requests. Please wait ${retryAfter} seconds and try again.`;
    }
    return FRIENDLY_ERROR_MESSAGES.RATE_LIMITED;
  }

  if (code === 'GATEWAY_TIMEOUT' || code === 'REQUEST_TIMEOUT' || status === 504) {
    if (isMutatingFiling) {
      return UNCERTAIN_FILING_MESSAGE;
    }
    return sanitizeUserMessage(rawMessage, FRIENDLY_ERROR_MESSAGES.GATEWAY_TIMEOUT);
  }

  if (
    code === 'PROVIDER_AUTH' ||
    code === 'PROVIDER_ERROR' ||
    errorData?.error_cd ||
    errorData?.errorCd
  ) {
    if (typeof providerMapper === 'function') {
      return sanitizeUserMessage(
        providerMapper(errorData, rawMessage),
        FRIENDLY_ERROR_MESSAGES.PROVIDER_ERROR
      );
    }
    return sanitizeUserMessage(rawMessage, FRIENDLY_ERROR_MESSAGES.PROVIDER_ERROR);
  }

  if (code === 'PROVIDER_DOWN' || code === 'SERVICE_UNAVAILABLE' || status === 503) {
    return sanitizeUserMessage(rawMessage, FRIENDLY_ERROR_MESSAGES.PROVIDER_DOWN);
  }

  if (code === 'SESSION_EXPIRED' || code === 'UNAUTHORIZED' || status === 401) {
    if (isGstPortalUrl) {
      return sanitizeUserMessage(
        rawMessage,
        'Your GST Portal session has expired. Please verify OTP again to reconnect.'
      );
    }
    return FRIENDLY_ERROR_MESSAGES.UNAUTHORIZED;
  }

  if (code === 'GST_VALIDATION_ERROR' || status === 422) {
    return sanitizeUserMessage(rawMessage, FRIENDLY_ERROR_MESSAGES.GST_VALIDATION_ERROR);
  }

  const fallback =
    FRIENDLY_ERROR_MESSAGES[code] ||
    (status === 400
      ? FRIENDLY_ERROR_MESSAGES.VALIDATION_ERROR
      : status === 403
        ? FRIENDLY_ERROR_MESSAGES.FORBIDDEN
        : status === 404
          ? FRIENDLY_ERROR_MESSAGES.NOT_FOUND
          : status === 409
            ? FRIENDLY_ERROR_MESSAGES.CONFLICT
            : status >= 500
              ? FRIENDLY_ERROR_MESSAGES.SERVER_ERROR
              : 'Something went wrong. Please try again later.');

  return sanitizeUserMessage(rawMessage, fallback);
}

