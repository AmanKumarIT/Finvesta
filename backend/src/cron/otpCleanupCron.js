const cron = require('node-cron');
const prisma = require('../config/database');

const KEEP_TERMINAL_OTPS_DAYS = 30;
const TERMINAL_STATUSES = ['EXPIRED', 'CONSUMED', 'SUPERSEDED', 'LOCKED'];

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 2000;

/**
 * Returns true if the error is a transient DB connectivity issue
 * that is worth retrying.
 */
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
    err.code === 'P1001' || // Prisma: Can't reach database server
    err.code === 'P1002' || // Prisma: Database server timed out
    err.code === 'P1008' || // Prisma: Operations timed out
    err.code === 'P1017'    // Prisma: Server has closed the connection
  );
}

/**
 * Retry wrapper with exponential backoff for transient DB errors.
 */
async function withRetry(fn) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isTransientDbError(err) && attempt < MAX_RETRIES) {
        const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1);
        console.warn(
          `[OTP Cleanup] Transient DB error (attempt ${attempt}/${MAX_RETRIES}), retrying in ${delay}ms...`
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        throw err;
      }
    }
  }
}

function startOtpCleanupCron() {
  const task = cron.schedule('*/5 * * * *', async () => {
    try {
      await withRetry(async () => {
        const now = new Date();

        // 1. Mark any PENDING OTP whose expires_at has passed as EXPIRED
        const expired = await prisma.otp.updateMany({
          where: { status: 'PENDING', expires_at: { lt: now } },
          data: { status: 'EXPIRED' },
        });

        // 2. Delete terminal records older than retention window
        const cutoff = new Date(
          now.getTime() - KEEP_TERMINAL_OTPS_DAYS * 24 * 60 * 60 * 1000
        );
        const deleted = await prisma.otp.deleteMany({
          where: {
            status: { in: TERMINAL_STATUSES },
            created_at: { lt: cutoff },
          },
        });

        if (expired.count > 0 || deleted.count > 0) {
          console.log(
            `[OTP Cleanup] Expired: ${expired.count}, Deleted: ${deleted.count}`
          );
        }
      });
    } catch (err) {
      // Downgrade transient DB errors to a warning — these self-heal
      if (isTransientDbError(err)) {
        console.warn(
          `[OTP Cleanup] DB unreachable after ${MAX_RETRIES} attempts, will retry next cycle. (${err.code || err.message})`
        );
      } else {
        console.error('[OTP Cleanup] Cron error:', err.message);
      }
    }
  });

  console.log('✅ OTP cleanup cron started (every 5 min)');
  return [task];
}

module.exports = startOtpCleanupCron;
