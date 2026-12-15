class ApiError extends Error {
  constructor(code, message, statusCode = 400, options = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.statusCode = statusCode;
    this.isOperational = options.isOperational !== undefined ? Boolean(options.isOperational) : true;
    if (options.errorCd) this.errorCd = options.errorCd;
    if (options.errorReport) this.errorReport = options.errorReport;
    if (options.details) this.details = options.details;
    if (options.validationDetails) this.validationDetails = options.validationDetails;
    if (options.module) this.module = options.module;
    if (options.operation) this.operation = options.operation;
    if (options.provider) this.provider = options.provider;
    if (options.providerCode) this.providerCode = options.providerCode;
    if (options.sanitizedProviderMessage) this.sanitizedProviderMessage = options.sanitizedProviderMessage;
    if (options.pendingVerification) this.pendingVerification = true;
    Error.captureStackTrace(this, this.constructor);
  }

  withContext(context = {}) {
    if (context.module && !this.module) this.module = context.module;
    if (context.operation && !this.operation) this.operation = context.operation;
    if (context.provider && !this.provider) this.provider = context.provider;
    if (context.providerCode && !this.providerCode) this.providerCode = context.providerCode;
    if (context.sanitizedProviderMessage && !this.sanitizedProviderMessage) {
      this.sanitizedProviderMessage = context.sanitizedProviderMessage;
    }
    if (context.pendingVerification) this.pendingVerification = true;
    return this;
  }

  static invalidGstin(message = 'Please enter a valid GSTIN.') {
    return new ApiError('INVALID_GSTIN', message, 400);
  }

  static validationError(message = 'Please check the entered details.') {
    return new ApiError('VALIDATION_ERROR', message, 400);
  }

  static gstValidationError(message = 'Some GST details are invalid. Please check and try again.', details = undefined) {
    return new ApiError('GST_VALIDATION_ERROR', message, 422, {
      ...(details ? { details } : {})
    });
  }

  static otpInvalid(message = 'The OTP is invalid or expired. Please try again.') {
    return new ApiError('OTP_INVALID', message, 400);
  }

  static sessionExpired(message = 'Your GST portal session has expired. Please verify OTP again.') {
    return new ApiError('SESSION_EXPIRED', message, 401);
  }

  static unauthorized(message = 'Your session has expired. Please log in again.') {
    return new ApiError('UNAUTHORIZED', message, 401);
  }

  static notFound(message = 'Requested information could not be found.') {
    return new ApiError('NOT_FOUND', message, 404);
  }

  static rateLimited(message = 'Too many requests. Please try again shortly.') {
    return new ApiError('RATE_LIMITED', message, 429);
  }

  static forbidden(message = "You don't have permission to perform this action.") {
    return new ApiError('FORBIDDEN', message, 403);
  }

  static conflict(message = 'This action conflicts with existing data.') {
    return new ApiError('CONFLICT', message, 409);
  }

  static payloadTooLarge(message = 'Request body exceeds the allowed size.') {
    return new ApiError('PAYLOAD_TOO_LARGE', message, 413);
  }

  static providerAuth(message = 'Your GST session is unavailable or expired. Please authenticate again.') {
    return new ApiError('PROVIDER_AUTH', message, 502, { provider: 'TaxPro' });
  }

  static providerDown(message = 'GST service is temporarily unavailable. Please try again later.') {
    return new ApiError('PROVIDER_DOWN', message, 503, { provider: 'TaxPro' });
  }

  static serviceUnavailable(message = 'Service is temporarily unavailable. Please try again later.') {
    return new ApiError('SERVICE_UNAVAILABLE', message, 503);
  }

  static gatewayTimeout(
    message = "We couldn't confirm the status. Please check the return status before retrying.",
    options = {}
  ) {
    return new ApiError('GATEWAY_TIMEOUT', message, 504, {
      pendingVerification: true,
      ...options
    });
  }

  static providerError(
    message = 'Could not complete the request. Please try again.',
    statusCode = 502,
    errorCd = undefined,
    options = {}
  ) {
    const err = new ApiError('PROVIDER_ERROR', message, statusCode, {
      provider: 'TaxPro',
      ...options
    });
    if (errorCd) err.errorCd = errorCd;
    return err;
  }

  static dataNotAvailable(message = 'Data for this period is not available yet. Try another month.') {
    return new ApiError('DATA_NOT_AVAILABLE', message, 404);
  }

  static serverError(message = 'Something went wrong. Please try again later.') {
    return new ApiError('SERVER_ERROR', message, 500, { isOperational: false });
  }
}

module.exports = ApiError;
