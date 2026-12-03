/**
 * verify-cap-math.js — pure-logic checks for the 3X cap allocation engine.
 *
 * Unlike the rest of diagnostics/, this script touches NO data: it exercises
 * CapService.planCredit / CapService.scaleBase in isolation, so it is safe to
 * run anywhere, needs no seeding, and finishes instantly. DATABASE_URL only has
 * to be *set* because requiring the service constructs a PrismaClient — no
 * connection is ever opened.
 *
 *   DATABASE_URL="postgresql://u:p@localhost:5432/none" node diagnostics/verify-cap-math.js
 *
 * The two invariants worth protecting here, because breaking either one loses
 * or conjures money silently:
 *   (1) sum(allocations) === plan.amount, exactly. The ROI engines credit
 *       plan.amount to the wallet and charge the allocations against the
 *       investments inside one transaction; if the two differ, the wallet and
 *       the per-investment ledger drift apart a little every single day.
 *   (2) no allocation ever exceeds the remaining headroom of the investment it
 *       is charged against, and the running total never exceeds the ROI that
 *       was actually requested.
 */

const { Decimal } = require('@prisma/client/runtime/library');
const cap = require('../src/services/CapService');

let pass = 0;
let fail = 0;

function eq(actual, expected, label) {
  const a = String(actual);
  const e = String(expected);
  if (a === e) {
    pass += 1;
    console.log(`  ✓ ${label}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${label}\n      got:      ${a}\n      expected: ${e}`);
  }
}

// Build a cap context the way CapService.loadContext would, without a database.
// `list` entries are { id, amt, room } — the OPEN 3X tranches; `total` is the
// notional of EVERY 3X tranche the member holds, exhausted ones included, for
// the scaleBase cases where some of the principal belongs to a capped
// investment. Every context here is 3X-only (no legacy half), which is what
// planCredit / scaleBase are being exercised on; the legacy half has its own
// coverage in verify-roi-engine-mixed.js.
function ctxOf(list, total) {
  const uncapped = list.reduce((s, d) => s.add(new Decimal(d.amt)), new Decimal(0));
  const notional = new Decimal(total !== undefined ? total : uncapped);
  return {
    hasLegacy: false,
    hasTopups: true,
    legacyNotional: new Decimal(0),
    topupTotalNotional: notional,
    deposits: list.map((d) => ({
      id: d.id,
      amount: new Decimal(d.amt),
      headroom: new Decimal(d.room),
      total_received: new Decimal(0),
      max_eligible: new Decimal(0),
    })),
    headroom: list.reduce((s, d) => s.add(new Decimal(d.room)), new Decimal(0)),
    uncappedSum: uncapped,
    totalSum: notional,
  };
}

// The invariants that must hold for EVERY plan, whatever the inputs.
function assertInvariants(ctx, plan, requested, label) {
  const sum = plan.allocations.reduce((s, a) => s.add(a.amount), new Decimal(0));
  eq(sum.toString(), plan.amount.toString(), `${label}: allocations sum to plan.amount exactly`);
  eq(plan.amount.lte(new Decimal(requested)), true, `${label}: never credits more than requested`);
  eq(plan.amount.lte(ctx.headroom), true, `${label}: never credits more than the headroom`);
  const byId = new Map(ctx.deposits.map((d) => [d.id, d.headroom]));
  const over = plan.allocations.filter((a) => a.amount.gt(byId.get(a.deposit_id)));
  eq(over.length, 0, `${label}: no investment charged past its own ceiling`);
}

console.log('\n── 1. One investment, an ordinary day (1% of 100,000) ──');
let ctx = ctxOf([{ id: 'd1', amt: 100000, room: 200000 }]);
let plan = cap.planCredit(ctx, new Decimal(1000));
eq(plan.amount, '1000', 'credits the full 1,000');
eq(plan.allocations.length, 1, 'one allocation');
eq(plan.exhausted, false, 'not exhausted');
assertInvariants(ctx, plan, 1000, 'ordinary day');

console.log('\n── 2. The final day is clamped to the exact remainder ──');
ctx = ctxOf([{ id: 'd1', amt: 100000, room: 400 }]);
plan = cap.planCredit(ctx, new Decimal(1000));
eq(plan.amount, '400', 'pays 400, not the full 1,000');
eq(plan.exhausted, true, 'marks the investment exhausted');
assertInvariants(ctx, plan, 1000, 'final day');

console.log('\n── 3. Once the ceiling is reached, nothing more is unlocked ──');
ctx = ctxOf([]);
plan = cap.planCredit(ctx, new Decimal(1000));
eq(plan.amount, '0', 'credits nothing');
eq(plan.allocations.length, 0, 'writes no allocations');
eq(plan.exhausted, true, 'reports exhausted');

console.log('\n── 4. Two investments split pro-rata by remaining headroom ──');
ctx = ctxOf([{ id: 'd1', amt: 100000, room: 150000 }, { id: 'd2', amt: 50000, room: 100000 }]);
plan = cap.planCredit(ctx, new Decimal(1500));
eq(plan.allocations[0].amount, '900', 'the 150k-headroom investment takes 900');
eq(plan.allocations[1].amount, '600', 'the 100k-headroom investment takes 600');
assertInvariants(ctx, plan, 1500, 'two investments');

console.log('\n── 5. A nearly-full investment cannot be pushed past its ceiling ──');
// This is the case that caught the original rounding bug: an awkward ratio
// (10 / 100010) makes the proportional share a long repeating decimal, and the
// last allocation used to absorb a remainder that rounded a ulp too high.
ctx = ctxOf([{ id: 'd1', amt: 100000, room: 10 }, { id: 'd2', amt: 50000, room: 100000 }]);
plan = cap.planCredit(ctx, new Decimal(50000));
assertInvariants(ctx, plan, 50000, 'awkward ratio');
eq(plan.amount, '50000', 'still credits exactly the requested 50,000');

console.log('\n── 6. An indivisible split creates and loses no dust ──');
ctx = ctxOf([{ id: 'd1', amt: 1, room: 1 }, { id: 'd2', amt: 1, room: 1 }, { id: 'd3', amt: 1, room: 1 }]);
plan = cap.planCredit(ctx, new Decimal(1));
eq(plan.amount.toString(), '1', 'a three-way split of 1 still totals exactly 1');
assertInvariants(ctx, plan, 1, 'thirds');

console.log('\n── 7. scaleBase stops capped capital from earning ──');
ctx = ctxOf([{ id: 'd1', amt: 100000, room: 200000 }], 100000);
eq(cap.scaleBase(ctx, new Decimal(100000)), '100000', 'nothing capped: base untouched, no division');
ctx = ctxOf([{ id: 'd2', amt: 50000, room: 100000 }], 100000);
eq(cap.scaleBase(ctx, new Decimal(100000)), '50000', 'half the principal capped: base halves');
eq(cap.scaleBase(null, new Decimal(100000)), '100000', 'legacy member (null context): pass-through');

console.log('\n── 8. A full lifecycle lands on exactly 3X, never a rupee more ──');
let received = new Decimal(100000); // principal counts as received on day one
let room = new Decimal(200000); // so the ROI headroom is 2X
let days = 0;
let lastCredit = null;
while (room.gt(0) && days < 10000) {
  const c = ctxOf([{ id: 'd1', amt: 100000, room: room.toString() }]);
  const p = cap.planCredit(c, new Decimal(1000)); // 1% of 100,000, every day
  if (p.amount.lte(0)) break;
  received = received.add(p.amount);
  room = room.sub(p.amount);
  lastCredit = p.amount;
  days += 1;
}
eq(received.toString(), '300000', 'total received is exactly 3X the investment');
eq(days, 200, 'reached at exactly 200 daily unlocks');
eq(lastCredit.toString(), '1000', 'final day is a whole credit (200,000 divides evenly by 1,000)');

console.log('\n── 9. An uneven daily rate still lands exactly on the ceiling ──');
received = new Decimal(0);
room = new Decimal(200000);
days = 0;
lastCredit = null;
while (room.gt(0) && days < 10000) {
  const c = ctxOf([{ id: 'd1', amt: 100000, room: room.toString() }]);
  const p = cap.planCredit(c, new Decimal('999.99'));
  if (p.amount.lte(0)) break;
  received = received.add(p.amount);
  room = room.sub(p.amount);
  lastCredit = p.amount;
  days += 1;
}
eq(received.toString(), '200000', 'the ROI portion lands on exactly 2X');
eq(lastCredit.lt(new Decimal('999.99')), true, `the final day is a partial remainder (${lastCredit})`);

console.log('\n── 10. A capped investment stops while a newer one keeps earning ──');
// d1 is exhausted (excluded from the context by loadContext); d2 has room left.
// scaleBase must shrink the earning base to d2's share of the principal.
ctx = ctxOf([{ id: 'd2', amt: 50000, room: 100000 }], 150000);
const base = cap.scaleBase(ctx, new Decimal(150000));
eq(base, '50000', 'only the younger investment 50,000 still earns');
plan = cap.planCredit(ctx, base.mul(new Decimal('0.01')));
eq(plan.amount, '500', 'so the day pays 1% of 50,000, not 1% of 150,000');
assertInvariants(ctx, plan, 500, 'mixed capped/uncapped');

console.log('\n── 11. A finished investment stops claiming wallet principal ──');
// Cap out, withdraw the freed capital after the 200-day lock, reinvest. Nothing
// in the app ever deactivates a Deposit row or reduces its amount, so the capped
// deposit stays in totalSum forever while principal_balance has moved on. A
// pro-rata split against Sum(Deposit.amount) would therefore hand the NEW
// investment half the base it is actually backed by and underpay it for its
// whole life. Bounding by the open investments' own notional is what fixes it.
ctx = ctxOf([{ id: 'd2', amt: 100000, room: 200000 }], 200000); // totalSum still counts capped d1
eq(cap.scaleBase(ctx, new Decimal(200000)), '100000', 'both principals still held: the open investment earns on its own 100,000');
eq(cap.scaleBase(ctx, new Decimal(100000)), '100000', 'capped principal withdrawn: the open investment STILL earns on its full 100,000');
eq(cap.scaleBase(ctx, new Decimal(60000)), '60000', 'part of the open principal withdrawn too: base follows the wallet down');
plan = cap.planCredit(ctx, cap.scaleBase(ctx, new Decimal(100000)).mul(new Decimal('0.01')));
eq(plan.amount, '1000', 'so it is paid a full 1% of 100,000, not 0.5%');

console.log(`\n${pass}/${pass + fail} checks passed`);
if (fail > 0) process.exitCode = 1;
