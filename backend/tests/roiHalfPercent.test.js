require('./helpers/testEnv');

// Owner decision, 30 Sept: standard daily ROI is 0.5% for legacy and 3X
// members. A 3X tranche therefore runs 600 days; what was already paid stays
// paid and only the remaining budget releases at the new rate.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Decimal } = require('@prisma/client/runtime/library');
const capService = require('../src/services/CapService');
const { windowDaysFor, DEFAULT_DAILY_ROI_PERCENT } = require('../src/utils/capPolicy');

const RATE = new Decimal('0.005'); // 0.5% as a fraction, as ROIService passes it

// A loadContext-shaped object for a member with the given legacy principal and
// 3X tranches ({ amount, received }).
function ctxFor({ legacy = 0, tranches = [] }) {
  const open = [];
  let topupTotal = new Decimal(0), uncapped = new Decimal(0), headroom = new Decimal(0);
  tranches.forEach((t, i) => {
    const amount = new Decimal(t.amount);
    const max = amount.mul(3);
    const received = new Decimal(t.received || 0);
    topupTotal = topupTotal.add(amount);
    const room = max.sub(received);
    if (room.lte(0)) return;
    open.push({ id: `t${i}`, amount, headroom: room, total_received: received, max_eligible: max });
    uncapped = uncapped.add(amount);
    headroom = headroom.add(room);
  });
  const legacyNotional = new Decimal(legacy);
  return {
    hasLegacy: legacyNotional.gt(0), hasTopups: topupTotal.gt(0), legacyNotional,
    topupTotalNotional: topupTotal, deposits: open, headroom, uncappedSum: uncapped,
    totalSum: legacyNotional.add(topupTotal),
  };
}

test('fallback rate and 3X window: 0.5% a day, 600 days', () => {
  assert.equal(DEFAULT_DAILY_ROI_PERCENT.toString(), '0.5');
  assert.equal(windowDaysFor('0.5').toString(), '600');
});

test('legacy principal earns 0.5% a day', () => {
  const plan = capService.planDailyRoi(ctxFor({ legacy: 100000 }), RATE, 100000);
  assert.equal(plan.legacyAmount.toString(), '500');
  assert.equal(plan.amount.toString(), '500');
});

test('a new 3X tranche pays 0.5% of itself and reaches exactly 3X on day 600', () => {
  let received = new Decimal(0);
  let days = 0;
  while (true) {
    const plan = capService.planDailyRoi(ctxFor({ tranches: [{ amount: 10000, received }] }), RATE, 10000);
    if (plan.amount.lte(0)) break;
    if (days === 0) assert.equal(plan.amount.toString(), '50');
    received = received.add(plan.amount);
    days += 1;
    assert.ok(days <= 700, 'runaway');
  }
  assert.equal(days, 600);
  assert.equal(received.toString(), '30000');
});

test('a tranche already paid 1X under 1% keeps it and releases only the rest at 0.5%', () => {
  // 100 days at the old 1% = ₹10,000 of a ₹30,000 budget already paid.
  let received = new Decimal(10000);
  let days = 0;
  for (;;) {
    const plan = capService.planDailyRoi(ctxFor({ tranches: [{ amount: 10000, received }] }), RATE, 10000);
    if (plan.amount.lte(0)) break;
    assert.ok(plan.amount.lte(50));
    received = received.add(plan.amount);
    days += 1;
  }
  assert.equal(days, 400); // remaining ₹20,000 at ₹50/day
  assert.equal(received.toString(), '30000'); // never beyond 3X
});

test('mixed member: legacy half and 3X half both at 0.5%', () => {
  const plan = capService.planDailyRoi(
    ctxFor({ legacy: 50000, tranches: [{ amount: 20000 }] }), RATE, 70000);
  assert.equal(plan.legacyAmount.toString(), '250');
  assert.equal(plan.topupAmount.toString(), '100');
});

test('the rate migration sets 0.5 and leaves Special ROI alone', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations',
    '20260930120000_daily_roi_half_percent', 'migration.sql'), 'utf8');
  assert.match(sql, /SET "daily_roi_percentage" = 0\.5/);
  const statements = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.doesNotMatch(statements, /SpecialRoiCycle|special_roi/);
});
