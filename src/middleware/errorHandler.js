const logger = require('../utils/logger');

const errorHandler = (err, req, res, next) => {
  let error = { ...err };
  error.message = err.message;

  // Log error
  logger.error(`${err.message} - ${req.originalUrl} - ${req.method} - ${req.ip}`);

  // Mongoose bad ObjectId
  if (err.name === 'CastError') {
    const message = 'Resource not found';
    error = { message, statusCode: 404 };
  }

  // Mongoose duplicate key
  if (err.code === 11000) {
    const message = 'Duplicate field value entered';
    error = { message, statusCode: 400 };
  }

  // Multer upload errors & disallowed file type errors
  if (err.name === 'MulterError') {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? 'File size too large. Maximum 5MB allowed.'
      : err.message;
    error = { message, statusCode: 400 };
  } else if (err.message && err.message.includes('image files are allowed')) {
    error = { message: err.message, statusCode: 400 };
  }

  // CORS origin rejection
  if (err.message && err.message.includes('not allowed by CORS')) {
    error = { message: err.message, statusCode: 403 };
  }

  // Joi or Mongoose validation error
  if (err.isJoi || err.name === 'ValidationError') {
    const message = Array.isArray(err.details)
      ? err.details.map(val => val.message).join(', ')
      : (err.errors && typeof err.errors === 'object'
        ? Object.values(err.errors).map(val => val.message).join(', ')
        : err.message);
    error = { message, statusCode: 400 };
  }

  // Firestore NOT_FOUND (gRPC status code 5)
  if (err.code === 5) {
    error = { message: 'Resource not found', statusCode: 404 };
  }

  // Firebase errors
  if (err.code === 9 || (err.code && typeof err.code === 'string' && err.code.includes('firebase'))) {
    error.statusCode = 500;
    error.message = 'Firebase operation failed - Index may be required';
  }

  const statusCode = error.statusCode || (res.statusCode && res.statusCode !== 200 ? res.statusCode : 500);
  const isProd = process.env.NODE_ENV === 'production';
  const safeMessage = (statusCode >= 500 && isProd)
    ? 'Internal server error'
    : (error.message || 'Server Error');

  res.status(statusCode).json({
    success: false,
    error: safeMessage,
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
};

module.exports = errorHandler;