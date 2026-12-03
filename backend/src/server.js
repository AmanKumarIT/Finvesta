require('dotenv').config();

const cluster = require('cluster');
const os = require('os');

//  Cluster orchestration (primary process only).
//
//  The single Node process previously carried all HTTP traffic, bcrypt
//  hashing, AND the cron jobs on one event loop. We now fork
//  Math.max(2, availableParallelism()) workers; HTTP load is balanced
//  across them by the Node cluster module's round-robin scheduler.
//
//  Exactly ONE worker is the "cron leader" — it boots node-cron;
//  every other worker is HTTP-only. The leader is identified by the
//  CRON_LEADER=1 env var injected at fork time. If the leader dies,
//  the primary respawns it WITH the same env var, so cron survives
//  worker churn (relying on worker.id === 1 is unsafe because Node
//  hands out incrementing IDs and a respawned worker gets a new one).
//
//  Set DISABLE_CLUSTER=1 to bypass cluster entirely (single-process
//  mode for migrations / local dev). The leader gate still applies in
//  that mode — the lone process is treated as the leader.
// Validate the demo interlock in the PRIMARY, before forking. It throws at
// require time, and a throw inside a worker only makes the supervisor respawn
// it forever — so without this a misconfigured demo becomes a crash loop
// instead of one clear, fatal message.
require('./utils/demoClock');

if (cluster.isPrimary && process.env.DISABLE_CLUSTER !== '1') {
  const workerCount = Math.max(2, os.availableParallelism());
  console.log(`[CLUSTER] Primary ${process.pid} forking ${workerCount} workers`);

  let leaderWorkerId = null;
  let shuttingDown = false;

  const forkLeader = () => {
    const w = cluster.fork({ CRON_LEADER: '1' });
    leaderWorkerId = w.id;
    console.log(`[CLUSTER] Forked cron leader worker id=${w.id} pid=${w.process.pid}`);
    return w;
  };

  const forkFollower = () => {
    const w = cluster.fork({ CRON_LEADER: '0' });
    console.log(`[CLUSTER] Forked HTTP-only worker id=${w.id} pid=${w.process.pid}`);
    return w;
  };

  forkLeader();
  for (let i = 1; i < workerCount; i += 1) forkFollower();

  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) {
      // Once every worker has reported in, let the primary exit too.
      if (Object.keys(cluster.workers).length === 0) {
        console.log('[CLUSTER] All workers exited. Primary shutting down.');
        process.exit(0);
      }
      return;
    }
    const wasLeader = worker.id === leaderWorkerId;
    console.error(
      `[CLUSTER] Worker id=${worker.id} pid=${worker.process.pid} exited (signal=${signal}, code=${code})${wasLeader ? ' [was cron leader]' : ''}. Respawning.`
    );
    if (wasLeader) forkLeader();
    else forkFollower();
  });

  const forwardSignal = (signal) => {
    shuttingDown = true;
    console.log(`[CLUSTER] Primary received ${signal}. Forwarding to ${Object.keys(cluster.workers || {}).length} workers.`);
    for (const id in cluster.workers) {
      try { cluster.workers[id].process.kill(signal); } catch (_err) { /* worker already gone */ }
    }
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  // Primary does not load Express/Prisma — it only supervises workers.
  return;
}

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');
const config = require('./config/app');
const prisma = require('./config/database');
const errorHandler = require('./middleware/errorHandler');
const startCronJobs = require('./cron/roiCron');
const startSnapshotCronJobs = require('./cron/snapshotCron');
const startOtpCleanupCron = require('./cron/otpCleanupCron');
const startLeaderboardCron = require('./cron/leaderboardCron');
const emailService = require('./services/EmailService');

// In single-process mode (DISABLE_CLUSTER=1) the lone process is the leader.
// In cluster mode, only the worker forked with CRON_LEADER=1 runs cron jobs.
const IS_CRON_LEADER = process.env.CRON_LEADER === '1' || process.env.DISABLE_CLUSTER === '1';
const WORKER_TAG = cluster.worker ? `worker#${cluster.worker.id}` : 'standalone';

// Routes
const authRoutes = require('./routes/auth');
const investmentRoutes = require('./routes/investment');
const walletRoutes = require('./routes/wallet');
const withdrawalRoutes = require('./routes/withdrawal');
const adminRoutes = require('./routes/admin');
const referralRoutes = require('./routes/referral');
const graphRoutes = require('./routes/graph');
const promotionRoutes = require('./routes/promotions');
const webhookRoutes = require('./routes/webhooks');
const commerceRoutes = require('./routes/commerce');
const activationRoutes = require('./routes/activation');

const app = express();

// Trust Railway's reverse proxy so express-rate-limit can read X-Forwarded-For correctly
app.set('trust proxy', 1);

// Security
app.use(helmet({ contentSecurityPolicy: false }));

// Enable gzip compression for API responses (reduces bandwidth by ~60-80%)
app.use(compression({
  filter: (req, res) => {
    // Don't compress responses with this request header
    if (req.headers['x-no-compression']) {
      return false;
    }
    // Use compression filter function
    return compression.filter(req, res);
  },
  level: 6,
}));

// CORS configuration for production
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'https://finvesta.netlify.app',
  'https://thefuturegrowth.in',
  'https://www.thefuturegrowth.in',
  'https://future-growth.vercel.app',
  process.env.FRONTEND_URL,
].filter(Boolean);

app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
}));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/', limiter);

// Stricter rate limiting for auth routes (prevent brute-force)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later' },
});
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/register', authLimiter);

// Stricter rate limiting for withdrawal submissions only (prevent spam).
// The OTP send/verify endpoints have their own dedicated limiters in
// src/middleware/otpRateLimiter.js, so we skip them here to avoid
// double-counting failed OTP retries against the per-hour quota.
const withdrawalLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,                   // 10 withdrawal requests per hour
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many withdrawal requests, please try again later' },
  skip: (req) => {
    if (req.method !== 'POST') return true;
    if (req.path === '/send-otp' || req.path === '/verify-otp') return true;
    return false;
  },
});
app.use('/api/withdrawals', withdrawalLimiter);

// Webhooks MUST be mounted before express.json() so the route handler can
// access the raw body for HMAC signature verification.
app.use('/api/webhooks', webhookRoutes);

// Commerce server-to-server endpoints — same raw-body requirement as webhooks:
// the HMAC covers exact bytes, so these mount before express.json() too.
app.use('/api/commerce', commerceRoutes);

// Body parsing
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files
app.use('/uploads', express.static(path.join(__dirname, '../public/uploads')));

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/investments', investmentRoutes);
app.use('/api/wallet', walletRoutes);
app.use('/api/withdrawals', withdrawalRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/referrals', referralRoutes);
app.use('/api/graphs', graphRoutes);
app.use('/api/promotions', promotionRoutes);
app.use('/api/activation', activationRoutes);

// Demo control panel. Required and mounted ONLY in the demo deployment, so in
// production this router does not exist in the process at all — the endpoints
// that mint demo money cannot be reached even by accident.
if (require('./utils/demoClock').isDemo()) {
  app.use('/api/demo', require('./routes/demo'));
  console.log('[BOOT] DEMO MODE — /api/demo mounted, ROI tick =', process.env.ROI_CRON_SCHEDULE || '(default)');
}

// One-time seed endpoint (for initial setup — protected by SEED_SECRET)
app.post('/api/setup/seed', async (req, res) => {
  try {
    // Require a secret token to prevent unauthorized seeding
    const seedSecret = process.env.SEED_SECRET;
    const providedSecret = req.headers['x-seed-secret'] || req.body.seed_secret;
    if (!seedSecret || providedSecret !== seedSecret) {
      return res.status(403).json({ error: 'Unauthorized' });
    }

    const prisma = require('./config/database');
    const bcrypt = require('bcrypt');
    
    // Check if admin already exists
    const existingAdmin = await prisma.user.findUnique({
      where: { email: 'admin@mlmplatform.com' }
    });
    
    if (existingAdmin) {
      return res.json({ message: 'Admin already exists', seeded: false });
    }
    
    // Create system settings
    await prisma.systemSetting.upsert({
      where: { id: 1 },
      update: {},
      create: { id: 1, daily_roi_percentage: 0.5 },
    });

    // Create admin user — password comes from env or request body
    const rawPassword = process.env.ADMIN_PASSWORD || req.body.admin_password;
    if (!rawPassword || rawPassword.length < 8) {
      return res.status(400).json({ error: 'admin_password (min 8 chars) is required via env ADMIN_PASSWORD or request body' });
    }
    const adminPassword = await bcrypt.hash(rawPassword, 12);
    const admin = await prisma.user.create({
      data: {
        full_name: 'Platform Admin',
        email: 'admin@mlmplatform.com',
        phone: '+1000000000',
        password_hash: adminPassword,
        referral_code: 'TFG00001',
        role: 'admin',
      },
    });

    // Create wallet for admin
    await prisma.wallet.create({
      data: { user_id: admin.id },
    });

    res.json({ message: 'Database seeded successfully', seeded: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Error handler
app.use(errorHandler);

let server;
let cronTasks = [];
let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`[BOOT] Received ${signal}. Starting graceful shutdown...`);

  for (const task of cronTasks) {
    try {
      task?.stop?.();
    } catch (error) {
      console.error('[BOOT] Failed to stop cron task:', error.message);
    }
  }

  const forceExitTimer = setTimeout(() => {
    console.error('[BOOT] Graceful shutdown timed out. Exiting forcefully.');
    process.exit(1);
  }, 10000);

  try {
    await prisma.$disconnect();
  } catch (error) {
    console.error('[BOOT] Prisma disconnect failed:', error.message);
  }

  server.close((error) => {
    clearTimeout(forceExitTimer);
    if (error) {
      console.error('[BOOT] HTTP server close failed:', error.message);
      process.exit(1);
    }
    console.log('[BOOT] Shutdown complete.');
    process.exit(0);
  });
}

// Start server
server = app.listen(config.port, async () => {
  console.log(`[BOOT] ${WORKER_TAG} listening on port ${config.port}`);
  if (IS_CRON_LEADER) {
    console.log(`[BOOT] ${WORKER_TAG} is the cron leader — starting cron jobs.`);
    cronTasks = [
      ...startSnapshotCronJobs(),
      ...startCronJobs(),
      ...startOtpCleanupCron(),
      ...startLeaderboardCron(),
    ];
  } else {
    console.log(`[BOOT] ${WORKER_TAG} is HTTP-only — skipping cron registration.`);
  }
  // Check email provider configuration at startup. Non-fatal: the server keeps
  // running so unrelated routes still work.
  emailService.verifyConnection().catch((err) => {
    console.error('[BOOT] Email verifyConnection threw:', err.message);
  });
});

server.on('error', (error) => {
  console.error('[BOOT] Server startup failed:', error.message);
  process.exit(1);
});

process.on('SIGINT', () => {
  shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

module.exports = app;
