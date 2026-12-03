/**
 * Admin wallet editor (AdminService.updateUserWallet) and admin top-up
 * reversal (AdminService.reverseAdminTopup).
 *
 * The rules under test (6 Oct 2026, revised by the owner 15 Oct 2026):
 *   - an admin principal raise is ALWAYS a real top-up for the full raise:
 *     Deposit, ₹10,000 minimum, referral bonus up the chain — also after an
 *     earlier admin cut (nothing is "put back" for free); only TOPUP mode
 *     accepts a raise;
 *   - every principal cut is ALSO booked as a principal withdrawal (an
 *     APPROVED Withdrawal with source 'ADMIN' and an ADMIN_PRINCIPAL_WITHDRAWAL
 *     ledger row) and never touches anyone's referral bonus;
 *   - the wallet is read under a row lock inside the transaction, so two saves
 *     in flight never create two Deposits for one credit;
 *   - with `expected`, a field the admin did not touch is never written, and a
 *     field that moved underneath a change is a 409;
 *   - CORRECTION mode lowers principal with no 3X refusal, reason required;
 *   - a mistaken admin top-up can be reversed; the uplines keep the bonus.
 *
 * Runs against a small in-memory transaction that models exactly the Prisma
 * calls these paths make and THROWS on anything else. The FOR UPDATE read is
 * modelled as a per-wallet mutex held until the transaction callback settles,
 * which is the property the double-submit test depends on.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = require('../src/config/database');
const adminService = require('../src/services/AdminService');
const capService = require('../src/services/CapService');
const activationService = require('../src/services/ActivationService');
const cacheInvalidationService = require('../src/services/CacheInvalidationService');
const walletService = require('../src/services/WalletService');

// An OLD ID: registered long before 2 Oct 2026. Since 6 Oct its new money
// still pays the 3/2/1 split — the scheme follows the deposit, not the member.
const LEGACY_MEMBER_CREATED = new Date('2026-01-01T00:00:00.000Z');

// in-memory store

let store;
let seq;
const id = (p) => `${p}-${++seq}`;
const D = (v) => new Decimal(v);

function freshStore() {
  seq = 0;
  return {
    users: new Map(),
    wallets: new Map(),
    deposits: [],
    transactions: [],
    withdrawals: [],
    locks: new Map(), // user_id -> Promise chain (FOR UPDATE)
    txFindManyOrderBy: [],
  };
}

function addMember(userId, { sponsor = null, principal = 0, roi = 0, referral = 0, adj = 0 } = {}) {
  store.users.set(userId, { id: userId, sponsor_id: sponsor, full_name: userId, created_at: LEGACY_MEMBER_CREATED });
  store.wallets.set(userId, {
    user_id: userId,
    principal_balance: D(principal),
    roi_balance: D(roi),
    referral_balance: D(referral),
    admin_principal_adjustment: D(adj),
  });
}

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

function matches(row, where) {
  for (const [k, cond] of Object.entries(where)) {
    if (cond && typeof cond === 'object' && 'in' in cond) {
      if (!cond.in.includes(row[k])) return false;
    } else if (row[k] !== cond) {
      return false;
    }
  }
  return true;
}

function makeTx(released) {
  return {
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?');
      if (!/FROM "Wallet"/.test(sql) || !/FOR UPDATE/.test(sql)) {
        throw new Error(`fake: unexpected raw SQL: ${sql}`);
      }
      const userId = values[0];
      // FOR UPDATE: wait for whoever holds this wallet, then hold it until our
      // transaction settles.
      const prev = store.locks.get(userId) || Promise.resolve();
      store.locks.set(userId, prev.then(() => released));
      await prev;
      const w = store.wallets.get(userId);
      return w ? [{ ...w }] : [];
    },
    wallet: {
      update: async ({ where, data }) => {
        const w = store.wallets.get(where.user_id);
        if (!w) throw new Error('fake: wallet not found');
        return { ...applyData(w, data) };
      },
      updateMany: async ({ where, data }) => {
        const w = store.wallets.get(where.user_id);
        if (w) applyData(w, data);
        return { count: w ? 1 : 0 };
      },
      findUnique: async ({ where }) => {
        const w = store.wallets.get(where.user_id);
        return w ? { ...w } : null;
      },
    },
    user: {
      findUnique: async ({ where }) => {
        const u = store.users.get(where.id);
        return u ? { ...u } : null;
      },
    },
    deposit: {
      create: async ({ data }) => {
        const row = { id: id('dep'), renewed_by_deposit_id: null, renewed_at: null, total_received: D(0), max_eligible: null, last_roi_at: null, ...data };
        store.deposits.push(row);
        return { ...row };
      },
      findUnique: async ({ where }) => {
        const d = store.deposits.find((r) => r.id === where.id);
        return d ? { ...d } : null;
      },
      delete: async ({ where }) => {
        const i = store.deposits.findIndex((r) => r.id === where.id);
        if (i < 0) throw new Error('fake: deposit not found');
        return store.deposits.splice(i, 1)[0];
      },
      updateMany: async ({ where, data }) => {
        const rows = store.deposits.filter((r) => matches(r, where));
        rows.forEach((r) => applyData(r, data));
        return { count: rows.length };
      },
      // Only the two shapes the code under test sends: a member's deposits,
      // optionally narrowed to their 3X rows (max_eligible: { not: null }).
      findMany: async ({ where }) => {
        const keys = Object.keys(where).sort().join(',');
        if (keys !== 'user_id' && keys !== 'max_eligible,user_id') {
          throw new Error(`fake: unexpected deposit.findMany where ${JSON.stringify(where)}`);
        }
        return store.deposits
          .filter((r) => r.user_id === where.user_id)
          .filter((r) => !where.max_eligible || (r.max_eligible !== null && r.max_eligible !== undefined))
          .map((r) => ({ ...r }));
      },
    },
    transaction: {
      create: async ({ data }) => {
        const row = { id: id('tx'), corrected_amount: null, reference_id: null, ...data };
        store.transactions.push(row);
        return { ...row };
      },
      findFirst: async ({ where }) => {
        const t = store.transactions.find((r) => matches(r, where));
        return t ? { ...t } : null;
      },
      findMany: async ({ where, orderBy }) => {
        store.txFindManyOrderBy.push(orderBy);
        return store.transactions.filter((r) => matches(r, where)).map((r) => ({ ...r }));
      },
      aggregate: async ({ where }) => {
        const rows = store.transactions.filter((r) => matches(r, where));
        return { _sum: { amount: rows.length ? rows.reduce((a, r) => a.add(D(r.amount)), D(0)) : null } };
      },
      update: async ({ where, data }) => {
        const t = store.transactions.find((r) => r.id === where.id);
        return { ...applyData(t, data) };
      },
    },
    withdrawal: {
      create: async ({ data }) => {
        const row = { id: id('wd'), created_at: new Date(), reject_reason: null, otp_id: null, ...data };
        store.withdrawals.push(row);
        return { ...row };
      },
      findUnique: async ({ where }) => {
        const w = store.withdrawals.find((r) => r.id === where.id);
        return w ? { ...w } : null;
      },
      update: async () => { throw new Error('fake: a processed withdrawal must never be updated'); },
    },
  };
}

// stubs

const originals = [];
function stub(obj, key, value) {
  originals.push([obj, key, obj[key]]);
  obj[key] = value;
}

let headroom; // null => legacy member (not under the cap)
let hasLocked; // member holds post-cutoff locked principal

beforeEach(() => {
  store = freshStore();
  headroom = null;
  hasLocked = false;
  stub(prisma, '$transaction', async (fn) => {
    let release;
    const released = new Promise((r) => { release = r; });
    try {
      return await fn(makeTx(released));
    } finally {
      release();
    }
  });
  stub(capService, 'getHeadroom', async () => headroom);
  stub(capService, 'depositCapFields', async () => ({ policy_version: 'TOPUP_3X_V1' }));
  stub(capService, 'linkRenewal', async () => null);
  stub(capService, '_acquireUserLock', async () => {});
  stub(capService, 'legacyWithdrawablePrincipal', async () => ({ hasLocked }));
  stub(activationService, 'isMemberActivated', async () => true);
  stub(cacheInvalidationService, 'invalidateUplineChain', async () => {});
});

afterEach(() => {
  while (originals.length) {
    const [obj, key, value] = originals.pop();
    obj[key] = value;
  }
});

const deposits = () => store.deposits;
const txOfType = (type) => store.transactions.filter((t) => t.type === type);
const wallet = (u) => store.wallets.get(u);

// TOPUP: a real top-up

describe('admin principal raise (TOPUP) is treated like a real top-up', () => {
  test('creates a Deposit for the diff and pays 3% / 2% / 1% up three uplines, even on an old ID', async () => {
    addMember('top3', { principal: 50000 });
    addMember('top2', { sponsor: 'top3', principal: 50000 });
    addMember('sponsor', { sponsor: 'top2', principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });

    const res = await adminService.updateUserWallet('m', { principal_balance: 45000 });

    assert.equal(deposits().length, 1);
    assert.ok(D(deposits()[0].amount).eq(25000));
    assert.equal(deposits()[0].source, 'ADMIN');
    assert.ok(wallet('m').principal_balance.eq(45000));
    assert.ok(wallet('sponsor').referral_balance.eq(750));
    assert.ok(wallet('top2').referral_balance.eq(500));
    assert.ok(wallet('top3').referral_balance.eq(250));
    assert.equal(txOfType('ADMIN_PRINCIPAL_ADD').length, 1);
    assert.equal(res.principal_change.invested, '25000.00');
    assert.equal(res.principal_change.bonus_paid, '1500.00');
    // The uplines' statement lines read like any other deposit's bonus.
    for (const t of store.transactions.filter((r) => r.user_id !== 'm')) {
      assert.doesNotMatch(t.description, /admin/i);
    }
  });

  test('below ₹10,000 of new money is refused before anything is written', async () => {
    addMember('m', { principal: 20000 });
    await assert.rejects(
      adminService.updateUserWallet('m', { principal_balance: 25000 }),
      (err) => err.code === 'MIN_TOPUP_10000'
    );
    assert.ok(wallet('m').principal_balance.eq(20000));
    assert.equal(deposits().length, 0);
  });

  test('on an ID that is not active yet: the Deposit is created and the bonus waits for activation (same as a member deposit)', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });
    stub(activationService, 'isMemberActivated', async (_db, userId) => userId !== 'm');

    const res = await adminService.updateUserWallet('m', { principal_balance: 45000 });

    assert.equal(deposits().length, 1);
    assert.equal(deposits()[0].source, 'ADMIN');
    assert.ok(wallet('m').principal_balance.eq(45000));
    assert.equal(res.principal_change.bonus_deferred, true);
    assert.equal(res.principal_change.bonus_paid, '0.00');
    assert.equal(txOfType('DIRECT_BONUS').length, 0);
    assert.ok(wallet('sponsor').referral_balance.eq(0));
  });

  test('an upline whose own ID is not active is still paid its share (owner, 6 Oct 2026)', async () => {
    addMember('top2', { principal: 50000 });
    addMember('sponsor', { sponsor: 'top2', principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });
    stub(activationService, 'isMemberActivated', async (_db, userId) => userId !== 'sponsor');

    await adminService.updateUserWallet('m', { principal_balance: 45000 });

    assert.ok(wallet('sponsor').referral_balance.eq(750));
    assert.ok(wallet('top2').referral_balance.eq(500));
  });
});

// Bug 1: double submit

describe('two saves in flight', () => {
  test('without `expected`: one Deposit and one bonus, not two', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });

    const body = { principal_balance: 40000 };
    const results = await Promise.allSettled([
      adminService.updateUserWallet('m', body),
      adminService.updateUserWallet('m', body),
    ]);

    assert.ok(results.every((r) => r.status === 'fulfilled'));
    assert.equal(deposits().length, 1, 'second save saw the first one\'s balance and had nothing to add');
    assert.ok(wallet('m').principal_balance.eq(40000));
    assert.ok(wallet('sponsor').referral_balance.eq(600));
  });

  test('with `expected` (what the editor sends): the second save is a 409', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });

    const body = { principal_balance: '40000', expected: { principal_balance: '20000' } };
    const results = await Promise.allSettled([
      adminService.updateUserWallet('m', body),
      adminService.updateUserWallet('m', body),
    ]);

    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.status, 409);
    assert.equal(deposits().length, 1);
    assert.ok(wallet('sponsor').referral_balance.eq(600));
  });
});

// Bug 2: stale form

describe('stale editor values', () => {
  test('an ROI balance the admin did not touch is not written back', async () => {
    // Form opened at ROI 8,000; a 5,000 ROI withdrawal was approved since.
    addMember('m', { principal: 20000, roi: 3000, referral: 700 });

    await adminService.updateUserWallet('m', {
      principal_balance: '30000',
      roi_balance: '8000',
      referral_balance: '700',
      expected: { principal_balance: '20000', roi_balance: '8000', referral_balance: '700' },
    });

    assert.ok(wallet('m').roi_balance.eq(3000), 'the paid-out 5,000 is not put back');
    assert.ok(wallet('m').principal_balance.eq(30000));
    assert.equal(txOfType('ADMIN_ADJUSTMENT').length, 0);
  });

  test('a field the admin DID change, which moved underneath, is a 409 and nothing is written', async () => {
    addMember('m', { principal: 20000, roi: 3000 });

    await assert.rejects(
      adminService.updateUserWallet('m', {
        principal_balance: '30000',
        roi_balance: '9000',
        expected: { principal_balance: '20000', roi_balance: '8000' },
      }),
      (err) => err.status === 409 && err.code === 'WALLET_CHANGED'
    );
    assert.ok(wallet('m').roi_balance.eq(3000));
    assert.ok(wallet('m').principal_balance.eq(20000));
    assert.equal(deposits().length, 0);
  });

  test('expected values in exponent form (Decimal serialisation) are accepted', async () => {
    addMember('m', { principal: 20000, roi: '0.0000001' });
    await adminService.updateUserWallet('m', {
      roi_balance: '5',
      expected: { roi_balance: '1e-7' },
    });
    assert.ok(wallet('m').roi_balance.eq(5));
  });
});

// cuts are principal withdrawals; raises after a cut are investments

// The sweep's view of this store, for the identity checks below: the
// member's wallet and deposits, and the ledger summed by the ONE type the
// sweep asks for.
function stubSweepView(userId) {
  stub(prisma, 'user', {
    findMany: async () => [{
      id: userId,
      sponsor_id: store.users.get(userId).sponsor_id,
      wallet: {
        principal_balance: wallet(userId).principal_balance,
        admin_principal_adjustment: wallet(userId).admin_principal_adjustment,
      },
      deposits: store.deposits.filter((d) => d.user_id === userId),
    }],
  });
  stub(prisma, 'transaction', {
    aggregate: async ({ where }) => {
      const rows = store.transactions.filter((t) => t.user_id === where.user_id && t.type === where.type);
      return { _sum: { amount: rows.length ? rows.reduce((a, t) => a.add(D(t.amount)), D(0)) : null } };
    },
  });
}

describe('a principal cut is booked as a principal withdrawal (15 Oct 2026)', () => {
  test('TOPUP-mode cut: APPROVED source ADMIN Withdrawal + ADMIN_PRINCIPAL_WITHDRAWAL row; no referral change', async () => {
    addMember('sponsor', { principal: 50000, referral: 1500 });
    addMember('m', { sponsor: 'sponsor', principal: 50000 });
    // The bonus the sponsor earned on m's original deposit.
    store.transactions.push({
      id: 'bonus-1', user_id: 'sponsor', type: 'DIRECT_BONUS', amount: D(1500), corrected_amount: null,
      reference_id: 'dep-orig', wallet_type: 'REFERRAL', description: 'Direct bonus',
    });

    const res = await adminService.updateUserWallet('m', { principal_balance: 40000, reason: 'paid out in cash' });

    assert.ok(wallet('m').principal_balance.eq(40000));
    assert.ok(wallet('m').admin_principal_adjustment.eq(-10000), 'the cut is in the adjustment');

    assert.equal(store.withdrawals.length, 1);
    const w = store.withdrawals[0];
    assert.equal(w.user_id, 'm');
    assert.equal(w.wallet_type, 'PRINCIPAL');
    assert.ok(D(w.requested_amount).eq(10000));
    assert.ok(D(w.net_amount).eq(10000));
    assert.ok(D(w.admin_charge).eq(0));
    assert.equal(w.status, 'APPROVED');
    assert.ok(w.processed_at instanceof Date);
    assert.equal(w.upi_id, null);
    assert.equal(w.source, 'ADMIN');

    const [row] = txOfType('ADMIN_PRINCIPAL_WITHDRAWAL');
    assert.ok(row, 'ledger row written');
    assert.equal(row.user_id, 'm');
    assert.equal(row.wallet_type, 'PRINCIPAL');
    assert.ok(D(row.amount).eq(10000));
    assert.equal(row.reference_id, w.id);
    assert.match(row.description, /paid out in cash/);
    // It REPLACES the old reduction row.
    assert.equal(txOfType('ADMIN_ADJUSTMENT').length, 0);
    assert.equal(txOfType('ADMIN_PRINCIPAL_CORRECTION_SUB').length, 0);

    // Direct income untouched.
    assert.ok(wallet('sponsor').referral_balance.eq(1500));
    const bonus = store.transactions.find((t) => t.id === 'bonus-1');
    assert.equal(bonus.corrected_amount, null);
    assert.equal(bonus.description, 'Direct bonus');
    assert.equal(deposits().length, 0);

    assert.equal(res.principal_change.withdrawn, '10000.00');
    assert.equal(res.principal_change.withdrawal_id, w.id);
    assert.equal(res.principal_change.reduced, '10000.00');
    assert.equal(res.principal_change.removed_outstanding, '10000.00');
  });

  test('a raise after a cut is a full new investment: Deposit + referral bonus, nothing put back', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 50000 });

    await adminService.updateUserWallet('m', { principal_balance: 40000 });
    assert.ok(wallet('m').admin_principal_adjustment.eq(-10000));

    const res = await adminService.updateUserWallet('m', { principal_balance: 50000 });

    assert.equal(deposits().length, 1);
    assert.ok(D(deposits()[0].amount).eq(10000));
    assert.equal(deposits()[0].source, 'ADMIN');
    assert.ok(wallet('sponsor').referral_balance.eq(300), '3% of the full raise');
    assert.ok(wallet('m').principal_balance.eq(50000));
    assert.ok(wallet('m').admin_principal_adjustment.eq(-10000), 'a raise never moves the adjustment');
    assert.equal(res.principal_change.invested, '10000.00');
    assert.equal(res.principal_change.restored, '0.00');
    assert.equal(res.principal_change.bonus_paid, '300.00');
    assert.equal(txOfType('ADMIN_PRINCIPAL_ADD').length, 1);
    assert.equal(txOfType('ADMIN_PRINCIPAL_CORRECTION_ADD').length, 0);
    // The earlier cut stays a withdrawal; the raise is not one.
    assert.equal(store.withdrawals.length, 1);
  });

  test('a raise after a cut is held to ₹10,000 on the FULL raise', async () => {
    addMember('m', { principal: 45000, adj: -5000 });
    await assert.rejects(
      adminService.updateUserWallet('m', { principal_balance: 50000 }),
      (err) => err.code === 'MIN_TOPUP_10000'
    );
    assert.ok(wallet('m').principal_balance.eq(45000));
    assert.equal(deposits().length, 0);
  });

  test('a cap-override cut keeps its ADMIN_CAP_OVERRIDE row and is ALSO a withdrawal', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 50000 });
    headroom = D(100000);

    const res = await adminService.updateUserWallet('m', { principal_balance: 40000, override_cap: true, reason: 'paid in cash' });

    assert.equal(txOfType('ADMIN_CAP_OVERRIDE').length, 1);
    assert.ok(D(txOfType('ADMIN_CAP_OVERRIDE')[0].amount).eq(10000));
    assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 1);
    assert.equal(store.withdrawals.length, 1);
    assert.equal(store.withdrawals[0].source, 'ADMIN');
    // In the adjustment like every TOPUP-mode cut, so the sweep identity holds.
    assert.ok(wallet('m').admin_principal_adjustment.eq(-10000));
    assert.equal(res.principal_change.withdrawn, '10000.00');
    assert.ok(wallet('sponsor').referral_balance.eq(0));
  });

  test('an ROI or referral edit alone is not a withdrawal', async () => {
    addMember('m', { principal: 50000, roi: 500, referral: 300 });
    await adminService.updateUserWallet('m', { roi_balance: 100, referral_balance: 0 });
    assert.equal(store.withdrawals.length, 0);
    assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 0);
    assert.equal(txOfType('ADMIN_ADJUSTMENT').length, 2);
  });

  for (const [label, body] of [
    ['TOPUP', {}],
    ['CORRECTION', { principal_mode: 'CORRECTION', reason: 'typo' }],
  ]) {
    test(`sweep identity is unchanged after a ${label} cut: nothing minted, the withdrawal row not counted`, async () => {
      addMember('m', { principal: 50000 });
      store.deposits.push({ id: 'd1', user_id: 'm', amount: D(50000), max_eligible: null, policy_version: 'LEGACY' });

      await adminService.updateUserWallet('m', { principal_balance: 30000, ...body });
      assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 1);

      stubSweepView('m');
      const res = await adminService.processRetroactiveAdjustments();
      assert.equal(res.processed, 0);
      assert.deepEqual(res.errors, []);
      assert.equal(store.deposits.length, 1, 'no deposit minted');
      // principal = Σ deposits − Σ WITHDRAWAL_PRINCIPAL + adjustment
      assert.ok(wallet('m').principal_balance.eq(D(50000).add(wallet('m').admin_principal_adjustment)));
    });
  }

  test('the sweep still picks up genuinely untracked principal next to an admin cut', async () => {
    addMember('m', { principal: 50000 });
    store.deposits.push({ id: 'd1', user_id: 'm', amount: D(50000), max_eligible: null, policy_version: 'LEGACY' });
    await adminService.updateUserWallet('m', { principal_balance: 30000 });
    // 5,000 lands in the wallet with no deposit behind it (the historical bug
    // the sweep exists for).
    wallet('m').principal_balance = D(35000);

    stubSweepView('m');
    const res = await adminService.processRetroactiveAdjustments();
    assert.equal(res.processed, 1);
    assert.equal(res.total_amount, '5000.00', 'exactly the untracked part — the cut is not counted twice');
  });
});

describe('admin deduction rows never reach the approval path', () => {
  const withdrawalService = require('../src/services/WithdrawalService');

  for (const action of ['approveWithdrawal', 'rejectWithdrawal']) {
    test(`${action} refuses an APPROVED source ADMIN row and moves no money`, async () => {
      addMember('m', { principal: 50000 });
      await adminService.updateUserWallet('m', { principal_balance: 40000 });
      const w = store.withdrawals[0];
      const before = wallet('m').principal_balance;

      await assert.rejects(
        withdrawalService[action](w.id),
        (err) => err.status === 400 && /already processed/.test(err.message)
      );
      assert.ok(wallet('m').principal_balance.eq(before), 'not debited a second time');
      assert.equal(store.withdrawals[0].status, 'APPROVED');
      assert.equal(txOfType('WITHDRAWAL_PRINCIPAL').length, 0);
    });
  }
});

// Bug 4: corrections

describe('CORRECTION mode', () => {
  test('a raise is refused (always a Top-up), even with override_cap; nothing written', async () => {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 20000, adj: -300 });

    for (const extra of [{}, { override_cap: true }]) {
      await assert.rejects(
        adminService.updateUserWallet('m', {
          principal_balance: '20500', principal_mode: 'CORRECTION', reason: 'restore wrong deduction', ...extra,
        }),
        (err) => err.status === 400 && err.code === 'PRINCIPAL_RAISE_NEEDS_TOPUP' && /choose Top-up/.test(err.message)
      );
    }
    assert.equal(deposits().length, 0);
    assert.ok(wallet('m').principal_balance.eq(20000));
    assert.ok(wallet('m').admin_principal_adjustment.eq(-300));
    assert.equal(store.transactions.length, 0);
    assert.equal(store.withdrawals.length, 0);
  });

  test('a small cut: no ₹10,000 minimum, booked as a principal withdrawal with the reason', async () => {
    addMember('sponsor', { principal: 50000, referral: 100 });
    addMember('m', { sponsor: 'sponsor', principal: 20000 });

    const res = await adminService.updateUserWallet('m', {
      principal_balance: '19500', principal_mode: 'CORRECTION', reason: 'wrong credit',
    });

    assert.ok(wallet('m').principal_balance.eq(19500));
    assert.ok(wallet('m').admin_principal_adjustment.eq(-500));
    assert.ok(wallet('sponsor').referral_balance.eq(100));
    assert.equal(res.principal_change.corrected, '-500.00');
    assert.equal(res.principal_change.withdrawn, '500.00');
    assert.equal(store.withdrawals.length, 1);
    assert.match(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL')[0].description, /correction.*wrong credit/);
  });

  test('needs a reason', async () => {
    addMember('m', { principal: 20000 });
    await assert.rejects(
      adminService.updateUserWallet('m', { principal_balance: '19500', principal_mode: 'CORRECTION' }),
      (err) => err.status === 400 && /reason/.test(err.message)
    );
  });

  test('rejects an unknown mode', async () => {
    addMember('m', { principal: 20000 });
    await assert.rejects(
      adminService.updateUserWallet('m', { principal_balance: '20500', principal_mode: 'GIFT' }),
      (err) => err.status === 400
    );
  });

  test('lowering a 3X member with no running cycle: a TOPUP edit is saved as a correction', async () => {
    addMember('m', { principal: 100000 });
    headroom = D(300000);

    const res = await adminService.updateUserWallet('m', { principal_balance: '10000' });
    assert.equal(res.principal_change.mode, 'CORRECTION');
    assert.equal(res.principal_change.rerouted_from_topup, 'CORRECTION');
    assert.ok(wallet('m').principal_balance.eq(10000));
    assert.ok(wallet('m').admin_principal_adjustment.eq(-90000));
    // Booked as a principal withdrawal; the old CORRECTION_SUB row is gone.
    assert.equal(txOfType('ADMIN_PRINCIPAL_CORRECTION_SUB').length, 0);
    assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 1);
    assert.equal(store.withdrawals.length, 1, 'one withdrawal for the cut');
    assert.ok(D(store.withdrawals[0].requested_amount).eq(90000));
  });

  test('negative principal is refused', async () => {
    addMember('m', { principal: 100 });
    await assert.rejects(
      adminService.updateUserWallet('m', { principal_balance: '-1', principal_mode: 'CORRECTION', reason: 'x' }),
      (err) => err.status === 400
    );
  });
});

// Bug 5: reversing a mistaken top-up

describe('reverseAdminTopup', () => {
  async function mistakenTopup() {
    addMember('sponsor', { principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 10000 });
    await adminService.updateUserWallet('m', { principal_balance: 110000 });
    return deposits()[0];
  }

  test('takes the principal back and removes the deposit; the uplines keep the referral bonus', async () => {
    const dep = await mistakenTopup();
    assert.ok(wallet('sponsor').referral_balance.eq(3000));
    const bonusBefore = { ...txOfType('DIRECT_BONUS')[0] };
    const slot = { id: 'old-slot', renewed_by_deposit_id: dep.id, renewed_at: new Date() };
    store.deposits.push(slot);

    const out = await adminService.reverseAdminTopup(dep.id, { reason: 'typo', actorId: 'admin' });

    assert.ok(wallet('m').principal_balance.eq(10000));
    assert.ok(wallet('sponsor').referral_balance.eq(3000), 'bonus kept (owner, 15 Oct 2026)');
    assert.equal(store.deposits.find((d) => d.id === dep.id), undefined);
    assert.equal(slot.renewed_by_deposit_id, null, 'the renewal slot it cleared is open again');
    assert.deepEqual(txOfType('DIRECT_BONUS')[0], bonusBefore, 'the upline bonus row is untouched');
    const [rev] = txOfType('ADMIN_PRINCIPAL_REVERSAL');
    assert.ok(rev);
    assert.match(rev.description, /referral bonus of ₹3000\.00 kept by the uplines/);
    assert.deepEqual(out.bonus_reversed, []);
    assert.equal(out.bonus_reversed_total, '0.00');
    assert.equal(out.bonus_kept_total, '3000.00');
    assert.equal(out.renewals_reopened, 1);
    // An undo, not a withdrawal.
    assert.equal(store.withdrawals.length, 0);
    assert.equal(txOfType('ADMIN_PRINCIPAL_WITHDRAWAL').length, 0);
  });

  test('the audit row does not claim a kept bonus when none was paid (no sponsor)', async () => {
    addMember('m', { principal: 10000 });
    await adminService.updateUserWallet('m', { principal_balance: 110000 });
    const dep = deposits()[0];
    assert.equal(txOfType('DIRECT_BONUS').length, 0);

    const out = await adminService.reverseAdminTopup(dep.id, { reason: 'typo' });

    const [rev] = txOfType('ADMIN_PRINCIPAL_REVERSAL');
    assert.match(rev.description, /no referral bonus had been paid on it/);
    assert.doesNotMatch(rev.description, /kept by the uplines/);
    assert.equal(out.bonus_kept_total, '0.00');
  });

  test('is not repeatable', async () => {
    const dep = await mistakenTopup();
    await adminService.reverseAdminTopup(dep.id, { reason: 'typo' });
    await assert.rejects(adminService.reverseAdminTopup(dep.id, { reason: 'typo' }), (err) => err.status === 404);
  });

  test('requires a reason, and only reverses ADMIN deposits', async () => {
    const dep = await mistakenTopup();
    await assert.rejects(adminService.reverseAdminTopup(dep.id, {}), (err) => err.status === 400);

    store.deposits.push({ id: 'paid', user_id: 'm', amount: D(10000), source: null });
    await assert.rejects(adminService.reverseAdminTopup('paid', { reason: 'x' }), (err) => err.status === 400);
  });

  test('re-reads the deposit under the lock: a recalculation that committed first is honoured', async () => {
    const dep = await mistakenTopup(); // 1,00,000 top-up, wallet 1,10,000
    // While the reversal waits for the per-member lock, an admin
    // "Recalculate 3X cycle" commits: this cycle becomes 50,000, wallet 60,000.
    stub(capService, '_acquireUserLock', async () => {
      const d = store.deposits.find((r) => r.id === dep.id);
      if (d) d.cycle_amount = D(50000);
      wallet('m').principal_balance = D(60000);
    });

    const out = await adminService.reverseAdminTopup(dep.id, { reason: 'typo' });

    // Took out what the deposit holds NOW (50,000), not the stale 1,00,000.
    assert.ok(wallet('m').principal_balance.eq(10000));
    assert.equal(out.amount, '50000.00');
    assert.equal(out.deposit_amount, '100000.00');
    assert.equal(store.deposits.find((d) => d.id === dep.id), undefined);
  });

  test('a reversal that loses the race to another reversal of the same deposit is a clean 404', async () => {
    const dep = await mistakenTopup();
    // The other reversal commits while this one waits for the lock.
    stub(capService, '_acquireUserLock', async () => {
      store.deposits = store.deposits.filter((d) => d.id !== dep.id);
    });
    await assert.rejects(
      adminService.reverseAdminTopup(dep.id, { reason: 'typo' }),
      (err) => err.status === 404 && /already have been reversed/.test(err.message)
    );
    assert.ok(wallet('m').principal_balance.eq(110000), 'nothing taken out');
    assert.ok(wallet('sponsor').referral_balance.eq(3000), 'no bonus taken back');
  });

  test('never writes a bonus row or an upline wallet: all three hops are kept', async () => {
    addMember('top3', { principal: 50000 });
    addMember('top2', { sponsor: 'top3', principal: 50000 });
    addMember('sponsor', { sponsor: 'top2', principal: 50000 });
    addMember('m', { sponsor: 'sponsor', principal: 10000 });
    await adminService.updateUserWallet('m', { principal_balance: 30000 });
    const out = await adminService.reverseAdminTopup(deposits()[0].id, { reason: 'typo' });
    // The bonus rows are only read, to report what the uplines kept.
    assert.equal(out.bonus_kept_total, '1200.00');
    assert.match(txOfType('ADMIN_PRINCIPAL_REVERSAL')[0].description, /referral bonus of ₹1200\.00 kept/);
    assert.ok(wallet('sponsor').referral_balance.eq(600));
    assert.ok(wallet('top2').referral_balance.eq(400));
    assert.ok(wallet('top3').referral_balance.eq(200));
    for (const t of txOfType('DIRECT_BONUS').concat(txOfType('DIRECT_BONUS_L2'), txOfType('DIRECT_BONUS_L3'))) {
      assert.equal(t.corrected_amount, null);
    }
  });

  test('refuses when the wallet no longer holds the amount', async () => {
    const dep = await mistakenTopup();
    wallet('m').principal_balance = D(50000);
    await assert.rejects(adminService.reverseAdminTopup(dep.id, { reason: 'x' }), (err) => err.status === 400);
    assert.ok(wallet('sponsor').referral_balance.eq(3000), 'nothing taken back');
  });
});

// retroactive sweep ignores corrections

describe('processRetroactiveAdjustments', () => {
  test('principal added by a correction is not swept into a bonus-paying deposit', async () => {
    stub(prisma, 'user', {
      findMany: async () => [{
        id: 'm',
        sponsor_id: 'sponsor',
        wallet: { principal_balance: D(50500), admin_principal_adjustment: D(500) },
        deposits: [{ amount: D(50000) }],
      }],
    });
    stub(prisma, 'transaction', { aggregate: async () => ({ _sum: { amount: null } }) });

    const res = await adminService.processRetroactiveAdjustments();
    assert.equal(res.processed, 0);
  });

  // The pre-pass reads below are unlocked and stale: they say 40,000 is
  // untracked. What the member's locked rows say decides.
  function staleSweepView() {
    stub(prisma, 'user', {
      findMany: async () => [{
        id: 'm',
        sponsor_id: null,
        wallet: { principal_balance: D(100000), admin_principal_adjustment: D(0) },
        deposits: [{ amount: D(60000) }],
      }],
    });
    stub(prisma, 'transaction', { aggregate: async () => ({ _sum: { amount: null } }) });
  }

  test('recomputes under the member lock: a cut that committed in between mints nothing', async () => {
    let locked = 0;
    stub(capService, '_acquireUserLock', async (tx, userId) => { locked += 1; assert.equal(userId, 'm'); });
    addMember('m', { principal: 60000 });
    store.deposits.push({ id: 'd-live', user_id: 'm', amount: D(60000), max_eligible: null, policy_version: 'LEGACY' });
    staleSweepView();

    const res = await adminService.processRetroactiveAdjustments();
    assert.equal(locked, 1, 'the advisory lock was taken');
    assert.equal(res.processed, 0);
    assert.equal(res.total_amount, '0.00');
    assert.deepEqual(res.errors, []);
    assert.equal(store.deposits.length, 1, 'no deposit minted');
    assert.equal(txOfType('ADMIN_PRINCIPAL_RETROACTIVE').length, 0);
  });

  test('recomputes under the member lock: mints only the untracked amount the locked rows show', async () => {
    addMember('m', { principal: 70000 });
    store.deposits.push({ id: 'd-live', user_id: 'm', amount: D(60000), max_eligible: null, policy_version: 'LEGACY' });
    staleSweepView();

    const res = await adminService.processRetroactiveAdjustments();
    assert.equal(res.processed, 1);
    assert.equal(res.total_amount, '10000.00');
    const minted = store.deposits.find((d) => d.source === 'ADMIN_RETROACTIVE');
    assert.ok(D(minted.amount).eq(10000));
    assert.ok(D(txOfType('ADMIN_PRINCIPAL_RETROACTIVE')[0].amount).eq(10000));
  });
});

// Bug 6: the "Deposit" filter

describe('"Deposit" transaction filter', () => {
  test('member history: real deposits plus admin top-ups (shown as plain deposits), never reversals', async () => {
    // 8 Oct 2026: an admin top-up is real new money and appears to the member
    // as a plain Deposit; its reversal (and every other admin action) is
    // hidden. The member filter is its own constant; the admin one below is
    // unchanged.
    let seen;
    stub(prisma, 'transaction', {
      findMany: async ({ where }) => { seen = where; return []; },
      count: async () => 0,
    });
    await walletService.getTransactions('m', { type: 'DEPOSIT' });
    assert.deepEqual(walletService.MEMBER_DEPOSIT_FILTER_TYPES, ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD']);
    assert.deepEqual(seen.type, { in: ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD'] });
  });

  test('admin transactions list keeps the wide filter, reversals included', async () => {
    let seen;
    stub(prisma, 'transaction', {
      findMany: async ({ where }) => { seen = where; return []; },
      count: async () => 0,
    });
    await adminService.getAllTransactions({ type: 'DEPOSIT' });
    assert.deepEqual(seen.type, { in: ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_PRINCIPAL_REVERSAL'] });
  });

  test('member "Withdrawal Principal" filter includes admin principal cuts', async () => {
    let seen;
    stub(prisma, 'transaction', {
      findMany: async ({ where }) => { seen = where; return []; },
      count: async () => 0,
    });
    await walletService.getTransactions('m', { type: 'WITHDRAWAL_PRINCIPAL' });
    assert.deepEqual(seen.type, { in: ['WITHDRAWAL_PRINCIPAL', 'ADMIN_PRINCIPAL_WITHDRAWAL'] });
  });

  test('admin transactions list: "Withdrawal Principal" includes admin principal cuts', async () => {
    let seen;
    stub(prisma, 'transaction', {
      findMany: async ({ where }) => { seen = where; return []; },
      count: async () => 0,
    });
    await adminService.getAllTransactions({ type: 'WITHDRAWAL_PRINCIPAL' });
    assert.deepEqual(seen.type, { in: ['WITHDRAWAL_PRINCIPAL', 'ADMIN_PRINCIPAL_WITHDRAWAL'] });
  });

  test('correction rows are hidden from the member', async () => {
    let seen;
    stub(prisma, 'transaction', {
      findMany: async ({ where }) => { seen = where; return []; },
      count: async () => 0,
    });
    await walletService.getTransactions('m', {});
    assert.ok(seen.type.notIn.includes('ADMIN_PRINCIPAL_CORRECTION_ADD'));
    assert.ok(seen.type.notIn.includes('ADMIN_PRINCIPAL_CORRECTION_SUB'));
  });
});
