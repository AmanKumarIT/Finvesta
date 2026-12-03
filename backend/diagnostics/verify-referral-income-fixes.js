/*
 * Verify the 2026-09-05 referral-income fixes — against a REAL Postgres.
 *
 * Run (from backend/):
 *   node diagnostics/_start-test-pg.js          (leave running; UTF8 verifydb)
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb npx prisma db push --skip-generate
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb node diagnostics/verify-referral-income-fixes.js
 *
 * Covers:
 *   F1  — level income keeps flowing after a member's oldest deposit passes
 *         its 200-day lock; a member with NO active deposit still pays nothing.
 *   F2  — granting an activation override settles the sponsor's deferred 5%
 *         direct bonus, exactly once, and never the 10% bill commission.
 *   F3  — lifting a reconciliation hold settles the 5% deferred on deposits
 *         approved during the hold.
 *   F8  — a hold wins over an override: the member reads inactive, the sponsor
 *         earns nothing, and granting an override under a hold is refused.
 *   F4  — the Referrals-page total covers DIRECT_BONUS and the activation bonus.
 *   F7  — the RoiRun lease: a second claim for the same date is refused, a
 *         released or stale lease can be reclaimed.
 *   F14 — a timed-out pass that left members unstarted is followed by a
 *         continuation pass; a clean pass is not.
 *   F16 — with enforcement off the downline tree no longer badges a gated
 *         member "ID inactive".
 */

const { Decimal } = require('@prisma/client/runtime/library');

const dbUrl = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a localhost test database.');
  process.exit(1);
}

const prisma = require('../src/config/database');
const activationService = require('../src/services/ActivationService');
const billService = require('../src/services/ShoppingBillService');
const commissionService = require('../src/services/CommissionService');
const paymentService = require('../src/services/PaymentService');
const referralService = require('../src/services/ReferralService');
const roiService = require('../src/services/ROIService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${e.stack || e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (String(actual) !== String(expected)) {
    throw new Error(`${msg}: expected ${expected}, got ${actual}`);
  }
}
async function expectReject(promise, matcher) {
  try {
    await promise;
  } catch (e) {
    if (typeof matcher === 'string' && e.code === matcher) return e;
    if (matcher instanceof RegExp && matcher.test(e.message)) return e;
    throw new Error(`rejected, but not as expected (${matcher}): ${e.code || ''} ${e.message}`);
  }
  throw new Error(`expected a rejection (${matcher}), but it succeeded`);
}

const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 86400000);
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 1000);

let seq = 0;
async function mkUser({ createdAt = POST, principal = 0, sponsorId = null, role = 'user' } = {}) {
  seq += 1;
  const u = await prisma.user.create({
    data: {
      full_name: `Fix User ${seq}`,
      email: `fix${seq}@income.test`,
      phone: `+91920000${String(seq).padStart(4, '0')}`,
      password_hash: 'x',
      referral_code: `FIX${String(seq).padStart(5, '0')}`,
      created_at: createdAt,
      sponsor_id: sponsorId,
      role,
    },
  });
  await prisma.wallet.create({ data: { user_id: u.id, principal_balance: new Decimal(principal) } });
  return u;
}

/** An active deposit whose lock window started `lockAgeDays` ago. */
async function mkDeposit(userId, amount, { lockAgeDays = 0, lockEndNull = false } = {}) {
  const start = new Date(Date.now() - lockAgeDays * 86400000);
  return prisma.deposit.create({
    data: {
      user_id: userId,
      amount: new Decimal(amount),
      is_active: true,
      lock_start: start,
      lock_end: lockEndNull ? null : new Date(start.getTime() + 200 * 86400000),
    },
  });
}

async function approvePayment(userId, amount) {
  const pay = await prisma.investmentPayment.create({
    data: { user_id: userId, amount_entered: new Decimal(amount), screenshot_url: 'https://cdn.test/s.jpg' },
  });
  await paymentService.approvePayment(pay.id, amount, null);
  return prisma.deposit.findFirst({ where: { user_id: userId }, orderBy: { created_at: 'desc' } });
}

async function submitAndApprove(userId, { claimed, verified, actorId = 'admin-test' }) {
  const bill = await billService.submitBill(userId, {
    billUrl: `https://cdn.test/bill-${userId}-${claimed}.jpg`,
    claimedAmount: claimed,
  });
  return billService.approveBill(bill.id, { verifiedAmount: verified, actorId });
}

async function referralBalance(userId) {
  const w = await prisma.wallet.findUnique({ where: { user_id: userId } });
  return new Decimal(w.referral_balance);
}
async function countTx(userId, type) {
  return prisma.transaction.count({ where: { user_id: userId, type } });
}

async function distribute(memberId, roi) {
  return prisma.$transaction((tx) => commissionService.distributeCommission(tx, memberId, new Decimal(roi), `ref-${seq}-${Date.now()}`));
}

async function wipe() {
  await prisma.$transaction([
    prisma.shoppingBill.deleteMany({}),
    prisma.activationEvent.deleteMany({}),
    prisma.transaction.deleteMany({}),
    prisma.withdrawal.deleteMany({}),
    prisma.capCredit.deleteMany({}),
    prisma.deposit.deleteMany({}),
    prisma.investmentPayment.deleteMany({}),
    prisma.roiRun.deleteMany({}),
    prisma.wallet.deleteMany({}),
  ]);
  await prisma.user.deleteMany({});
}

async function main() {
  console.log('── verify-referral-income-fixes ──\n');
  delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT; // default ON
  delete process.env.MIN_TOPUP_ENFORCEMENT;
  await wipe();

  // F1
  console.log('F1 — level income does not die when the oldest deposit turns 200 days old');

  await t('legacy member whose ONLY deposit is 250 days old still pays L1 25%', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: PRE, principal: 10000, sponsorId: sponsor.id });
    await mkDeposit(member.id, 10000, { lockAgeDays: 250 });
    await distribute(member.id, 100);
    eq((await referralBalance(sponsor.id)).toFixed(2), '25.00', 'L1 commission');
  });

  await t('oldest deposit 250 days old with lock_end NULL (every real creation path) + a newer deposit → still pays', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: PRE, principal: 20000, sponsorId: sponsor.id });
    await mkDeposit(member.id, 10000, { lockAgeDays: 250, lockEndNull: true });
    await mkDeposit(member.id, 10000, { lockAgeDays: 10, lockEndNull: true });
    await distribute(member.id, 200);
    eq((await referralBalance(sponsor.id)).toFixed(2), '50.00', 'L1 commission');
  });

  await t('member with NO active deposit pays the upline nothing', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: PRE, principal: 10000, sponsorId: sponsor.id });
    await prisma.deposit.create({
      data: { user_id: member.id, amount: new Decimal(10000), is_active: false },
    });
    await distribute(member.id, 100);
    eq((await referralBalance(sponsor.id)).toFixed(2), '0.00', 'nothing paid');
  });

  // F2
  console.log('\nF2 — override grant settles the deferred 5% direct bonus');

  await t('deposit approved while inactive defers; Enable Override pays 5% once; no 10% bonus', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, sponsorId: sponsor.id });
    const dep = await approvePayment(member.id, 10000);
    eq((await referralBalance(sponsor.id)).toFixed(2), '0.00', 'deferred at approval');

    const state = await activationService.setOverride(member.id, { enable: true, reason: 'test', actorId: 'admin' });
    eq(state.status, 'ACTIVE_OVERRIDE', 'status');
    eq((await referralBalance(sponsor.id)).toFixed(2), '500.00', '5% paid at override');
    eq(await countTx(sponsor.id, 'DIRECT_BONUS'), 1, 'one DIRECT_BONUS row');
    const row = await prisma.transaction.findFirst({ where: { type: 'DIRECT_BONUS', user_id: sponsor.id } });
    eq(row.reference_id, dep.id, 'keyed on the deposit');
    eq(await countTx(sponsor.id, 'SHOPPING_ACTIVATION_BONUS'), 0, 'no 10% without a bill');

    // Toggle off and on again: nothing is paid twice.
    await activationService.setOverride(member.id, { enable: false, reason: 'test', actorId: 'admin' });
    await activationService.setOverride(member.id, { enable: true, reason: 'test', actorId: 'admin' });
    eq((await referralBalance(sponsor.id)).toFixed(2), '500.00', 'idempotent');
  });

  await t('a later bill approval on an overridden member pays the 10% but not the 5% again', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, sponsorId: sponsor.id });
    await approvePayment(member.id, 10000);
    await activationService.setOverride(member.id, { enable: true, reason: 'test', actorId: 'admin' });
    eq((await referralBalance(sponsor.id)).toFixed(2), '500.00', '5% at override');
    await submitAndApprove(member.id, { claimed: 2500, verified: 2500 });
    eq((await referralBalance(sponsor.id)).toFixed(2), '750.00', '+10% of 2500');
    eq(await countTx(sponsor.id, 'DIRECT_BONUS'), 1, 'still one DIRECT_BONUS');
  });

  await t('override on an UNGATED (pre-cutoff) member pays nothing extra', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: PRE, sponsorId: sponsor.id });
    await approvePayment(member.id, 10000); // pays 5% at the door — member is exempt
    eq((await referralBalance(sponsor.id)).toFixed(2), '500.00', 'paid at door');
    await activationService.setOverride(member.id, { enable: true, reason: 'test', actorId: 'admin' });
    eq((await referralBalance(sponsor.id)).toFixed(2), '500.00', 'nothing more');
  });

  // F3 / F8
  console.log('\nF3 / F8 — holds: lifting settles the deferred 5%; a hold beats an override');

  await t('deposit approved during a hold defers; lifting the hold pays it', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, sponsorId: sponsor.id });
    await submitAndApprove(member.id, { claimed: 2000, verified: 2000 }); // ACTIVE, +200 (10%)
    eq((await referralBalance(sponsor.id)).toFixed(2), '200.00', '10% on activation');

    await activationService.setHold(member.id, { enable: true, reason: 'audit', actorId: 'admin' });
    eq(await activationService.isMemberActivated(prisma, member.id), false, 'held member inactive');
    await approvePayment(member.id, 10000);
    eq((await referralBalance(sponsor.id)).toFixed(2), '200.00', 'deferred during hold');

    const state = await activationService.setHold(member.id, { enable: false, reason: 'cleared', actorId: 'admin' });
    eq(state.status, 'ACTIVE', 'back to ACTIVE');
    eq((await referralBalance(sponsor.id)).toFixed(2), '700.00', '5% settled on lift');
    // Lifting again is a no-op for money.
    await activationService.setHold(member.id, { enable: false, reason: 'again', actorId: 'admin' });
    eq((await referralBalance(sponsor.id)).toFixed(2), '700.00', 'idempotent');
  });

  await t('lifting a hold on a member who still has no bill and no override pays nothing', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, sponsorId: sponsor.id });
    await approvePayment(member.id, 10000);
    await activationService.setHold(member.id, { enable: true, reason: 'audit', actorId: 'admin' });
    await activationService.setHold(member.id, { enable: false, reason: 'cleared', actorId: 'admin' });
    eq((await referralBalance(sponsor.id)).toFixed(2), '0.00', 'still deferred');
    eq(await activationService.isMemberActivated(prisma, member.id), false, 'still inactive');
  });

  await t('a hold placed on an OVERRIDDEN member actually freezes them', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, principal: 10000, sponsorId: sponsor.id });
    await mkDeposit(member.id, 10000);
    await activationService.setOverride(member.id, { enable: true, reason: 'test', actorId: 'admin' });
    // The override itself settles the 5% on the seeded deposit (F2) — the
    // balance to hold steady from here is whatever that left.
    const afterOverride = (await referralBalance(sponsor.id)).toFixed(2);
    eq(afterOverride, '500.00', '5% settled by the override');
    await activationService.setHold(member.id, { enable: true, reason: 'audit', actorId: 'admin' });

    const state = await activationService.getState(prisma, member.id);
    eq(state.status, 'HOLD_RECONCILIATION', 'status');
    eq(state.active, false, 'inactive');
    eq(await activationService.isMemberActivated(prisma, member.id), false, 'money path agrees');
    await distribute(member.id, 100);
    eq((await referralBalance(sponsor.id)).toFixed(2), afterOverride, 'no level income under hold');

    const tree = await referralService.getDownlineTree(sponsor.id);
    eq(tree.level1[0].id_active, false, 'tree badge agrees');
  });

  await t('granting an override under a hold is refused with ACTIVATION_HOLD', async () => {
    const member = await mkUser({ createdAt: POST });
    await activationService.setHold(member.id, { enable: true, reason: 'audit', actorId: 'admin' });
    await expectReject(
      activationService.setOverride(member.id, { enable: true, reason: 'bypass', actorId: 'admin2' }),
      'ACTIVATION_HOLD'
    );
    eq(await prisma.activationEvent.count({ where: { user_id: member.id, kind: 'OVERRIDE_ON' } }), 0, 'no event written');
  });

  // F4
  console.log('\nF4 — Referrals-page total covers every sponsor-income type');

  await t('getSponsorIncomeTypes includes DIRECT_BONUS and SHOPPING_ACTIVATION_BONUS', async () => {
    const types = commissionService.getSponsorIncomeTypes();
    assert(types.includes('DIRECT_BONUS'), 'DIRECT_BONUS');
    assert(types.includes('SHOPPING_ACTIVATION_BONUS'), 'SHOPPING_ACTIVATION_BONUS');
    assert(types.includes('L1_COMMISSION') && types.includes('L11_COMMISSION'), 'levels');
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'routes', 'referral.js'), 'utf8');
    assert(src.includes('getSponsorIncomeTypes()'), 'referral route reads the central list');
  });

  // F7
  console.log('\nF7 — cross-process run lease on RoiRun');

  await t('second claim for the same date is refused; released and stale leases can be reclaimed', async () => {
    const now = new Date();
    eq(await roiService._claimRun('2099-01-01', now), true, 'first claim');
    eq(await roiService._claimRun('2099-01-01', now), false, 'concurrent claim refused');
    await prisma.roiRun.update({ where: { run_date: '2099-01-01' }, data: { status: 'PARTIAL' } });
    eq(await roiService._claimRun('2099-01-01', now), true, 'reclaim after release');
    // Stale: pretend the holder started 20 minutes ago and died.
    await prisma.roiRun.update({ where: { run_date: '2099-01-01' }, data: { executed_at: new Date(now.getTime() - 20 * 60000) } });
    eq(await roiService._claimRun('2099-01-01', now), true, 'stale lease reclaimed');
  });

  await t('runDailyROI reports already_running_elsewhere when another process holds today\'s lease', async () => {
    const today = roiService.getTodayString();
    await prisma.roiRun.deleteMany({ where: { run_date: today } });
    eq(await roiService._claimRun(today, new Date()), true, 'other process claims');
    const result = await roiService.runDailyROI(false);
    eq(result.skipped, true, 'skipped');
    eq(result.reason, 'already_running_elsewhere', 'reason');
    await prisma.roiRun.deleteMany({ where: { run_date: today } });
  });

  // F14
  console.log('\nF14 — continuation after a timed-out pass');

  await t('a pass that left members unstarted is followed by continuation passes until clean', async () => {
    const original = roiService.runDailyROI;
    const calls = [];
    const script = [
      { aborted: true, abortReason: 'run_timeout', usersAbortedBeforeStart: 40, usersProcessed: 60, usersSkipped: 0, errors: 0 },
      { aborted: true, abortReason: 'run_timeout', usersAbortedBeforeStart: 5, usersProcessed: 35, usersSkipped: 0, errors: 0 },
      { aborted: false, usersAbortedBeforeStart: 0, usersProcessed: 5, usersSkipped: 0, errors: 0 },
    ];
    roiService.runDailyROI = async (force) => { calls.push(force); return script[calls.length - 1]; };
    try {
      const result = await roiService.runDailyROIWithContinuation(true);
      eq(calls.length, 3, 'three passes');
      eq(calls[0], true, 'first pass carries force');
      eq(calls[1], false, 'continuation is never forced');
      eq(result.totalPasses, 3, 'totalPasses');
      eq(result.usersProcessed, 5, 'last pass result returned');
    } finally {
      roiService.runDailyROI = original;
    }
  });

  await t('a clean pass, a skipped pass, or a no-progress abort does not loop', async () => {
    const original = roiService.runDailyROI;
    try {
      let n = 0;
      roiService.runDailyROI = async () => { n += 1; return { aborted: false, usersAbortedBeforeStart: 0, usersProcessed: 3, usersSkipped: 0, errors: 0 }; };
      await roiService.runDailyROIWithContinuation();
      eq(n, 1, 'clean pass runs once');

      n = 0;
      roiService.runDailyROI = async () => { n += 1; return { skipped: true, reason: 'already_running_elsewhere' }; };
      await roiService.runDailyROIWithContinuation();
      eq(n, 1, 'skipped pass runs once');

      n = 0;
      roiService.runDailyROI = async () => { n += 1; return { aborted: true, usersAbortedBeforeStart: 10, usersProcessed: 0, usersSkipped: 0, errors: 0 }; };
      await roiService.runDailyROIWithContinuation();
      eq(n, 1, 'no-progress abort runs once');
    } finally {
      roiService.runDailyROI = original;
    }
  });

  // F16
  console.log('\nF16 — tree badge honours enforcement-off');

  await t('with enforcement off a gated member with no bill reads id_active=true and id_gated=false', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
    const member = await mkUser({ createdAt: POST, principal: 10000, sponsorId: sponsor.id });
    referralService.invalidateCache();
    let tree = await referralService.getDownlineTree(sponsor.id);
    eq(tree.level1[0].id_active, false, 'enforced: inactive');
    eq(tree.level1[0].id_gated, true, 'enforced: gated');

    process.env.SHOPPING_ACTIVATION_ENFORCEMENT = 'off';
    referralService.invalidateCache();
    tree = await referralService.getDownlineTree(sponsor.id);
    eq(tree.level1[0].id_active, true, 'off: active');
    eq(tree.level1[0].id_gated, false, 'off: not gated');
    eq(await activationService.isMemberActivated(prisma, member.id), true, 'backend agrees');
    delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT;
  });

  console.log(`\n── ${passed} passed, ${failed} failed ──`);
  await prisma.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error('HARNESS ERROR:', e);
  await prisma.$disconnect();
  process.exit(1);
});
