const errorHandler = (err, req, res, next) => {
  // Resolve the outgoing status first so we can pick the right log level.
  // Prisma uniqueness/missing-row codes map to 4xx; everything else
  // honors err.status, defaulting to 500.
  let statusCode;
  // Multer rejects oversized/wrong-type uploads by throwing, and nothing here
  // recognised it — so a member whose screenshot was one megabyte too big got
  // "Internal server error" and no idea what to do about it.
  if (err.name === 'MulterError') statusCode = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  else if (err.name === 'ValidationError') statusCode = 400;
  else if (err.code === 'P2002') statusCode = 409;
  else if (err.code === 'P2025') statusCode = 404;
  // A Serializable transaction losing a write conflict is EXPECTED contention,
  // not a bug: two admins approving bills, or a bill approval racing the
  // nightly ROI cron over the same sponsor wallet. Reported as 500 it told
  // the admin nothing, least of all that retrying is the correct response.
  else if (err.code === 'P2034') statusCode = 409;
  else statusCode = err.status || 500;

  // 4xx → single warn line. 5xx → full stack so real bugs are debuggable.
  // Previously every error (including expected 4xx like 401/404) emitted a
  // full stack trace, flooding the log and burying real incidents.
  if (statusCode >= 500) {
    console.error(`[ERR ${statusCode}] ${req.method} ${req.originalUrl} — ${err.message}`);
    if (err.stack) console.error(err.stack);
  } else {
    console.warn(`[WARN ${statusCode}] ${req.method} ${req.originalUrl} — ${err.message}`);
  }

  if (err.name === 'MulterError') {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'That image is too large. Please upload one under 10 MB — a screenshot rather than a photo is usually much smaller.'
        : `Upload failed: ${err.message}`;
    return res.status(statusCode).json({ error: message, code: err.code });
  }

  if (err.name === 'ValidationError') {
    return res.status(400).json({ error: err.message });
  }

  if (err.code === 'P2002') {
    const field = err.meta?.target?.[0] || 'field';
    return res.status(409).json({ error: `A record with this ${field} already exists` });
  }

  if (err.code === 'P2034') {
    return res.status(409).json({
      error: 'Someone else was updating this at the same moment. Nothing was changed — please try again.',
      code: 'WRITE_CONFLICT',
    });
  }

  if (err.code === 'P2025') {
    return res.status(404).json({ error: 'Record not found' });
  }

  const isClientError = statusCode >= 400 && statusCode < 500;
  // Operational errors (AppError) have already been crafted as user-safe
  // messages, so expose them even on 5xx (e.g. 503 "Failed to send OTP email").
  // Programmer bugs / unknown crashes still get the generic message in prod.
  const isOperational = err.isOperational === true;

  const body = {
    error:
      isClientError || isOperational || process.env.NODE_ENV === 'development'
        ? err.message
        : 'Internal server error',
  };

  // Structured hints attached via `new AppError(msg, status, { code, retryAfterSeconds })`.
  // These let the UI render a real countdown and stop clients from hot-looping
  // a known-unavailable dependency.
  if (err.isOperational && err.code) body.code = err.code;
  // Structured progress payloads (e.g. the shopping-activation gate's
  // { net_shopping_paise, required_paise }), so a refusal can render as a
  // progress bar instead of a dead end. Operational errors only.
  if (err.isOperational && err.details_payload && typeof err.details_payload === 'object') {
    body.details = err.details_payload;
  }
  if (err.isOperational && Number.isFinite(err.retryAfterSeconds)) {
    body.retry_after_seconds = err.retryAfterSeconds;
    res.set('Retry-After', String(err.retryAfterSeconds));
  }

  res.status(statusCode).json(body);
};

module.exports = errorHandler;
