const ApiError = require('./apiError');
const logger = require('./logger');

const UNCERTAIN_STATUS_MESSAGE =
  "We couldn't confirm the status. Please check the return status before retrying.";

const TECHNICAL_LEAK_RE =
  /(MongoError|MongoServerError|MongoNetworkError|MongooseError|CastError|TypeError:|ReferenceError:|SyntaxError:|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|AxiosError|Request failed with status code|at\s+\S+\s+\(|node_modules|\.js:\d+:\d+|services\.gst\.gov\.in|gstsandbox\.charteredinfo\.com|taxpayerapi\/)/i;

const MUTATING_GST_OPERATIONS = new Set([
  'RETSAVE',
  'RETOFFSET',
  'RETFILE',
  'RETBKP',
  'NIL_FILE',
  'GENERATE_CHALLAN',
  'SAVEOB',
  'EVC_VERIFY',
  'GENERATE_IRN',
  'CANCEL_IRN',
  'GENERATE_EWB',
  'CANCEL_EWB',
  'PORTAL_FILE'
]);

/**
 * Wraps an async Express controller or middleware so rejected promises
 * always flow into centralized errorHandler.
 */
function asyncHandler(fn) {
  return function wrappedAsyncHandler(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Strips query parameters and raw identifiers from a request path before logging.
 */
function sanitizeEndpoint(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '/';
  const [pathname] = rawUrl.split('?');
  return logger.redactText(pathname || '/');
}

/**
 * Infers logical GST module and operation name from error metadata or request path.
 */
function inferGstContext(req, err) {
  const path = sanitizeEndpoint(req?.originalUrl || req?.url || '').toLowerCase();

  let moduleName = err?.module || null;
  let operationName = err?.operation || null;

  if (!moduleName) {
    if (path.includes('/returns/gstr3b')) moduleName = 'GSTR-3B';
    else if (path.includes('/returns/gstr1')) moduleName = 'GSTR-1';
    else if (path.includes('/returns/gstr2b') || path.includes('/gstr2b')) moduleName = 'GSTR-2B';
    else if (path.includes('/returns/gst-eco') || path.includes('/gst-eco')) moduleName = 'GST(eco)';
    else if (path.includes('/returns')) moduleName = 'GST Returns';
    else if (path.includes('/einvoice') || path.includes('/irn')) moduleName = 'E-Invoice';
    else if (path.includes('/eway') || path.includes('/ewb')) moduleName = 'E-Way Bill';
    else if (path.includes('/ledger') || path.includes('/challan')) moduleName = 'Ledgers & Payments';
    else if (path.includes('/auth')) moduleName = 'Authentication';
    else if (path.includes('/reconcil')) moduleName = 'Reconciliation';
    else if (path.includes('/invoice')) moduleName = 'Sales Invoices';
    else if (path.includes('/bill') || path.includes('/purchase')) moduleName = 'Purchase Bills';
    else if (path.includes('/customer')) moduleName = 'Customers';
    else if (path.includes('/item')) moduleName = 'Items';
    else if (path.includes('/import')) moduleName = 'Excel Import';
    else if (path.includes('/report')) moduleName = 'Reports';
    else if (path.includes('/admin') || path.includes('/super-admin')) moduleName = 'Administration';
    else if (path.includes('/subscription') || path.includes('/billing')) moduleName = 'Billing';
    else moduleName = 'Core API';
  }

  if (!operationName) {
    if (path.includes('/gstr3b/offset') || path.includes('/retoffset')) operationName = 'RETOFFSET';
    else if (path.includes('/gstr3b/file') || path.includes('/gstr1/file') || path.includes('/retfile')) operationName = 'RETFILE';
    else if (path.includes('/nil-file')) operationName = 'NIL_FILE';
    else if (path.includes('/prepare-filing') || path.includes('/retsave')) operationName = 'RETSAVE';
    else if (path.includes('/retstatus') || path.includes('/status')) operationName = 'RETSTATUS';
    else if (path.includes('/summary') || path.includes('/retsum')) operationName = 'RETSUM';
    else if (path.includes('/autoliab')) operationName = 'AUTOLIAB';
    else if (path.includes('/retint')) operationName = 'RETINT';
    else if (path.includes('/retbkp') || path.includes('/past-liability')) operationName = 'RETBKP';
    else if (path.includes('/challan')) operationName = 'GENERATE_CHALLAN';
    else if (path.includes('/evc-otp')) operationName = 'EVCOTP';
    else if (path.includes('/portal-file')) operationName = 'PORTAL_FILE';
    else if (path.includes('/otp/request')) operationName = 'OTPREQUEST';
    else if (path.includes('/otp/verify')) operationName = 'AUTHTOKEN';
    else if (path.includes('/portal-login')) operationName = 'PORTAL_LOGIN';
    else if (path.includes('/ewb') && path.includes('/cancel')) operationName = 'CANCEL_EWB';
    else if (path.includes('/ewb') || path.includes('/eway')) operationName = 'GENERATE_EWB';
    else if (path.includes('/cancel')) operationName = 'CANCEL_IRN';
    else if (path.includes('/einvoice') || path.includes('/irn')) operationName = 'GENERATE_IRN';
  }

  return {
    module: moduleName,
    operation: operationName || (req?.method ? `${req.method} ${path}` : undefined)
  };
}

function isUncertainGstOperation(req, err) {
  if (err?.pendingVerification) return true;
  const ctx = inferGstContext(req, err);
  if (ctx.operation && MUTATING_GST_OPERATIONS.has(String(ctx.operation).toUpperCase())) {
    return true;
  }
  const path = sanitizeEndpoint(req?.originalUrl || req?.url || '').toLowerCase();
  return /\/(gstr1|gstr3b|nil-file|challan|einvoice|eway|ewb|portal-file).*(file|offset|save|submit|challan|evc|irn|ewb)/.test(path);
}

/**
 * Sanitizes an error message before returning it to frontend clients.
 * Strips stack traces, file paths, database names, internal URLs, and raw Axios strings.
 */
function sanitizeClientMessage(rawMessage, fallbackMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') return fallbackMessage;
  const trimmed = rawMessage.trim();
  if (!trimmed || TECHNICAL_LEAK_RE.test(trimmed)) {
    return fallbackMessage;
  }
  return logger.redactText(trimmed);
}

/**
 * Normalizes any thrown error into a consistent developer-log + client-response structure.
 */
function normalizeError(err, req) {
  const { module: inferredModule, operation: inferredOperation } = inferGstContext(req, err);
  const uncertainOp = isUncertainGstOperation(req, err);
  const provider = err?.provider || ((err?.errorCd || err?.providerCode) ? 'TaxPro' : undefined);
  const providerCode = err?.errorCd || err?.providerCode || undefined;
  const sanitizedProviderMessage = err?.sanitizedProviderMessage
    ? logger.redactText(err.sanitizedProviderMessage)
    : undefined;

  // 1. Timeout / Network Uncertainty errors
  const isTimeoutError = Boolean(
    err?.timeout ||
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'ECONNABORTED' ||
      err?.code === 'ESOCKETTIMEDOUT' ||
      err?.code === 'ERR_TIMED_OUT' ||
      (err instanceof ApiError && err.code === 'GATEWAY_TIMEOUT')
  );

  if (isTimeoutError) {
    const userMessage = uncertainOp
      ? UNCERTAIN_STATUS_MESSAGE
      : 'The request is taking longer than expected. Please check the status before retrying.';
    return {
      statusCode: 504,
      code: 'GATEWAY_TIMEOUT',
      userMessage,
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: uncertainOp || Boolean(err?.pendingVerification),
      module: inferredModule,
      operation: inferredOperation,
      provider,
      providerCode,
      sanitizedProviderMessage
    };
  }

  // 2. Operational ApiError instances
  if (err instanceof ApiError) {
    let fallback = 'Could not complete the request. Please try again.';
    if (err.statusCode === 400) fallback = 'Please check the entered details.';
    else if (err.statusCode === 401) fallback = 'Your session has expired. Please log in again.';
    else if (err.statusCode === 403) fallback = "You don't have permission to perform this action.";
    else if (err.statusCode === 404) fallback = 'Requested information could not be found.';
    else if (err.statusCode === 409) fallback = 'This action conflicts with existing data.';
    else if (err.statusCode === 422) fallback = 'Some GST details are invalid. Please check and try again.';
    else if (err.statusCode === 429) fallback = 'Too many requests. Please try again shortly.';
    else if (err.statusCode === 502 || err.statusCode === 503) {
      fallback = 'GST service is temporarily unavailable. Please try again later.';
    }

    const clientMessage =
      err.pendingVerification && uncertainOp
        ? UNCERTAIN_STATUS_MESSAGE
        : sanitizeClientMessage(err.message, fallback);

    const logLevel =
      err.code === 'SESSION_EXPIRED' ? 'debug' : err.statusCode >= 500 ? 'error' : 'warn';

    return {
      statusCode: err.statusCode || 400,
      code: err.code || 'VALIDATION_ERROR',
      userMessage: clientMessage,
      logLevel,
      isOperational: err.isOperational !== false,
      pendingVerification: Boolean(err.pendingVerification),
      module: inferredModule,
      operation: inferredOperation,
      provider,
      providerCode,
      sanitizedProviderMessage: sanitizedProviderMessage || (provider ? logger.redactText(err.message) : undefined)
    };
  }

  // 3. Body-parser malformed JSON
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Invalid request format. Please check the submitted data.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation
    };
  }

  // 4. Payload too large (Express body-parser or Multer)
  if (err?.status === 413 || err?.type === 'entity.too.large' || err?.code === 'LIMIT_FILE_SIZE') {
    return {
      statusCode: 413,
      code: 'PAYLOAD_TOO_LARGE',
      userMessage: 'The uploaded file or request data exceeds the allowed size limit.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation
    };
  }

  // 5. MongoDB connection / topology unavailable
  if (
    err?.name === 'MongoNetworkError' ||
    err?.name === 'MongoNetworkTimeoutError' ||
    err?.name === 'MongoServerSelectionError' ||
    err?.name === 'MongooseServerSelectionError' ||
    err?.name === 'MongoNotConnectedError'
  ) {
    return {
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
      userMessage: 'Our database service is temporarily unavailable. Please try again shortly.',
      logLevel: 'error',
      isOperational: false,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation,
      provider: 'MongoDB'
    };
  }

  // 6. MongoDB duplicate key (E11000)
  if ((err?.name === 'MongoServerError' || err?.name === 'MongoError') && err?.code === 11000) {
    return {
      statusCode: 409,
      code: 'DUPLICATE_KEY_ERROR',
      userMessage: 'This action conflicts with existing data. A matching record already exists.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation,
      provider: 'MongoDB'
    };
  }

  // 7. Mongoose schema ValidationError / CastError
  if (err?.name === 'ValidationError') {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Please check the entered details and try again.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation,
      provider: 'MongoDB'
    };
  }

  if (err?.name === 'CastError') {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      userMessage: 'Invalid resource identifier provided.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation,
      provider: 'MongoDB'
    };
  }

  // 8. JWT authentication errors
  if (err?.name === 'TokenExpiredError' || err?.name === 'JsonWebTokenError' || err?.name === 'NotBeforeError') {
    return {
      statusCode: 401,
      code: 'UNAUTHORIZED',
      userMessage: 'Your session has expired. Please log in again.',
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: 'Authentication',
      operation: inferredOperation
    };
  }

  // 9. CORS origin rejections
  if (typeof err?.message === 'string' && err.message.toLowerCase().includes('not allowed by cors')) {
    return {
      statusCode: 403,
      code: 'FORBIDDEN',
      userMessage: "You don't have permission to perform this action.",
      logLevel: 'warn',
      isOperational: true,
      pendingVerification: false,
      module: inferredModule,
      operation: inferredOperation
    };
  }

  // 10. Unhandled internal error (500)
  return {
    statusCode: 500,
    code: 'SERVER_ERROR',
    userMessage: 'Something went wrong. Please try again later.',
    logLevel: 'error',
    isOperational: false,
    pendingVerification: false,
    module: inferredModule,
    operation: inferredOperation
  };
}

function sanitizeValidationDetails(details) {
  if (!Array.isArray(details)) return undefined;
  const cleaned = details
    .slice(0, 10)
    .map((item) => {
      if (typeof item === 'string') return sanitizeClientMessage(item, 'Invalid value');
      if (item && typeof item === 'object') {
        return {
          ...(item.field ? { field: String(item.field) } : {}),
          ...(item.message ? { message: sanitizeClientMessage(item.message, 'Invalid value') } : {})
        };
      }
      return null;
    })
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function buildClientErrorPayload(normalized, req, err) {
  const payload = {
    success: false,
    code: normalized.code,
    message: normalized.userMessage
  };

  if (req?.requestId) payload.requestId = req.requestId;
  if (normalized.pendingVerification) payload.pendingVerification = true;
  if (err instanceof ApiError) {
    if (err.errorCd) payload.error_cd = err.errorCd;
    if (err.errorReport) payload.error_report = err.errorReport;
    if (err.details) payload.details = err.details;
    const safeValidationDetails = sanitizeValidationDetails(err.validationDetails);
    if (safeValidationDetails) payload.validationDetails = safeValidationDetails;
  }

  return payload;
}

function sendErrorResponse(res, req, statusCode, code, message, extra = {}) {
  return res.status(statusCode).json({
    success: false,
    code,
    message: sanitizeClientMessage(message, 'Could not complete the request. Please try again.'),
    ...(req?.requestId ? { requestId: req.requestId } : {}),
    ...extra
  });
}

module.exports = {
  UNCERTAIN_STATUS_MESSAGE,
  asyncHandler,
  sanitizeEndpoint,
  inferGstContext,
  isUncertainGstOperation,
  sanitizeClientMessage,
  normalizeError,
  buildClientErrorPayload,
  sendErrorResponse
};
