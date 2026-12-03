/**
 * Member-facing views never show an admin adjustment (owner, 8 Oct 2026):
 * "When an admin makes any kind of adjustment the user should not get a
 * notification or any kind of info about it."
 *
 *   - transaction history hides every ADMIN_* type except ADMIN_CHARGE (the
 *     withdrawal fee), ADMIN_PRINCIPAL_ADD, which is returned as DEPOSIT, and
 *     ADMIN_PRINCIPAL_WITHDRAWAL (an admin principal cut, 15 Oct 2026), which
 *     is returned as WITHDRAWAL_PRINCIPAL;
 *   - the member's withdrawal history includes admin principal cuts as
 *     ordinary approved principal withdrawals, without the `source` column;
 *   - a reversed admin top-up disappears together with its reversal;
 *   - rows an admin nullified (corrected_amount = 0) are hidden;
 *   - no description / reference_id is sent; pagination totals stay exact;
 *   - wallet, deposit list, activation status and reactivation status carry
 *     no admin-only field.
 *
 * The transaction table is an in-memory array behind a small evaluator for
 * exactly the Prisma `where` operators WalletService uses; it throws on any
 * operator it does not model, so a query change cannot pass silently.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = require('../src/config/database');
const walletService = require('../src/services/WalletService');
const {
  DEPOSIT_FILTER_TYPES,
  MEMBER_DEPOSIT_FILTER_TYPES,
  WITHDRAWAL_PRINCIPAL_FILTER_TYPES,
  isMemberHiddenType,
  toMemberWallet,
} = require('../src/services/WalletService');
const authService = require('../src/services/AuthService');
const investmentService = require('../src/services/InvestmentService');
const activationService = require('../src/services/ActivationService');
const reactivationService = require('../src/services/WithdrawalReactivationService');

const D = (v) => new Decimal(v);

// tiny Prisma `where` evaluator

const eq = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (Decimal.isDecimal(a) || Decimal.isDecimal(b)) return D(String(a)).eq(D(String(b)));
  return a === b;
};

function matchField(value, cond) {
  if (cond === null) return value == null;
  if (typeof cond !== 'object' || Decimal.isDecimal(cond)) return eq(value, cond);
  return Object.entries(cond).every(([op, arg]) => {
    switch (op) {
      case 'in': return value != null && arg.some((a) => eq(value, a));
      case 'notIn': return value != null && !arg.some((a) => eq(value, a));
      case 'startsWith': return value != null && String(value).startsWith(arg);
      // SQL semantics: `col <> x` is NULL (row dropped) when col is NULL.
      case 'not': return arg === null ? value != null : value != null && !eq(value, arg);
      default: throw new Error(`where operator not modelled: ${op}`);
    }
  });
}

function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'AND') return cond.every((c) => matches(row, c));
    if (key === 'OR') return cond.some((c) => matches(row, c));
    if (key === 'NOT') return !matches(row, cond);
    return matchField(row[key], cond);
  });
}

function pick(row, select) {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

let rows;
let seq;
const originals = [];
function stub(obj, key, value) {
  originals.push([obj, key, obj[key]]);
  obj[key] = value;
}

function addTx(type, amount, extra = {}) {
  seq += 1;
  rows.push({
    id: `tx-${seq}`,
    user_id: 'm',
    wallet_type: 'PRINCIPAL',
    type,
    reference_id: null,
    amount: D(amount),
    corrected_amount: null,
    description: `admin wording ${type}`,
    // Newest first in the API, so later rows get later timestamps.
    created_at: new Date(Date.UTC(2026, 9, 1, 0, seq)),
    ...extra,
  });
}

beforeEach(() => {
  rows = [];
  seq = 0;
  stub(prisma, 'transaction', {
    findMany: async ({ where, select, orderBy, skip = 0, take }) => {
      let out = rows.filter((r) => matches(r, where));
      if (orderBy && orderBy.created_at === 'desc') out = out.sort((a, b) => b.created_at - a.created_at);
      out = out.slice(skip, take == null ? undefined : skip + take);
      return out.map((r) => pick(r, select));
    },
    count: async ({ where }) => rows.filter((r) => matches(r, where)).length,
  });
});

afterEach(() => {
  while (originals.length) {
    const [obj, key, value] = originals.pop();
    obj[key] = value;
  }
});

// transaction history

describe('member transaction history', () => {
  test('every admin type is hidden except the withdrawal fee and top-ups', async () => {
    addTx('ROI', 50, { wallet_type: 'ROI' });
    addTx('DEPOSIT', 10000, { reference_id: 'dep-1' });
    addTx('ADMIN_CHARGE', 30, { wallet_type: 'ROI' });
    addTx('ADMIN_PRINCIPAL_ADD', 20000, { reference_id: 'dep-2' });
    for (const t of [
      'ADMIN_ADJUSTMENT', 'ADMIN_PRINCIPAL_CORRECTION_ADD', 'ADMIN_PRINCIPAL_CORRECTION_SUB',
      'ADMIN_CAP_OVERRIDE', 'ADMIN_PRINCIPAL_RETROACTIVE', 'ADMIN_CYCLE_RECALC',
      'ADMIN_SOMETHING_ADDED_LATER', 'LEVEL_INCOME_ADJUSTMENT_DEBIT',
      // admin-scripted credits (diagnostics), not ADMIN_-prefixed
      'ROI_CORRECTION', 'LEVEL_INCOME_ADJUSTMENT',
    ]) addTx(t, 1);

    const res = await walletService.getTransactions('m', {});
    const types = res.transactions.map((t) => t.type).sort();
    assert.deepEqual(types, ['ADMIN_CHARGE', 'DEPOSIT', 'DEPOSIT', 'ROI']);
    assert.equal(res.pagination.total, 4);
  });

  test('an admin principal cut is returned as a plain WITHDRAWAL_PRINCIPAL with no admin wording', async () => {
    addTx('ADMIN_PRINCIPAL_WITHDRAWAL', 10000, { reference_id: 'wd-admin' });
    addTx('WITHDRAWAL_PRINCIPAL', 5000, { reference_id: 'wd-member' });
    addTx('ADMIN_ADJUSTMENT', 1, { wallet_type: 'ROI' });

    const res = await walletService.getTransactions('m', {});
    assert.equal(res.pagination.total, 2);
    assert.deepEqual(res.transactions.map((t) => t.type), ['WITHDRAWAL_PRINCIPAL', 'WITHDRAWAL_PRINCIPAL']);
    for (const row of res.transactions) {
      assert.equal('description' in row, false);
      assert.equal('reference_id' in row, false);
      assert.ok(!JSON.stringify(row).toLowerCase().includes('admin'));
    }
  });

  test('the member "Withdrawal Principal" filter includes admin cuts; the internal name returns nothing', async () => {
    assert.deepEqual(WITHDRAWAL_PRINCIPAL_FILTER_TYPES, ['WITHDRAWAL_PRINCIPAL', 'ADMIN_PRINCIPAL_WITHDRAWAL']);
    addTx('ADMIN_PRINCIPAL_WITHDRAWAL', 10000, { reference_id: 'wd-admin' });
    addTx('WITHDRAWAL_PRINCIPAL', 5000, { reference_id: 'wd-member' });
    addTx('WITHDRAWAL_ROI', 700, { wallet_type: 'ROI' });

    const filtered = await walletService.getTransactions('m', { type: 'WITHDRAWAL_PRINCIPAL' });
    assert.equal(filtered.pagination.total, 2);
    assert.deepEqual(filtered.transactions.map((t) => t.type), ['WITHDRAWAL_PRINCIPAL', 'WITHDRAWAL_PRINCIPAL']);

    const byInternalName = await walletService.getTransactions('m', { type: 'ADMIN_PRINCIPAL_WITHDRAWAL' });
    assert.equal(byInternalName.pagination.total, 0);
    assert.deepEqual(byInternalName.transactions, []);

    const principalWallet = await walletService.getTransactions('m', { wallet_type: 'PRINCIPAL' });
    assert.equal(principalWallet.pagination.total, 2);
  });

  test('an admin top-up is returned as a plain DEPOSIT with no admin wording', async () => {
    addTx('ADMIN_PRINCIPAL_ADD', 20000, { reference_id: 'dep-2' });
    const [row] = (await walletService.getTransactions('m', {})).transactions;
    assert.equal(row.type, 'DEPOSIT');
    assert.equal(row.description, undefined);
    assert.equal(row.reference_id, undefined);
    assert.equal(row.user_id, undefined);
    assert.ok(!JSON.stringify(row).toLowerCase().includes('admin'));
  });

  test('no row carries a description', async () => {
    addTx('ROI', 50, { wallet_type: 'ROI' });
    addTx('DIRECT_BONUS', 300, { wallet_type: 'REFERRAL' });
    const res = await walletService.getTransactions('m', {});
    for (const row of res.transactions) assert.equal('description' in row, false);
  });

  test('a reversed admin top-up vanishes together with its reversal', async () => {
    addTx('ADMIN_PRINCIPAL_ADD', 20000, { reference_id: 'dep-rev' });
    addTx('ADMIN_PRINCIPAL_ADD', 15000, { reference_id: 'dep-kept' });
    addTx('ADMIN_PRINCIPAL_REVERSAL', 20000, { reference_id: 'dep-rev' });
    // Another member's reversal of the same id never hides this member's row.
    addTx('ADMIN_PRINCIPAL_REVERSAL', 15000, { reference_id: 'dep-kept', user_id: 'other' });

    const all = await walletService.getTransactions('m', {});
    assert.equal(all.pagination.total, 1);
    assert.equal(all.transactions[0].amount.toString(), '15000');
    assert.equal(all.transactions[0].type, 'DEPOSIT');

    const deposits = await walletService.getTransactions('m', { type: 'DEPOSIT' });
    assert.equal(deposits.pagination.total, 1);
  });

  test('rows an admin nullified (corrected_amount = 0) are hidden; corrected rows stay', async () => {
    addTx('DIRECT_BONUS', 600, { wallet_type: 'REFERRAL', corrected_amount: D(0) });
    addTx('DIRECT_BONUS', 300, { wallet_type: 'REFERRAL', corrected_amount: D(250) });
    addTx('DIRECT_BONUS', 100, { wallet_type: 'REFERRAL' });
    const res = await walletService.getTransactions('m', {});
    assert.equal(res.pagination.total, 2);
    const byType = await walletService.getTransactions('m', { type: 'DIRECT_BONUS' });
    assert.equal(byType.pagination.total, 2);
  });

  test('a corrected row carries only the figure that stands, never the original', async () => {
    addTx('L1_COMMISSION', 500, { wallet_type: 'REFERRAL', corrected_amount: D(300) });
    addTx('ROI', 50, { wallet_type: 'ROI' });
    const res = await walletService.getTransactions('m', {});
    const byType = Object.fromEntries(res.transactions.map((t) => [t.type, t]));
    assert.equal(byType.L1_COMMISSION.amount.toString(), '300');
    assert.equal(byType.ROI.amount.toString(), '50');
    for (const row of res.transactions) assert.equal('corrected_amount' in row, false);
    assert.doesNotMatch(JSON.stringify(res), /500/);
  });

  test('admin-scripted ROI_CORRECTION / LEVEL_INCOME_ADJUSTMENT rows are hidden, by name too', async () => {
    addTx('ROI_CORRECTION', 75, { wallet_type: 'ROI' });
    addTx('LEVEL_INCOME_ADJUSTMENT', 20, { wallet_type: 'REFERRAL' });
    assert.equal((await walletService.getTransactions('m', {})).pagination.total, 0);
    for (const type of ['ROI_CORRECTION', 'LEVEL_INCOME_ADJUSTMENT']) {
      assert.equal(isMemberHiddenType(type), true, type);
      assert.equal((await walletService.getTransactions('m', { type })).pagination.total, 0, type);
    }
  });

  test('pagination totals are exact after hiding (filtered in the WHERE)', async () => {
    for (let i = 0; i < 5; i += 1) addTx('ROI', 10, { wallet_type: 'ROI' });
    for (let i = 0; i < 7; i += 1) addTx('ADMIN_CYCLE_RECALC', 1);
    const p1 = await walletService.getTransactions('m', { page: 1, limit: 2 });
    assert.equal(p1.pagination.total, 5);
    assert.equal(p1.pagination.pages, 3);
    assert.equal(p1.transactions.length, 2);
    const p3 = await walletService.getTransactions('m', { page: 3, limit: 2 });
    assert.equal(p3.transactions.length, 1);
  });

  test('asking for a hidden type by name returns nothing', async () => {
    addTx('ADMIN_CYCLE_RECALC', 5);
    addTx('ADMIN_CAP_OVERRIDE', 5);
    addTx('ADMIN_PRINCIPAL_ADD', 5, { reference_id: 'd' });
    addTx('ADMIN_PRINCIPAL_REVERSAL', 5, { reference_id: 'x' });
    for (const type of [
      'ADMIN_CYCLE_RECALC', 'ADMIN_CAP_OVERRIDE', 'ADMIN_PRINCIPAL_REVERSAL',
      'ADMIN_PRINCIPAL_RETROACTIVE', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_NEW_KIND',
    ]) {
      const res = await walletService.getTransactions('m', { type });
      assert.equal(res.pagination.total, 0, type);
      assert.deepEqual(res.transactions, [], type);
    }
  });

  test('the member Deposit filter is DEPOSIT + admin top-ups; the admin list keeps the wide one', async () => {
    assert.deepEqual(MEMBER_DEPOSIT_FILTER_TYPES, ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD']);
    assert.deepEqual(DEPOSIT_FILTER_TYPES, ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_PRINCIPAL_REVERSAL']);
    addTx('DEPOSIT', 10000, { reference_id: 'd1' });
    addTx('ADMIN_PRINCIPAL_ADD', 20000, { reference_id: 'd2' });
    addTx('ROI', 10, { wallet_type: 'ROI' });
    const res = await walletService.getTransactions('m', { type: 'DEPOSIT' });
    assert.deepEqual(res.transactions.map((t) => t.type), ['DEPOSIT', 'DEPOSIT']);
  });

  test('the withdrawal fee stays visible', async () => {
    addTx('ADMIN_CHARGE', 30, { wallet_type: 'ROI' });
    const res = await walletService.getTransactions('m', { type: 'ADMIN_CHARGE' });
    assert.equal(res.pagination.total, 1);
    assert.equal(res.transactions[0].type, 'ADMIN_CHARGE');
  });

  test('isMemberHiddenType', () => {
    assert.equal(isMemberHiddenType('ADMIN_CYCLE_RECALC'), true);
    assert.equal(isMemberHiddenType('ADMIN_ANYTHING'), true);
    assert.equal(isMemberHiddenType('ADMIN_CHARGE'), false);
    assert.equal(isMemberHiddenType('ADMIN_PRINCIPAL_ADD'), false);
    assert.equal(isMemberHiddenType('ADMIN_PRINCIPAL_WITHDRAWAL'), false);
    assert.equal(isMemberHiddenType('ADMIN_PRINCIPAL_CORRECTION_SUB'), true, 'historical rows stay hidden');
    assert.equal(isMemberHiddenType('ROI'), false);
    assert.equal(isMemberHiddenType('ROI_RESET'), false);
  });
});

// wallet / profile / deposits

const FULL_WALLET = {
  user_id: 'm',
  principal_balance: D(30000),
  roi_balance: D(100),
  referral_balance: D(50),
  admin_principal_adjustment: D(-5000),
  updated_at: new Date(),
};

describe('member wallet and deposit JSON', () => {
  test('GET /wallet selects no admin-only column', async () => {
    let args;
    stub(prisma, 'wallet', { upsert: async (a) => { args = a; return pick(FULL_WALLET, a.select); } });
    const w = await walletService.getWallet('m');
    assert.ok(args.select, 'explicit select');
    assert.equal(args.select.admin_principal_adjustment, undefined);
    assert.equal('admin_principal_adjustment' in w, false);
    assert.equal(w.principal_balance.toString(), '30000');
  });

  test('toMemberWallet strips admin-only columns', () => {
    const w = toMemberWallet(FULL_WALLET);
    assert.equal('admin_principal_adjustment' in w, false);
    assert.equal(w.roi_balance.toString(), '100');
  });

  test('/auth/profile and profile update read only member-safe wallet columns', async () => {
    const seen = [];
    const user = { id: 'm', full_name: 'M', email: 'm@x', phone: '1', referral_code: 'TFG1', role: 'user', created_at: new Date(), sponsor: null };
    stub(prisma, 'user', {
      findUnique: async (a) => {
        if (a.include) { seen.push(a.include.wallet); return { ...user, wallet: pick(FULL_WALLET, a.include.wallet.select) }; }
        return null;
      },
      update: async (a) => { seen.push(a.include.wallet); return { ...user, wallet: pick(FULL_WALLET, a.include.wallet.select) }; },
    });
    const profile = await authService.getProfile('m');
    const updated = await authService.updateProfile('m', { full_name: 'New' });
    for (const inc of seen) {
      assert.ok(inc && inc.select, 'wallet include uses a select');
      assert.equal(inc.select.admin_principal_adjustment, undefined);
    }
    assert.equal('admin_principal_adjustment' in profile.wallet, false);
    assert.equal('admin_principal_adjustment' in updated.wallet, false);
  });

  test('deposit list never selects source or the cycle recalculation columns', async () => {
    let args;
    stub(prisma, 'deposit', { findMany: async (a) => { args = a; return []; } });
    await investmentService.getDeposits('m');
    assert.ok(args.select, 'explicit select');
    for (const k of ['source', 'cycle_amount', 'cycle_rebased_at', 'renewed_by_deposit_id', 'renewed_at', 'funds_received_at']) {
      assert.equal(args.select[k], undefined, k);
    }
  });
});

// member withdrawal history

describe('member withdrawal history', () => {
  const withdrawalService = require('../src/services/WithdrawalService');

  test('an admin principal cut is listed as an approved principal withdrawal, without source', async () => {
    const rows = [
      {
        id: 'wd-admin', user_id: 'm', wallet_type: 'PRINCIPAL', requested_amount: D(10000), admin_charge: D(0),
        net_amount: D(10000), upi_id: null, status: 'APPROVED', reject_reason: null, source: 'ADMIN',
        otp_id: null, created_at: new Date(), processed_at: new Date(),
      },
      {
        id: 'wd-member', user_id: 'm', wallet_type: 'ROI', requested_amount: D(1000), admin_charge: D(30),
        net_amount: D(970), upi_id: 'm@upi', status: 'PENDING', reject_reason: null, source: null,
        otp_id: 'otp-1', created_at: new Date(), processed_at: null,
      },
    ];
    stub(prisma, 'withdrawal', { findMany: async () => rows.map((r) => ({ ...r })) });

    const list = await withdrawalService.getUserWithdrawals('m');
    assert.equal(list.length, 2);
    for (const w of list) assert.equal('source' in w, false);
    assert.equal(list[0].status, 'APPROVED');
    assert.equal(list[0].wallet_type, 'PRINCIPAL');
    assert.equal(list[0].upi_id, null);
    // (admin_charge is the member-facing fee column; no VALUE may say admin.)
    assert.doesNotMatch(JSON.stringify(list), /"ADMIN"|deduct/i);
  });

  test('toMemberWithdrawal drops source and passes everything else through', () => {
    const out = withdrawalService.toMemberWithdrawal({ id: 'w', status: 'PENDING', source: null, upi_id: 'x@upi' });
    assert.deepEqual(out, { id: 'w', status: 'PENDING', upi_id: 'x@upi' });
  });
});

// status endpoints

describe('member status JSON carries no admin flag', () => {
  test('ACTIVE_OVERRIDE reads as ACTIVE and override_active is dropped', () => {
    const member = activationService.toMemberState({
      gated: true, active: true, status: 'ACTIVE_OVERRIDE', override_active: true, hold_active: false,
    });
    assert.equal(member.status, 'ACTIVE');
    assert.equal('override_active' in member, false);
    assert.equal(member.hold_active, false);
  });

  test('other activation states pass through unchanged (hold stays member-facing)', () => {
    const member = activationService.toMemberState({
      gated: true, active: false, status: 'HOLD_RECONCILIATION', override_active: false, hold_active: true,
    });
    assert.equal(member.status, 'HOLD_RECONCILIATION');
    assert.equal(member.hold_active, true);
    assert.equal('override_active' in member, false);
  });

  test('getMemberState wraps getState', async () => {
    stub(activationService, 'getState', async () => ({ status: 'ACTIVE_OVERRIDE', override_active: true, active: true }));
    const s = await activationService.getMemberState({}, 'm');
    assert.equal(s.status, 'ACTIVE');
    assert.equal('override_active' in s, false);
  });

  test('reactivation status for members has no exempt flag', async () => {
    const db = {
      systemSetting: { findUnique: async () => ({ withdrawal_reactivation_at: new Date('2026-09-30T00:00:00Z') }) },
      user: { findUnique: async () => ({ income_withdrawal_exempt: true }) },
      investmentPayment: { findFirst: async () => null },
      deposit: { findFirst: async () => null },
    };
    const full = await reactivationService.getStatus(db, 'm');
    assert.equal(full.exempt, true, 'internal view keeps the flag');
    const member = await reactivationService.getMemberStatus(db, 'm');
    assert.equal(member.allowed, true);
    assert.equal('exempt' in member, false);
  });

  test('the 403 payload carries no exempt flag either', async () => {
    const db = {
      systemSetting: { findUnique: async () => ({ withdrawal_reactivation_at: new Date('2026-09-30T00:00:00Z') }) },
      user: { findUnique: async () => ({ income_withdrawal_exempt: false }) },
      investmentPayment: { findFirst: async () => null },
      deposit: { findFirst: async () => null },
    };
    await assert.rejects(
      reactivationService.assertAllowed(db, 'm', 'ROI'),
      (err) => err.status === 403 && !('exempt' in err.details_payload),
    );
  });
});

// member "invested vs returns" chart

describe('GraphService.getUserInvestmentVsReturns', () => {
  const graphService = require('../src/services/GraphService');

  test('total invested is what the 3X panel shows per deposit, not the sum of Deposit.amount', async () => {
    let seen;
    stub(prisma, 'deposit', {
      findMany: async (args) => {
        seen = args;
        return [
          // legacy: amount
          { id: 'l', amount: D(50000), cycle_amount: null, policy_version: 'LEGACY', max_eligible: null, renewed_by_deposit_id: null },
          // 3X recalculated from 10,000 to 20,000: cycle principal
          { id: 'r', amount: D(10000), cycle_amount: D(20000), policy_version: 'TOPUP_3X_V1', max_eligible: D(60000), renewed_by_deposit_id: null },
          // 3X never recalculated, cycle_amount not stamped: amount
          { id: 'u', amount: D(15000), cycle_amount: null, policy_version: 'TOPUP_3X_V1', max_eligible: D(45000), renewed_by_deposit_id: null },
          // 3X closed by a recalculation (renewed by itself): ceiling / 3,
          // exactly as the member's 3X panel shows it
          { id: 'c', amount: D(10000), cycle_amount: D(2000), policy_version: 'TOPUP_3X_V1', max_eligible: D(7000), renewed_by_deposit_id: 'c' },
          // 3X finished and renewed by a REAL top-up: its cycle principal
          { id: 'f', amount: D(5000), cycle_amount: D(5000), policy_version: 'TOPUP_3X_V1', max_eligible: D(15000), renewed_by_deposit_id: 'r' },
        ];
      },
    });
    addTx('ROI', 100, { wallet_type: 'ROI' });
    addTx('L1_COMMISSION', 40, { wallet_type: 'REFERRAL', corrected_amount: D(30) });

    const out = await graphService.getUserInvestmentVsReturns('m');
    assert.deepEqual(seen.where, { user_id: 'm' });
    assert.equal(out.total_invested, 50000 + 20000 + 15000 + 2333.33 + 5000);
    assert.equal(out.total_earned, 130);
  });
});
