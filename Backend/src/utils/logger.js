const { AsyncLocalStorage } = require('async_hooks');
const { NODE_ENV } = require('../config/env');

const requestContextStorage = new AsyncLocalStorage();

const SENSITIVE_SUBSTRINGS = [
  'otp', 'token', 'gsttoken', 'gsttokenenc', 'password', 'passwd', 'dataenc',
  'storageenc', 'authorization', 'cookie', 'set-cookie', 'aspid', 'asp-secret',
  'asp_secret', 'gstin', 'ctin', 'pan', 'username', 'user_pass', 'email',
  'phone', 'mobile', 'session', 'signature', 'sek', 'rek', 'certificate',
  'privatekey', 'private_key', 'legalname', 'trdnm', 'lgnm', 'evc', 'bearer',
  'apikey', 'api_key', 'hmac', 'secret', 'txn'
];

const SENSITIVE_EXACT_KEYS = new Set([
  'sign', 'signed', 'ek', 'sek', 'rek', 'pwd', 'pass', 'auth', 'key',
  'secret', 'payload', 'rawpayload', 'requestpayload', 'responsepayload',
  'rawresponse', 'fullresponse', 'rawbody', 'requestbody', 'responsebody'
]);

const MAX_REDACT_DEPTH = 8;
const MAX_ARRAY_LOG_ITEMS = 50;
const MAX_STRING_LOG_LENGTH = 2000;

function isSensitiveKey(key) {
  const lower = String(key || '').toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_EXACT_KEYS.has(lower)) return true;
  return SENSITIVE_SUBSTRINGS.some((s) => lower.includes(s));
}

function redactText(value) {
  if (value === null || value === undefined) return value;
  let text = String(value);

  // PEM private keys / certificates
  text = text.replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '[REDACTED_KEY]');

  // URL credentials (https://user:pass@host)
  text = text.replace(/(https?:\/\/)[^:\s/@]+:[^@\s/]+@/gi, '$1[REDACTED]@');

  // Bearer & JWT tokens
  text = text.replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED_TOKEN]');
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  // Query string secrets / identifiers
  text = text.replace(
    /([?&](?:otp|evc|token|access_token|refresh_token|password|passwd|pwd|secret|aspid|asp_secret|auth|key|txnid|gstin|ctin|pan|username)=)[^&\s#]+/gi,
    '$1[REDACTED]'
  );

  // Key=value or key: value secrets
  text = text.replace(
    /\b(otp|evc|evcotp|password|passwd|pwd|secret|asp_secret|aspid|token|auth_token|gsttoken|sek|rek|ek)\s*([:=])\s*(['"]?)[^\s'",;)}\]]+\3/gi,
    '$1$2[REDACTED]'
  );

  // Indian GSTIN (15-char standard format)
  text = text.replace(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/gi, '[REDACTED_GSTIN]');

  // Indian PAN (10-char standard format)
  text = text.replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[REDACTED_PAN]');

  // Emails
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');

  // Explicit mobile/phone numbers (+91 or prefixed by mobile/phone)
  text = text.replace(/\+91[\s-]?\d{10}\b/g, '[REDACTED_PHONE]');
  text = text.replace(/\b(mobile|phone|tel)\s*([:=])\s*(['"]?)\d{10}\3/gi, '$1$2[REDACTED_PHONE]');

  if (text.length > MAX_STRING_LOG_LENGTH) {
    return `${text.slice(0, MAX_STRING_LOG_LENGTH)}...[TRUNCATED]`;
  }
  return text;
}

function redactSensitive(data, depth = 0, seen = new WeakSet()) {
  if (data === null || data === undefined) return data;
  if (typeof data === 'string') return redactText(data);
  if (typeof data !== 'object') return data;
  if (data instanceof Date) return data.toISOString();
  if (data instanceof RegExp) return String(data);
  if (Buffer.isBuffer(data)) return `[Buffer len=${data.length}]`;

  if (seen.has(data)) return '[Circular]';
  if (depth >= MAX_REDACT_DEPTH) return '[MaxDepth]';
  seen.add(data);

  if (data instanceof Error) {
    return {
      name: data.name,
      message: redactText(data.message),
      ...(data.code ? { code: data.code } : {}),
      ...(data.statusCode ? { statusCode: data.statusCode } : {}),
      ...(data.stack ? { stack: redactText(data.stack) } : {})
    };
  }

  if (Array.isArray(data)) {
    const sliced = data.slice(0, MAX_ARRAY_LOG_ITEMS).map((item) => redactSensitive(item, depth + 1, seen));
    if (data.length > MAX_ARRAY_LOG_ITEMS) {
      sliced.push(`[...${data.length - MAX_ARRAY_LOG_ITEMS} more items]`);
    }
    return sliced;
  }

  const clean = {};
  for (const [key, value] of Object.entries(data)) {
    if (isSensitiveKey(key)) {
      clean[key] = '[REDACTED]';
    } else if (typeof value === 'string') {
      clean[key] = redactText(value);
    } else if (typeof value === 'object' && value !== null) {
      clean[key] = redactSensitive(value, depth + 1, seen);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

function runWithContext(initialContext, fn) {
  const existing = requestContextStorage.getStore();
  const merged = { ...(existing || {}), ...(initialContext || {}) };
  return requestContextStorage.run(merged, fn);
}

function updateContext(patch) {
  const store = requestContextStorage.getStore();
  if (!store || !patch || typeof patch !== 'object') return;
  Object.assign(store, patch);
}

function getContext() {
  return requestContextStorage.getStore() || {};
}

function computeDurationMs(ctx) {
  if (!ctx || typeof ctx.startTimeNs !== 'bigint') return undefined;
  return Number((process.hrtime.bigint() - ctx.startTimeNs) / 1000000n);
}

function buildStructuredMeta(meta) {
  const ctx = getContext();
  const base = {};
  if (ctx.requestId) base.requestId = ctx.requestId;
  if (ctx.workspaceId) base.workspaceId = String(ctx.workspaceId);
  if (ctx.userId) base.userId = String(ctx.userId);
  if (ctx.method) base.method = ctx.method;
  if (ctx.endpoint) base.endpoint = ctx.endpoint;
  if (ctx.module && (!meta || !meta.module)) base.module = ctx.module;
  if (ctx.operation && (!meta || !meta.operation)) base.operation = ctx.operation;

  const durationMs = meta && meta.durationMs !== undefined ? meta.durationMs : computeDurationMs(ctx);
  if (durationMs !== undefined) base.durationMs = durationMs;

  const combined = {
    ...base,
    ...(meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : meta !== undefined ? { detail: meta } : {})
  };

  return Object.keys(combined).length > 0 ? redactSensitive(combined) : undefined;
}

function emitLog(level, consoleMethod, message, meta) {
  if (level === 'DEBUG' && NODE_ENV === 'production') return;

  const timestamp = new Date().toISOString();
  const cleanMessage = redactText(message);
  const cleanMeta = buildStructuredMeta(meta);

  if (NODE_ENV === 'production') {
    const entry = {
      timestamp,
      level,
      message: cleanMessage,
      ...(cleanMeta || {})
    };
    console[consoleMethod](JSON.stringify(entry));
    return;
  }

  if (cleanMeta) {
    console[consoleMethod](`[${level}] [${timestamp}] ${cleanMessage}`, cleanMeta);
  } else {
    console[consoleMethod](`[${level}] [${timestamp}] ${cleanMessage}`);
  }
}

const logger = {
  info: (message, meta) => emitLog('INFO', 'log', message, meta),
  warn: (message, meta) => emitLog('WARN', 'warn', message, meta),
  error: (message, meta) => emitLog('ERROR', 'error', message, meta),
  debug: (message, meta) => emitLog('DEBUG', 'debug', message, meta),
  redactSensitive,
  redactText,
  runWithContext,
  updateContext,
  getContext
};

module.exports = logger;
