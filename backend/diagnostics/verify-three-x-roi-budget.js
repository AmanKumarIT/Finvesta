/**
 * verify-three-x-roi-budget.js — end-to-end verification of the REVISED 3X
 * cap: a 3X TOTAL payout budget, per-investment daily accrual, and the gate.
 *
 * This supersedes verify-three-x-cap.js (retired) and the short-lived
 * "3X is pure profit, principal on top" reading. The rules proved here are the
 * ones now in force:
 *
 *   1. BUDGET      — 1,000 invested -> max_eligible 3,000, the TOTAL payout,
 *                    total_received starts at 0. The capital is returned
 *                    INSIDE the stream: lifetime payout is 3,000, never 4,000.
 *   2. WORKED CASE — the exact scenario the product owner specified: 1,000 in,
 *                    10/day, after 10 days remaining is 2,900; a second 1,000
 *                    top-up takes remaining to 5,900.
 *   3. INDEPENDENCE— with two top-ups live, EACH earns exactly 1% of its OWN
 *                    amount. Adding a top-up never changes what an older one
 *                    pays, and each keeps its own completion date.
 *   4. WINDOW      — an investment lands on EXACTLY 3X, on exactly day 300, and
 *                    is closed. Not 2,999.99, not 3,000.01, not day 299.
 *   5. GATE        — an exhausted, unrenewed investment freezes EVERY wallet.
 *                    A short top-up does not clear it; one of at least the
 *                    exhausted amount does, one slot at a time.
 *   6. SOLVENCY    — the earning base can never exceed the live wallet
 *                    principal, so withdrawn capital stops earning.
 *   7. CONCURRENCY — five simultaneous credits for the same day produce one.
 *   8. LEGACY      — a pre-cutoff member gets no ceiling, no freeze, and the
 *                    byte-identical pre-feature ROI figure.
 *
 * Nothing here reimplements cap logic: it drives the REAL CapService, so a bug
 * in the service shows up as a failing check rather than being mirrored.
 *
 * Usage (LOCAL ONLY — this script WRITES to the target database):
 *   PG_PORT=55433 PG_DATA_DIR=./postgres-data-cap2 node diagnostics/start-postgres.js
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55433/capdb \
 *     CONFIRM_WRITE=1 node diagnostics/verify-three-x-roi-budget.js
 */

// Safety gates: refuse anything that is not an explicitly confirmed local DB
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required. Refusing to guess a target database.');
  process.exit(1);
}
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error(`Refusing to run against a non-local database: ${url.replace(/:[^:@/]*@/, ':***@')}`);
  process.exit(1);
}
if (process.env.CONFIRM_WRITE !== '1') {
  console.error('This script WRITES. Re-run with CONFIRM_WRITE=1 to confirm.');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();

const capService = require('../src/services/CapService');
const withdrawalService = require('../src/services/WithdrawalService');
const { CAP_CUTOFF_UTC, policyVersionFor, POLICY_VERSION } = require('../src/utils/capPolicy');

const TAG = `cap2_${Date.now()}`;
const RATE = new Decimal('0.01'); // 1%/day, matching the default setting
const DAY_MS = 24 * 60 * 60 * 1000;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, actual, expected) {
  const a = actual instanceof Decimal ? actual.toFixed(2) : String(actual);
  const e = expected instanceof Decimal ? expected.toFixed(2) : String(expected);
  if (a === e) {
    passed += 1;
  } else {
    failed += 1;
    failures.push(`${name}\n      expected: ${e}\n      actual:   ${a}`);
    console.log(`  ✗ ${name} — expected ${e}, got ${a}`);
    return false;
  }
  console.log(`  ✓ ${name} = ${a}`);
  return true;
}

function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? `\n      ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
  return condition;
}

const created = { users: [], deposits: [] };

async function makeUser(label, createdAt, principal) {
  const user = await prisma.user.create({
    data: {
      full_name: `${TAG}_${label}`,
      email: `${TAG}_${label}@test.local`,
      phone: `${Math.floor(Math.random() * 9e9) + 1e9}`,
      password_hash: 'x',
      referral_code: `${TAG}_${label}`.slice(-20),
      created_at: createdAt,
      wallet: { create: { principal_balance: new Decimal(principal) } },
    },
    include: { wallet: true },
  });
  created.users.push(user.id);
  return user;
}

async function makeDeposit(userId, amount, createdAt) {
  // The engine is chosen from the DEPOSIT's own funding instant — never from
  // the user — so the seeded time is passed through, exactly as every live
  // creation path passes its approval instant.
  const capFields = await capService.depositCapFields(prisma, userId, new Decimal(amount), createdAt);
  const d = await prisma.deposit.create({
    data: {
      user_id: userId,
      amount: new Decimal(amount),
      created_at: createdAt,
      funds_received_at: createdAt,
      ...capFields,
    },
  });
  created.deposits.push(d.id);
  await prisma.wallet.update({
    where: { user_id: userId },
    data: { principal_balance: { increment: new Decimal(amount) } },
  });
  await capService.linkRenewal(prisma, userId, d.id, new Decimal(amount), createdAt);
  return d;
}

/** One day of the REAL daily-ROI path: loadContext -> planDailyRoi -> applyCredit. */
async function runRoiDay(userId, dateStr, when) {
  return prisma.$transaction(async (tx) => {
    const ctx = await capService.loadContext(tx, userId);
    if (!ctx) return { legacy: true };
    if (ctx.headroom.lte(0)) return { capped: true, amount: new Decimal(0) };

    const wallet = await tx.wallet.findUnique({
      where: { user_id: userId },
      select: { principal_balance: true },
    });
    const plan = capService.planDailyRoi(ctx, RATE, wallet.principal_balance);
    if (plan.amount.lte(0)) return { capped: true, amount: new Decimal(0) };

    await tx.wallet.update({
      where: { user_id: userId },
      data: { roi_balance: { increment: plan.amount } },
    });
    await capService.applyCredit(tx, userId, plan, capService.CAP_SOURCE.ROI, dateStr, when);
    return { amount: plan.amount, allocations: plan.allocations };
  });
}

const dstr = (d) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

async function main() {
  console.log('='.repeat(72));
  console.log('  3X ROI BUDGET + RENEWAL GATE — verification');
  console.log('='.repeat(72));

  const AFTER = new Date(CAP_CUTOFF_UTC.getTime() + 60_000);   // capped cohort
  const BEFORE = new Date(CAP_CUTOFF_UTC.getTime() - 60_000);  // legacy cohort

  console.log('\n[1] BUDGET — 3X TOTAL payout, principal INCLUDED');
  const u1 = await makeUser('worked', AFTER, 0);
  const day0 = new Date(AFTER.getTime());
  const d1 = await makeDeposit(u1.id, 1000, day0);

  check('max_eligible for a 1,000 investment', new Decimal(d1.max_eligible), new Decimal(3000));
  check('total_received starts at', new Decimal(d1.total_received), new Decimal(0));
  // The 3X IS the lifetime payout: 1X of it is the member's own capital
  // coming back inside the daily stream, 2X is profit. Nothing is paid on top.
  check('lifetime payout for a 1,000 top-up', new Decimal(d1.max_eligible), new Decimal(3000));
  check('  -> of which capital returned (1X)', new Decimal(d1.amount), new Decimal(1000));
  check('  -> of which profit (2X)', new Decimal(d1.max_eligible).sub(d1.amount), new Decimal(2000));

  console.log('\n[2] WORKED CASE — the product owner\'s exact numbers');
  let clock = new Date(day0.getTime());
  for (let i = 1; i <= 10; i += 1) {
    clock = new Date(day0.getTime() + i * DAY_MS);
    const r = await runRoiDay(u1.id, dstr(clock), clock);
    if (i === 1) check('daily ROI on day 1 (1% of 1,000)', r.amount, new Decimal(10));
  }

  let s = await capService.getUserCapStatus(u1.id);
  check('after 10 days — ROI received', new Decimal(s.total_roi_received), new Decimal(100));
  check('after 10 days — REMAINING (owner said 2,900)', new Decimal(s.remaining_amount), new Decimal(2900));

  // second top-up on day 10
  const d2 = await makeDeposit(u1.id, 1000, clock);
  s = await capService.getUserCapStatus(u1.id);
  check('after 2nd top-up — 3X maximum', new Decimal(s.max_3x_amount), new Decimal(6000));
  check('after 2nd top-up — REMAINING (owner said 5,900)', new Decimal(s.remaining_amount), new Decimal(5900));

  console.log('\n[3] INDEPENDENCE — each top-up earns 1% of its OWN amount');
  clock = new Date(day0.getTime() + 11 * DAY_MS);
  const r11 = await runRoiDay(u1.id, dstr(clock), clock);
  check('combined daily ROI with two 1,000 top-ups', r11.amount, new Decimal(20));
  const byId = new Map(r11.allocations.map((a) => [a.deposit_id, a.amount]));
  check('  -> top-up #1 share', byId.get(d1.id), new Decimal(10));
  check('  -> top-up #2 share', byId.get(d2.id), new Decimal(10));
  ok('adding a top-up did NOT change what the older one earns',
    byId.get(d1.id).equals(new Decimal(10)),
    'older investment must still pay exactly 1% of its own amount');

  console.log('\n[4] WINDOW — lands on exactly 3X, on exactly day 300');
  // #1 has had 11 credits; drive to exhaustion and record the day it closes.
  let closedOnDay = null;
  for (let i = 12; i <= 340 && !closedOnDay; i += 1) {
    clock = new Date(day0.getTime() + i * DAY_MS);
    await runRoiDay(u1.id, dstr(clock), clock);
    const row = await prisma.deposit.findUnique({ where: { id: d1.id } });
    if (row.is_capped) closedOnDay = i;
  }
  const f1 = await prisma.deposit.findUnique({ where: { id: d1.id } });
  check('top-up #1 final total_received', new Decimal(f1.total_received), new Decimal(3000));
  check('top-up #1 closed on day', closedOnDay, 300);
  ok('top-up #1 is flagged is_capped', f1.is_capped === true);
  ok('top-up #1 remains is_active (principal untouched)', f1.is_active === true);

  const ledger = await prisma.capCredit.aggregate({
    where: { deposit_id: d1.id }, _sum: { amount: true }, _count: { _all: true },
  });
  check('CapCredit ledger sum equals total_received', new Decimal(ledger._sum.amount), new Decimal(3000));
  check('CapCredit rows written (one per day)', ledger._count._all, 300);

  console.log('\n[5] RENEWAL GATE');
  const rs = await capService.getRenewalState(u1.id);
  ok('withdrawals are frozen while #1 is exhausted and unrenewed', rs.frozen === true);
  check('renewal required for the outstanding slot', new Decimal(rs.next_required), new Decimal(1000));

  let threw = null;
  try {
    await prisma.$transaction(async (tx) => capService.assertWithdrawalsUnfrozen(tx, u1.id));
  } catch (e) { threw = e; }
  ok('assertWithdrawalsUnfrozen throws while frozen', !!threw);
  ok('  -> with a 403 RENEWAL_REQUIRED code', threw?.status === 403 && threw?.code === 'RENEWAL_REQUIRED',
    `got status=${threw?.status} code=${threw?.code}`);

  // a SHORT top-up must not clear the slot
  const dShort = await makeDeposit(u1.id, 500, clock);
  const rsShort = await capService.getRenewalState(u1.id);
  ok('a 500 top-up does NOT clear a 1,000 slot', rsShort.frozen === true);

  // a qualifying top-up clears exactly one slot
  const dRenew = await makeDeposit(u1.id, 1000, clock);
  const rsAfter = await capService.getRenewalState(u1.id);
  ok('a 1,000 top-up clears the slot', rsAfter.frozen === false);
  const renewedRow = await prisma.deposit.findUnique({ where: { id: d1.id } });
  check('slot records its renewing deposit', renewedRow.renewed_by_deposit_id, dRenew.id);
  ok('renewed_at stamped', !!renewedRow.renewed_at);

  const renewFields = await prisma.deposit.findUnique({ where: { id: dRenew.id } });
  check('renewal opens its OWN fresh 3X window', new Decimal(renewFields.max_eligible), new Decimal(3000));
  check('  -> starting from zero received', new Decimal(renewFields.total_received), new Decimal(0));
  ok('the exhausted slot stays closed forever (never re-armed)',
    renewedRow.is_capped === true && new Decimal(renewedRow.total_received).equals(new Decimal(3000)));

  let threw2 = null;
  try {
    await prisma.$transaction(async (tx) => capService.assertWithdrawalsUnfrozen(tx, u1.id));
  } catch (e) { threw2 = e; }
  ok('withdrawals allowed again after renewal', threw2 === null);

  console.log('\n[6] SOLVENCY — earning base never exceeds live wallet principal');
  const u2 = await makeUser('solvency', AFTER, 0);
  const sd = await makeDeposit(u2.id, 1000, day0);
  // simulate a principal withdrawal: wallet drops, deposit row remains
  await prisma.wallet.update({
    where: { user_id: u2.id }, data: { principal_balance: new Decimal(400) },
  });
  const solv = await prisma.$transaction(async (tx) => {
    const ctx = await capService.loadContext(tx, u2.id);
    return capService.planDailyRoi(ctx, RATE, new Decimal(400));
  });
  check('ROI after withdrawing 600 of 1,000 principal', solv.amount, new Decimal(4));
  ok('  -> not still paying on the withdrawn capital', solv.amount.lt(new Decimal(10)));
  void sd;

  console.log('\n[7] CONCURRENCY — five simultaneous credits for one day');
  const u3 = await makeUser('concurrent', AFTER, 0);
  await makeDeposit(u3.id, 1000, day0);
  const cDay = new Date(day0.getTime() + DAY_MS);
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => runRoiDay(u3.id, dstr(cDay), cDay))
  );
  const landed = results.filter((r) => r.status === 'fulfilled' && r.value?.amount?.gt?.(0)).length;
  check('credits that committed out of 5 attempts', landed, 1);
  const cAgg = await prisma.capCredit.aggregate({
    where: { user_id: u3.id }, _sum: { amount: true }, _count: { _all: true },
  });
  check('  -> ledger rows', cAgg._count._all, 1);
  check('  -> ledger total', new Decimal(cAgg._sum.amount), new Decimal(10));

  console.log('\n[8] LEGACY — the pre-cutoff cohort is untouched');
  const uL = await makeUser('legacy', BEFORE, 0);
  const dL = await makeDeposit(uL.id, 1000, BEFORE);
  ok('legacy deposit gets NO ceiling', dL.max_eligible === null);
  ok('legacy deposit is stamped LEGACY', dL.policy_version === POLICY_VERSION.LEGACY, dL.policy_version);
  ok('a pre-cutoff funding instant resolves to the LEGACY policy',
    policyVersionFor(BEFORE) === POLICY_VERSION.LEGACY);
  ok('the cutoff instant itself resolves to the 3X policy',
    policyVersionFor(CAP_CUTOFF_UTC) === POLICY_VERSION.TOPUP_3X);

  const legacyCtx = await prisma.$transaction(async (tx) => capService.loadContext(tx, uL.id));
  ok('loadContext sees a legacy-only member (no 3X tranche, so no lock)',
    !!legacyCtx && legacyCtx.hasLegacy === true && legacyCtx.hasTopups === false,
    JSON.stringify(legacyCtx));
  const legacyPlan = capService.planDailyRoi(legacyCtx, RATE, new Decimal(1000));
  check('legacy ROI uses the pre-feature formula (principal x rate)', legacyPlan.amount, new Decimal(10));
  check('  -> entirely in the legacy half', legacyPlan.legacyAmount, new Decimal(10));
  check('  -> nothing charged to a 3X budget', legacyPlan.allocations.length, 0);
  check('legacy scaleBase returns the balance untouched',
    capService.scaleBase(null, new Decimal(123456.78)), new Decimal(123456.78));

  const lState = await capService.getRenewalState(uL.id);
  ok('legacy member can never be frozen', lState.frozen === false);
  const lStatus = await capService.getUserCapStatus(uL.id);
  ok('legacy cap-status reports enabled:false', lStatus.enabled === false);

  console.log('\n[9] PORTAL PAYLOAD — projections and exact timestamps');
  const u4 = await makeUser('portal', AFTER, 0);
  const p1 = await makeDeposit(u4.id, 1000, day0);
  const ps = await capService.getUserCapStatus(u4.id);
  const inv = ps.investments.find((i) => i.deposit_id === p1.id);
  check('window_days at 3X / 1%', ps.window_days, 300);
  check('per-investment daily_roi', new Decimal(inv.daily_roi), new Decimal(10));
  check('per-investment days_remaining (untouched budget)', inv.days_remaining, 300);
  ok('per-investment start timestamp is exact to the minute',
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(inv.started_at_ist || ''), `got ${inv.started_at_ist}`);
  ok('projected completion timestamp present',
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(inv.completion_at_ist || ''), `got ${inv.completion_at_ist}`);
  check('lifetime payout shown to member', new Decimal(ps.lifetime_payout), new Decimal(3000));
  ok('member-facing lifetime payout equals the 3X ceiling, never 4X',
    new Decimal(ps.lifetime_payout).equals(new Decimal(ps.max_3x_amount))
      && !new Decimal(ps.lifetime_payout).equals(new Decimal(4000)),
    `lifetime=${ps.lifetime_payout} max3x=${ps.max_3x_amount}`);
  check('  -> capital part (1X)', new Decimal(inv.capital_part), new Decimal(1000));
  check('  -> profit part (2X)', new Decimal(inv.profit_part), new Decimal(2000));
  check('  -> break-even day at 1%/day', inv.breakeven_day, 100);
  ok('  -> not yet in profit on day 0', inv.is_in_profit === false);

  console.log('\n[10] THE 4X LEAK IS CLOSED - principal lives inside the 3X');

  // A capped member's capital is returned BY the daily stream, so there is no
  // separate principal to take out. Proven on a member who is NOT frozen, so
  // a pass cannot be the renewal gate refusing for its own unrelated reason.
  // Registered BEFORE the cutoff on purpose: a post-cutoff registration is
  // also under the shopping-activation gate, which refuses every withdrawal
  // until a bill is approved and would mask the cap rule this section proves.
  // The top-up itself is funded AFTER the cutoff, so it is a 3X tranche
  // regardless of the registration date — the per-deposit rule in action.
  //
  // Wallet seeded at ZERO so every rupee of principal backs the 3X tranche.
  // Any extra wallet principal would be untracked LEGACY money — which the
  // per-deposit rule correctly leaves withdrawable — and the request below
  // would succeed for the right reason while looking like the 4X leak.
  const uW = await makeUser('nowithdraw', BEFORE, 0);
  const dW = await makeDeposit(uW.id, 1000, day0);
  ok('the pre-cutoff member\'s post-cutoff top-up is still a 3X tranche',
    new Decimal(dW.max_eligible || 0).equals(new Decimal(3000)), `max_eligible=${dW.max_eligible}`);
  check('nothing of this wallet is legacy-withdrawable',
    (await capService.legacyWithdrawablePrincipal(prisma, uW.id)).available, new Decimal(0));
  const stW = await capService.getRenewalState(uW.id);
  ok('subject is a healthy, UNFROZEN capped member', stW.frozen === false);

  let principalRefused = null;
  try {
    await prisma.$transaction((tx) => withdrawalService.requestWithdrawalTx(tx, uW.id, {
      wallet_type: 'PRINCIPAL', amount: 1000, upi_id: 'test@upi',
    }));
  } catch (e) { principalRefused = e; }
  ok('capped member CANNOT withdraw principal', !!principalRefused,
    'the request SUCCEEDED - this is the 4X leak');
  ok('  -> refused by the cap rule, not the renewal gate',
    !!principalRefused && principalRefused.code === 'PRINCIPAL_IN_CAP_STREAM',
    `got code ${principalRefused && principalRefused.code}`);

  // ROI money must still be withdrawable, or the guard is just blocking all.
  // Credited directly: MIN_WITHDRAWAL is 1,000 and one day of ROI is 10, so
  // driving this through the cron would need 100 simulated days for no gain.
  const dayAfter = new Date(day0.getTime() + DAY_MS);
  await runRoiDay(uW.id, dstr(dayAfter), dayAfter);
  await prisma.wallet.update({
    where: { user_id: uW.id }, data: { roi_balance: new Decimal(2000) },
  });
  let roiOk = true; let roiErr = null;
  try {
    await prisma.$transaction((tx) => withdrawalService.requestWithdrawalTx(tx, uW.id, {
      wallet_type: 'ROI', amount: 1000, upi_id: 'test@upi',
    }));
  } catch (e) { roiOk = false; roiErr = e; }
  ok('  -> but ROI withdrawal still works', roiOk, `${roiErr && roiErr.message}`);

  // The other half of the legacy guarantee. A fix that blocked principal
  // globally would pass every other check in this file.
  const uL2 = await makeUser('legacyprincipal', BEFORE, 1000);
  await prisma.deposit.create({
    data: {
      user_id: uL2.id, amount: new Decimal(1000), created_at: BEFORE,
      // Lock must be expired relative to NOW, not to the cutoff: BEFORE is
      // only minutes before the 1 Sept boundary, which is still ahead of today.
      lock_start: BEFORE, lock_end: new Date(Date.now() - 30 * DAY_MS),
    },
  });
  let legacyOk = true; let legacyErr = null;
  try {
    await prisma.$transaction((tx) => withdrawalService.requestWithdrawalTx(tx, uL2.id, {
      wallet_type: 'PRINCIPAL', amount: 1000, upi_id: 'test@upi',
    }));
  } catch (e) { legacyOk = false; legacyErr = e; }
  ok('legacy member CAN still withdraw principal (lock expired)', legacyOk,
    `blocked with: ${legacyErr && legacyErr.message}`);

  // Headline invariant: no principal ever leaves for a capped member, and the
  // ceiling that bounds everything they can receive is exactly 3X.
  const principalOut = await prisma.withdrawal.aggregate({
    where: { user_id: uW.id, wallet_type: 'PRINCIPAL' }, _sum: { requested_amount: true },
  });
  check('principal ever released to the capped member',
    new Decimal(principalOut._sum.requested_amount || 0), new Decimal(0));
  const depW = await prisma.deposit.findUnique({ where: { id: dW.id } });
  const creditsW = await prisma.capCredit.aggregate({
    where: { deposit_id: dW.id }, _sum: { amount: true },
  });
  ok('total payable for the top-up is exactly 3X, never 4X',
    new Decimal(depW.max_eligible).equals(new Decimal(3000))
      && new Decimal(creditsW._sum.amount || 0).lte(new Decimal(3000)),
    `ceiling=${depW.max_eligible} paid=${creditsW._sum.amount || 0}`);

  console.log('\n' + '='.repeat(72));
  console.log(`  RESULT: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(72));
  if (failed) {
    console.log('\nFAILURES:\n');
    failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}\n`));
  }
}

async function cleanup() {
  console.log('\n[cleanup] removing seeded rows...');
  try {
    await prisma.capCredit.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.withdrawal.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.transaction.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.principalBalanceSnapshot.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.deposit.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.wallet.deleteMany({ where: { user_id: { in: created.users } } });
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
    console.log('[cleanup] done.');
  } catch (e) {
    console.error('[cleanup] FAILED — seeded rows may remain:', e.message);
  }
}

main()
  .catch((e) => { console.error('\nFATAL:', e); failed += 1; })
  .finally(async () => {
    await cleanup();
    await prisma.$disconnect();
    process.exit(failed ? 1 : 0);
  });
