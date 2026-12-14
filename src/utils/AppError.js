class AppError extends Error {
  constructor(message, statusCode = 500, options = {}) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = options.code || null;
    this.details = options.details || null;
    this.isOperational = true;
    Error.captureStackTrace?.(this, this.constructor);
  }
}

class BadRequestError extends AppError {
  constructor(message = 'Bad request', options = {}) {
    super(message, 400, options);
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', options = {}) {
    super(message, 401, options);
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Access denied', options = {}) {
    super(message, 403, options);
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Resource not found', options = {}) {
    super(message, 404, options);
  }
}

class ConflictError extends AppError {
  constructor(message = 'Resource conflict', options = {}) {
    super(message, 409, options);
  }
}

class UnprocessableEntityError extends AppError {
  constructor(message = 'Unprocessable entity', options = {}) {
    super(message, 422, options);
  }
}

class BadGatewayError extends AppError {
  constructor(message = 'Upstream service error', options = {}) {
    super(message, 502, options);
  }
}

class ServiceUnavailableError extends AppError {
  constructor(message = 'Service temporarily unavailable', options = {}) {
    super(message, 503, options);
  }
}

module.exports = {
  AppError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  UnprocessableEntityError,
  BadGatewayError,
  ServiceUnavailableError
};
