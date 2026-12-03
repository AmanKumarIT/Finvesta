/**
 * verify-three-x-cap-integration.js — integration checks for the 3X cap that
 * sit ALONGSIDE, not inside, verify-three-x-cap.js.
 *
 * That script proves the cap's own arithmetic and storage against the database.
 * This one drives the surrounding SYSTEM: the interactions that only appear
 * when the real engines, the real cron entry points and the real admin surface
 * run against each other.
 *
 *   A. (retired)      — Future Stake was removed outright on 2026-09-02, so
 *                       its boundary checks no longer exist.
 *   B. SPECIAL ROI    — the second earning engine also stops at exactly 3X, so
 *                       the cap cannot be sidestepped with one admin toggle.
 *   C. CYCLE RESTART  — an exhausted member stops having fresh special-ROI
 *                       cycles minted for them every night, forever.
 *   D. FORCED RE-RUNS — repeated force:true runs on the same IST day cannot pay
 *                       twice, including after a same-day top-up.
 *   E. CONCURRENCY    — five simultaneous per-user transactions credit exactly
 *                       once (spec section 9).
 *   F. RECONCILIATION — sum(CapCredit) always equals the ROI actually credited.
 *   G. REINVESTMENT   — a finished investment stops claiming wallet principal,
 *                       so a member who caps out, withdraws and reinvests earns
 *                       a full 1% on the new money rather than half of it.
 *   H. ADMIN SURFACE  — the wallet editor refuses malformed amounts, refuses an
 *                       over-cap raise, and records an explicit override.
 *
 * Every check drives the REAL services; nothing here reimplements cap logic, so
 * a bug in CapService shows up as a failing check rather than being mirrored.
 *
 * Usage (LOCAL ONLY — unlike its sibling this script WIPES the tables it uses,
 * so point it at a scratch database):
 *   PG_PORT=55432 PG_DATA_DIR=./postgres-data-test node diagnostics/start-postgres.js
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55432/mlm_platform \
 *     CONFIRM_WIPE=1 node diagnostics/verify-three-x-cap-integration.js
 */

const url = process.env.DATABASE_URL;

if (!url) {
  console.error('REFUSING TO RUN: set DATABASE_URL explicitly (this script wipes and writes to it).');
  console.error('  e.g. PG_PORT=55432 PG_DATA_DIR=./postgres-data-test node diagnostics/start-postgres.js');
  console.error('       DATABASE_URL=postgresql://postgres:postgres123@localhost:55432/mlm_platform \\');
  console.error('         CONFIRM_WIPE=1 node diagnostics/verify-three-x-cap-integration.js');
  process.exit(1);
}
if (!/localhost|127\.0\.0\.1/.test(url)) {
  console.error('REFUSING TO RUN: DATABASE_URL is not local. This script wipes tables.');
  process.exit(1);
}
if (process.env.CONFIRM_WIPE !== '1') {
  console.error('REFUSING TO RUN: this script WIPES users, wallets, deposits and transactions.');
  console.error(`Set CONFIRM_WIPE=1 to confirm against ${url.replace(/:[^:@]*@/, ':***@')}`);
  process.exit(1);
}

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const roiService = require('../src/services/ROIService');
const specialRoiService = require('../src/services/SpecialRoiService');
const investmentService = require('../src/services/InvestmentService');
const adminService = require('../src/services/AdminService');
const capService = require('../src/services/CapService');
const capPolicy = require('../src/utils/capPolicy');

let pass = 0;
let fail = 0;
const eq = (actual, expected, label) => {
  const a = String(actual);
  const e = String(expected);
  if (a === e) { pass += 1; console.log(`  \u2713 ${label}`); }
  else { fail += 1; console.log(`  \u2717 ${label}\n      expected: ${e}\n      actual:   ${a}`); }
};
const CUTOFF = capPolicy.CAP_CUTOFF_UTC;

async function mkUser(name, createdAt, extra = {}) {
  const u = await prisma.user.create({
    data: {
      full_name: name,
      email: `${name}@verify-3x.local`,
      phone: `7${Math.floor(Math.random() * 1e9)}`.slice(0, 10),
      password_hash: 'x',
      referral_code: `V${name.slice(0, 5)}${Math.floor(Math.random() * 9999)}`,
      created_at: createdAt,
      // No user-level cohort flag: the policy is chosen per DEPOSIT from its
      // funding time (capPolicy.policyVersionFor), never from the account.
      ...extra,
    },
  });
  await prisma.wallet.create({ data: { user_id: u.id } });
  return u;
}

async function wipe() {
  await prisma.capCredit.deleteMany({});
  await prisma.specialRoiCycle.deleteMany({});
  await prisma.transaction.deleteMany({});
  await prisma.withdrawal.deleteMany({});
  await prisma.investmentPayment.deleteMany({});
  await prisma.shoppingBill.deleteMany({});
  await prisma.activationEvent.deleteMany({});
  await prisma.deposit.deleteMany({});
  await prisma.roiRun.deleteMany({});
  await prisma.principalBalanceSnapshot.deleteMany({});
  await prisma.wallet.deleteMany({});
  await prisma.user.deleteMany({});
  await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: { daily_roi_percentage: new Decimal('1.0') },
    create: { id: 1, daily_roi_percentage: new Decimal('1.0') },
  });
}

async function main() {
  await wipe();


  console.log('\n── B. Special ROI respects the 3X cap ──');
  await wipe();
  const sp = await mkUser('special', new Date(CUTOFF.getTime() + 1000), {
    is_special_roi: true, special_roi_rate: new Decimal('100'), special_roi_duration_days: 10,
  });
  await investmentService.deposit(sp.id, 100000); // ceiling 300000, headroom 200000
  // 100% over 10 days = 10%/day of 100000 = 10000/day. Headroom 200000 => 20 days
  // of credit, but the cycle is only 10 days, so it auto-restarts.
  let creditedDays = 0;
  for (let d = 1; d <= 40; d++) {
    await prisma.specialRoiCycle.updateMany({ data: { last_roi_date: `20${String(10 + d).padStart(2, '0')}-01-01` } });
    const rows = await prisma.capCredit.findMany({ select: { id: true, credit_date: true } });
    for (const r of rows) {
      if (r.credit_date === capService.getTodayString()) {
        await prisma.capCredit.update({ where: { id: r.id }, data: { credit_date: `2${String(d).padStart(3, '0')}-01-01` } });
      }
    }
    const res = await specialRoiService.runDailyCycle(true);
    if (res && res.cycles_credited) creditedDays += res.cycles_credited;
  }
  const spDep = await prisma.deposit.findFirst({ where: { user_id: sp.id } });
  const spWallet = await prisma.wallet.findUnique({ where: { user_id: sp.id } });
  eq(spDep.total_received.toString(), '300000', 'special ROI also stops at EXACTLY 3X');
  eq(spWallet.roi_balance.toString(), '300000', 'special ROI paid exactly 3X of ROI, no more');
  eq(spDep.is_capped, true, 'investment flagged capped by the special engine');

  console.log('\n── C. A capped member gets no runaway special-ROI cycles ──');
  const cyclesBefore = await prisma.specialRoiCycle.count({ where: { user_id: sp.id } });
  for (let i = 0; i < 5; i++) await specialRoiService.runDailyCycle(true);
  const cyclesAfter = await prisma.specialRoiCycle.count({ where: { user_id: sp.id } });
  eq(cyclesAfter, cyclesBefore, 'no fresh cycle minted for an exhausted member');

  console.log('\n── D. Force re-run on the same IST day cannot double-pay ──');
  await wipe();
  const fr = await mkUser('force', new Date(CUTOFF.getTime() + 1000));
  await investmentService.deposit(fr.id, 100000);
  await roiService.runDailyROI(true);
  const afterFirst = (await prisma.wallet.findUnique({ where: { user_id: fr.id } })).roi_balance.toString();
  const depAfterFirst = (await prisma.deposit.findFirst({ where: { user_id: fr.id } })).total_received.toString();
  await roiService.runDailyROI(true); // forced same-day re-run
  await roiService.runDailyROI(true);
  const afterThird = (await prisma.wallet.findUnique({ where: { user_id: fr.id } })).roi_balance.toString();
  const depAfterThird = (await prisma.deposit.findFirst({ where: { user_id: fr.id } })).total_received.toString();
  eq(afterFirst, '1000', 'first run credits 1000');
  eq(afterThird, afterFirst, 'two further FORCED same-day runs credit nothing more');
  eq(depAfterThird, depAfterFirst, 'headroom charged exactly once');
  eq(await prisma.capCredit.count({ where: { user_id: fr.id } }), 1, 'exactly one CapCredit row for the day');

  console.log('\n── E. Concurrent ROI runs cannot double-credit ──');
  await wipe();
  const cc = await mkUser('conc', new Date(CUTOFF.getTime() + 1000));
  await investmentService.deposit(cc.id, 100000);
  // Bypass the in-memory isRunning guard by driving the per-user path directly
  // from several simultaneous transactions, which is what two cluster workers
  // racing would actually look like.
  const dep = await prisma.deposit.findFirst({ where: { user_id: cc.id } });
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const rate = new Decimal(settings.daily_roi_percentage).div(100);
  // The engine mix is read from the member's deposits inside the transaction
  // (CapService.loadContext); nothing about the user row is passed any more.
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => roiService.processUserROIWithRetry(
      cc.id, 'conc', [dep.id], new Decimal(100000), rate, settings, new Date(),
    )),
  );
  const credited = results.filter((r) => r.status === 'fulfilled' && r.value && r.value.success).length;
  const ccWallet = await prisma.wallet.findUnique({ where: { user_id: cc.id } });
  const ccDep = await prisma.deposit.findFirst({ where: { user_id: cc.id } });
  eq(credited, 1, '5 concurrent transactions -> exactly ONE credits');
  eq(ccWallet.roi_balance.toString(), '1000', 'wallet credited exactly once');
  eq(ccDep.total_received.toString(), '1000', 'budget charged exactly once');
  eq(await prisma.capCredit.count({ where: { user_id: cc.id } }), 1, 'exactly one CapCredit row');

  console.log('\n── F. Wallet and ledger never diverge ──');
  const allCap = await prisma.capCredit.aggregate({ where: { user_id: cc.id }, _sum: { amount: true } });
  eq(new Decimal(allCap._sum.amount || 0).toString(), ccWallet.roi_balance.toString(),
    'sum(CapCredit) === roi_balance exactly');

  

  // Block-scoped so the sections below can reuse natural local names
  // (afterFirst, roiBefore, ...) without colliding with the ones above.
  {
  console.log('\n── G. Reinvestment: a finished investment stops claiming wallet principal ──');
  // The reported bug: cap out, withdraw the freed principal, reinvest. The old
  // Deposit row is never deactivated, so a pro-rata base would halve the new
  // investment's daily ROI for the rest of its life.
  const u1 = await mkUser('reinv', new Date(CUTOFF.getTime() + 1000));
  await investmentService.deposit(u1.id, 100000);
  const d1 = await prisma.deposit.findFirst({ where: { user_id: u1.id } });
  // Fast-forward: mark the first investment fully paid out.
  await prisma.deposit.update({
    where: { id: d1.id },
    data: { total_received: new Decimal(300000), is_capped: true, capped_at: new Date() },
  });
  await prisma.wallet.update({ where: { user_id: u1.id }, data: { roi_balance: new Decimal(200000) } });
  // Member withdraws the freed 100,000 principal, then reinvests it.
  await prisma.wallet.update({ where: { user_id: u1.id }, data: { principal_balance: new Decimal(0) } });
  await investmentService.deposit(u1.id, 100000);
  const w1 = await prisma.wallet.findUnique({ where: { user_id: u1.id } });
  eq(w1.principal_balance.toString(), '100000', 'wallet holds only the new investment');
  const sumDeposits = await prisma.deposit.aggregate({ where: { user_id: u1.id }, _sum: { amount: true } });
  eq(sumDeposits._sum.amount.toString(), '200000', 'but Deposit rows still sum to 200000 (never deactivated)');

  const roiBefore = (await prisma.wallet.findUnique({ where: { user_id: u1.id } })).roi_balance;
  await prisma.roiRun.deleteMany({});
  await roiService.runDailyROI(true);
  const roiAfter = (await prisma.wallet.findUnique({ where: { user_id: u1.id } })).roi_balance;
  eq(new Decimal(roiAfter).sub(roiBefore).toString(), '1000',
    'new investment earns a FULL 1% of 100000 (the bug paid 500)');
  const d2 = await prisma.deposit.findFirst({ where: { user_id: u1.id, is_capped: false } });
  eq(d2.total_received.toString(), '1000', 'charged against its own ceiling only');
  const d1After = await prisma.deposit.findUnique({ where: { id: d1.id } });
  eq(d1After.total_received.toString(), '300000', 'the finished investment is charged nothing further');

  console.log('\n── H. A same-day re-run after a mid-day deposit skips cleanly ──');
  // Previously: loadContext returned the already-credited deposit, applyCredit
  // wrote a duplicate CapCredit row, P2002 rolled the whole transaction back and
  // the run recorded PARTIAL.
  await wipe();
  const u2 = await mkUser('midday', new Date(CUTOFF.getTime() + 1000));
  await investmentService.deposit(u2.id, 100000);
  await roiService.runDailyROI(true);
  const afterFirst = (await prisma.wallet.findUnique({ where: { user_id: u2.id } })).roi_balance.toString();
  eq(afterFirst, '1000', 'morning run credits 1000');
  // Member tops up later the same day, then an admin forces another run.
  await investmentService.deposit(u2.id, 50000);
  await prisma.roiRun.deleteMany({});
  const rerun = await roiService.runDailyROI(true);
  eq(rerun.errors, 0, 'forced same-day re-run raises NO errors (was P2002)');
  eq(rerun.failedUsers.length, 0, 'nobody lands in failedUsers');
  const run = await prisma.roiRun.findFirst({});
  eq(run.status, 'COMPLETED', 'the run records COMPLETED, not PARTIAL');
  const afterRerun = (await prisma.wallet.findUnique({ where: { user_id: u2.id } })).roi_balance.toString();
  eq(afterRerun, '1000', 'and credits nothing extra');
  eq(await prisma.capCredit.count({ where: { user_id: u2.id } }), 1, 'still exactly one CapCredit row');

  console.log('\n── I. Admin wallet editor: malformed amounts, the cap guard, the override ──');
  await wipe();
  const u3 = await mkUser('adminedit', new Date(CUTOFF.getTime() + 1000));
  await investmentService.deposit(u3.id, 100000); // headroom 200000
  // The reported bypass: parseFloat('0x5F5E100') === 0 (so the diff looks like
  // zero and skips both the cap guard and the audit row) while
  // new Decimal('0x5F5E100') === 100000000 lands in the wallet.
  eq(parseFloat('0x5F5E100'), 0, 'parseFloat reads the hex literal as 0');
  eq(new Decimal('0x5F5E100').toString(), '100000000', 'but Decimal reads it as 100000000');
  let blocked = false, msg = '';
  try { await adminService.updateUserWallet(u3.id, { roi_balance: '0x5F5E100', reason: 'x' }); }
  catch (e) { blocked = true; msg = e.message; }
  eq(blocked, true, 'the crafted hex amount is REFUSED');
  eq(/must be a decimal number/.test(msg), true, `with a clear error (${msg})`);
  const w3 = await prisma.wallet.findUnique({ where: { user_id: u3.id } });
  eq(w3.roi_balance.toString(), '0', 'and the wallet is untouched');

  // A plain over-cap raise is still refused by the 3X guard, as before.
  let capBlocked = false, capMsg = '';
  try { await adminService.updateUserWallet(u3.id, { roi_balance: '999999', reason: 'x' }); }
  catch (e) { capBlocked = true; capMsg = e.message; }
  eq(capBlocked, true, 'a plain over-cap raise is still blocked by the 3X guard');
  eq(/3X payout cap/.test(capMsg), true, 'with the cap message');

  // Override still works, and is recorded under its own transaction type.
  await adminService.updateUserWallet(u3.id, { roi_balance: '999999', reason: 'court order', override_cap: true });
  const w3b = await prisma.wallet.findUnique({ where: { user_id: u3.id } });
  eq(w3b.roi_balance.toString(), '999999', 'override_cap + reason lets it through');
  const auditRow = await prisma.transaction.findFirst({ where: { user_id: u3.id, type: 'ADMIN_CAP_OVERRIDE' } });
  eq(!!auditRow, true, 'and writes an ADMIN_CAP_OVERRIDE audit row');
  eq(/court order/.test(auditRow.description), true, 'recording the stated reason');

  // Override without a reason is refused.
  let noReason = false;
  try { await adminService.updateUserWallet(u3.id, { roi_balance: '1000000', override_cap: true }); }
  catch (e) { noReason = true; }
  eq(noReason, true, 'override without a reason is refused');

  // Ordinary well-formed edits are unaffected.
  await adminService.updateUserWallet(u3.id, { referral_balance: '250.50', reason: 'ok' });
  const w3c = await prisma.wallet.findUnique({ where: { user_id: u3.id } });
  eq(w3c.referral_balance.toString(), '250.5', 'normal decimal edits still work (referral is uncapped)');

  }
  
  console.log(`\n${pass}/${pass + fail} checks passed`);
  if (fail > 0) console.log('\nFAILURES ABOVE — the 3X cap integration is NOT verified.');
  await wipe();
  await prisma.$disconnect();
  process.exitCode = fail ? 1 : 0;
}

main().catch(async (e) => {
  console.error('FATAL', e);
  try { await prisma.$disconnect(); } catch (_) { /* already closed */ }
  process.exitCode = 1;
});
