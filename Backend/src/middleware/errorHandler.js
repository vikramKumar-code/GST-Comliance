const ApiError = require('../utils/apiError');
const logger = require('../utils/logger');
const { isProduction } = require('../config/env');

/**
 * Centralized Express Error Handling Middleware
 * Guarantees error responses match the project contract:
 * { "success": false, "code": "CODE_NAME", "message": "Reason" }
 */
const errorHandler = (err, req, res, next) => {
  // 1. Handled Operational Errors (ApiError)
  if (err instanceof ApiError) {
    if (err.code === 'SESSION_EXPIRED') {
      logger.debug(`Session probe [${err.code}]: ${err.message}`);
    } else {
      logger.warn(`ApiError [${err.code}] (${err.statusCode}): ${err.message}`);
    }

    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
      ...(err.errorCd ? { error_cd: err.errorCd } : {}),
      ...(err.errorReport ? { error_report: err.errorReport } : {}),
      ...(err.details ? { details: err.details } : {})
    });
  }

  // 2. Body-parser syntax errors (Malformed JSON)
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: 'Invalid JSON payload provided.'
    });
  }

  if (err.status === 413 || err.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Request body exceeds the allowed size.'
    });
  }

  // Request / Gateway Timeout Handling
  if (err.timeout || err.code === 'ETIMEDOUT') {
    return res.status(504).json({
      success: false,
      code: 'GATEWAY_TIMEOUT',
      message: 'Request timed out while waiting for external services or processing.'
    });
  }

  // 3. MongoDB Duplicate Key Errors (E11000)
  if (err.name === 'MongoServerError' && err.code === 11000) {
    const field = Object.keys(err.keyPattern || err.keyValue || {})[0] || 'record';
    logger.warn(`Database duplicate key conflict on ${field}`);
    return res.status(409).json({
      success: false,
      code: 'DUPLICATE_KEY_ERROR',
      message: `A record with this ${field} already exists.`
    });
  }

  // 4. Mongoose CastError (Malformed ObjectIds)
  if (err.name === 'CastError') {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: `Invalid format for resource identifier.`
    });
  }

  // 4. Unhandled Server Errors (Status 500)
  // Per Section 11 & TAXPRO_ADDENDUM: Errors with status 500 return a generic message; internal details and URLs are not logged.
  if (!isProduction) {
    logger.error('Unhandled Server Error', { name: err.name, message: err.message, stack: err.stack });
  } else {
    logger.error('Unhandled Server Error', { name: err.name });
  }

  return res.status(500).json({
    success: false,
    code: 'SERVER_ERROR',
    message: 'An unexpected internal server error occurred. Please try again later.'
  });
};

module.exports = errorHandler;
