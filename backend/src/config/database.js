const { PrismaClient } = require('@prisma/client');

// Each process has its own Prisma pool. Budget for the cron leader plus all
// HTTP workers, including simultaneous ROI and snapshot jobs.
// Set PRISMA_CONNECTION_LIMIT to override both pool sizes. An explicit
// connection_limit in DATABASE_URL takes precedence.

const IS_CRON_LEADER =
  process.env.CRON_LEADER === '1' || process.env.DISABLE_CLUSTER === '1';

function resolveConnectionLimit() {
  if (process.env.PRISMA_CONNECTION_LIMIT) {
    return process.env.PRISMA_CONNECTION_LIMIT;
  }
  if (IS_CRON_LEADER) {
    return process.env.PRISMA_CONNECTION_LIMIT_LEADER || '12';
  }
  return process.env.PRISMA_CONNECTION_LIMIT_FOLLOWER || '5';
}

function buildDatabaseUrl() {
  const raw = process.env.DATABASE_URL;
  if (!raw) return raw;

  const connectionLimit = resolveConnectionLimit();
  const poolTimeout = process.env.PRISMA_POOL_TIMEOUT || '20';

  try {
    const url = new URL(raw);
    // Respect explicit params already present in the URL; only fill gaps.
    if (!url.searchParams.has('connection_limit')) {
      url.searchParams.set('connection_limit', connectionLimit);
    }
    if (!url.searchParams.has('pool_timeout')) {
      url.searchParams.set('pool_timeout', poolTimeout);
    }
    return url.toString();
  } catch (_err) {
    // If the URL can't be parsed for any reason, leave it untouched rather
    // than risk corrupting credentials.
    return raw;
  }
}

const prisma = new PrismaClient({
  datasources: { db: { url: buildDatabaseUrl() } },
  // Quiet logging in production; verbose only in dev. `warn` stays on in
  // production so query/connection issues are still surfaced.
  log: process.env.NODE_ENV === 'development'
    ? ['query', 'error', 'warn']
    : ['error', 'warn'],
});

// Graceful shutdown — release pool on process exit
process.on('beforeExit', async () => {
  await prisma.$disconnect();
});

module.exports = prisma;
