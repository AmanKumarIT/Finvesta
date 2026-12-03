/**
 * CapService.linkRenewal / assertWithdrawalsUnfrozen — the renewal gate.
 *
 * An exhausted 3X tranche freezes the member's withdrawals until they top up
 * again. Two doors let a member out of that freeze, and before this fix an
 * override deposit walked through both:
 *
 *   linkRenewal               clears one exhausted slot, permanently
 *   assertWithdrawalsUnfrozen exempts PRINCIPAL when pre-cutoff money exists
 *
 * Composed, they were a free lift. A member with three exhausted tranches gets
 * the override, deposits 1,000 — which clears a slot, because linkRenewal only
 * asked the amount — and withdraws the same 1,000 straight back, because that
 * principal counted as withdrawable. Net cost nil, and a renewal obligation
 * discharged for good. Three round-trips and the freeze was gone.
 *
 * Each door is now shut independently, so the loop stays closed even if one is
 * ever relaxed: a renewal must carry its own 3X budget, and the exemption is
 * exactly as narrow as `legacyWithdrawablePrincipal.available`.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const capService = require('../src/services/CapService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');
const {
  makeDb, legacyDeposit, overrideDeposit, topupDeposit, exhaustedTopup,
} = require('./helpers/fakeDb');

const A_DAY = 86_400_000;
const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 30 * A_DAY);
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 30 * A_DAY);

// The retroactive-backfill instant AdminService stamps on reconstructed rows.
const LEGACY_BACKFILL_AT = new Date('2000-01-01T00:00:00.000Z');

describe('linkRenewal — only a deposit with its own 3X budget can clear a slot', () => {
  test('a 3X top-up claims the slot', async () => {
    const slot = exhaustedTopup(1000, POST);
    const renewing = topupDeposit(1000, POST);
    const db = makeDb({ principal: 2000, deposits: [slot, renewing] });

    await capService.linkRenewal(db, 'u1', renewing.id, 1000);

    assert.equal(db.rawCalls.length, 1, 'the slot claim must be issued');
    assert.ok(
      db.rawCalls[0].values.includes(renewing.id),
      'the claim must name the renewing deposit'
    );
  });

  test('FINDING — an override deposit claims nothing', async () => {
    // Post-cutoff, uncapped, and large enough to match the slot on amount. It
    // replaces no budget, so it discharges no renewal.
    const slot = exhaustedTopup(1000, POST);
    const renewing = overrideDeposit(5000, POST);
    const db = makeDb({ principal: 6000, deposits: [slot, renewing] });

    const claimed = await capService.linkRenewal(db, 'u1', renewing.id, 5000);

    assert.equal(claimed, null);
    assert.equal(db.rawCalls.length, 0, 'no UPDATE may be issued at all');
  });

  test('a retroactive backfill row claims nothing either', async () => {
    // AdminService reconstructs untracked historical principal as a LEGACY row
    // stamped in the year 2000 and calls linkRenewal on it. Pre-cutoff money
    // cannot renew a post-cutoff tranche.
    const slot = exhaustedTopup(1000, POST);
    const backfill = legacyDeposit(50000, LEGACY_BACKFILL_AT);
    const db = makeDb({ principal: 51000, deposits: [slot, backfill] });

    assert.equal(await capService.linkRenewal(db, 'u1', backfill.id, 50000), null);
    assert.equal(db.rawCalls.length, 0);
  });

  test('a pre-cutoff legacy deposit claims nothing', async () => {
    const slot = exhaustedTopup(1000, POST);
    const legacy = legacyDeposit(9000, PRE);
    const db = makeDb({ principal: 10000, deposits: [slot, legacy] });

    assert.equal(await capService.linkRenewal(db, 'u1', legacy.id, 9000), null);
    assert.equal(db.rawCalls.length, 0);
  });

  test('a row written before policy_version existed is judged by its ceiling', async () => {
    // isTopupDeposit falls back to `max_eligible IS NOT NULL` for those rows,
    // and this must use the same classifier rather than a second opinion.
    const slot = exhaustedTopup(1000, POST);
    const renewing = topupDeposit(1000, POST);
    renewing.policy_version = null; // ceiling still present
    const db = makeDb({ principal: 2000, deposits: [slot, renewing] });

    await capService.linkRenewal(db, 'u1', renewing.id, 1000);
    assert.equal(db.rawCalls.length, 1);
  });

  test('a missing deposit row claims nothing rather than throwing', async () => {
    const db = makeDb({ principal: 1000, deposits: [exhaustedTopup(1000, POST)] });

    assert.equal(await capService.linkRenewal(db, 'u1', 'no-such-deposit', 1000), null);
    assert.equal(db.rawCalls.length, 0);
  });

  test('a non-positive amount short-circuits before any read', async () => {
    const renewing = topupDeposit(1000, POST);
    const db = makeDb({ principal: 1000, deposits: [renewing] });

    assert.equal(await capService.linkRenewal(db, 'u1', renewing.id, 0), null);
    assert.equal(db.rawCalls.length, 0);
  });
});

describe('assertWithdrawalsUnfrozen — the PRINCIPAL exemption is pre-cutoff only', () => {
  const threeSlots = () => [
    exhaustedTopup(1000, POST),
    exhaustedTopup(1000, POST),
    exhaustedTopup(1000, POST),
  ];

  test('FINDING — an override deposit does not lift the freeze', async () => {
    const db = makeDb({
      principal: 4000,
      deposits: [...threeSlots(), overrideDeposit(1000, POST)],
    });

    await assert.rejects(
      () => capService.assertWithdrawalsUnfrozen(db, 'u1', 'PRINCIPAL'),
      (err) => {
        assert.equal(err.code, 'RENEWAL_REQUIRED');
        assert.equal(err.status, 403);
        assert.equal(err.renewal.slots.length, 3, 'all three slots are still outstanding');
        return true;
      }
    );
  });

  test('...however large the override deposit is', async () => {
    const db = makeDb({
      principal: 503000,
      deposits: [...threeSlots(), overrideDeposit(500000, POST)],
    });

    await assert.rejects(
      () => capService.assertWithdrawalsUnfrozen(db, 'u1', 'PRINCIPAL'),
      (err) => err.code === 'RENEWAL_REQUIRED'
    );
  });

  test('genuine pre-cutoff principal still lifts it, exactly as before', async () => {
    // The exemption exists so a new-engine rule cannot reach into pre-cutoff
    // money. That must keep working — this is the case it was written for.
    const db = makeDb({
      principal: 53000,
      deposits: [...threeSlots(), legacyDeposit(50000, PRE)],
    });

    const state = await capService.assertWithdrawalsUnfrozen(db, 'u1', 'PRINCIPAL');
    assert.equal(state.frozen, true, 'the member is frozen — PRINCIPAL is merely exempt');
  });

  test('ROI and REFERRAL stay frozen for that same pre-cutoff member', async () => {
    const db = makeDb({
      principal: 53000,
      deposits: [...threeSlots(), legacyDeposit(50000, PRE)],
    });

    for (const wallet of ['ROI', 'REFERRAL', undefined]) {
      await assert.rejects(
        () => capService.assertWithdrawalsUnfrozen(db, 'u1', wallet),
        (err) => err.code === 'RENEWAL_REQUIRED',
        `wallet_type=${wallet} should still be frozen`
      );
    }
  });

  test('an unfrozen member passes regardless of what they hold', async () => {
    const db = makeDb({
      principal: 11000,
      deposits: [topupDeposit(10000, POST), overrideDeposit(1000, POST)],
    });

    const state = await capService.assertWithdrawalsUnfrozen(db, 'u1', 'PRINCIPAL');
    assert.equal(state.frozen, false);
  });

  test('a renewed slot stops freezing', async () => {
    const slot = exhaustedTopup(1000, POST);
    const renewing = topupDeposit(1000, POST);
    slot.renewed_by_deposit_id = renewing.id;
    const db = makeDb({ principal: 2000, deposits: [slot, renewing] });

    const state = await capService.assertWithdrawalsUnfrozen(db, 'u1', 'ROI');
    assert.equal(state.frozen, false);
  });
});

describe('the composed exploit, end to end', () => {
  test('an override round-trip discharges nothing and reopens nothing', async () => {
    // Three exhausted 1,000 tranches. The member is frozen and holds no
    // pre-cutoff money. They are granted the override and deposit 1,000.
    const slots = [
      exhaustedTopup(1000, POST),
      exhaustedTopup(1000, POST),
      exhaustedTopup(1000, POST),
    ];
    const renewing = overrideDeposit(1000, POST);
    const db = makeDb({ principal: 4000, deposits: [...slots, renewing] });

    // 1. the deposit does not clear a slot
    assert.equal(await capService.linkRenewal(db, 'u1', renewing.id, 1000), null);
    assert.equal(db.rawCalls.length, 0);

    // 2. all three slots are still outstanding
    const renewal = await capService.getRenewalState('u1', db);
    assert.equal(renewal.frozen, true);
    assert.equal(renewal.slots.length, 3);
    assert.equal(renewal.required_amount, '3000.00');

    // 3. the money they just deposited cannot be taken back out
    await assert.rejects(
      () => capService.assertPrincipalNotWithdrawable(db, 'u1', 1000),
      (err) => err.code === 'PRINCIPAL_IN_CAP_STREAM'
    );

    // 4. and PRINCIPAL is still frozen on top of that
    await assert.rejects(
      () => capService.assertWithdrawalsUnfrozen(db, 'u1', 'PRINCIPAL'),
      (err) => err.code === 'RENEWAL_REQUIRED'
    );
  });

  test('a genuine 3X renewal still works — the gate is not simply sealed shut', async () => {
    // The mirror image, and the reason none of the above may be implemented as
    // a blanket refusal: real renewals must still clear real slots.
    const slot = exhaustedTopup(1000, POST);
    const renewing = topupDeposit(1000, POST);
    const db = makeDb({ principal: 2000, deposits: [slot, renewing] });

    await capService.linkRenewal(db, 'u1', renewing.id, 1000);
    assert.equal(db.rawCalls.length, 1, 'a real renewal must still claim its slot');

    // Simulating what that UPDATE writes: the slot is now renewed. Written to
    // the store's own row — makeDb copies what it is given, so mutating the
    // factory output here would assert against a row nothing ever reads.
    db.rows.find((r) => r.id === slot.id).renewed_by_deposit_id = renewing.id;
    const state = await capService.assertWithdrawalsUnfrozen(db, 'u1', 'ROI');
    assert.equal(state.frozen, false);
  });
});
