const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');

// Auth middleware runs BEFORE these limiters, so req.user.id is normally set.
// Key purely by user so shared NAT (offices, mobile networks) doesn't make
// unrelated users compete for the same budget. Fall back to IP only if there
// is no user (defensive).
const baseKey = (req, res) => {
  if (req.user?.id) return `user:${req.user.id}`;
  return `ip:${ipKeyGenerator(req, res)}`;
};

// IMPORTANT: express-rate-limit's default in-memory store is per-process.
// We run a Node cluster on Railway (see server.js), so each worker keeps
// its own counter — the middleware is a per-worker early speed-bump, not a
// global cap. The authoritative cap lives in OtpService.enforceRateLimit,
// which queries the shared Postgres OTP table and applies identically
// regardless of which worker handles the request.

const otpSendLimiter = rateLimit({
  windowMs: 30 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  // Don't count failed requests (email provider errors, validation rejections, etc.)
  // against the user's budget. Only successful sends consume one of the 5.
  skipFailedRequests: true,
  keyGenerator: baseKey,
  handler: (_req, res) => {
    res.status(429).json({
      error: 'Too many OTP requests. Please slow down and try again shortly.',
    });
  },
});

const otpVerifyLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: baseKey,
  handler: (_req, res) => {
    res.status(429).json({
      error: 'Too many verification attempts. Please wait before retrying.',
    });
  },
});

module.exports = { otpSendLimiter, otpVerifyLimiter };
