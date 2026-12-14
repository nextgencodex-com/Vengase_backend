const logger = require('../utils/logger');
const { AppError } = require('../utils/AppError');

const errorHandler = (err, req, res, _next) => {
  let error = {
    message: err.message,
    statusCode: err.statusCode,
    code: err.code
  };

  logger.error(`${err.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`);

  // Typed operational application errors take precedence over heuristic matching
  if (err instanceof AppError || err.isOperational) {
    error = {
      message: err.message,
      statusCode: err.statusCode || 500,
      code: err.code || null
    };
  } else if (err.name === 'MulterError') {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'File size too large. Maximum 5MB allowed.'
      : err.message;
    error = { message, statusCode: 400 };
  } else if (err.message && err.message.includes('image files are allowed')) {
    error = { message: err.message, statusCode: 400 };
  } else if (err.message && err.message.includes('not allowed by CORS')) {
    error = { message: err.message, statusCode: 403 };
  } else if (err.isJoi || err.name === 'ValidationError') {
    const message = Array.isArray(err.details)
      ? err.details.map((val) => val.message).join(', ')
      : (err.errors && typeof err.errors === 'object'
        ? Object.values(err.errors).map((val) => val.message).join(', ')
        : err.message);
    error = { message, statusCode: 400 };
  } else if (err.code === 5) {
    error = { message: 'Resource not found', statusCode: 404 };
  } else if (err.code === 9 || (err.code && typeof err.code === 'string' && err.code.includes('firebase'))) {
    error = { message: 'Firebase operation failed - Index may be required', statusCode: 500 };
  }

  const statusCode = error.statusCode || (res.statusCode && res.statusCode !== 200 ? res.statusCode : 500);
  const isProd = process.env.NODE_ENV === 'production';
  const safeMessage = (statusCode >= 500 && isProd)
    ? 'Internal server error'
    : (error.message || 'Server Error');

  res.status(statusCode).json({
    success: false,
    error: safeMessage,
    ...(error.code && typeof error.code === 'string' ? { code: error.code } : {}),
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
};

module.exports = errorHandler;
