require('dotenv').config();

const nodeEnv = process.env.NODE_ENV || 'development';

// Crash immediately in production if critical secrets are missing
if (nodeEnv === 'production' && !process.env.JWT_SECRET) {
  throw new Error('FATAL: JWT_SECRET environment variable is required in production');
}

module.exports = {
  port: process.env.PORT || 5000,
  jwtSecret: process.env.JWT_SECRET || 'dev-only-fallback-secret-key',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  nodeEnv,
  roiCronSchedule: process.env.ROI_CRON_SCHEDULE || '31 18 * * *', // 12:01 AM IST (UTC+5:30) = 6:31 PM UTC
  // Team-turnover leaderboard recompute cadence. Default: every 30 minutes.
  leaderboardCronSchedule: process.env.LEADERBOARD_CRON_SCHEDULE || '*/30 * * * *',
};
