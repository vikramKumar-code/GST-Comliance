const logger = require('../utils/logger');
const {
  normalizeError,
  buildClientErrorPayload,
  sanitizeEndpoint
} = require('../utils/errorResponse');

/**
 * Centralized Express Error Handling Middleware
 * Guarantees error responses match the project contract:
 * { "success": false, "code": "CODE_NAME", "message": "Reason", ... }
 * Never exposes stack traces, internal URLs, file paths, or raw DB/GSP details to clients.
 */
const errorHandler = (err, req, res, _next) => {
  const normalized = normalizeError(err, req);

  if (req && req.timedout && !res.headersSent) {
    normalized.statusCode = 504;
    normalized.code = 'GATEWAY_TIMEOUT';
  }

  let durationMs;
  if (typeof req?.requestStartTimeNs === 'bigint') {
    durationMs = Number((process.hrtime.bigint() - req.requestStartTimeNs) / 1000000n);
  }

  const logMeta = {
    requestId: req?.requestId,
    workspaceId: req?.workspaceId ? String(req.workspaceId) : undefined,
    userId: req?.userId ? String(req.userId) : undefined,
    method: req?.method,
    endpoint: sanitizeEndpoint(req?.originalUrl || req?.url),
    module: normalized.module,
    operation: normalized.operation,
    ...(normalized.provider ? { provider: normalized.provider } : {}),
    statusCode: normalized.statusCode,
    code: normalized.code,
    ...(normalized.providerCode ? { providerCode: normalized.providerCode } : {}),
    ...(normalized.sanitizedProviderMessage
      ? { sanitizedProviderMessage: normalized.sanitizedProviderMessage }
      : {}),
    ...(normalized.pendingVerification ? { pendingVerification: true } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(!normalized.isOperational
      ? {
          errorName: err?.name,
          errorMessage: err?.message,
          stack: err?.stack
        }
      : {})
  };

  if (err?._providerLogged) {
    logger.debug(`Request completed with mapped provider error [${normalized.code}]`, logMeta);
  } else {
    const level = logger[normalized.logLevel] ? normalized.logLevel : 'error';
    const summary = normalized.isOperational
      ? `${normalized.module} ${normalized.code} (${normalized.statusCode})`
      : `Unhandled internal exception in ${normalized.module}`;
    logger[level](summary, logMeta);
  }

  if (res.headersSent) {
    return;
  }

  const clientPayload = buildClientErrorPayload(normalized, req, err);
  return res.status(normalized.statusCode).json(clientPayload);
};

module.exports = errorHandler;
