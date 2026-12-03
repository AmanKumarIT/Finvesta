/**
 * "Recalculate 3X cycle" — AdminService.updateUserWallet, principal_mode
 * 'RECALCULATE' (owner decisions, 8 Oct 2026; since 15 Oct 2026 it lowers
 * or re-syncs only — a raise is always a Top-up investment and is refused):
 *
 *   - the new TOTAL principal is followed by the member's RUNNING 3X cycles:
 *     each one the cut reaches gets cycle_amount = its new principal,
 *     max_eligible = 3 x that, and keeps total_received (ROI already paid
 *     counts toward the new ceiling);
 *   - the legacy part of the wallet and every finished cycle are untouched;
 *   - with several running cycles the cut comes out of the NEWEST first (by
 *     start date), down to 0, then the one before it (19 Oct 2026); a cycle
 *     the cut never reaches is not written;
 *   - a cut that puts a cycle's new ceiling at or below what it already
 *     received closes it QUIETLY (renewed by itself: no renewal slot, no
 *     freeze);
 *   - no Deposit, no referral bonus, no renewal link, no ₹10,000 minimum,
 *     Deposit.amount never rewritten, admin_principal_adjustment untouched in
 *     the normal case, one ADMIN_CYCLE_RECALC ledger row;
 *   - a cut is ALSO booked as a principal withdrawal: an APPROVED Withdrawal
 *     (source 'ADMIN') and an ADMIN_PRINCIPAL_WITHDRAWAL ledger row;
 *   - the ROI engine (loadContext / planDailyRoi), the withdrawable-principal
 *     guard and the untracked-principal sweep all follow cycle_amount;
 *   - the per-member advisory lock is taken BEFORE the wallet row lock, in
 *     every mode.
 *
 * No database: the transaction is an in-memory fake whose deposit READS are
 * evaluated by tests/helpers/fakeDb (which throws on any filter it does not
 * model), and whose writes are applied to the same rows.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = require('../src/config/database');
const adminService = require('../src/services/AdminService');
const { planCycleRecalc } = require('../src/services/AdminService');
const capService = require('../src/services/CapService');
const directBonusService = require('../src/services/DirectBonusService');
const cacheInvalidationService = require('../src/services/CacheInvalidationService');
const {
  makeDb, legacyDeposit, topupDeposit, exhaustedTopup,
} = require('./helpers/fakeDb');

const D = (v) => new Decimal(v);
const U = 'u1';
const RATE = D('0.005');

// in-memory store

let store;

function freshStore() {
  return { wallet: null, deposits: [], transactions: [], withdrawals: [], events: [], txSeq: 0 };
}

function setWallet({ principal, roi = 0, referral = 0, adj = 0 }) {
  store.wallet = {
    user_id: U,
    principal_balance: D(principal),
    roi_balance: D(roi),
    referral_balance: D(referral),
    admin_principal_adjustment: D(adj),
  };
}

function addDeposit(row) {
  store.deposits.push(row);
  return row;
}

const dep = (id) => store.deposits.find((d) => d.id === id);
const txOfType = (type) => store.transactions.filter((t) => t.type === type);

function applyData(row, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === 'object' && !(v instanceof Decimal) && !(v instanceof Date)) {
      if ('increment' in v) row[k] = D(row[k]).add(D(v.increment));
      else if ('decrement' in v) row[k] = D(row[k]).sub(D(v.decrement));
      else throw new Error(`fake: unsupported update op on ${k}`);
    } else {
      row[k] = v;
    }
  }
  return row;
}

// A fakeDb client over the CURRENT rows — for reads only.
const reader = () => makeDb({ principal: store.wallet ? store.wallet.principal_balance : 0, deposits: store.deposits });

function makeTx() {
  return {
    // The per-member 3X advisory lock (CapService._acquireUserLock).
    $executeRaw: async (strings) => {
      const sql = strings.join('?');
      if (!/pg_advisory_xact_lock/.test(sql)) throw new Error(`fake: unexpected executeRaw: ${sql}`);
      store.events.push('advisory-lock');
      return 1;
    },
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?');
      if (!/FROM "Wallet"/.test(sql) || !/FOR UPDATE/.test(sql)) {
        throw new Error(`fake: unexpected raw SQL: ${sql}`);
      }
      assert.equal(values[0], U);
      store.events.push('wallet-for-update');
      return store.wallet ? [{ ...store.wallet }] : [];
    },
    wallet: {
      update: async ({ where, data }) => {
        assert.equal(where.user_id, U);
        return { ...applyData(store.wallet, data) };
      },
      findUnique: async () => (store.wallet ? { ...store.wallet } : null),
    },
    user: {
      findUnique: async () => ({ id: U, sponsor_id: 'sponsor', full_name: U, legacy_roi_override: false }),
    },
    deposit: {
      findMany: (args) => reader().deposit.findMany(args),
      findFirst: (args) => reader().deposit.findFirst(args),
      findUnique: (args) => reader().deposit.findUnique(args),
      update: async ({ where, data }) => {
        const row = dep(where.id);
        if (!row) throw new Error('fake: deposit not found');
        store.events.push(`deposit-update:${where.id}`);
        return { ...applyData(row, data) };
      },
      create: async () => { throw new Error('a recalculation must never create a Deposit'); },
    },
    transaction: {
      create: async ({ data }) => {
        const row = { id: `tx-${++store.txSeq}`, corrected_amount: null, reference_id: null, ...data };
        store.transactions.push(row);
        return { ...row };
      },
    },
    // A cut is booked as an APPROVED principal withdrawal.
    withdrawal: {
      create: async ({ data }) => {
        const row = { id: `wd-${++store.txSeq}`, ...data };
        store.withdrawals.push(row);
        return { ...row };
      },
    },
  };
}

// The untracked-principal sweep's view of the ledger: sums the ONE type it
// asks for, from the rows the edits above actually wrote — so a sweep that
// started counting the admin cut's own row would see it here.
function ledgerAggregate({ where }) {
  const rows = store.transactions.filter((t) => (t.user_id === where.user_id) && t.type === where.type);
  return { _sum: { amount: rows.length ? rows.reduce((a, t) => a.add(D(t.amount)), D(0)) : null } };
}

// stubs

const originals = [];
function stub(obj, key, value) {
  originals.push([obj, key, obj[key]]);
  obj[key] = value;
}

let headroom;

beforeEach(() => {
  store = freshStore();
  headroom = null;
  stub(prisma, '$transaction', async (fn) => fn(makeTx()));
  // NOT stubbed: capService._acquireUserLock — the real one runs against the
  // fake's $executeRaw, which is what the lock-order assertions observe.
  stub(capService, 'getHeadroom', async () => headroom);
  stub(capService, 'linkRenewal', async () => { throw new Error('a recalculation must never link a renewal'); });
  stub(capService, 'depositCapFields', async () => ({ policy_version: 'LEGACY' }));
  stub(capService, 'legacyWithdrawablePrincipal', async () => ({ hasLocked: false }));
  stub(directBonusService, 'payForNewDeposit', async () => { throw new Error('a recalculation must never pay a bonus'); });
  stub(cacheInvalidationService, 'invalidateUplineChain', async () => {});
});

afterEach(() => {
  while (originals.length) {
    const [obj, key, value] = originals.pop();
    obj[key] = value;
  }
});

const recalc = (principal, extra = {}) =>
  adminService.updateUserWallet(U, { principal_balance: String(principal), principal_mode: 'RECALCULATE', ...extra });

// a raise is refused

describe('a raise is always a Top-up, never a recalculation (15 Oct 2026)', () => {
  for (const [label, body] of [
    ['RECALCULATE', { principal_mode: 'RECALCULATE' }],
    ['recalculate (any case)', { principal_mode: 'recalculate' }],
    ['RECALCULATE with a reason and override_cap', { principal_mode: 'RECALCULATE', reason: 'owner asked', override_cap: true }],
    ['CORRECTION', { principal_mode: 'CORRECTION', reason: 'fix' }],
  ]) {
    test(`${label}: 400 with the Top-up message, nothing written`, async () => {
      setWallet({ principal: 10000, adj: -200 });
      const d = addDeposit(topupDeposit(10000, null, { total_received: D(1500) }));

      await assert.rejects(
        adminService.updateUserWallet(U, { principal_balance: '25000', ...body }),
        (err) => err.status === 400
          && err.code === 'PRINCIPAL_RAISE_NEEDS_TOPUP'
          && err.message === 'An increase in principal is always an investment (deposit + referral bonus) — choose Top-up.'
      );
      assert.ok(store.wallet.principal_balance.eq(10000));
      assert.ok(store.wallet.admin_principal_adjustment.eq(-200));
      assert.ok(D(d.cycle_amount).eq(10000));
      assert.equal(d.cycle_rebased_at, null);
      assert.equal(store.transactions.length, 0);
      assert.equal(store.withdrawals.length, 0);
    });
  }

  test('even a ₹500 raise is refused (no "small recalculation" door)', async () => {
    setWallet({ principal: 10000 });
    addDeposit(topupDeposit(10000));
    await assert.rejects(recalc(10500), (err) => err.status === 400 && /choose Top-up/.test(err.message));
  });
});

// a cut: the full picture

describe('cut on a single running cycle', () => {
  test('ceiling becomes 3X the new principal, ROI already paid is kept, booked as a principal withdrawal', async () => {
    setWallet({ principal: 25000, adj: -200 });
    const d = addDeposit(topupDeposit(25000, null, { total_received: D(1500) }));

    const res = await recalc(10000, { reason: 'owner asked' });
    const pc = res.principal_change;

    assert.ok(D(d.cycle_amount).eq(10000));
    assert.ok(D(d.max_eligible).eq(30000));
    assert.ok(D(d.total_received).eq(1500), 'paid ROI is kept');
    assert.ok(D(d.amount).eq(25000), 'Deposit.amount (money received) is never rewritten');
    assert.ok(d.cycle_rebased_at instanceof Date);
    assert.equal(d.is_capped, false);
    assert.equal(d.renewed_by_deposit_id, null);

    assert.ok(store.wallet.principal_balance.eq(10000));
    assert.ok(store.wallet.admin_principal_adjustment.eq(-200), 'adjustment untouched: the cut is in the cycle');
    assert.equal(store.deposits.length, 1, 'no Deposit created');

    const rows = txOfType('ADMIN_CYCLE_RECALC');
    assert.equal(rows.length, 1);
    assert.ok(D(rows[0].amount).eq(15000));
    assert.equal(rows[0].wallet_type, 'PRINCIPAL');
    assert.match(rows[0].description, /25000\.00 -> 10000\.00/);
    assert.match(rows[0].description, /Reason: owner asked/);

    // ... and the principal withdrawal it is booked as.
    assert.equal(store.withdrawals.length, 1);
    const w = store.withdrawals[0];
    assert.equal(w.user_id, U);
    assert.equal(w.wallet_type, 'PRINCIPAL');
    assert.ok(D(w.requested_amount).eq(15000));
    assert.ok(D(w.net_amount).eq(15000));
    assert.ok(D(w.admin_charge).eq(0));
    assert.equal(w.status, 'APPROVED');
    assert.ok(w.processed_at instanceof Date);
    assert.equal(w.upi_id, null);
    assert.equal(w.source, 'ADMIN');
    const wRows = txOfType('ADMIN_PRINCIPAL_WITHDRAWAL');
    assert.equal(wRows.length, 1);
    assert.ok(D(wRows[0].amount).eq(15000));
    assert.equal(wRows[0].wallet_type, 'PRINCIPAL');
    assert.equal(wRows[0].reference_id, w.id);
    assert.match(wRows[0].description, /owner asked/);
    assert.equal(store.transactions.length, 2, 'the recalculation row and the withdrawal row, nothing else');

    assert.equal(pc.mode, 'RECALCULATE');
    assert.equal(pc.principal_diff, '-15000.00');
    assert.equal(pc.invested, '0.00');
    assert.equal(pc.restored, '0.00');
    assert.equal(pc.corrected, '0.00');
    assert.equal(pc.reduced, '0.00');
    assert.equal(pc.withdrawn, '15000.00');
    assert.equal(pc.withdrawal_id, w.id);
    assert.equal(pc.deposit_id, null);
    assert.equal(pc.bonus_paid, '0.00');
    assert.equal(pc.bonus_deferred, false);
    assert.equal(pc.removed_outstanding, '200.00');
    assert.deepEqual(pc.skipped_unchanged, []);
    assert.deepEqual(pc.warnings, []);
    assert.deepEqual(pc.cycles, [{
      deposit_id: d.id,
      old_cycle_amount: '25000.00',
      new_cycle_amount: '10000.00',
      old_max_eligible: '75000.00',
      new_max_eligible: '30000.00',
      total_received: '1500.00',
      remaining: '28500.00',
      closed: false,
    }]);
  });

  test('no reason needed, and works in any case of the mode string', async () => {
    setWallet({ principal: 12000 });
    const d = addDeposit(topupDeposit(12000));
    await adminService.updateUserWallet(U, { principal_balance: '10000', principal_mode: 'recalculate' });
    assert.ok(D(d.cycle_amount).eq(10000));
    assert.ok(D(d.max_eligible).eq(30000));
  });
});

// cut

describe('cut', () => {
  test('lowers cycle principal and ceiling; no cap-override refusal; remaining recomputed', async () => {
    setWallet({ principal: 100000 });
    headroom = D(300000); // would refuse a TOPUP-mode cut — must not matter here
    const d = addDeposit(topupDeposit(100000, null, { total_received: D(5000) }));

    const res = await recalc(10000);

    assert.ok(D(d.cycle_amount).eq(10000));
    assert.ok(D(d.max_eligible).eq(30000));
    assert.ok(D(d.total_received).eq(5000));
    assert.ok(D(d.amount).eq(100000));
    assert.equal(d.is_capped, false);
    assert.ok(store.wallet.principal_balance.eq(10000));
    assert.ok(store.wallet.admin_principal_adjustment.eq(0));
    assert.equal(res.principal_change.cycles[0].remaining, '25000.00');
    assert.equal(txOfType('ADMIN_CAP_OVERRIDE').length, 0);
    assert.equal(txOfType('ADMIN_ADJUSTMENT').length, 0);
    assert.ok(D(txOfType('ADMIN_CYCLE_RECALC')[0].amount).eq(90000));
    assert.ok(D(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL')[0].amount).eq(90000));
    assert.equal(store.withdrawals.length, 1);
    assert.equal(res.principal_change.withdrawn, '90000.00');
  });

  test('a cut below what the cycle already received closes it quietly — not a renewal slot', async () => {
    setWallet({ principal: 10000 });
    const d = addDeposit(topupDeposit(10000, null, { total_received: D(12000) }));

    const res = await recalc(3000);

    assert.ok(D(d.cycle_amount).eq(3000));
    assert.ok(D(d.max_eligible).eq(12000), 'ceiling = exactly what it received');
    assert.equal(d.is_capped, true);
    assert.ok(d.capped_at instanceof Date);
    assert.equal(d.renewed_by_deposit_id, d.id, 'renewed by itself');
    assert.ok(d.renewed_at instanceof Date);
    assert.ok(store.wallet.principal_balance.eq(3000));

    const pc = res.principal_change;
    assert.equal(pc.cycles[0].closed, true);
    assert.equal(pc.cycles[0].new_max_eligible, '12000.00');
    assert.equal(pc.cycles[0].remaining, '0.00');
    assert.equal(pc.warnings.length, 1);
    assert.match(pc.warnings[0], /closed as completed/);

    // getRenewalState: no slot, no freeze, so no "top up" message anywhere.
    const renewal = await capService.getRenewalState(U, reader());
    assert.equal(renewal.frozen, false);
    assert.deepEqual(renewal.slots, []);
    // ... and the withdrawal-approval invariant Σreceived <= Σmax still holds.
    assert.ok(D(d.total_received).lte(D(d.max_eligible)));
  });

  test('a cut to exactly 3X = received also closes quietly (boundary is inclusive)', async () => {
    setWallet({ principal: 10000 });
    const d = addDeposit(topupDeposit(10000, null, { total_received: D(6000) }));
    await recalc(2000); // 3 x 2000 = 6000 = received
    assert.equal(d.is_capped, true);
    assert.equal(d.renewed_by_deposit_id, d.id);
  });

  test('below the ₹1,000 active minimum: saved, with a warning', async () => {
    setWallet({ principal: 10000 });
    const d = addDeposit(topupDeposit(10000));
    const res = await recalc(500);
    assert.ok(D(d.cycle_amount).eq(500));
    assert.ok(D(d.max_eligible).eq(1500));
    assert.equal(res.principal_change.warnings.length, 1);
    assert.match(res.principal_change.warnings[0], /new principal ₹500 is below the ₹1,000 active minimum/);
  });
});

// several cycles / mixed accounts

describe('splitting across cycles', () => {
  test('a cut comes out of the newest running cycle first; older cycles are not written', async () => {
    setWallet({ principal: 120000 });
    const a = addDeposit(topupDeposit(20000, new Date('2026-09-02T00:00:00Z'), { total_received: D(100) }));
    const b = addDeposit(topupDeposit(40000, new Date('2026-09-03T00:00:00Z'), { total_received: D(200) }));
    const c = addDeposit(topupDeposit(60000, new Date('2026-09-04T00:00:00Z'), { total_received: D(300) }));

    const res = await recalc(100000);

    assert.equal(D(a.cycle_amount).toFixed(2), '20000.00');
    assert.equal(D(b.cycle_amount).toFixed(2), '40000.00');
    assert.equal(D(c.cycle_amount).toFixed(2), '40000.00');
    assert.ok(D(c.max_eligible).eq(120000));
    assert.equal(a.cycle_rebased_at, null, 'untouched cycle not written');
    assert.equal(b.cycle_rebased_at, null, 'untouched cycle not written');
    assert.ok(c.cycle_rebased_at);
    assert.ok(D(a.total_received).eq(100));
    assert.deepEqual(res.principal_change.cycles.map((x) => x.deposit_id), [a.id, b.id, c.id]);
    assert.ok(store.wallet.principal_balance.eq(100000));
  });

  test('owner example: 10,000 + 15,000, cut 15,000 -> the 15,000 cycle goes to 0', async () => {
    setWallet({ principal: 25000 });
    const a = addDeposit(topupDeposit(10000, new Date('2026-09-02T00:00:00Z')));
    const b = addDeposit(topupDeposit(15000, new Date('2026-09-10T00:00:00Z'), { total_received: D(500) }));

    const res = await recalc(10000);

    assert.ok(D(a.cycle_amount).eq(10000));
    assert.ok(D(a.max_eligible).eq(30000));
    assert.equal(a.cycle_rebased_at, null);
    assert.ok(D(b.cycle_amount).eq(0));
    assert.ok(b.is_capped, 'emptied cycle is closed quietly');
    assert.ok(D(b.max_eligible).eq(500));
    assert.equal(res.principal_change.withdrawn, '15000.00');
    assert.ok(store.wallet.principal_balance.eq(10000));
  });

  test('owner example: 10,000 + 15,000, cut 20,000 -> 15,000 cycle to 0, then 5,000 from the 10,000 cycle', async () => {
    setWallet({ principal: 25000 });
    const a = addDeposit(topupDeposit(10000, new Date('2026-09-02T00:00:00Z')));
    const b = addDeposit(topupDeposit(15000, new Date('2026-09-10T00:00:00Z')));

    await recalc(5000);

    assert.ok(D(a.cycle_amount).eq(5000));
    assert.ok(D(a.max_eligible).eq(15000));
    assert.ok(D(b.cycle_amount).eq(0));
    assert.ok(b.is_capped);
    assert.ok(store.wallet.principal_balance.eq(5000));
  });

  test('planCycleRecalc: newest is decided by start date, not row order', () => {
    const newer = topupDeposit(15000, new Date('2026-09-10T00:00:00Z'));
    const older = topupDeposit(10000, new Date('2026-09-02T00:00:00Z'));
    const plan = planCycleRecalc([newer, older], D(25000), D(15000));
    assert.equal(plan.cycles[0].newCyc.toFixed(2), '5000.00');
    assert.equal(plan.cycles[1].newCyc.toFixed(2), '10000.00');
    assert.equal(plan.cycles[1].changed, false);
  });

  test('planCycleRecalc: a raise of the running part goes to the newest cycle', () => {
    // Only reachable through a raise, which the editor now refuses — kept as
    // a check on the pure arithmetic.
    const a = topupDeposit(10000, new Date('2026-09-02T00:00:00Z'), { cycle_amount: D(0), max_eligible: D(1) });
    const b = topupDeposit(10000, new Date('2026-09-03T00:00:00Z'), { cycle_amount: D(0), max_eligible: D(1) });
    const plan = planCycleRecalc([a, b], D(0), D('1000.01'));
    assert.equal(plan.cycles[0].newCyc.toFixed(2), '0.00');
    assert.equal(plan.cycles[1].newCyc.toFixed(2), '1000.01');
  });

  test('legacy principal is preserved for a mixed account', async () => {
    setWallet({ principal: 70000 });
    const legacy = addDeposit(legacyDeposit(50000));
    const t = addDeposit(topupDeposit(20000));

    await recalc(60000);

    assert.ok(D(t.cycle_amount).eq(10000));
    assert.ok(D(t.max_eligible).eq(30000));
    assert.equal(legacy.cycle_amount, null);
    assert.equal(legacy.cycle_rebased_at, null, 'the legacy row was not written');
    assert.ok(D(legacy.amount).eq(50000));
    assert.ok(store.wallet.principal_balance.eq(60000));

    // The engine still sees exactly 50,000 of legacy principal.
    const db = reader();
    db.$executeRaw = async () => 1;
    const ctx = await capService.loadContext(db, U);
    assert.ok(capService.legacyPrincipal(ctx, store.wallet.principal_balance).eq(50000));
  });

  test('finished cycles keep their principal; only the running one moves', async () => {
    setWallet({ principal: 20000 });
    const done = addDeposit(exhaustedTopup(10000, new Date('2026-09-02T00:00:00Z')));
    const run = addDeposit(topupDeposit(10000, new Date('2026-09-05T00:00:00Z'), { total_received: D(2000) }));

    await recalc(15000);

    assert.ok(D(done.cycle_amount).eq(10000));
    assert.ok(D(done.max_eligible).eq(30000));
    assert.equal(done.cycle_rebased_at, null, 'finished cycle not written');
    assert.ok(D(run.cycle_amount).eq(5000));
    assert.ok(D(run.max_eligible).eq(15000));
    assert.ok(store.wallet.principal_balance.eq(15000));
  });

  test('a capped cycle already renewed by a real top-up is finished, not running', async () => {
    setWallet({ principal: 20000 });
    const done = addDeposit(exhaustedTopup(10000, new Date('2026-09-02T00:00:00Z'), { renewed_by_deposit_id: 'x' }));
    const run = addDeposit(topupDeposit(20000, new Date('2026-09-05T00:00:00Z')));
    setWallet({ principal: 30000 });
    await recalc(20000);
    assert.equal(done.cycle_rebased_at, null);
    assert.ok(D(run.cycle_amount).eq(10000));
  });
});

// refusals

describe('refusals (nothing written)', () => {
  test('no running cycle -> 400 pointing at Top-up / Correction', async () => {
    setWallet({ principal: 10000 });
    addDeposit(exhaustedTopup(10000));
    await assert.rejects(recalc(5000), (err) =>
      err.status === 400 && /no running 3X cycle/.test(err.message) && /Top-up/.test(err.message));
    assert.ok(store.wallet.principal_balance.eq(10000));
    assert.equal(store.transactions.length, 0);
    assert.equal(store.withdrawals.length, 0);
  });

  test('a legacy-only member has no cycle either -> 400', async () => {
    setWallet({ principal: 10000 });
    addDeposit(legacyDeposit(10000));
    await assert.rejects(recalc(5000), (err) => err.status === 400 && /no running 3X cycle/.test(err.message));
    assert.equal(store.withdrawals.length, 0);
  });

  test('below legacy + finished principal -> 400 naming the minimum', async () => {
    setWallet({ principal: 25000 });
    addDeposit(legacyDeposit(5000));
    addDeposit(exhaustedTopup(10000, new Date('2026-09-02T00:00:00Z')));
    const run = addDeposit(topupDeposit(10000, new Date('2026-09-05T00:00:00Z')));
    await assert.rejects(recalc(14999), (err) =>
      err.status === 400 && /cannot go below ₹15,000 /.test(err.message) &&
      /₹5,000 is legacy principal and ₹10,000 belongs/.test(err.message));
    assert.ok(D(run.cycle_amount).eq(10000));
    assert.equal(run.cycle_rebased_at, null);
    assert.ok(store.wallet.principal_balance.eq(25000));
  });

  test('stale form: a principal that moved since the form opened is still a 409', async () => {
    setWallet({ principal: 12000 });
    const d = addDeposit(topupDeposit(12000));
    await assert.rejects(
      recalc(20000, { expected: { principal_balance: '10000' } }),
      (err) => err.status === 409 && err.code === 'WALLET_CHANGED'
    );
    assert.ok(D(d.cycle_amount).eq(12000));
    assert.equal(store.transactions.length, 0);
  });

  test('negative principal is refused', async () => {
    setWallet({ principal: 10000 });
    addDeposit(topupDeposit(10000));
    await assert.rejects(recalc(-1), (err) => err.status === 400);
  });
});

describe('unchanged principal', () => {
  test('RECALCULATE with the principal untouched is a no-op for the cycles; ROI edits behave as today', async () => {
    setWallet({ principal: 10000, roi: 100 });
    const d = addDeposit(topupDeposit(10000));
    const res = await adminService.updateUserWallet(U, {
      principal_balance: '10000', roi_balance: '50', principal_mode: 'RECALCULATE',
      expected: { principal_balance: '10000', roi_balance: '100' },
    });
    assert.equal(d.cycle_rebased_at, null);
    assert.equal(txOfType('ADMIN_CYCLE_RECALC').length, 0);
    assert.equal(txOfType('ADMIN_ADJUSTMENT').length, 1);
    assert.ok(store.wallet.roi_balance.eq(50));
    assert.deepEqual(res.principal_change.cycles, []);
    assert.deepEqual(res.principal_change.skipped_unchanged, ['principal_balance']);
  });

  test('RE-SYNC: unchanged principal below its cycles rebases the running cycle to the wallet', async () => {
    // An earlier Correction cut the wallet from 1,00,000 to 60,000; the cycle
    // kept paying on 1,00,000. Saving 60,000 unchanged now re-syncs it.
    setWallet({ principal: 60000, adj: -40000 });
    const d = addDeposit(topupDeposit(100000, null, { total_received: D(1000) }));

    const res = await recalc(60000, { expected: { principal_balance: '60000' } });
    const pc = res.principal_change;

    assert.ok(D(d.cycle_amount).eq(60000));
    assert.ok(D(d.max_eligible).eq(180000));
    assert.ok(D(d.total_received).eq(1000), 'paid ROI is kept');
    assert.ok(D(d.amount).eq(100000), 'Deposit.amount never rewritten');
    assert.ok(store.wallet.principal_balance.eq(60000), 'wallet unchanged');
    assert.ok(store.wallet.admin_principal_adjustment.eq(0), 'the absorbed shortfall leaves the adjustment');
    assert.equal(store.deposits.length, 1);
    assert.equal(pc.principal_diff, '0.00');
    assert.deepEqual(pc.skipped_unchanged, []);
    assert.equal(pc.cycles.length, 1);
    assert.equal(pc.cycles[0].new_cycle_amount, '60000.00');
    assert.equal(pc.cycles[0].remaining, '179000.00');
    const rows = txOfType('ADMIN_CYCLE_RECALC');
    assert.equal(rows.length, 1);
    assert.match(rows[0].description, /re-synced/);
  });

  test('RE-SYNC without `expected` works the same way', async () => {
    setWallet({ principal: 8000, adj: -2000 });
    const d = addDeposit(topupDeposit(10000));
    await recalc(8000);
    assert.ok(D(d.cycle_amount).eq(8000));
    assert.ok(D(d.max_eligible).eq(24000));
    assert.ok(store.wallet.admin_principal_adjustment.eq(0));
  });

  test('RE-SYNC never rides along on an ROI or referral edit', async () => {
    // Wallet below its cycle, but this save only lowers the ROI wallet: the
    // running cycle must stay exactly as it was (no rebase, no quiet close).
    setWallet({ principal: 60000, roi: 500, adj: -40000 });
    const d = addDeposit(topupDeposit(100000, null, { total_received: D(190000) }));
    const res = await adminService.updateUserWallet(U, {
      principal_balance: '60000', roi_balance: '400', principal_mode: 'RECALCULATE',
      expected: { principal_balance: '60000', roi_balance: '500' },
    });
    assert.ok(D(d.cycle_amount).eq(100000), 'cycle not rebased');
    assert.ok(D(d.max_eligible).eq(300000), 'ceiling untouched');
    assert.equal(d.is_capped, false, 'not quietly closed');
    assert.ok(store.wallet.roi_balance.eq(400), 'the ROI edit itself is saved');
    assert.ok(store.wallet.admin_principal_adjustment.eq(-40000));
    assert.equal(txOfType('ADMIN_CYCLE_RECALC').length, 0);
    assert.deepEqual(res.principal_change.cycles || [], []);
  });

  test('RE-SYNC still honours the stale check', async () => {
    setWallet({ principal: 60000, adj: -40000 });
    const d = addDeposit(topupDeposit(100000));
    await assert.rejects(
      recalc(60000, { expected: { principal_balance: '55000' } }),
      (err) => err.status === 409
    );
    assert.equal(d.cycle_rebased_at, null);
  });

  test('RE-SYNC as the editor sends it (principal == expected) from a stale form is a 409, not a silent no-op', async () => {
    // Form loaded at 60,000; the wallet moved to 58,000 before Save.
    setWallet({ principal: 58000, adj: -42000 });
    const d = addDeposit(topupDeposit(100000));
    await assert.rejects(
      recalc(60000, { expected: { principal_balance: '60000' } }),
      (err) => err.status === 409 && err.code === 'WALLET_CHANGED'
    );
    assert.equal(d.cycle_rebased_at, null);
    assert.ok(store.wallet.principal_balance.eq(58000));
  });

  test('RE-SYNC with no running cycle is the usual 400', async () => {
    setWallet({ principal: 8000 });
    addDeposit(exhaustedTopup(10000));
    await assert.rejects(recalc(8000), (err) => err.status === 400 && /no running 3X cycle/.test(err.message));
  });
});

describe('admin-facing wording', () => {
  test('no warning in the ordinary case', async () => {
    setWallet({ principal: 20000 });
    addDeposit(topupDeposit(20000));
    const res = await recalc(10000);
    assert.deepEqual(res.principal_change.warnings, []);
  });

  test('a quietly closed cycle is named by its amount and IST start date, never its id', async () => {
    setWallet({ principal: 15000 });
    // 20:00 UTC on 12 Sep is 01:30 IST on 13 Sep.
    const d = addDeposit(topupDeposit(15000, new Date('2026-09-12T20:00:00Z'), { total_received: D(12000) }));
    const res = await recalc(3000);
    const [w] = res.principal_change.warnings;
    assert.match(w, /^The ₹15,000 cycle started 13 Sep 2026 has already received ₹12,000/);
    assert.match(w, /new principal ₹3,000/);
    assert.ok(!w.includes(d.id));
    // The admin-only audit row may keep the id.
    assert.ok(txOfType('ADMIN_CYCLE_RECALC')[0].description.includes(d.id));
  });

  test('TOPUP-mode cut with a running cycle is saved as RECALCULATE, ROI edit kept', async () => {
    setWallet({ principal: 20000, roi: 2000 });
    headroom = D(30000);
    const d = addDeposit(topupDeposit(20000));
    const res = await adminService.updateUserWallet(U, { principal_balance: '15000', roi_balance: '1500' });
    const pc = res.principal_change;
    assert.equal(pc.mode, 'RECALCULATE');
    assert.equal(pc.rerouted_from_topup, 'RECALCULATE');
    assert.equal(pc.withdrawn, '5000.00');
    assert.match(pc.warnings[0], /saved as Recalculate 3X cycle/);
    assert.ok(store.wallet.principal_balance.eq(15000));
    assert.ok(D(store.wallet.roi_balance).eq(1500));
    assert.ok(D(d.cycle_amount).eq(15000));
    assert.equal(txOfType('ADMIN_CAP_OVERRIDE').length, 0);
  });

  test('TOPUP-mode cut with every cycle finished is saved as a CORRECTION', async () => {
    setWallet({ principal: 20000 });
    headroom = D(0);
    addDeposit(exhaustedTopup(20000));
    const res = await adminService.updateUserWallet(U, { principal_balance: '15000' });
    const pc = res.principal_change;
    assert.equal(pc.mode, 'CORRECTION');
    assert.equal(pc.rerouted_from_topup, 'CORRECTION');
    assert.equal(pc.withdrawn, '5000.00');
    assert.match(pc.warnings[0], /saved as a Correction/);
    assert.ok(store.wallet.principal_balance.eq(15000));
    assert.equal(txOfType('ADMIN_CAP_OVERRIDE').length, 0);
  });

  test('TOPUP-mode cut with the cap override ticked still pays it out on the record', async () => {
    setWallet({ principal: 20000 });
    headroom = D(30000);
    addDeposit(topupDeposit(20000));
    const res = await adminService.updateUserWallet(U, {
      principal_balance: '15000', override_cap: true, reason: 'owner approved',
    });
    assert.equal(res.principal_change.mode, 'TOPUP');
    assert.equal(res.principal_change.rerouted_from_topup, null);
    assert.equal(txOfType('ADMIN_CAP_OVERRIDE').length, 1);
  });
});

// lock order

describe('lock order', () => {
  const firstTwo = () => store.events.slice(0, 2);

  test('RECALCULATE: advisory lock, then the wallet row, then the cycle writes', async () => {
    setWallet({ principal: 20000 });
    const d = addDeposit(topupDeposit(20000));
    await recalc(10000);
    assert.deepEqual(store.events, ['advisory-lock', 'wallet-for-update', `deposit-update:${d.id}`]);
  });

  test('CORRECTION and TOPUP-mode edits take the advisory lock first too', async () => {
    setWallet({ principal: 10000 });
    await adminService.updateUserWallet(U, { principal_balance: '9000', principal_mode: 'CORRECTION', reason: 'x' });
    assert.deepEqual(firstTwo(), ['advisory-lock', 'wallet-for-update']);

    store.events = [];
    await adminService.updateUserWallet(U, { principal_balance: '8000' }); // legacy member: plain reduction
    assert.deepEqual(firstTwo(), ['advisory-lock', 'wallet-for-update']);

    store.events = [];
    await adminService.updateUserWallet(U, { roi_balance: '5' });
    assert.deepEqual(firstTwo(), ['advisory-lock', 'wallet-for-update']);
  });
});

// the engine and the guards follow cycle_amount

describe('after a recalculation, the engine and the guards follow the new cycle', () => {
  test('loadContext / planDailyRoi pay the daily rate on the NEW cycle principal', async () => {
    setWallet({ principal: 40000 });
    addDeposit(topupDeposit(40000, null, { total_received: D(1000) }));
    await recalc(20000);

    const db = reader();
    db.$executeRaw = async () => 1;
    const ctx = await capService.loadContext(db, U);
    assert.ok(ctx.uncappedSum.eq(20000));
    assert.ok(ctx.topupTotalNotional.eq(20000));
    assert.ok(ctx.headroom.eq(59000));
    const plan = capService.planDailyRoi(ctx, RATE, store.wallet.principal_balance);
    assert.ok(plan.amount.eq(100), '0.5% of 20,000 — no scaling, no legacy leak');
    assert.ok(plan.legacyAmount.eq(0));
  });

  test('planDailyRoi on a ctx built from rows (cut): 0.5% of the cut principal', () => {
    const row = topupDeposit(100000, null, { cycle_amount: D(10000), max_eligible: D(30000), total_received: D(5000) });
    const db = makeDb({ principal: 10000, deposits: [row] });
    db.$executeRaw = async () => 1;
    return capService.loadContext(db, U).then((ctx) => {
      const plan = capService.planDailyRoi(ctx, RATE, 10000);
      assert.ok(plan.amount.eq(50));
      assert.equal(plan.allocations.length, 1);
      assert.ok(plan.allocations[0].amount.eq(50));
    });
  });

  test('a quietly closed cycle earns nothing more', async () => {
    setWallet({ principal: 10000 });
    addDeposit(topupDeposit(10000, null, { total_received: D(12000) }));
    await recalc(3000);
    const db = reader();
    db.$executeRaw = async () => 1;
    const ctx = await capService.loadContext(db, U);
    assert.equal(ctx.deposits.length, 0);
    assert.ok(ctx.topupTotalNotional.eq(3000), 'its capital still counts as 3X, not legacy');
    assert.ok(capService.planDailyRoi(ctx, RATE, 3000).amount.eq(0));
  });

  test('legacyWithdrawablePrincipal stays at 0 available after a cut (and a second cut)', async () => {
    // Restore the real implementation for this test.
    const real = originals.find(([o, k]) => o === capService && k === 'legacyWithdrawablePrincipal')[2];
    setWallet({ principal: 60000 });
    addDeposit(topupDeposit(60000));

    await recalc(40000);
    let state = await real.call(capService, reader(), U);
    assert.ok(state.walletPrincipal.eq(40000));
    assert.ok(state.topupLocked.eq(40000));
    assert.ok(state.available.eq(0), 'a cut cycle frees no legacy money');

    await recalc(5000);
    state = await real.call(capService, reader(), U);
    assert.ok(state.topupLocked.eq(5000));
    assert.ok(state.available.eq(0));
  });

  test('legacyWithdrawablePrincipal: a mixed member keeps exactly their legacy money withdrawable', async () => {
    const real = originals.find(([o, k]) => o === capService && k === 'legacyWithdrawablePrincipal')[2];
    setWallet({ principal: 90000 });
    addDeposit(legacyDeposit(50000));
    addDeposit(topupDeposit(40000));
    await recalc(60000);
    const state = await real.call(capService, reader(), U);
    assert.ok(state.available.eq(50000));
  });

  test('a cycle principal is counted once even when cycle_amount is NULL on an unstamped 3X row', async () => {
    const real = originals.find(([o, k]) => o === capService && k === 'legacyWithdrawablePrincipal')[2];
    const row = topupDeposit(10000, null, { cycle_amount: null });
    const state = await real.call(capService, makeDb({ principal: 10000, deposits: [row] }), U);
    assert.ok(state.topupLocked.eq(10000));
  });

  for (const [label, target] of [['small cut', 9000], ['cut', 4000]]) {
    test(`processRetroactiveAdjustments sees 0 untracked principal after a ${label} (its withdrawal row is not counted)`, async () => {
      setWallet({ principal: 10000 });
      addDeposit(topupDeposit(10000, null, { total_received: D(500) }));
      await recalc(target);

      stub(prisma, 'user', {
        findMany: async ({ select }) => [{
          id: U,
          sponsor_id: 'sponsor',
          wallet: {
            principal_balance: store.wallet.principal_balance,
            admin_principal_adjustment: store.wallet.admin_principal_adjustment,
          },
          deposits: (await reader().deposit.findMany({ where: { user_id: U }, select: select.deposits.select })),
        }],
      });
      stub(prisma, 'transaction', { aggregate: async (args) => ledgerAggregate(args) });
      stub(prisma, '$transaction', async () => { throw new Error('the sweep must not mint a deposit'); });

      // The cut was booked as a principal withdrawal ...
      assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 1);
      const res = await adminService.processRetroactiveAdjustments();
      // ... and the sweep's identity still balances: it neither mints (the
      // cut is not missed principal) nor double-counts the withdrawal row.
      assert.equal(res.processed, 0);
      assert.deepEqual(res.errors, []);
    });
  }

  test('a wallet already below its cycles (earlier correction cut) does not leave sweepable principal', async () => {
    // 10,000 cycle, corrected down to 8,000 earlier (adjustment -2,000), then
    // recalculated to 6,000: the running cycle follows the wallet, so the
    // recalculation re-absorbs the 2,000 shortfall.
    setWallet({ principal: 8000, adj: -2000 });
    addDeposit(topupDeposit(10000));
    await recalc(6000);
    assert.ok(store.wallet.principal_balance.eq(6000));
    assert.ok(store.wallet.admin_principal_adjustment.eq(0));

    stub(prisma, 'user', {
      findMany: async ({ select }) => [{
        id: U,
        sponsor_id: 'sponsor',
        wallet: {
          principal_balance: store.wallet.principal_balance,
          admin_principal_adjustment: store.wallet.admin_principal_adjustment,
        },
        deposits: (await reader().deposit.findMany({ where: { user_id: U }, select: select.deposits.select })),
      }],
    });
    stub(prisma, 'transaction', { aggregate: async (args) => ledgerAggregate(args) });
    stub(prisma, '$transaction', async () => { throw new Error('the sweep must not mint a deposit'); });
    const res = await adminService.processRetroactiveAdjustments();
    assert.equal(res.processed, 0);
  });
});

// what the member's 3X panel shows

describe('getUserCapStatus after a recalculation', () => {
  function stubReadModel() {
    const db = reader();
    stub(prisma, 'deposit', db.deposit);
    stub(prisma, 'capCredit', {
      aggregate: async () => ({ _sum: { amount: null } }),
      groupBy: async () => store.deposits.map((d) => ({ deposit_id: d.id, _max: { credit_date: null }, _count: { _all: 10 } })),
    });
    stub(prisma, 'systemSetting', { findUnique: async () => ({ daily_roi_percentage: D('0.5') }) });
  }

  test('figures follow the cycle principal; nothing admin-only reaches the member payload', async () => {
    setWallet({ principal: 40000 });
    const d = addDeposit(topupDeposit(40000, null, { total_received: D(1000) }));
    await recalc(20000);
    stubReadModel();

    const member = await capService.getUserCapStatus(U);
    const inv = member.investments[0];
    assert.equal(inv.invested, '20000.00');
    assert.equal(inv.daily_roi, '100.00');
    assert.equal(inv.max_3x_amount, '60000.00');
    assert.equal(inv.remaining_amount, '59000.00');
    assert.equal(inv.capital_part, '20000.00');
    assert.equal(inv.profit_part, '40000.00');
    assert.equal(inv.days_remaining, 590);
    assert.equal(inv.renewal_required, '40000.00', 'renewal requirement stays the original amount');
    // break-even projected from today: (20,000 - 1,000) / 100 = 190 days ahead
    assert.ok(inv.breakeven_day >= 190);
    assert.equal(member.total_invested, '20000.00');
    for (const k of ['cycle_rebased_at', 'cycle_amount', 'original_amount', 'closed_by_recalc']) {
      assert.equal(k in inv, false, `${k} must not be in the member payload`);
    }
    assert.doesNotMatch(JSON.stringify(member), /rebased|recalc/i);

    const admin = await capService.getUserCapStatus(U, { admin: true });
    assert.equal(admin.investments[0].original_amount, '40000.00');
    assert.equal(admin.investments[0].cycle_amount, '20000.00');
    assert.ok(admin.investments[0].cycle_rebased_at instanceof Date);
    assert.equal(d.id, admin.investments[0].deposit_id);
  });

  test('a quietly closed cycle shows as plain "completed", not renewed and not needing renewal', async () => {
    setWallet({ principal: 10000 });
    addDeposit(topupDeposit(10000, null, { total_received: D(12000) }));
    await recalc(3000);
    stubReadModel();

    const member = await capService.getUserCapStatus(U);
    const inv = member.investments[0];
    assert.equal(inv.is_capped, true);
    assert.equal(inv.needs_renewal, false);
    assert.equal(inv.renewed_by_deposit_id, null);
    assert.equal(inv.renewed_at, null);
    assert.equal(member.renewal.frozen, false);

    const admin = await capService.getUserCapStatus(U, { admin: true });
    assert.equal(admin.investments[0].closed_by_recalc, true);
  });

  test('member sees a quietly closed cycle as an ordinary finished 3X: principal = ceiling / 3', async () => {
    // 10,000 cycle with 7,000 received, cut to 2,000: ceiling 6,000 < 7,000,
    // so it closes at max_eligible = 7,000. Against 2,000 that reads as 3.5X.
    setWallet({ principal: 10000 });
    addDeposit(topupDeposit(10000, null, { total_received: D(7000) }));
    await recalc(2000);
    stubReadModel();

    const member = await capService.getUserCapStatus(U);
    const inv = member.investments[0];
    assert.equal(inv.max_3x_amount, '7000.00');
    assert.equal(inv.lifetime_payout, '7000.00');
    assert.equal(inv.invested, '2333.33');
    assert.equal(inv.capital_part, '2333.33');
    assert.equal(inv.profit_part, '4666.67');
    assert.equal(inv.capital_recovered, '2333.33');
    assert.equal(inv.profit_earned, '4666.67');
    assert.equal(inv.is_in_profit, true);
    assert.equal(inv.renewal_required, '2333.33', 'no trace of the original 10,000');
    assert.equal(inv.daily_roi, '11.67');
    // 10 credited days (stub) -> 700/day average -> 2,333.33 / 700 -> day 4.
    assert.equal(inv.breakeven_day, 4);
    assert.equal(member.total_invested, '2333.33');
    assert.equal(member.capital_part, '2333.33');
    assert.equal(member.profit_part, '4666.67');
    assert.doesNotMatch(JSON.stringify(member), /"2000\.00"|"10000\.00"/);

    // The admin view keeps the real figures.
    const admin = await capService.getUserCapStatus(U, { admin: true });
    const a = admin.investments[0];
    assert.equal(a.invested, '2000.00');
    assert.equal(a.capital_part, '2000.00');
    assert.equal(a.profit_part, '5000.00');
    assert.equal(a.original_amount, '10000.00');
    assert.equal(a.renewal_required, '10000.00');
    assert.equal(admin.total_invested, '2000.00');
  });
});

// getUserById: the editor's default mode

describe('getUserById three_x_cycle', () => {
  function stubUser(principal) {
    stub(prisma, 'user', {
      findUnique: async () => ({
        id: U, full_name: U, email: 'u@x', phone: '1', referral_code: 'R', role: 'user',
        wallet: { principal_balance: D(principal) },
        sponsor: null,
        _count: { referrals: 0, deposits: store.deposits.length, withdrawals: 0 },
        specialRoiCycles: [],
      }),
    });
    stub(prisma, 'deposit', reader().deposit);
  }

  test('reports running cycles and the principal split', async () => {
    addDeposit(legacyDeposit(5000));
    addDeposit(exhaustedTopup(10000, new Date('2026-09-02T00:00:00Z')));
    addDeposit(topupDeposit(20000, new Date('2026-09-05T00:00:00Z'), { total_received: D(700) }));
    stubUser(35000);

    const u = await adminService.getUserById(U);
    assert.deepEqual(u.three_x_cycle, {
      open_cycles: 1,
      open_cycle_principal: '20000.00',
      finished_cycle_principal: '10000.00',
      legacy_principal: '5000.00',
      open_total_received: '700.00',
      wallet_principal: '35000.00',
      cycles_principal: '30000.00',
      shortfall: '0.00',
    });
  });

  test('shortfall: how far the wallet sits below its 3X cycles after an earlier correction', async () => {
    addDeposit(exhaustedTopup(10000, new Date('2026-09-02T00:00:00Z')));
    addDeposit(topupDeposit(10000, new Date('2026-09-05T00:00:00Z')));
    stubUser(15000);
    const u = await adminService.getUserById(U);
    assert.equal(u.three_x_cycle.wallet_principal, '15000.00');
    assert.equal(u.three_x_cycle.cycles_principal, '20000.00');
    assert.equal(u.three_x_cycle.shortfall, '5000.00');
    assert.equal(u.three_x_cycle.legacy_principal, '0.00');
  });

  test('legacy-only member: open_cycles 0', async () => {
    addDeposit(legacyDeposit(5000));
    stubUser(5000);
    const u = await adminService.getUserById(U);
    assert.equal(u.three_x_cycle.open_cycles, 0);
    assert.equal(u.three_x_cycle.legacy_principal, '5000.00');
  });
});
