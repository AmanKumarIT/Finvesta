#!/usr/bin/env node
/**
 * verify-roi-engine-mixed.js — proves the daily ROI engine against a REAL Postgres.
 *
 * The engine now pays the SUM of two independent calculations:
 *   legacy half — legacy principal x rate, uncapped, exactly as it always was
 *   3X half     — each tranche earns 1% of ITS OWN amount against its own budget
 *
 * A member may hold both at once, which was impossible before, so the mixed
 * account is entirely new code paying real money to real people. This runs the
 * ACTUAL runDailyROI() against a real database — real transactions, the real
 * advisory lock, the real CapCredit unique index, real commission distribution —
 * because that is the only thing that proves it.
 *
 *   node diagnostics/_start-test-pg.js &
 *   DATABASE_URL=...localhost.../verifydb npx prisma db push --skip-generate
 *   DATABASE_URL=...localhost.../verifydb node diagnostics/verify-roi-engine-mixed.js
 *
 * REFUSES any non-localhost DATABASE_URL. This script destroys data.
 */

const { Decimal } = require('@prisma/client/runtime/library');

const url = process.env.DATABASE_URL || '';
if (!url) { console.error('DATABASE_URL is required.'); process.exit(1); }
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not localhost. This script destroys data.');
  process.exit(1);
}

const prisma = require('../src/config/database');
const roiService = require('../src/services/ROIService');
const capService = require('../src/services/CapService');
const withdrawalService = require('../src/services/WithdrawalService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');

const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 30 * 86400000);  // a month before the cutoff
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 60 * 1000);     // a minute after it

let passed = 0, failed = 0;
const fails = [];

function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; fails.push(name); console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  const a = new Decimal(actual).toFixed(2), e = new Decimal(expected).toFixed(2);
  ok(`${name} = ${e}`, a === e, `got ${a}`);
}

async function wipe() {
  await prisma.capCredit.deleteMany({});
  await prisma.roiResetEntry.deleteMany({});
  await prisma.roiResetRun.deleteMany({});
  await prisma.withdrawal.deleteMany({});
  await prisma.transaction.deleteMany({});
  await prisma.principalBalanceSnapshot.deleteMany({});
  await prisma.deposit.deleteMany({});
  await prisma.wallet.deleteMany({});
  await prisma.otp.deleteMany({});
  await prisma.user.deleteMany({});
  await prisma.roiRun.deleteMany({});
}

let seq = 0;
/** A member with a wallet. `deposits` is a list of { amount, when, capped } */
async function member(name, deposits, opts = {}) {
  seq++;
  const u = await prisma.user.create({
    data: {
      full_name: name,
      email: `u${seq}@t.local`,
      phone: `80000000${String(seq).padStart(2, '0')}`,
      password_hash: 'x',
      referral_code: `T${String(seq).padStart(5, '0')}`,
      sponsor_id: opts.sponsorId || null,
    },
  });

  const principal = deposits.reduce((s, d) => s.add(new Decimal(d.amount)), new Decimal(0));
  await prisma.wallet.create({
    data: {
      user_id: u.id,
      principal_balance: opts.principal !== undefined ? new Decimal(opts.principal) : principal,
    },
  });

  for (const d of deposits) {
    // Built through the real classifier, so the row is shaped exactly as
    // production would have written it for a deposit funded at that instant.
    const fields = await capService.depositCapFields(prisma, u.id, d.amount, d.when);
    const created = await prisma.deposit.create({
      data: {
        user_id: u.id,
        amount: new Decimal(d.amount),
        created_at: d.when,
        lock_start: d.when,
        ...fields,
      },
    });
    // Simulate a tranche that has already consumed part (or all) of its budget.
    if (d.received !== undefined) {
      const recv = new Decimal(d.received);
      const max = new Decimal(created.max_eligible || 0);
      await prisma.deposit.update({
        where: { id: created.id },
        data: {
          total_received: recv,
          is_capped: !!d.capped || (max.gt(0) && recv.gte(max)),
          capped_at: (d.capped || (max.gt(0) && recv.gte(max))) ? d.when : null,
        },
      });
    }
  }
  return u;
}

const wallet = (id) => prisma.wallet.findUnique({ where: { user_id: id } });
const roiOf = async (id) => new Decimal((await wallet(id)).roi_balance);
const capCreditOf = async (id) => {
  const a = await prisma.capCredit.aggregate({ where: { user_id: id }, _sum: { amount: true } });
  return new Decimal(a._sum.amount || 0);
};

async function main() {
  console.log('\n=== DAILY ROI ENGINE — MIXED-ACCOUNT VERIFICATION (real Postgres) ===\n');
  await wipe();
  await prisma.systemSetting.upsert({
    where: { id: 1 }, update: { daily_roi_percentage: new Decimal('1.0') },
    create: { id: 1, daily_roi_percentage: new Decimal('1.0') },
  });

  // Fixture
  const legacy   = await member('Pure legacy',   [{ amount: 50000, when: PRE }]);
  const topup    = await member('Pure 3X',       [{ amount: 10000, when: POST }]);
  const mixed    = await member('MIXED old+new', [{ amount: 50000, when: PRE }, { amount: 10000, when: POST }]);
  const mixedX   = await member('MIXED, 3X exhausted',
                     [{ amount: 50000, when: PRE }, { amount: 10000, when: POST, received: 30000, capped: true }]);
  const partial  = await member('3X final partial day',
                     [{ amount: 10000, when: POST, received: 29960 }]); // ₹40 of headroom left
  const twoTr    = await member('Two 3X tranches', [{ amount: 10000, when: POST }, { amount: 20000, when: POST }]);
  const inactive = await member('Inactive (below min)', [{ amount: 900, when: PRE }]);

  console.log('--- 0. classification at creation ---');
  const legDeps = await prisma.deposit.findMany({ where: { user_id: legacy.id } });
  ok('pre-cutoff deposit is LEGACY with NO ceiling',
     legDeps[0].policy_version === 'LEGACY' && legDeps[0].max_eligible === null,
     `${legDeps[0].policy_version} / ${legDeps[0].max_eligible}`);
  const topDeps = await prisma.deposit.findMany({ where: { user_id: topup.id } });
  ok('post-cutoff deposit is TOPUP_3X_V1', topDeps[0].policy_version === 'TOPUP_3X_V1', topDeps[0].policy_version);
  eq('  ...with a 3X ceiling', topDeps[0].max_eligible, '30000');
  const mixDeps = await prisma.deposit.findMany({ where: { user_id: mixed.id }, orderBy: { created_at: 'asc' } });
  ok('ONE member holds both engines at once',
     mixDeps[0].policy_version === 'LEGACY' && mixDeps[1].policy_version === 'TOPUP_3X_V1',
     `${mixDeps[0].policy_version} + ${mixDeps[1].policy_version}`);

  console.log('\n--- 1. run the real daily engine ---');
  const run = await roiService.runDailyROI(true);
  ok('run succeeded', run.success === true, JSON.stringify(run).slice(0, 200));
  ok('no failed users', (run.errors || 0) === 0, `errors=${run.errors}`);

  console.log('\n--- 2. pure legacy: unchanged behaviour ---');
  eq('legacy ₹50,000 earns 1% of the whole wallet', await roiOf(legacy.id), '500');
  eq('  ...and consumes NO 3X budget', await capCreditOf(legacy.id), '0');
  const legAfter = await prisma.deposit.findFirst({ where: { user_id: legacy.id } });
  ok('legacy deposit is never capped', legAfter.is_capped === false && legAfter.max_eligible === null);

  console.log('\n--- 3. pure 3X: unchanged behaviour ---');
  eq('3X ₹10,000 earns 1% of its own amount', await roiOf(topup.id), '100');
  eq('  ...charged against its own budget', await capCreditOf(topup.id), '100');

  console.log('\n--- 4. THE MIXED CASE — the new code ---');
  eq('mixed member earns legacy 500 + 3X 100', await roiOf(mixed.id), '600');
  eq('  ...only the 3X half consumed budget', await capCreditOf(mixed.id), '100');
  const mixTr = await prisma.deposit.findFirst({ where: { user_id: mixed.id, policy_version: 'TOPUP_3X_V1' } });
  eq('  ...tranche total_received', mixTr.total_received, '100');
  const mixLeg = await prisma.deposit.findFirst({ where: { user_id: mixed.id, policy_version: 'LEGACY' } });
  ok('  ...legacy deposit still uncapped and unbudgeted',
     mixLeg.max_eligible === null && mixLeg.is_capped === false);

  console.log('\n--- 5. mixed with an EXHAUSTED 3X tranche ---');
  eq('legacy half keeps paying in full', await roiOf(mixedX.id), '500');
  eq('  ...exhausted tranche adds nothing', await capCreditOf(mixedX.id), '0');

  console.log('\n--- 6. 3X final partial day ---');
  eq('pays exactly the remaining headroom, not a full day', await roiOf(partial.id), '40');
  const pDep = await prisma.deposit.findFirst({ where: { user_id: partial.id } });
  ok('tranche closes on reaching its ceiling', pDep.is_capped === true);
  eq('  ...at exactly 3X', pDep.total_received, '30000');

  console.log('\n--- 7. two tranches are independent ---');
  eq('10k + 20k pay 100 + 200', await roiOf(twoTr.id), '300');
  const trs = await prisma.deposit.findMany({ where: { user_id: twoTr.id }, orderBy: { amount: 'asc' } });
  eq('  smaller tranche charged 100', trs[0].total_received, '100');
  eq('  larger tranche charged 200', trs[1].total_received, '200');

  console.log('\n--- 8. inactive member ---');
  eq('below the ₹1,000 minimum earns nothing', await roiOf(inactive.id), '0');

  console.log('\n--- 9. same-day idempotency ---');
  const before = await roiOf(mixed.id);
  const rerun = await roiService.runDailyROI(true);
  const after = await roiOf(mixed.id);
  eq('a forced same-day re-run pays nothing more', after, before);
  ok('  ...and writes no second CapCredit row',
     (await prisma.capCredit.count({ where: { user_id: mixed.id } })) === 1);
  ok('  re-run reported it processed nobody twice',
     (rerun.usersProcessed || 0) === 0, `usersProcessed=${rerun.usersProcessed}`);

  console.log('\n--- 10. withdrawal source-awareness (mixed account) ---');
  // Legacy principal = wallet 60,000 − 3X notional 10,000 = 50,000
  const avail = await capService.legacyWithdrawablePrincipal(prisma, mixed.id);
  eq('legacy principal is withdrawable', avail.available, '50000');
  eq('  ...3X capital is locked in its payout stream', avail.topupLocked, '10000');

  let blocked3x = false;
  try { await capService.assertPrincipalNotWithdrawable(prisma, mixed.id, new Decimal('55000')); }
  catch (e) { blocked3x = e.code === 'PRINCIPAL_PARTIALLY_IN_CAP_STREAM'; }
  ok('asking for more than the legacy share is refused', blocked3x);

  let allowedLegacy = true;
  try { await capService.assertPrincipalNotWithdrawable(prisma, mixed.id, new Decimal('50000')); }
  catch (e) { allowedLegacy = false; }
  ok('asking for exactly the legacy share is allowed', allowedLegacy);

  let pure3xBlocked = false;
  try { await capService.assertPrincipalNotWithdrawable(prisma, topup.id, new Decimal('100')); }
  catch (e) { pure3xBlocked = e.code === 'PRINCIPAL_IN_CAP_STREAM'; }
  ok('a pure 3X member cannot withdraw principal at all', pure3xBlocked);

  const legAvail = await capService.legacyWithdrawablePrincipal(prisma, legacy.id);
  eq('a pure legacy member keeps their whole principal withdrawable', legAvail.available, '50000');

  console.log('\n--- 11. an exhausted tranche must not freeze LEGACY money ---');
  // mixedX holds an exhausted, unrenewed tranche -> the renewal gate is active.
  const rs = await capService.getRenewalState(mixedX.id);
  ok('renewal gate is active for this member', rs.frozen === true);

  let legacyPrincipalFrozen = false;
  try { await capService.assertWithdrawalsUnfrozen(prisma, mixedX.id, 'PRINCIPAL'); }
  catch (e) { legacyPrincipalFrozen = e.code === 'RENEWAL_REQUIRED'; }
  ok('legacy PRINCIPAL withdrawal is NOT frozen by it', !legacyPrincipalFrozen);

  let roiFrozen = false;
  try { await capService.assertWithdrawalsUnfrozen(prisma, mixedX.id, 'ROI'); }
  catch (e) { roiFrozen = e.code === 'RENEWAL_REQUIRED'; }
  ok('ROI withdrawal IS still frozen (commingled balance)', roiFrozen);

  let pureLegacyFrozen = false;
  try { await capService.assertWithdrawalsUnfrozen(prisma, legacy.id, 'ROI'); }
  catch (e) { pureLegacyFrozen = true; }
  ok('a pure legacy member is never frozen', !pureLegacyFrozen);

  console.log('\n--- 12. ledger integrity ---');
  const roiTx = await prisma.transaction.count({ where: { type: 'ROI' } });
  ok('one ROI ledger row per paid member (6 paid)', roiTx === 6, `got ${roiTx}`);
  const desc = await prisma.transaction.findFirst({ where: { type: 'ROI', user_id: mixed.id } });
  ok('mixed member\'s ledger row spells out both halves',
     /legacy/i.test(desc.description) && /3X/i.test(desc.description), desc.description);
  const totalCap = await prisma.capCredit.aggregate({ _sum: { amount: true } });
  const depRecv = await prisma.deposit.aggregate({ _sum: { total_received: true } });
  // 30,000 was pre-seeded on the exhausted tranche and 29,960 on the partial one.
  eq('CapCredit total reconciles with tranche total_received',
     new Decimal(totalCap._sum.amount || 0).add(59960), depRecv._sum.total_received);

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  if (fails.length) console.log('FAILED:\n  - ' + fails.join('\n  - '));
  process.exitCode = failed === 0 ? 0 : 1;
}

main()
  .catch((e) => { console.error('\nHARNESS ERROR:', e.message); console.error(e.stack); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect().catch(() => {}); });
