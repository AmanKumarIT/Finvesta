/**
 * diagnostics/settle-recalc-raises.js — the pure planning half (owner
 * decisions, 15 Oct 2026: an admin principal raise is an investment).
 *
 *   - a "Recalculate 3X cycle" raise is re-booked as ONE new deposit of the
 *     raise, funded at the recalc instant, and every cycle it rebased up goes
 *     back to its own money (closing quietly at/over 3X, like planCycleRecalc);
 *   - a member is planned only when the rebased-up deposits hold exactly the
 *     raise and nothing else (no cut, re-sync or sweep shift) moved them;
 *   - the untracked-principal sweep identity does not move;
 *   - bonus hops: 3/2/1 after 2 Oct 2026, deferred while the member's ID is
 *     not active, skipped for an upline with no wallet;
 *   - step 2 restores a reversal's clawed-back bonus, never for an excluded
 *     member, and only when the zeroed rows add up to what the reversal took
 *     back;
 *   - --exclude adds to the default TFG22332; --activation-enforcement.
 *
 * No database: only the exported pure functions are exercised.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const {
  parseArgs, inNightlyRoiWindow, parseRecalc, planRevert, revertData,
  sweepIdentity, planMember, planBonusHops, planBonusRestore, TAG_PREFIX,
} = require('../diagnostics/settle-recalc-raises');

const D = (v) => new Decimal(v);
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const RAISE_AT = new Date('2026-10-11T15:36:46.207Z');

function dep(id, amount, cycle, received = 0, extra = {}) {
  return {
    id, amount: D(amount), cycle_amount: D(cycle), max_eligible: D(cycle).mul(3),
    total_received: D(received), policy_version: 'TOPUP_3X_V1', is_capped: false, ...extra,
  };
}

function recalc(id, from, to, cycles, { at = RAISE_AT, tail = '' } = {}) {
  const per = cycles.map(([cid, a, b]) => `cycle ${cid}: principal ${a} -> ${b}, 3X x -> y, received 0.00`).join('; ');
  return { id, created_at: at, description: `Admin recalculated 3X cycle: principal ${from} -> ${to}; ${per}${tail}` };
}

describe('parseRecalc', () => {
  test('reads a raise with its cycles', () => {
    const p = parseRecalc(recalc('r1', '180000.00', '213000.00', [[A, '30000.00', '63000.00']]).description);
    assert.equal(p.diff.toFixed(2), '33000.00');
    assert.equal(p.cycles.length, 1);
    assert.equal(p.cycles[0].id, A);
    assert.ok(p.sweepShift.isZero());
    assert.equal(p.resync, false);
  });

  test('reads a cut, a sweep shift and a re-sync', () => {
    assert.ok(parseRecalc('Admin recalculated 3X cycle: principal 110000.00 -> 70000.00; cycle').diff.lt(0));
    const shifted = parseRecalc(recalc('r', '0.00', '2500000.00', [], { tail: '; untracked-principal adjustment 2000000.00' }).description);
    assert.equal(shifted.sweepShift.toFixed(2), '2000000.00');
    assert.equal(parseRecalc('principal 100.00 -> 100.00 (unchanged; running cycle re-synced to the wallet); ').resync, true);
    assert.equal(parseRecalc('something else'), null);
  });
});

describe('planRevert / revertData', () => {
  test('a cycle back on its own money: 3 x amount, received kept', () => {
    const r = planRevert(dep(A, 30000, 63000, 3810));
    assert.equal(r.newCyc.toFixed(2), '30000.00');
    assert.equal(r.newMax.toFixed(2), '90000.00');
    assert.equal(r.closed, false);
    assert.deepEqual(Object.keys(revertData(r, new Date())).sort(), ['cycle_amount', 'cycle_rebased_at', 'max_eligible']);
  });

  test('closes quietly when it already received 3 x its own money', () => {
    const r = planRevert(dep(A, 10000, 20000, 31000));
    assert.equal(r.closed, true);
    assert.equal(r.newMax.toFixed(2), '31000.00'); // ceiling = what it received
    const at = new Date();
    const data = revertData(r, at);
    assert.equal(data.is_capped, true);
    assert.equal(data.capped_at, at);
    assert.equal(data.renewed_by_deposit_id, A); // renewed by itself: no renewal slot
  });

  test('exactly at 3X closes too (same lte rule as planCycleRecalc)', () => {
    assert.equal(planRevert(dep(A, 10000, 20000, 30000)).closed, true);
  });
});

describe('planMember', () => {
  test('one raise over two cycles: revert both, one deposit of the raise', () => {
    const deposits = [dep(A, 42500, '69214.28', 9562.5), dep(B, 10000, '16285.72', 500), dep('c', 50000, 50000)];
    const plan = planMember({
      recalcs: [recalc('r1', '152500.00', '185500.00', [[A, '42500.00', '69214.28'], [B, '10000.00', '16285.72']])],
      deposits,
    });
    assert.equal(plan.status, 'PLAN', plan.reasons.join('; '));
    assert.equal(plan.reverts.length, 2);
    assert.equal(plan.newDeposits.length, 1);
    assert.equal(plan.newDeposits[0].amount.toFixed(2), '33000.00');
    assert.equal(plan.newDeposits[0].fundedAt.getTime(), RAISE_AT.getTime());
    assert.equal(plan.newDeposits[0].tag, `${TAG_PREFIX}r1`);

    // The sweep identity does not move: the raise leaves the rebased cycles
    // and arrives as the new deposit.
    const wallet = { principal: D(185500), withdrawn: D(5000), adjustment: D(-1000) };
    const before = sweepIdentity({ ...wallet, deposits });
    const reverted = deposits.map((d) => {
      const r = plan.reverts.find((x) => x.id === d.id);
      return r ? { ...d, cycle_amount: r.newCyc } : d;
    });
    const after = sweepIdentity({
      ...wallet,
      deposits: [...reverted, { amount: D(33000), cycle_amount: D(33000), max_eligible: D(99000), policy_version: 'TOPUP_3X_V1' }],
    });
    assert.equal(after.toFixed(2), before.toFixed(2));
  });

  test('rebased-up deposits not adding up to the raise: mismatch', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '100.00', '40100.00', [[A, '30000.00', '70000.00']])],
      deposits: [dep(A, 30000, 60000)],
    });
    assert.equal(plan.status, 'MISMATCH');
    assert.match(plan.reasons.join(' '), /raises total 40000\.00/);
  });

  test('a rebased-up cycle that is already capped or renewed: mismatch (never overwrite its renewal link)', () => {
    const recalcs = [recalc('r1', '100000.00', '130000.00', [[A, '30000.00', '60000.00']])];
    const capped = planMember({ recalcs, deposits: [dep(A, 30000, 60000, 180000, { is_capped: true })] });
    assert.equal(capped.status, 'MISMATCH');
    assert.match(capped.reasons.join(' '), /already capped/);
    const renewed = planMember({ recalcs, deposits: [dep(A, 30000, 60000, 0, { renewed_by_deposit_id: B })] });
    assert.equal(renewed.status, 'MISMATCH');
    assert.match(renewed.reasons.join(' '), /already renewed/);
  });

  test('a member who also had a recalc cut: mismatch', () => {
    const plan = planMember({
      recalcs: [
        recalc('r1', '100000.00', '130000.00', [[A, '30000.00', '60000.00']]),
        recalc('r2', '130000.00', '120000.00', [[A, '60000.00', '50000.00']], { at: new Date('2026-10-12T10:00:00Z') }),
      ],
      deposits: [dep(A, 30000, 60000)],
    });
    assert.equal(plan.status, 'MISMATCH');
    assert.match(plan.reasons.join(' '), /recalc cut/);
  });

  test('a raise that shifted the untracked-principal adjustment: mismatch', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '0.00', '30000.00', [[A, '20000.00', '30000.00']], { tail: '; untracked-principal adjustment 20000.00' })],
      deposits: [dep(A, 20000, 30000)],
    });
    assert.equal(plan.status, 'MISMATCH');
    assert.match(plan.reasons.join(' '), /untracked-principal adjustment/);
  });

  test('a raise below the ₹10,000 top-up minimum: mismatch', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '30000.00', '35000.00', [[A, '30000.00', '35000.00']])],
      deposits: [dep(A, 30000, 35000)],
    });
    assert.equal(plan.status, 'MISMATCH');
    assert.match(plan.reasons.join(' '), /minimum/);
  });

  test('a rebased-up deposit no raise names: mismatch', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '30000.00', '60000.00', [[A, '30000.00', '60000.00']])],
      deposits: [dep(B, 30000, 60000)],
    });
    assert.equal(plan.status, 'MISMATCH');
    assert.match(plan.reasons.join(' '), /not named/);
  });

  test('bonus rows already on the recalc row (16 Oct 2026 back-pay): settled, never re-booked', () => {
    const recalcs = [recalc('r1', '30000.00', '60000.00', [[A, '30000.00', '60000.00']])];
    const plan = planMember({ recalcs, deposits: [dep(A, 30000, 60000)], bonusPaid: new Set(['r1']) });
    assert.equal(plan.status, 'SETTLED');
    assert.match(plan.reasons.join(' '), /16 Oct 2026 back-pay/);
    assert.equal(plan.newDeposits.length, 1); // reported, not planned
    // Two raises, one back-paid: the member needs a person, not a plan.
    const mixed = planMember({
      recalcs: [...recalcs, recalc('r2', '60000.00', '90000.00', [[A, '60000.00', '90000.00']], { at: new Date('2026-10-12T10:00:00Z') })],
      deposits: [dep(A, 30000, 90000)],
      bonusPaid: new Set(['r1']),
    });
    assert.equal(mixed.status, 'MISMATCH');
    assert.match(mixed.reasons.join(' '), /1 of 2 raises already carry DIRECT_BONUS/);
  });

  test('tag row present: already settled (idempotent re-run)', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '30000.00', '60000.00', [[A, '30000.00', '60000.00']])],
      deposits: [dep(A, 30000, 30000)], // already reverted
      tagged: new Set(['r1']),
    });
    assert.equal(plan.status, 'SETTLED');
  });

  test('excluded wins over everything, and still reports its numbers', () => {
    const plan = planMember({
      recalcs: [recalc('r1', '0.00', '2500000.00', [[A, '500000.00', '625000.00']], { tail: '; untracked-principal adjustment 2000000.00' })],
      deposits: [dep(A, 500000, 625000)],
      excluded: true,
    });
    assert.equal(plan.status, 'EXCLUDED');
    assert.equal(plan.delta.toFixed(2), '125000.00');
    assert.equal(plan.raise.toFixed(2), '2500000.00');
  });
});

describe('planBonusHops', () => {
  const chain = [
    { id: 's1', code: 'TFG1', name: 'one', hasWallet: true },
    { id: 's2', code: 'TFG2', name: 'two', hasWallet: false },
    { id: 's3', code: 'TFG3', name: 'three', hasWallet: true },
  ];

  test('3/2/1 after the split cutoff; a hop with no wallet is skipped, the walk goes on', () => {
    const hops = planBonusHops({ amount: D(100000), fundedAt: RAISE_AT, chain, memberActive: true });
    assert.deepEqual(hops.map((h) => [h.type, h.amount.toFixed(2), h.status]), [
      ['DIRECT_BONUS', '3000.00', 'PAY_NOW'],
      ['DIRECT_BONUS_L2', '2000.00', 'SKIPPED'],
      ['DIRECT_BONUS_L3', '1000.00', 'PAY_NOW'],
    ]);
  });

  test('member ID not active: every hop deferred until activation', () => {
    const hops = planBonusHops({ amount: D(30000), fundedAt: RAISE_AT, chain: [chain[0]], memberActive: false });
    assert.equal(hops[0].status, 'DEFERRED');
    assert.equal(hops[0].amount.toFixed(2), '900.00');
    assert.equal(hops[1].status, 'SKIPPED'); // chain ends
    assert.equal(hops[1].amount.toFixed(2), '0.00');
  });

  test('money funded before 2 Oct 2026 IST: one hop at 5%', () => {
    const hops = planBonusHops({ amount: D(10000), fundedAt: new Date('2026-09-20T00:00:00Z'), chain, memberActive: true });
    assert.equal(hops.length, 1);
    assert.equal(hops[0].amount.toFixed(2), '500.00');
  });
});

describe('planBonusRestore', () => {
  const row = (over) => ({
    id: 'b1', type: 'DIRECT_BONUS', amount: D(25000), corrected_amount: D(0),
    description: 'Direct referral bonus (5%) on ₹500000.00 — adjusted',
    reference_id: 'dep1',
    reversal_description: 'Admin top-up of ₹500000.00 reversed (entered in error): dup — referral bonus of ₹25000.00 taken back',
    recipient_code: 'TFG70645', depositor_code: 'TFG1', ...over,
  });

  test('restores the full amount and appends " — restored"', () => {
    const { restore, held } = planBonusRestore([row()]);
    assert.equal(held.length, 0);
    assert.equal(restore[0].increment.toFixed(2), '25000.00');
    assert.equal(restore[0].newDescription, 'Direct referral bonus (5%) on ₹500000.00 — adjusted — restored');
  });

  test('already restored (corrected_amount null) or never zeroed: nothing to do', () => {
    const { restore, held } = planBonusRestore([row({ corrected_amount: null }), row({ corrected_amount: D(15000) })]);
    assert.equal(restore.length + held.length, 0);
  });

  test('an excluded depositor or recipient is held for the owner', () => {
    const ex = new Set(['TFG22332']);
    const { restore, held } = planBonusRestore([row({ depositor_code: 'TFG22332' }), row({ id: 'b2', reference_id: 'dep2', recipient_code: 'TFG22332' })], ex);
    assert.equal(restore.length, 0);
    assert.equal(held.length, 2);
  });

  test('a partial correction before the reversal: the reversal took back less than `amount` — mismatch, not restored', () => {
    const { restore, mismatch } = planBonusRestore([row({
      reversal_description: 'Admin top-up of ₹500000.00 reversed (entered in error): dup — referral bonus of ₹15000.00 taken back',
    })]);
    assert.equal(restore.length, 0);
    assert.match(mismatch[0].why, /took back ₹15000\.00/);
  });

  test('all hops of one deposit add up to the reversal total; a row zeroed some other way is not restored', () => {
    const rev = 'Admin top-up of ₹10000.00 reversed (entered in error): x — referral bonus of ₹600.00 taken back';
    const hops = [
      row({ id: 'h1', amount: D(300), reversal_description: rev }),
      row({ id: 'h2', type: 'DIRECT_BONUS_L2', amount: D(200), reversal_description: rev }),
      row({ id: 'h3', type: 'DIRECT_BONUS_L3', amount: D(100), reversal_description: rev }),
    ];
    assert.equal(planBonusRestore(hops).restore.length, 3);
    // A re-run after h1 was restored still adds up.
    const rerun = planBonusRestore([{ ...hops[0], corrected_amount: null, description: `${hops[0].description} — restored` }, hops[1], hops[2]]);
    assert.deepEqual(rerun.restore.map((r) => r.id), ['h2', 'h3']);

    const other = planBonusRestore([row({ description: 'Direct referral bonus (5%) on ₹500000.00' })]);
    assert.equal(other.restore.length, 0);
    assert.match(other.mismatch[0].why, /not by a top-up reversal/);
    const noTotal = planBonusRestore([row({ reversal_description: 'Admin top-up of ₹500000.00 reversed (entered in error): dup' })]);
    assert.equal(noTotal.restore.length, 0);
    assert.match(noTotal.mismatch[0].why, /records no referral bonus/);
  });
});

describe('guards', () => {
  test('nightly ROI window is 00:00-00:30 IST', () => {
    assert.equal(inNightlyRoiWindow(new Date('2026-10-14T18:30:00Z')), true); // 00:00 IST
    assert.equal(inNightlyRoiWindow(new Date('2026-10-14T18:59:59Z')), true); // 00:29 IST
    assert.equal(inNightlyRoiWindow(new Date('2026-10-14T19:00:00Z')), false); // 00:30 IST
    assert.equal(inNightlyRoiWindow(new Date('2026-10-14T18:29:00Z')), false); // 23:59 IST
  });

  test('dry run by default, TFG22332 excluded by default', () => {
    const a = parseArgs([]);
    assert.equal(a.apply, false);
    assert.deepEqual([...a.exclude], ['TFG22332']);
    assert.equal(parseArgs(['--apply']).apply, true);
    assert.throws(() => parseArgs(['--aply']), /unknown argument/);
  });

  test('--exclude adds to the default; only --no-default-exclude drops TFG22332', () => {
    assert.deepEqual([...parseArgs(['--exclude=tfg1, TFG2']).exclude].sort(), ['TFG1', 'TFG2', 'TFG22332']);
    assert.deepEqual([...parseArgs(['--exclude=']).exclude], ['TFG22332']);
    assert.deepEqual([...parseArgs(['--no-default-exclude', '--exclude=TFG1']).exclude], ['TFG1']);
    assert.equal(parseArgs(['--no-default-exclude']).exclude.size, 0);
  });

  test('--activation-enforcement takes on or off only', () => {
    assert.equal(parseArgs([]).activationEnforcement, null);
    assert.equal(parseArgs(['--activation-enforcement=ON']).activationEnforcement, 'on');
    assert.equal(parseArgs(['--activation-enforcement=off']).activationEnforcement, 'off');
    assert.throws(() => parseArgs(['--activation-enforcement=yes']), /on or off/);
  });
});
