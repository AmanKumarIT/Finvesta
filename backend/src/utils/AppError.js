class AppError extends Error {
  // `details` is optional structured metadata the error handler forwards to the
  // client — e.g. { code: 'EMAIL_PROVIDER_UNAVAILABLE', retryAfterSeconds: 120 }
  // so the UI can show a real countdown instead of a bare "try again later".
  constructor(message, statusCode, details) {
    super(message);
    this.status = statusCode;
    this.statusCode = statusCode;
    this.isOperational = true;
    if (details && details.code) this.code = details.code;
    if (details && Number.isFinite(details.retryAfterSeconds)) {
      this.retryAfterSeconds = details.retryAfterSeconds;
    }
    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = AppError;
