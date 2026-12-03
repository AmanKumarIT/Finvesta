/**
 * Direct referral bonus split (owner decision 2026-10-01, re-keyed 2026-10-06).
 *
 * Decided by the DEPOSIT's funding instant, never the member's registration
 * date ("Registered date doesn't matter" — owner, 6 Oct 2026):
 *
 *   money funded before 2 Oct 2026 00:00 IST -> 5% to the sponsor only
 *   money funded from then                    -> 3% / 2% / 1% to the first
 *                                                three uplines
 *
 * Recipients are paid whether or not their own ID is active (owner rule,
 * 2026-10-01); only a recipient with no wallet is SKIPPED (no roll-up) and the
 * walk continues. Idempotent per (type, deposit). A split member's deposit
 * already paid at the legacy 5% is fully settled — never topped up to 8%.
 *
 * The payer runs against a tiny in-memory transaction that models exactly the
 * Prisma calls it makes and THROWS on anything else, so a change in the query
 * shape breaks these tests instead of making them vacuous.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const {
  REFERRAL_SPLIT_CUTOFF_UTC,
  isSplitReferralRegistration,
  directBonusSplitFor,
  directBonusSplitForDeposit,
  depositFundedAt,
  DIRECT_BONUS_TYPES,
} = require('../src/utils/activationPolicy');
const directBonusService = require('../src/services/DirectBonusService');
const activationService = require('../src/services/ActivationService');

const BEFORE = new Date(REFERRAL_SPLIT_CUTOFF_UTC.getTime() - 1);
const AT = new Date(REFERRAL_SPLIT_CUTOFF_UTC.getTime());
const AFTER = new Date(REFERRAL_SPLIT_CUTOFF_UTC.getTime() + 1);

// split selection

describe('REFERRAL_SPLIT_CUTOFF_UTC', () => {
  test('is 2 Oct 2026 00:00 IST', () => {
    assert.equal(REFERRAL_SPLIT_CUTOFF_UTC.toISOString(), '2026-10-01T18:30:00.000Z');
  });
});

describe('isSplitReferralRegistration / directBonusSplitFor', () => {
  test('1 ms before the cutoff -> legacy 5% to the sponsor', () => {
    assert.equal(isSplitReferralRegistration(BEFORE), false);
    const split = directBonusSplitFor(BEFORE);
    assert.equal(split.length, 1);
    assert.equal(split[0].type, 'DIRECT_BONUS');
    assert.ok(split[0].rate.eq('0.05'));
  });

  test('exactly at the cutoff -> split', () => {
    assert.equal(isSplitReferralRegistration(AT), true);
  });

  test('after the cutoff -> 3% / 2% / 1% on DIRECT_BONUS / _L2 / _L3', () => {
    const split = directBonusSplitFor(AFTER);
    assert.deepEqual(split.map((e) => [e.hop, e.type, e.rate.toString()]), [
      [1, 'DIRECT_BONUS', '0.03'],
      [2, 'DIRECT_BONUS_L2', '0.02'],
      [3, 'DIRECT_BONUS_L3', '0.01'],
    ]);
    const total = split.reduce((acc, e) => acc.add(e.rate), new Decimal(0));
    assert.ok(total.eq('0.06'), '6% in total');
  });

  test('ISO strings are read like Dates', () => {
    assert.equal(isSplitReferralRegistration('2026-10-01T18:29:59.999Z'), false);
    assert.equal(isSplitReferralRegistration('2026-10-01T18:30:00.000Z'), true);
  });

  test('missing / unreadable created_at is treated as LEGACY (documented choice)', () => {
    for (const v of [null, undefined, '', 'not a date', NaN]) {
      assert.equal(isSplitReferralRegistration(v), false, `${String(v)}`);
      assert.equal(directBonusSplitFor(v).length, 1);
    }
  });

  test('DIRECT_BONUS_TYPES lists every hop type', () => {
    assert.deepEqual([...DIRECT_BONUS_TYPES], ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);
  });
});

describe('directBonusSplitForDeposit — keyed to the deposit, not the member', () => {
  test('funds_received_at wins over created_at', () => {
    const d = { funds_received_at: AFTER, created_at: BEFORE };
    assert.equal(depositFundedAt(d), AFTER);
    assert.equal(directBonusSplitForDeposit(d).length, 3);
  });

  test('falls back to created_at, and to LEGACY when neither is known', () => {
    assert.equal(directBonusSplitForDeposit({ funds_received_at: null, created_at: AFTER }).length, 3);
    assert.equal(directBonusSplitForDeposit({ funds_received_at: null, created_at: BEFORE }).length, 1);
    assert.equal(directBonusSplitForDeposit({}).length, 1);
    assert.equal(directBonusSplitForDeposit(null).length, 1);
  });
});

// a minimal fake transaction

const unsupported = (what) => new Error(`fake tx does not model ${what} — teach it, do not weaken the test`);

function onlyKeys(obj, allowed, what) {
  for (const k of Object.keys(obj || {})) {
    if (!allowed.includes(k)) throw unsupported(`${what}.${k}`);
  }
}

function makeTx({ users = {}, wallets = {}, transactions = [], deposits = [] } = {}) {
  const state = {
    users,
    wallets: Object.fromEntries(Object.entries(wallets).map(([id, p]) => [id, {
      principal_balance: new Decimal(p), referral_balance: new Decimal(0),
    }])),
    transactions: [...transactions],
    deposits,
  };
  const pick = (row, select) => (row && select
    ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]]))
    : row);

  return {
    state,
    user: {
      async findUnique({ where, select, ...rest }) {
        onlyKeys(rest, [], 'user.findUnique');
        onlyKeys(where, ['id'], 'user.findUnique.where');
        const row = state.users[where.id];
        return row ? pick({ id: where.id, ...row }, select) : null;
      },
    },
    wallet: {
      async findUnique({ where, select, ...rest }) {
        onlyKeys(rest, [], 'wallet.findUnique');
        onlyKeys(where, ['user_id'], 'wallet.findUnique.where');
        return pick(state.wallets[where.user_id], select) || null;
      },
      async update({ where, data }) {
        onlyKeys(where, ['user_id'], 'wallet.update.where');
        onlyKeys(data, ['referral_balance'], 'wallet.update.data');
        const w = state.wallets[where.user_id];
        if (!w) throw new Error(`wallet ${where.user_id} not found`);
        w.referral_balance = w.referral_balance.add(data.referral_balance.increment);
        return w;
      },
    },
    transaction: {
      async findFirst({ where, select }) {
        onlyKeys(where, ['type', 'reference_id'], 'transaction.findFirst.where');
        if (typeof where.type !== 'string') throw unsupported('transaction.findFirst.where.type operator');
        const row = state.transactions.find((t) => t.type === where.type && t.reference_id === where.reference_id);
        return row ? pick(row, select) : null;
      },
      async findMany({ where, select }) {
        onlyKeys(where, ['type', 'reference_id'], 'transaction.findMany.where');
        const types = where.type.in;
        const refs = where.reference_id.in;
        if (!types || !refs) throw unsupported('transaction.findMany without {in}');
        return state.transactions
          .filter((t) => types.includes(t.type) && refs.includes(t.reference_id))
          .map((t) => pick(t, select));
      },
      async create({ data }) {
        state.transactions.push({ ...data });
        return data;
      },
    },
    deposit: {
      async findUnique({ where, select, ...rest }) {
        onlyKeys(rest, [], 'deposit.findUnique');
        onlyKeys(where, ['id'], 'deposit.findUnique.where');
        return pick(state.deposits.find((d) => d.id === where.id), select) || null;
      },
      async findMany({ where, select }) {
        onlyKeys(where, ['user_id'], 'deposit.findMany.where');
        return state.deposits.filter((d) => d.user_id === where.user_id).map((d) => pick(d, select));
      },
    },
  };
}

// Chain: buyer -> s1 -> s2 -> s3 -> s4 (s4 must never be paid: only 3 hops).
// The buyer's deposits d1 (10,000) and d2 (20,000) were funded at `fundedAt`;
// the buyer registered at `registeredAt` — an OLD ID by default, because the
// scheme must come from the deposit alone.
const depositsFundedAt = (fundedAt) => [
  { id: 'd1', user_id: 'buyer', amount: new Decimal(10000), funds_received_at: fundedAt, created_at: fundedAt },
  { id: 'd2', user_id: 'buyer', amount: new Decimal(20000), funds_received_at: fundedAt, created_at: fundedAt },
];

function chain(fundedAt, principals = {}, registeredAt = BEFORE) {
  const p = { s1: 5000, s2: 5000, s3: 5000, s4: 5000, ...principals };
  return makeTx({
    deposits: depositsFundedAt(fundedAt),
    users: {
      buyer: { sponsor_id: 's1', full_name: 'Asha', created_at: registeredAt },
      s1: { sponsor_id: 's2', full_name: 'S1', created_at: BEFORE },
      s2: { sponsor_id: 's3', full_name: 'S2', created_at: BEFORE },
      s3: { sponsor_id: 's4', full_name: 'S3', created_at: BEFORE },
      s4: { sponsor_id: null, full_name: 'S4', created_at: BEFORE },
    },
    wallets: Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null)),
  });
}

const bonusRows = (tx) => tx.state.transactions.filter((t) => DIRECT_BONUS_TYPES.includes(t.type));
const referral = (tx, id) => tx.state.wallets[id]?.referral_balance.toString();

// payForDeposit

describe('DirectBonusService.payForDeposit', () => {
  test('LEGACY deposit: 5% to the sponsor only, however long the chain', async () => {
    const tx = chain(BEFORE);
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: new Decimal('10000') });

    assert.equal(res.scheme, 'LEGACY');
    const rows = bonusRows(tx);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { user_id: rows[0].user_id, type: rows[0].type, reference_id: rows[0].reference_id, wallet_type: rows[0].wallet_type },
      { user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', wallet_type: 'REFERRAL' }
    );
    assert.ok(new Decimal(rows[0].amount).eq(500));
    assert.match(rows[0].description, /^Direct referral bonus \(5%\) on ₹10000\.00 deposit by Asha/);
    assert.equal(referral(tx, 's1'), '500');
    assert.equal(referral(tx, 's2'), '0');
  });

  test('SPLIT deposit: 3% / 2% / 1% to s1 / s2 / s3, nothing to s4', async () => {
    const tx = chain(AFTER);
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: '10000' });

    assert.equal(res.scheme, 'SPLIT');
    assert.deepEqual(
      bonusRows(tx).map((r) => [r.user_id, r.type, r.reference_id, new Decimal(r.amount).toString()]),
      [
        ['s1', 'DIRECT_BONUS', 'd1', '300'],
        ['s2', 'DIRECT_BONUS_L2', 'd1', '200'],
        ['s3', 'DIRECT_BONUS_L3', 'd1', '100'],
      ]
    );
    assert.equal(referral(tx, 's4'), '0');
    const [r1, r2, r3] = bonusRows(tx);
    assert.match(r1.description, /^Direct referral bonus \(3%\) on ₹10000\.00 deposit by Asha/);
    assert.match(r2.description, /^Level-2 referral bonus \(2%\)/);
    assert.match(r3.description, /^Level-3 referral bonus \(1%\)/);
  });

  test('inactive uplines are STILL paid their share (owner rule, 2026-10-01)', async () => {
    const tx = chain(AFTER, { s1: 0, s2: 999.99 });
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });

    assert.deepEqual(bonusRows(tx).map((r) => [r.user_id, r.type]), [
      ['s1', 'DIRECT_BONUS'],
      ['s2', 'DIRECT_BONUS_L2'],
      ['s3', 'DIRECT_BONUS_L3'],
    ]);
    assert.equal(referral(tx, 's1'), '300');
    assert.equal(referral(tx, 's2'), '200');
    assert.equal(referral(tx, 's3'), '100');
    assert.equal(res.skipped.length, 0);
  });

  test('LEGACY deposit: an inactive sponsor still gets the 5%', async () => {
    const tx = chain(BEFORE, { s1: 0 });
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(referral(tx, 's1'), '500');
  });

  test('a recipient with no wallet is skipped — no roll-up — and the walk continues', async () => {
    const tx = chain(AFTER, { s1: null });
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.deepEqual(bonusRows(tx).map((r) => r.user_id), ['s2', 's3']);
    assert.equal(referral(tx, 's2'), '200');
    assert.deepEqual(res.skipped.map((s) => [s.hop, s.reason]), [[1, 'NO_WALLET']]);
  });

  test('late deploy: SPLIT deposit already paid 5% by the old code is settled — no 2% / 1% on top', async () => {
    const tx = chain(AFTER);
    tx.state.transactions.push({ user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', amount: new Decimal(500) });
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });

    assert.equal(bonusRows(tx).length, 1, 'only the old 5% row');
    assert.equal(res.paid.length, 0);
    assert.deepEqual(res.skipped.map((s) => s.reason), ['SETTLED_AT_LEGACY_RATE', 'SETTLED_AT_LEGACY_RATE', 'SETTLED_AT_LEGACY_RATE']);
    assert.equal(referral(tx, 's2'), '0');
    assert.equal(referral(tx, 's3'), '0');
  });

  test('legacy-rate threshold sits between 3% and 5% (paise rounding cannot flip it)', () => {
    const { isLegacyRateHop1 } = directBonusService;
    assert.equal(isLegacyRateHop1(new Decimal('300.01'), 10000), false, '3% rounded up');
    assert.equal(isLegacyRateHop1(new Decimal('499.99'), 10000), true, '5% rounded down');
    assert.equal(isLegacyRateHop1(new Decimal('500'), 10000), true);
    assert.equal(isLegacyRateHop1(null, 10000), false);
    assert.equal(isLegacyRateHop1(new Decimal('500'), 0), false);
  });

  test('short chain: sponsor only -> just hop 1, then stop', async () => {
    const tx = makeTx({
      users: {
        buyer: { sponsor_id: 's1', full_name: 'Asha', created_at: AFTER },
        s1: { sponsor_id: null, full_name: 'S1', created_at: BEFORE },
      },
      wallets: { s1: 5000 },
      deposits: depositsFundedAt(AFTER),
    });
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.deepEqual(bonusRows(tx).map((r) => [r.user_id, r.type]), [['s1', 'DIRECT_BONUS']]);
  });

  test('no sponsor -> nothing written', async () => {
    const tx = makeTx({ users: { buyer: { sponsor_id: null, full_name: 'A', created_at: AFTER } } });
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(bonusRows(tx).length, 0);
    assert.equal(res.paid.length, 0);
  });

  test('idempotent per hop: running twice pays every hop once', async () => {
    const tx = chain(AFTER);
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    const second = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });

    assert.equal(bonusRows(tx).length, 3);
    assert.equal(second.paid.length, 0);
    assert.deepEqual(second.skipped.map((s) => s.reason), ['ALREADY_PAID', 'ALREADY_PAID', 'ALREADY_PAID']);
    assert.equal(referral(tx, 's1'), '300');
  });

  test('hop 1 already on the ledger does NOT mean hops 2 and 3 are paid', async () => {
    const tx = chain(AFTER);
    tx.state.transactions.push({ user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', amount: new Decimal(300) });
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });

    assert.deepEqual(bonusRows(tx).map((r) => r.type), ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);
    assert.equal(referral(tx, 's1'), '0', 'hop 1 not paid again');
    assert.equal(referral(tx, 's2'), '200');
  });

  test('ledger is per deposit: a second deposit pays again', async () => {
    const tx = chain(AFTER);
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd2', amount: 20000 });
    assert.equal(referral(tx, 's1'), '900');
    assert.equal(referral(tx, 's2'), '600');
    assert.equal(referral(tx, 's3'), '300');
  });

  test('Decimal end to end — no float drift on paise', async () => {
    const tx = chain(AFTER);
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: '10000.10' });
    assert.deepEqual(bonusRows(tx).map((r) => new Decimal(r.amount).toString()), ['300.003', '200.002', '100.001']);
  });

  test('OWNER CASE: an old ID (registered May 2026) topping up after 2 Oct pays 3/2/1', async () => {
    const tx = chain(AFTER, {}, new Date('2026-05-16T13:47:00Z'));
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 100000 });
    assert.equal(res.scheme, 'SPLIT');
    assert.equal(referral(tx, 's1'), '3000');
    assert.equal(referral(tx, 's2'), '2000');
    assert.equal(referral(tx, 's3'), '1000');
  });

  test('a NEW ID paying on money funded before 2 Oct (backfill) pays the legacy 5%', async () => {
    const tx = chain(BEFORE, {}, AFTER);
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(res.scheme, 'LEGACY');
    assert.equal(referral(tx, 's1'), '500');
    assert.equal(referral(tx, 's2'), '0');
  });

  test('a caller-supplied fundedAt decides without reading the deposit', async () => {
    const tx = chain(BEFORE);
    tx.state.deposits = []; // nothing to read
    const res = await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000, fundedAt: AFTER });
    assert.equal(res.scheme, 'SPLIT');
    assert.equal(referral(tx, 's3'), '100');
  });

  test('a sponsor loop never pays the depositor or anyone twice', async () => {
    const tx = makeTx({
      users: {
        buyer: { sponsor_id: 's1', full_name: 'A', created_at: AFTER },
        s1: { sponsor_id: 'buyer', full_name: 'S1', created_at: BEFORE },
      },
      wallets: { buyer: 5000, s1: 5000 },
      deposits: depositsFundedAt(AFTER),
    });
    await directBonusService.payForDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.deepEqual(bonusRows(tx).map((r) => r.user_id), ['s1']);
    assert.equal(referral(tx, 'buyer'), '0');
  });
});

// payForNewDeposit (the commission doors)

describe('DirectBonusService.payForNewDeposit', () => {
  const original = activationService.isMemberActivated;
  afterEach(() => { activationService.isMemberActivated = original; });

  test('member ID not active -> nothing paid, deferred', async () => {
    activationService.isMemberActivated = async () => false;
    const tx = chain(AFTER);
    const res = await directBonusService.payForNewDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(res.deferred, true);
    assert.equal(bonusRows(tx).length, 0);
  });

  test('member ID active -> pays the split', async () => {
    activationService.isMemberActivated = async () => true;
    const tx = chain(AFTER);
    const res = await directBonusService.payForNewDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(res.deferred, false);
    assert.equal(bonusRows(tx).length, 3);
  });

  test('sponsorless member never pays the activation round-trip', async () => {
    let asked = false;
    activationService.isMemberActivated = async () => { asked = true; return true; };
    const tx = makeTx({ users: { buyer: { sponsor_id: null, full_name: 'A', created_at: AFTER } } });
    await directBonusService.payForNewDeposit(tx, { memberId: 'buyer', depositId: 'd1', amount: 10000 });
    assert.equal(asked, false);
  });
});

// deferred settlement at activation

describe('ActivationService._payDirectBonusOnPriorDeposits — per hop', () => {
  test('SPLIT deposit: hop 1 paid at approval, hops 2–3 settled at activation, nothing doubled', async () => {
    const tx = chain(AFTER);
    // d1 paid hop 1 only (e.g. hop 2/3 recipients were inactive at approval).
    tx.state.transactions.push({ user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', amount: new Decimal(300) });

    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');

    const key = (r) => `${r.type}:${r.reference_id}`;
    assert.deepEqual(bonusRows(tx).map(key).sort(), [
      'DIRECT_BONUS:d1', 'DIRECT_BONUS:d2',
      'DIRECT_BONUS_L2:d1', 'DIRECT_BONUS_L2:d2',
      'DIRECT_BONUS_L3:d1', 'DIRECT_BONUS_L3:d2',
    ]);
    assert.equal(referral(tx, 's1'), '600', 'hop 1 only for d2 (d1 was already paid)');
    assert.equal(referral(tx, 's2'), '600');
    assert.equal(referral(tx, 's3'), '300');

    // Replay (revoke/re-approve, override after hold-lift): pays nothing.
    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');
    assert.equal(bonusRows(tx).length, 6);
    assert.equal(referral(tx, 's1'), '600');
  });

  test('LEGACY deposit: exactly the old rule — 5% per unpaid deposit to the sponsor', async () => {
    const tx = chain(BEFORE);
    tx.state.transactions.push({ user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', amount: new Decimal(500) });

    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');

    assert.deepEqual(bonusRows(tx).map((r) => `${r.type}:${r.reference_id}`), ['DIRECT_BONUS:d1', 'DIRECT_BONUS:d2']);
    assert.equal(referral(tx, 's1'), '1000');
    assert.equal(referral(tx, 's2'), '0');
    assert.match(bonusRows(tx)[1].description, /\(5%\).*paid on activation of their ID/);
  });

  test('an inactive upline is paid at activation too', async () => {
    const tx = chain(AFTER, { s2: 0 });
    tx.state.deposits = tx.state.deposits.slice(0, 1);
    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');
    assert.deepEqual(bonusRows(tx).map((r) => r.type), ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);
    assert.equal(referral(tx, 's2'), '200');
  });

  test('old ID with money on both sides of 2 Oct: 5% on the old deposit, 3/2/1 on the new one', async () => {
    const tx = chain(AFTER);
    tx.state.deposits[0].funds_received_at = BEFORE; // d1 funded before the cutoff
    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');

    assert.deepEqual(bonusRows(tx).map((r) => `${r.type}:${r.reference_id}:${new Decimal(r.amount)}`).sort(), [
      'DIRECT_BONUS:d1:500', 'DIRECT_BONUS:d2:600', 'DIRECT_BONUS_L2:d2:400', 'DIRECT_BONUS_L3:d2:200',
    ]);
  });

  test('late deploy: a SPLIT deposit paid 5% by the old code is not topped up at activation', async () => {
    const tx = chain(AFTER);
    // d1 approved by the pre-split code while the ID was active: 5% to s1.
    tx.state.transactions.push({ user_id: 's1', type: 'DIRECT_BONUS', reference_id: 'd1', amount: new Decimal(500) });

    await activationService._payDirectBonusOnPriorDeposits(tx, 'buyer');

    assert.deepEqual(bonusRows(tx).map((r) => `${r.type}:${r.reference_id}`).sort(), [
      'DIRECT_BONUS:d1', 'DIRECT_BONUS:d2', 'DIRECT_BONUS_L2:d2', 'DIRECT_BONUS_L3:d2',
    ]);
    assert.equal(referral(tx, 's2'), '400', 'only d2 at 2% — nothing on d1');
    assert.equal(referral(tx, 's3'), '200', 'only d2 at 1% — nothing on d1');
  });
});
