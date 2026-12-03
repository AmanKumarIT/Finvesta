const cron = require('node-cron');
const analyticsService = require('../services/AnalyticsService');
const config = require('../config/app');

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;

// Same transient-DB classification the OTP-cleanup cron uses — worth a retry
// rather than waiting a whole cycle when the DB blips mid-recompute.
function isTransientDbError(err) {
  const msg = (err.message || '').toLowerCase();
  return (
    msg.includes("can't reach database server") ||
    msg.includes('connection reset') ||
    msg.includes('connection refused') ||
    msg.includes('connection timed out') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('server has closed the connection') ||
    err.code === 'P1001' ||
    err.code === 'P1002' ||
    err.code === 'P1008' ||
    err.code === 'P1017'
  );
}

async function withRetry(fn) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isTransientDbError(err) && attempt < MAX_RETRIES) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        console.warn(
          `[Leaderboard] Transient DB error (attempt ${attempt}/${MAX_RETRIES}), retrying in ${delay}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        throw err;
      }
    }
  }
}

let isRunning = false;

function startLeaderboardCron() {
  const task = cron.schedule(config.leaderboardCronSchedule, async () => {
    if (isRunning) {
      console.log('[Leaderboard] Previous recompute still running, skipping this cycle');
      return;
    }
    isRunning = true;
    try {
      const result = await withRetry(() => analyticsService.recomputeLeaderboard());
      if (result?.skipped) {
        console.log(`[Leaderboard] Recompute skipped: ${result.reason}`);
      } else {
        console.log(`[Leaderboard] Ranked ${result.users_ranked} users in ${result.duration_ms}ms`);
      }
    } catch (err) {
      if (isTransientDbError(err)) {
        console.warn(`[Leaderboard] DB unreachable after ${MAX_RETRIES} attempts, will retry next cycle. (${err.code || err.message})`);
      } else {
        console.error('[Leaderboard] Recompute failed:', err.message);
      }
    } finally {
      isRunning = false;
    }
  });

  // Seed an initial snapshot shortly after boot so the leaderboard isn't empty
  // until the first scheduled tick. Deferred so it never blocks startup, and
  // guarded by the same in-flight flag as the scheduled runs.
  setTimeout(async () => {
    if (isRunning) return;
    isRunning = true;
    try {
      const result = await withRetry(() => analyticsService.recomputeLeaderboard());
      if (!result?.skipped) {
        console.log(`[Leaderboard] Initial snapshot: ranked ${result.users_ranked} users`);
      }
    } catch (err) {
      console.warn('[Leaderboard] Initial snapshot failed (will retry on schedule):', err.message);
    } finally {
      isRunning = false;
    }
  }, 15_000).unref?.();

  console.log(`[CRON] Leaderboard recompute scheduled: ${config.leaderboardCronSchedule}`);
  return [task];
}

module.exports = startLeaderboardCron;
