/**
 * The nightly ROI engines plan a 3X member's day on the wallet principal read
 * under the per-member 3X advisory lock (CapService.loadContext reads it right
 * after taking the lock, before the deposits, as ctx.lockedPrincipal), not on the
 * one read before it.
 *
 * Why: an admin wallet edit or "Recalculate 3X cycle" holds that lock while it
 * moves the wallet and the cycle principal together. An engine that read the
 * wallet first, then waited on the lock, would plan the OLD wallet against the
 * NEW cycles: a cut overpays the uncapped legacy half, a raise underpays it.
 * Legacy-only members take no lock and keep the single early read.
 *
 * The race is modelled by a loadContext stub that "commits" the admin edit
 * (moves the wallet) before handing back the real loadContext over the
 * post-edit deposit rows. No database.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = require('../src/config/database');
const capService = require('../src/services/CapService');
const commissionService = require('../src/services/CommissionService');
const roiService = require('../src/services/ROIService');
const specialRoiService = require('../src/services/SpecialRoiService');
const { makeDb, legacyDeposit, topupDeposit } = require('./helpers/fakeDb');

const D = (v) => new Decimal(v);
const U = 'u1';
const RATE = D('0.005'); // 0.5% a day
const SETTINGS = { daily_roi_percentage: D('0.5') };

const originals = [];
function stub(obj, key, value) {
  originals.push([obj, key, obj[key]]);
  obj[key] = value;
}
const realLoadContext = capService.loadContext;

let state;

// Mixed member: 50,000 legacy + a 3X cycle of 1,00,000; wallet 1,50,000. An
// admin RECALCULATE cut to 1,00,000 (cycle -> 50,000) commits while the
// engine waits on the 3X lock.
function mixedCutScenario() {
  const legacy = legacyDeposit(50000);
  const cycle = topupDeposit(100000);
  state.principal = D(150000);
  state.depositIds = [legacy.id, cycle.id];
  state.afterLock = {
    principal: D(100000),
    deposits: [legacy, { ...cycle, cycle_amount: D(50000), max_eligible: D(150000) }],
  };
}

function stubLoadContext() {
  stub(capService, 'loadContext', async (tx, userId) => {
    state.events.push('loadContext');
    if (state.afterLock) {
      state.principal = state.afterLock.principal; // the admin edit commits
      const db = makeDb({ principal: state.principal, deposits: state.afterLock.deposits });
      db.$executeRaw = async () => 1;
      return realLoadContext.call(capService, db, userId);
    }
    const db = makeDb({ principal: state.principal, deposits: state.deposits });
    db.$executeRaw = async () => 1;
    return realLoadContext.call(capService, db, userId);
  });
}

beforeEach(() => {
  state = { principal: D(0), deposits: [], depositIds: [], afterLock: null, events: [], walletReads: [], credited: null };
  stub(capService, 'applyCredit', async (tx, userId, plan) => { state.applied = plan; });
  stub(commissionService, 'distributeCommission', async () => {});
  stubLoadContext();
});

afterEach(() => {
  while (originals.length) {
    const [obj, key, value] = originals.pop();
    obj[key] = value;
  }
});

const walletApi = () => ({
  findUnique: async () => {
    state.walletReads.push(state.principal);
    state.events.push('wallet-read');
    return { principal_balance: state.principal };
  },
  update: async ({ data }) => {
    state.credited = D(data.roi_balance.increment);
    return {};
  },
});

// standard daily ROI

describe('ROIService.processUserROIWithRetry', () => {
  beforeEach(() => {
    stub(prisma, '$transaction', async (fn) => fn({
      deposit: {
        findMany: async ({ where }) =>
          where.id.in.map((id) => ({ id, last_roi_at: null, is_active: true })),
        updateMany: async () => ({ count: state.depositIds.length }),
      },
      wallet: walletApi(),
      capCredit: { findFirst: async () => null },
      transaction: { create: async () => ({ id: 'roi-tx' }) },
    }));
  });

  const run = () => roiService.processUserROIWithRetry(
    U, 'member', state.depositIds, state.principal, RATE, SETTINGS, new Date()
  );

  test('a cut committed while the engine waited on the lock is paid on the NEW wallet', async () => {
    mixedCutScenario();
    const res = await run();
    assert.equal(res.success, true);
    // legacy 50,000 x 0.5% + cycle 50,000 x 0.5% = 500 (the stale wallet
    // would have paid 1,00,000 legacy + 50,000 cycle = 750)
    assert.ok(state.credited.eq(500), `credited ${state.credited}`);
    assert.ok(state.applied.legacyAmount.eq(250));
    assert.ok(state.applied.topupAmount.eq(250));
    // the second read now happens inside loadContext, under the lock
    assert.deepEqual(state.events, ['wallet-read', 'loadContext']);
  });

  test('a cut below the active minimum committed in the same window: skipped, nothing credited', async () => {
    const cycle = topupDeposit(10000);
    state.principal = D(10000);
    state.depositIds = [cycle.id];
    state.afterLock = { principal: D(900), deposits: [{ ...cycle, cycle_amount: D(900), max_eligible: D(2700) }] };
    const res = await run();
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'inactive_principal_below_minimum');
    assert.equal(state.credited, null);
  });

  test('a legacy-only member reads the wallet once (no lock, no re-read)', async () => {
    const legacy = legacyDeposit(20000);
    state.principal = D(20000);
    state.deposits = [legacy];
    state.depositIds = [legacy.id];
    const res = await run();
    assert.equal(res.success, true);
    assert.ok(state.credited.eq(100));
    assert.equal(state.walletReads.length, 1);
  });
});

// Special ROI

describe('SpecialRoiService.processSingleCycle', () => {
  const cycleRow = {
    id: 'c1', user_id: U, status: 'ACTIVE', last_roi_date: null, rate_percent: D(10),
    duration_days: 30, days_paid: 0, total_paid: D(0), cycle_number: 1,
  };

  beforeEach(() => {
    stub(prisma, '$transaction', async (fn) => fn({
      specialRoiCycle: {
        findUnique: async () => ({ ...cycleRow }),
        updateMany: async () => ({ count: 1 }),
      },
      wallet: walletApi(),
      deposit: { findFirst: async () => null },
      transaction: { create: async () => ({ id: 'sp-tx' }) },
    }));
  });

  test('a cut committed while waiting on the lock is planned on the NEW wallet', async () => {
    mixedCutScenario();
    const res = await specialRoiService.processSingleCycle('c1', '2026-10-09');
    assert.equal(res.success, true);

    const dailyRate = specialRoiService.getDailyRate(cycleRow.rate_percent, cycleRow.duration_days);
    const db = makeDb({ principal: 100000, deposits: state.afterLock.deposits });
    db.$executeRaw = async () => 1;
    const ctx = await realLoadContext.call(capService, db, U);
    const fresh = capService.planSpecialCredit(ctx, D(100000), dailyRate).amount;
    const stale = capService.planSpecialCredit(ctx, D(150000), dailyRate).amount;
    assert.ok(!fresh.eq(stale), 'the scenario distinguishes the two reads');
    assert.ok(state.credited.eq(fresh), `credited ${state.credited}, expected ${fresh}`);
    // the second read now happens inside loadContext, under the lock
    assert.deepEqual(state.events, ['wallet-read', 'loadContext']);
  });

  test('a legacy-only member reads the wallet once', async () => {
    const legacy = legacyDeposit(30000);
    state.principal = D(30000);
    state.deposits = [legacy];
    const res = await specialRoiService.processSingleCycle('c1', '2026-10-09');
    assert.equal(res.success, true);
    assert.equal(state.walletReads.length, 1);
  });
});
