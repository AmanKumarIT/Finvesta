/**
 * CapService.legacyWithdrawablePrincipal / assertPrincipalNotWithdrawable —
 * the only door principal can leave by.
 *
 * ── the finding these tests pin ──
 * A deposit funded after the cutoff by a member holding `legacy_roi_override`
 * is stamped LEGACY with no ceiling — byte-for-byte the shape of a genuine
 * pre-cutoff row. Both guards used to select on `max_eligible IS NOT NULL`
 * alone, so that row counted as freely withdrawable pre-cutoff capital. It is
 * not: it is post-cutoff money, and since the cutoff capital comes back through
 * the daily payout stream rather than as a separate withdrawal.
 *
 * The grant buys the uncapped legacy ROI ENGINE. It does not buy the withdrawal
 * door, and it must not — a flag that opens a money-out door is the shape of
 * every leak this engine exists to close.
 *
 * No database: both functions take their client as an argument, and the fake in
 * helpers/fakeDb evaluates the real `where` against real rows, so what is under
 * test is the selection rule itself and not a canned sum.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const capService = require('../src/services/CapService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');
const {
  makeDb, legacyDeposit, overrideDeposit, topupDeposit, exhaustedTopup,
} = require('./helpers/fakeDb');

const A_DAY = 86_400_000;
const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 30 * A_DAY);
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 30 * A_DAY);

const money = (d) => new Decimal(d).toFixed(2);

describe('the pre-cutoff cohort is untouched', () => {
  test('a purely legacy member keeps their whole wallet withdrawable', async () => {
    const db = makeDb({ principal: 50000, deposits: [legacyDeposit(50000, PRE)] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '50000.00');
    assert.equal(money(state.locked), '0.00');
    assert.equal(state.hasLocked, false);
  });

  test('...and passes assertPrincipalNotWithdrawable untouched, at any amount', async () => {
    const db = makeDb({ principal: 50000, deposits: [legacyDeposit(50000, PRE)] });
    const available = await capService.assertPrincipalNotWithdrawable(db, 'u1', 50000);

    assert.equal(money(available), '50000.00');
  });

  test('a mixed member withdraws their pre-cutoff money in full, and no more', async () => {
    const db = makeDb({
      principal: 60000,
      deposits: [legacyDeposit(50000, PRE), topupDeposit(10000, POST)],
    });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '50000.00');
    assert.equal(money(state.topupLocked), '10000.00');

    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(db, 'u1', 55000),
      (err) => err.code === 'PRINCIPAL_PARTIALLY_IN_CAP_STREAM'
    );
    assert.equal(money(await capService.assertPrincipalNotWithdrawable(db, 'u1', 50000)), '50000.00');
  });

  test('a purely 3X member has nothing separately withdrawable', async () => {
    const db = makeDb({ principal: 10000, deposits: [topupDeposit(10000, POST)] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00');
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(db, 'u1', 1000),
      (err) => err.code === 'PRINCIPAL_IN_CAP_STREAM'
    );
  });
});

describe('FINDING — an override deposit is post-cutoff money, not legacy capital', () => {
  test('its principal is NOT withdrawable', async () => {
    // The exact shape from the review: three exhausted 1,000 tranches, then one
    // 1,000 deposit made under the override. Before the fix `available` was
    // 1,000 and the member could take that money straight back out.
    const db = makeDb({
      principal: 4000,
      deposits: [
        exhaustedTopup(1000, POST),
        exhaustedTopup(1000, POST),
        exhaustedTopup(1000, POST),
        overrideDeposit(1000, POST),
      ],
    });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00');
    assert.equal(money(state.postCutoffLegacyLocked), '1000.00');
    assert.equal(money(state.topupLocked), '3000.00');
    assert.equal(money(state.locked), '4000.00');
  });

  test('a member whose ONLY post-cutoff money is an override deposit is still refused', async () => {
    // The case the old `hasTopups` guard let straight through: no 3X tranche
    // exists, so `hasTopups` is false and the function returned early with the
    // entire wallet marked withdrawable, never reaching the ceiling check.
    const db = makeDb({ principal: 100000, deposits: [overrideDeposit(100000, POST)] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(state.hasTopups, false, 'this member genuinely holds no 3X tranche');
    assert.equal(state.hasLocked, true, 'but they do hold locked post-cutoff principal');
    assert.equal(money(state.available), '0.00');

    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(db, 'u1', 1000),
      (err) => {
        assert.equal(err.code, 'PRINCIPAL_IN_CAP_STREAM');
        assert.equal(err.status, 400);
        return true;
      }
    );
  });

  test('the pre-cutoff half of the same account is still fully withdrawable', async () => {
    // The override must not cost a member a right they already had. Only the
    // new money is held.
    const db = makeDb({
      principal: 70000,
      deposits: [legacyDeposit(50000, PRE), overrideDeposit(20000, POST)],
    });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '50000.00');
    assert.equal(money(await capService.assertPrincipalNotWithdrawable(db, 'u1', 50000)), '50000.00');
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(db, 'u1', 50000.01),
      (err) => err.code === 'PRINCIPAL_PARTIALLY_IN_CAP_STREAM'
    );
  });

  test('the refusal names the stream that is actually returning their capital', async () => {
    // Quoting "3X over 300 days" at a member whose capital sits in an uncapped
    // legacy stream would simply be false, and this is the message they read.
    const overrideOnly = makeDb({ principal: 10000, deposits: [overrideDeposit(10000, POST)] });
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(overrideOnly, 'u1', 1000),
      (err) => {
        assert.match(err.message, /uncapped legacy rate/i);
        assert.equal(/3X/.test(err.message), false, 'this member holds no 3X tranche');
        return true;
      }
    );

    const topupOnly = makeDb({ principal: 10000, deposits: [topupDeposit(10000, POST)] });
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(topupOnly, 'u1', 1000),
      (err) => {
        assert.match(err.message, /3X/);
        return true;
      }
    );

    const both = makeDb({
      principal: 20000,
      deposits: [topupDeposit(10000, POST), overrideDeposit(10000, POST)],
    });
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(both, 'u1', 1000),
      (err) => {
        assert.match(err.message, /3X/);
        assert.match(err.message, /legacy-rate/i);
        return true;
      }
    );
  });
});

describe('the cutoff instant itself', () => {
  test('funded exactly at the cutoff is post-cutoff, and held', async () => {
    const db = makeDb({ principal: 1000, deposits: [overrideDeposit(1000, new Date(CAP_CUTOFF_UTC))] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00');
  });

  test('funded one millisecond earlier is legacy, and withdrawable', async () => {
    const justBefore = new Date(CAP_CUTOFF_UTC.getTime() - 1);
    const db = makeDb({ principal: 1000, deposits: [legacyDeposit(1000, justBefore)] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '1000.00');
  });
});

describe('funds_received_at is the funding instant, created_at the fallback', () => {
  // The column is nullable and its migration backfilled it FROM created_at.
  // Rows that predate the column, and the diagnostics harness, still carry
  // null, so the guard must answer the way the backfill would have made it
  // answer rather than treating null as a free pass.
  test('a null funding instant falls back to created_at — pre-cutoff stays withdrawable', async () => {
    const row = legacyDeposit(5000, PRE);
    row.funds_received_at = null; // created_at remains pre-cutoff

    const db = makeDb({ principal: 5000, deposits: [row] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '5000.00');
  });

  test('a null funding instant on a row CREATED after the cutoff is held', async () => {
    const row = overrideDeposit(5000, POST);
    row.funds_received_at = null; // created_at remains post-cutoff

    const db = makeDb({ principal: 5000, deposits: [row] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00', 'created_at must not be ignored');
  });

  test('the funding instant wins over created_at when they disagree', async () => {
    // AdminService backdates funds_received_at for retroactive backfills, so a
    // row created today can be genuine pre-cutoff money. That is the whole
    // reason the column exists.
    const row = legacyDeposit(5000, PRE);
    row.created_at = new Date(); // row written today, money received long ago

    const db = makeDb({ principal: 5000, deposits: [row] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '5000.00');
  });
});

describe('3X capital stays held no matter what its timestamps say', () => {
  test('a tranche with no funding instant and a pre-cutoff created_at is still locked', async () => {
    // Production cannot write this row — a 3X stamp implies post-cutoff funding
    // — but the guard must not DEPEND on that, or a single bad timestamp would
    // release capital that is already being paid back inside its 3X stream.
    const row = topupDeposit(10000, POST);
    row.funds_received_at = null;
    row.created_at = PRE;

    const db = makeDb({ principal: 10000, deposits: [row] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00');
    assert.equal(money(state.topupLocked), '10000.00');
  });

  test('a 3X tranche is counted once, not twice', async () => {
    // It matches "has a ceiling" AND "funded post-cutoff". The two sums are
    // kept disjoint so adding them cannot double-count and wrongly hold a
    // member's legacy money hostage to arithmetic.
    const db = makeDb({
      principal: 60000,
      deposits: [legacyDeposit(50000, PRE), topupDeposit(10000, POST)],
    });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.locked), '10000.00');
    assert.equal(money(state.postCutoffLegacyLocked), '0.00');
    assert.equal(money(state.available), '50000.00');
  });
});

describe('arithmetic edges', () => {
  test('available never goes negative', async () => {
    // An exhausted tranche's capital never physically leaves principal_balance,
    // but an admin correction could still leave the wallet below the notional.
    const db = makeDb({ principal: 500, deposits: [topupDeposit(10000, POST)] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '0.00');
  });

  test('a member with no deposits at all is unaffected', async () => {
    const db = makeDb({ principal: 2500, deposits: [] });
    const state = await capService.legacyWithdrawablePrincipal(db, 'u1');

    assert.equal(money(state.available), '2500.00');
    assert.equal(state.hasLocked, false);
    assert.equal(money(await capService.assertPrincipalNotWithdrawable(db, 'u1', 2500)), '2500.00');
  });

  test('the courtesy check with no amount asks only "is anything withdrawable?"', async () => {
    // routes/withdrawal.js calls it without an amount before spending an OTP.
    const mixed = makeDb({
      principal: 60000,
      deposits: [legacyDeposit(50000, PRE), topupDeposit(10000, POST)],
    });
    assert.equal(money(await capService.assertPrincipalNotWithdrawable(mixed, 'u1')), '50000.00');

    const overrideOnly = makeDb({ principal: 10000, deposits: [overrideDeposit(10000, POST)] });
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(overrideOnly, 'u1'),
      (err) => err.code === 'PRINCIPAL_IN_CAP_STREAM'
    );
  });
});
