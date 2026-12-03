const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const CommissionService = require('../src/services/CommissionService');
const activationService = require('../src/services/ActivationService');
const { isActivePrincipal } = require('../src/utils/activeStatus');

// ID-ACTIVATION GATE (owner rule, 2026-09-02)
// This script's whole job is "find commissions that are missing against ROI
// rows and credit them". After the activation change, every commission the
// gate DELIBERATELY withheld from an unactivated member's upline looks exactly
// like a missing commission — so without this check a single run would pay
// back, in bulk, precisely the income decision E5 says is forfeited, and the
// money is unrecoverable once withdrawn.
//
// It is a SIXTH commission door: it writes L1-L11 and DIRECT_BONUS rows
// directly rather than through CommissionService.distributeCommission, so the
// gate the five live doors share does not reach it.
const activationCache = new Map();
async function memberActivated(userId) {
  if (!activationCache.has(userId)) {
    activationCache.set(userId, await activationService.isMemberActivated(prisma, userId));
  }
  return activationCache.get(userId);
}

const OLD_MIN_PRINCIPAL = new Decimal('10000');
const NEW_MIN_PRINCIPAL = new Decimal('1000');
const DEFAULT_FROM_DATE = '2026-05-31';
const DIRECT_BONUS_RATE = new Decimal('0.05');
const LOCK_PERIOD_DAYS = 200;

// The remote DB intermittently drops connections mid-run ("forcibly closed by
// remote host" / P1017). Retry connection-class failures with backoff; Prisma
// re-establishes a fresh connection on the next query. Safe because every write
// path is idempotent (in-transaction existence re-check before crediting).
function isRetryableDbError(err) {
  if (['P1017', 'P1001', 'P1002', 'P2024', 'P2034'].includes(err?.code)) return true;
  const m = String(err?.message || '').toLowerCase();
  return m.includes('connection') || m.includes('closed') || m.includes('reset')
    || m.includes('terminating') || m.includes('timeout') || m.includes('socket');
}

async function withDbRetry(fn, label, maxAttempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableDbError(err)) throw err;
      const delay = Math.min(500 * 2 ** (attempt - 1), 8000);
      console.warn(`[retry] ${label}: ${err.code || ''} ${String(err.message).split('\n')[0]} — attempt ${attempt}/${maxAttempts}, waiting ${delay}ms`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function getISTDateString(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

function parseDateParts(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  if (!year || !month || !day) {
    throw new Error(`Invalid date: ${dateString}. Expected YYYY-MM-DD.`);
  }
  return { year, month, day };
}

function getISTDayBoundsUTC(dateString) {
  const { year, month, day } = parseDateParts(dateString);
  const start = new Date(Date.UTC(year, month - 1, day, -5, -30, 0, 0));
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}

function addDays(dateString, days) {
  const { year, month, day } = parseDateParts(dateString);
  const d = new Date(Date.UTC(year, month - 1, day + days, 0, 0, 0));
  return d.toISOString().split('T')[0];
}

function getUnlockDate(creditedDate) {
  return addDays(creditedDate, LOCK_PERIOD_DAYS);
}

function isNewlyEligibleBand(principal) {
  const value = new Decimal(principal || 0);
  return value.gte(NEW_MIN_PRINCIPAL) && value.lt(OLD_MIN_PRINCIPAL);
}

function parseArgs() {
  const args = process.argv.slice(2);
  const readArg = (name, fallback = null) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : fallback;
  };

  return {
    from: readArg('--from', DEFAULT_FROM_DATE),
    to: readArg('--to', getISTDateString()),
    confirm: args.includes('--confirm'),
  };
}

async function getRoiRate() {
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  return new Decimal(settings?.daily_roi_percentage || 1).div(100);
}

async function getSnapshotPrincipal(tx, userId, dateString) {
  const snapshot = await tx.principalBalanceSnapshot.findUnique({
    where: {
      user_id_snapshot_date: {
        user_id: userId,
        snapshot_date: dateString,
      },
    },
    select: { principal_balance: true },
  });

  return snapshot ? new Decimal(snapshot.principal_balance) : null;
}

async function hasIncomeTransactionForDay(tx, userId, dateString, type) {
  const { start, end } = getISTDayBoundsUTC(dateString);
  const existing = await tx.transaction.findFirst({
    where: {
      user_id: userId,
      type,
      created_at: { gte: start, lt: end },
    },
    select: { id: true },
  });
  return Boolean(existing);
}

async function getRoiRunDates(from, to) {
  const runs = await prisma.roiRun.findMany({
    where: {
      run_date: { gte: from, lte: to },
      status: { in: ['COMPLETED', 'PARTIAL'] },
    },
    orderBy: { run_date: 'asc' },
    select: { run_date: true },
  });
  return runs.map((run) => run.run_date);
}

async function backfillOwnRoiForDate(dateString, roiRate, dryRun) {
  const { start } = getISTDayBoundsUTC(dateString);
  const { end } = getISTDayBoundsUTC(dateString);
  const creditedAt = new Date(start.getTime() + 60 * 1000);
  const snapshots = await prisma.principalBalanceSnapshot.findMany({
    where: {
      snapshot_date: dateString,
      principal_balance: { gte: NEW_MIN_PRINCIPAL, lt: OLD_MIN_PRINCIPAL },
      num_active_deposits: { gt: 0 },
    },
    select: {
      user_id: true,
      principal_balance: true,
      user: { select: { full_name: true, email: true } },
    },
    orderBy: { user_id: 'asc' },
  });

  let credited = 0;
  let skippedExisting = 0;
  let total = new Decimal(0);
  const proposedRois = [];
  const existingRoiTransactions = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: { gte: start, lt: end },
      user_id: { in: snapshots.map((snapshot) => snapshot.user_id) },
    },
    select: { user_id: true },
  });
  const existingRoiUsers = new Set(existingRoiTransactions.map((tx) => tx.user_id));

  for (const snapshot of snapshots) {
    const principal = new Decimal(snapshot.principal_balance);
    const amount = principal.mul(roiRate);
    if (amount.lte(0)) continue;

    if (existingRoiUsers.has(snapshot.user_id)) {
      skippedExisting += 1;
      continue;
    }

    const result = dryRun
      ? { credited: true }
      : await prisma.$transaction(async (tx) => {
        if (await hasIncomeTransactionForDay(tx, snapshot.user_id, dateString, 'ROI')) {
          return { skipped: true };
        }

        await tx.wallet.update({
          where: { user_id: snapshot.user_id },
          data: { roi_balance: { increment: amount } },
        });

        await tx.transaction.create({
          data: {
            user_id: snapshot.user_id,
            wallet_type: 'ROI',
            type: 'ROI',
            reference_id: `min-principal-policy:${dateString}:roi`,
            amount,
            description: null,
            created_at: creditedAt,
          },
        });

        return { credited: true };
      }, { timeout: 120000 });

    if (result.skipped) {
      skippedExisting += 1;
    } else {
      credited += 1;
      total = total.add(amount);
      proposedRois.push({
        id: null,
        user_id: snapshot.user_id,
        amount,
        created_at: creditedAt,
      });
    }
  }

  if (credited > 0 || skippedExisting > 0) {
    console.log(`${dryRun ? '[DRY] ' : ''}${dateString} ROI: ${credited} credit(s), total ${total.toFixed(2)}, skipped existing ${skippedExisting}`);
  }

  return { credited, skippedExisting, total, proposedRois };
}

// Bulk-load the read context for the level-commission pass ONCE: the sponsor
// tree, each sponsor's referral registration times, and the window's snapshots.
// The per-ROI walk then runs entirely in memory — replacing tens of thousands of
// sequential per-hop round-trips (which a remote DB was dropping mid-run) with a
// couple of bulk reads.
async function buildCommissionContext(from, to) {
  const users = await withDbRetry(
    () => prisma.user.findMany({ select: { id: true, sponsor_id: true, created_at: true } }),
    'load users',
  );
  const sponsorOf = new Map();
  const refTimes = new Map(); // sponsor_id -> [epoch ms of each direct referral's registration]
  for (const u of users) {
    sponsorOf.set(u.id, u.sponsor_id || null);
    if (u.sponsor_id) {
      if (!refTimes.has(u.sponsor_id)) refTimes.set(u.sponsor_id, []);
      refTimes.get(u.sponsor_id).push(u.created_at.getTime());
    }
  }
  const snapRows = await withDbRetry(
    () => prisma.principalBalanceSnapshot.findMany({
      where: { snapshot_date: { gte: from, lte: to } },
      select: { user_id: true, snapshot_date: true, principal_balance: true },
    }),
    'load snapshots',
  );
  const snapshot = new Map();
  for (const s of snapRows) snapshot.set(`${s.user_id}|${s.snapshot_date}`, new Decimal(s.principal_balance));
  return { sponsorOf, refTimes, snapshot, dayEndCache: new Map() };
}

// Sponsor's direct-referral count AS OF the ROI's IST date (registered before the
// next IST midnight) — NOT its live total, which would retroactively grant deeper
// levels the sponsor only unlocked by gaining referrals after the ROI ran.
function referralsAsOf(ctx, sponsorId, dateString) {
  let dayEnd = ctx.dayEndCache.get(dateString);
  if (dayEnd === undefined) {
    dayEnd = getISTDayBoundsUTC(dateString).end.getTime();
    ctx.dayEndCache.set(dateString, dayEnd);
  }
  const times = ctx.refTimes.get(sponsorId) || [];
  let count = 0;
  for (const t of times) if (t < dayEnd) count += 1;
  return count;
}

// Level commissions owed on a single ROI under the new rule, computed in memory.
// An upline is owed its level share whenever it is ACTIVE (snapshot principal
// >= NEW_MIN, i.e. >= 1000) and the level is unlocked as of the ROI date —
// regardless of band. This covers BOTH cases the policy change creates:
// newly-eligible [1000,10000) uplines on any ROI, AND already-active (>=10000)
// uplines on the backfilled ROIs of [1000,10000) downlines (which generated no
// ROI under the old rule, so their uplines were never paid). The caller's
// idempotency check skips any commission already credited live, so widening to
// all active uplines cannot double-pay the >=10000 uplines the live run paid.
function computeExpectedActiveUplineCommissions(roiTx, dateString, ctx) {
  const expected = [];
  const roiAmount = new Decimal(roiTx.amount);
  let currentUserId = roiTx.user_id;

  for (let level = 1; level <= CommissionService.MAX_LEVEL; level += 1) {
    const sponsorId = ctx.sponsorOf.get(currentUserId);
    if (!sponsorId) break;

    const unlockedLevels = CommissionService.getUnlockedLevels(referralsAsOf(ctx, sponsorId, dateString));
    const principal = ctx.snapshot.get(`${sponsorId}|${dateString}`) || null;

    if (level <= unlockedLevels && principal && isActivePrincipal(principal)) {
      const amount = roiAmount.mul(CommissionService.getLevelPercent(level));
      if (amount.gt(0)) {
        expected.push({
          userId: sponsorId,
          level,
          type: CommissionService.getCommissionType(level),
          amount,
        });
      }
    }

    currentUserId = sponsorId;
  }

  return expected;
}

async function backfillLevelCommissions(from, to, dryRun, extraRoiTransactions = []) {
  const { start } = getISTDayBoundsUTC(from);
  const { end } = getISTDayBoundsUTC(to);
  const existingRoiTransactions = await withDbRetry(
    () => prisma.transaction.findMany({
      where: {
        type: 'ROI',
        created_at: { gte: start, lt: end },
      },
      orderBy: { created_at: 'asc' },
      select: { id: true, user_id: true, amount: true, created_at: true },
    }),
    'load ROI transactions',
  );
  const allRoiTransactions = [...existingRoiTransactions, ...extraRoiTransactions];

  // Drop ROI rows whose EARNER is not activated: their uplines are owed
  // nothing for those days and never will be.
  const roiTransactions = [];
  let skippedUnactivated = 0;
  for (const t of allRoiTransactions) {
    if (await memberActivated(t.user_id)) roiTransactions.push(t);
    else skippedUnactivated += 1;
  }
  if (skippedUnactivated > 0) {
    console.log(
      `[GATE] Skipped ${skippedUnactivated} ROI row(s) belonging to members whose ID is not active — ` +
      'their upline income is forfeited, not backfillable.'
    );
  }

  // One-time bulk reads: walk context + commissions already credited (live or a
  // prior backfill run) against these ROI txs, for in-memory idempotency. Keyed
  // by `${reference_id}|${user_id}` — an upline appears at exactly one level per
  // chain, so that pair uniquely identifies its commission on a given ROI.
  const ctx = await buildCommissionContext(from, to);
  const realRoiIds = existingRoiTransactions.map((t) => t.id);
  const presentRows = realRoiIds.length
    ? await withDbRetry(
        () => prisma.transaction.findMany({
          where: { type: { in: CommissionService.getAllCommissionTypes() }, reference_id: { in: realRoiIds } },
          select: { user_id: true, reference_id: true },
        }),
        'load existing commissions',
      )
    : [];
  const present = new Set();
  for (const c of presentRows) present.add(`${c.reference_id}|${c.user_id}`);

  // Flatten every owed commission across all ROI txs, skipping those already
  // present (live credits + any prior partial backfill run).
  const allMissing = [];
  let skippedExisting = 0;
  for (const roiTx of roiTransactions) {
    const dateString = getISTDateString(roiTx.created_at);
    const expected = computeExpectedActiveUplineCommissions(roiTx, dateString, ctx);
    for (const commission of expected) {
      if (roiTx.id && present.has(`${roiTx.id}|${commission.userId}`)) {
        skippedExisting += 1;
      } else {
        allMissing.push({
          userId: commission.userId,
          type: commission.type,
          referenceId: roiTx.id,
          amount: commission.amount,
          createdAt: roiTx.created_at,
        });
      }
    }
  }

  let credited = 0;
  let total = new Decimal(0);

  if (dryRun) {
    credited = allMissing.length;
    total = allMissing.reduce((sum, m) => sum.add(m.amount), new Decimal(0));
  } else if (allMissing.length > 0) {
    // Single atomic, batched write: ONE createMany for every commission row plus
    // ONE summed referral_balance increment per upline — ~100 round-trips instead
    // of ~5,500 per-row ones (which the remote DB kept dropping mid-run / outran
    // the run timeout). Wrapped in retry that RE-READS the present set on every
    // attempt, so a retry after a lost commit-ack recomputes against current DB
    // state and never double-credits.
    const written = await withDbRetry(async () => {
      const freshRows = realRoiIds.length
        ? await prisma.transaction.findMany({
            where: { type: { in: CommissionService.getAllCommissionTypes() }, reference_id: { in: realRoiIds } },
            select: { user_id: true, reference_id: true },
          })
        : [];
      const freshPresent = new Set(freshRows.map((c) => `${c.reference_id}|${c.user_id}`));
      const toWrite = allMissing.filter((m) => m.referenceId && !freshPresent.has(`${m.referenceId}|${m.userId}`));
      if (toWrite.length === 0) return { count: 0, amount: new Decimal(0) };

      const byUser = new Map();
      for (const m of toWrite) byUser.set(m.userId, (byUser.get(m.userId) || new Decimal(0)).add(m.amount));

      await prisma.$transaction(async (tx) => {
        await tx.transaction.createMany({
          data: toWrite.map((m) => ({
            user_id: m.userId,
            wallet_type: 'REFERRAL',
            type: m.type,
            reference_id: m.referenceId,
            amount: m.amount,
            corrected_amount: m.amount,
            description: null,
            created_at: m.createdAt,
          })),
        });
        for (const [userId, sum] of byUser) {
          await tx.wallet.update({
            where: { user_id: userId },
            data: { referral_balance: { increment: sum } },
          });
        }
      }, { timeout: 120000 });

      return { count: toWrite.length, amount: toWrite.reduce((s, m) => s.add(m.amount), new Decimal(0)) };
    }, 'credit missing level commissions');
    credited = written.count;
    total = written.amount;
  }

  if (credited > 0) {
    console.log(`${dryRun ? '[DRY] ' : ''}Level commissions: ${credited} credit(s), total ${total.toFixed(2)}`);
  }

  return { credited, skippedExisting, total };
}

async function backfillDirectBonuses(from, to, dryRun) {
  const { start } = getISTDayBoundsUTC(from);
  const { end } = getISTDayBoundsUTC(to);
  const deposits = await prisma.deposit.findMany({
    where: { created_at: { gte: start, lt: end } },
    include: {
      user: { select: { sponsor_id: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  let credited = 0;
  let skippedExisting = 0;
  let missingSnapshots = 0;
  let total = new Decimal(0);

  let skippedUnactivatedDeposits = 0;
  for (const deposit of deposits) {
    const sponsorId = deposit.user?.sponsor_id;
    if (!sponsorId) continue;

    // Same gate as the live door in PaymentService.approvePayment: no direct
    // bonus for a deposit made while the member's own ID was not active.
    if (!(await memberActivated(deposit.user_id))) {
      skippedUnactivatedDeposits += 1;
      continue;
    }

    const dateString = getISTDateString(deposit.created_at);
    const amount = new Decimal(deposit.amount).mul(DIRECT_BONUS_RATE);

    const result = dryRun ? await (async () => {
      const principal = await getSnapshotPrincipal(prisma, sponsorId, dateString);
      if (!principal) return { missingSnapshot: true };
      if (!isNewlyEligibleBand(principal)) return { notEligible: true };

      const existing = await prisma.transaction.findFirst({
        where: {
          user_id: sponsorId,
          type: 'DIRECT_BONUS',
          reference_id: deposit.id,
        },
        select: { id: true },
      });

      if (existing) return { skipped: true };

      return { credited: true };
    })() : await prisma.$transaction(async (tx) => {
      const principal = await getSnapshotPrincipal(tx, sponsorId, dateString);
      if (!principal) return { missingSnapshot: true };
      if (!isNewlyEligibleBand(principal)) return { notEligible: true };

      const existing = await tx.transaction.findFirst({
        where: {
          user_id: sponsorId,
          type: 'DIRECT_BONUS',
          reference_id: deposit.id,
        },
        select: { id: true },
      });

      if (existing) return { skipped: true };

        await tx.wallet.update({
          where: { user_id: sponsorId },
          data: { referral_balance: { increment: amount } },
        });

        await tx.transaction.create({
          data: {
            user_id: sponsorId,
            wallet_type: 'REFERRAL',
            type: 'DIRECT_BONUS',
          reference_id: deposit.id,
          amount,
          description: null,
            created_at: deposit.created_at,
          },
        });

      return { credited: true };
    }, { timeout: 120000 });

    if (result.missingSnapshot) missingSnapshots += 1;
    else if (result.skipped) skippedExisting += 1;
    else if (result.credited) {
      credited += 1;
      total = total.add(amount);
    }
  }

  if (credited > 0) {
    console.log(`${dryRun ? '[DRY] ' : ''}Direct bonuses: ${credited} credit(s), total ${total.toFixed(2)}`);
  }
  if (skippedUnactivatedDeposits > 0) {
    console.log(
      `[GATE] Skipped ${skippedUnactivatedDeposits} deposit(s) whose member's ID is not active — ` +
      'their sponsor is owed no direct bonus for those, now or later.'
    );
  }

  return { credited, skippedExisting, missingSnapshots, total };
}


function addSummary(target, source) {
  target.credited += source.credited || 0;
  target.skippedExisting += source.skippedExisting || 0;
  target.total = target.total.add(source.total || 0);
  if (source.missingSnapshots) target.missingSnapshots += source.missingSnapshots;
  if (source.skippedNoRun) target.skippedNoRun += 1;
}

async function main() {
  const options = parseArgs();
  const dryRun = !options.confirm;

  if (options.from > options.to) {
    throw new Error(`--from (${options.from}) must be before or equal to --to (${options.to})`);
  }

  console.log('Minimum principal policy income backfill');
  console.log(`Range: ${options.from} to ${options.to}`);
  console.log(`Policy: own income (ROI / Future Stake / direct bonus) for principal in [${NEW_MIN_PRINCIPAL}, ${OLD_MIN_PRINCIPAL}); level commissions to ALL active uplines (>= ${NEW_MIN_PRINCIPAL}) with levels unlocked as of the ROI date, idempotent vs live credits`);
  console.log(`Mode: ${dryRun ? 'DRY RUN' : 'CONFIRMED - writing wallet credits'}`);
  console.log('');

  const roiRate = await getRoiRate();
  const roiRunDates = await getRoiRunDates(options.from, options.to);

  const summary = {
    roi: { credited: 0, skippedExisting: 0, missingSnapshots: 0, skippedNoRun: 0, total: new Decimal(0) },
    level: { credited: 0, skippedExisting: 0, missingSnapshots: 0, skippedNoRun: 0, total: new Decimal(0) },
    direct: { credited: 0, skippedExisting: 0, missingSnapshots: 0, skippedNoRun: 0, total: new Decimal(0) },
  };
  const proposedRois = [];

  for (const dateString of roiRunDates) {
    const roiResult = await backfillOwnRoiForDate(dateString, roiRate, dryRun);
    addSummary(summary.roi, roiResult);
    if (dryRun) proposedRois.push(...roiResult.proposedRois);
  }

  addSummary(summary.level, await backfillLevelCommissions(options.from, options.to, dryRun, proposedRois));
  addSummary(summary.direct, await backfillDirectBonuses(options.from, options.to, dryRun));

  console.log('');
  console.log('Summary');
  console.log(`ROI wallet credits:          ${summary.roi.credited} users/days, total ${summary.roi.total.toFixed(2)}, skipped existing ${summary.roi.skippedExisting}`);
  console.log(`Level income credits:        ${summary.level.credited} transactions, total ${summary.level.total.toFixed(2)}, skipped existing ${summary.level.skippedExisting}`);
  console.log(`Direct bonus credits:        ${summary.direct.credited} transactions, total ${summary.direct.total.toFixed(2)}, skipped existing ${summary.direct.skippedExisting}, missing snapshots ${summary.direct.missingSnapshots}`);

  if (dryRun) {
    console.log('');
    console.log('No data was changed. Re-run with --confirm to credit wallets.');
  }
}

main()
  .catch((err) => {
    console.error('FATAL:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
