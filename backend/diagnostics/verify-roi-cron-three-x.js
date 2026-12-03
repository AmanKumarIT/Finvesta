/**
 * verify-roi-cron-three-x.js — drives the REAL daily ROI cron end to end and
 * checks what it actually paid.
 *
 * verify-three-x-roi-budget.js proves CapService in isolation. This proves the
 * WIRING: that ROIService.runDailyROI picks the capped member up, calls
 * planDailyRoi with the live wallet principal, credits the wallet with the
 * per-deposit sum, writes the ledger, and leaves a legacy member's payout
 * identical to the pre-feature formula. A bug in the plumbing between the two
 * services shows up here and nowhere else.
 *
 * Usage (LOCAL ONLY — WRITES):
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55433/capdb \
 *     CONFIRM_WRITE=1 node diagnostics/verify-roi-cron-three-x.js
 */

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required.'); process.exit(1); }
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error(`Refusing non-local database: ${url.replace(/:[^:@/]*@/, ':***@')}`);
  process.exit(1);
}
if (process.env.CONFIRM_WRITE !== '1') {
  console.error('This script WRITES. Re-run with CONFIRM_WRITE=1.');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();

const roiService = require('../src/services/ROIService');
const capService = require('../src/services/CapService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');

const TAG = `cron3x_${Date.now()}`;
let passed = 0, failed = 0;
const users = [];

function check(name, actual, expected) {
  const a = actual instanceof Decimal ? actual.toFixed(2) : String(actual);
  const e = expected instanceof Decimal ? expected.toFixed(2) : String(expected);
  if (a === e) { passed += 1; console.log(`  ✓ ${name} = ${a}`); }
  else { failed += 1; console.log(`  ✗ ${name} — expected ${e}, got ${a}`); }
}
function ok(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}

async function seed(label, createdAt, deposits) {
  const u = await prisma.user.create({
    data: {
      full_name: `${TAG}_${label}`,
      email: `${TAG}_${label}@t.local`,
      phone: `${Math.floor(Math.random() * 9e9) + 1e9}`,
      password_hash: 'x',
      referral_code: `${TAG}_${label}`.slice(-20),
      created_at: createdAt,
      wallet: { create: { principal_balance: new Decimal(0) } },
    },
  });
  users.push(u.id);
  for (const amt of deposits) {
    // Policy is per deposit, from ITS funding instant — pass the seeded time
    // through, as every live creation path passes its approval instant.
    const capFields = await capService.depositCapFields(prisma, u.id, new Decimal(amt), createdAt);
    await prisma.deposit.create({
      data: {
        user_id: u.id,
        amount: new Decimal(amt),
        created_at: createdAt,
        funds_received_at: createdAt,
        ...capFields,
      },
    });
    await prisma.wallet.update({
      where: { user_id: u.id },
      data: { principal_balance: { increment: new Decimal(amt) } },
    });
  }
  return u;
}

async function main() {
  console.log('='.repeat(72));
  console.log('  REAL ROI CRON — 3X wiring verification');
  console.log('='.repeat(72));

  await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: { daily_roi_percentage: new Decimal('1.0') },
    create: { id: 1, daily_roi_percentage: new Decimal('1.0') },
  });

  const AFTER = new Date(CAP_CUTOFF_UTC.getTime() + 60_000);
  const BEFORE = new Date(CAP_CUTOFF_UTC.getTime() - 60_000);

  console.log('\n[seed] capped member: two 1,000 top-ups; legacy member: one 1,000');
  const capped = await seed('capped', AFTER, [1000, 1000]);
  const legacy = await seed('legacy', BEFORE, [1000]);

  // A capped member whose OLDER investment is already exhausted, to prove the
  // cron pays only the open one and closes the other out of the run.
  const mixed = await seed('mixed', AFTER, [1000, 2000]);
  const mixedDeps = await prisma.deposit.findMany({
    where: { user_id: mixed.id }, orderBy: { created_at: 'asc' },
  });
  await prisma.deposit.update({
    where: { id: mixedDeps[0].id },
    data: { total_received: new Decimal(3000), is_capped: true, capped_at: new Date() },
  });

  console.log('\n[run] ROIService.runDailyROI(force = true)');
  const summary = await roiService.runDailyROI(true);
  ok('run completed', !!summary, JSON.stringify(summary || {}).slice(0, 200));

  console.log('\n[1] CAPPED MEMBER — 1% of each top-up, summed');
  const cw = await prisma.wallet.findUnique({ where: { user_id: capped.id } });
  check('roi_balance credited', new Decimal(cw.roi_balance), new Decimal(20));
  const cCredits = await prisma.capCredit.findMany({ where: { user_id: capped.id } });
  check('  -> ledger rows (one per investment)', cCredits.length, 2);
  ok('  -> each investment charged exactly 10.00',
    cCredits.every((c) => new Decimal(c.amount).equals(new Decimal(10))),
    cCredits.map((c) => String(c.amount)).join(', '));
  const cDeps = await prisma.deposit.findMany({ where: { user_id: capped.id } });
  ok('  -> total_received advanced on both rows',
    cDeps.every((d) => new Decimal(d.total_received).equals(new Decimal(10))));
  ok('  -> last_roi_at stamped', cDeps.every((d) => !!d.last_roi_at));

  console.log('\n[2] LEGACY MEMBER — pre-feature formula, untouched');
  const lw = await prisma.wallet.findUnique({ where: { user_id: legacy.id } });
  check('roi_balance credited (1% of 1,000 principal)', new Decimal(lw.roi_balance), new Decimal(10));
  const lCredits = await prisma.capCredit.count({ where: { user_id: legacy.id } });
  check('  -> NO cap ledger rows written', lCredits, 0);
  const lDeps = await prisma.deposit.findMany({ where: { user_id: legacy.id } });
  ok('  -> no ceiling stamped', lDeps.every((d) => d.max_eligible === null));
  ok('  -> never flagged capped', lDeps.every((d) => d.is_capped === false));

  console.log('\n[3] MIXED MEMBER — exhausted investment stops, open one keeps paying');
  const mw = await prisma.wallet.findUnique({ where: { user_id: mixed.id } });
  check('roi_balance = 1% of the OPEN 2,000 only', new Decimal(mw.roi_balance), new Decimal(20));
  ok('  -> not 1% of all 3,000 of notional', !new Decimal(mw.roi_balance).equals(new Decimal(30)));
  const mCredits = await prisma.capCredit.findMany({ where: { user_id: mixed.id } });
  check('  -> ledger rows', mCredits.length, 1);
  check('  -> charged against the open investment', mCredits[0].deposit_id, mixedDeps[1].id);

  console.log('\n[4] RENEWAL GATE reaches the withdrawal path');
  const mState = await capService.getRenewalState(mixed.id);
  ok('mixed member is frozen (exhausted, unrenewed)', mState.frozen === true);
  const lState = await capService.getRenewalState(legacy.id);
  ok('legacy member is never frozen', lState.frozen === false);
  const cState = await capService.getRenewalState(capped.id);
  ok('healthy capped member is not frozen', cState.frozen === false);

  console.log('\n[5] IDEMPOTENCY — a second forced run pays nothing more');
  await roiService.runDailyROI(true);
  const cw2 = await prisma.wallet.findUnique({ where: { user_id: capped.id } });
  check('capped roi_balance after re-run', new Decimal(cw2.roi_balance), new Decimal(20));
  const lw2 = await prisma.wallet.findUnique({ where: { user_id: legacy.id } });
  check('legacy roi_balance after re-run', new Decimal(lw2.roi_balance), new Decimal(10));

  console.log('\n' + '='.repeat(72));
  console.log(`  RESULT: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(72));
}

async function cleanup() {
  try {
    await prisma.capCredit.deleteMany({ where: { user_id: { in: users } } });
    await prisma.transaction.deleteMany({ where: { user_id: { in: users } } });
    await prisma.deposit.deleteMany({ where: { user_id: { in: users } } });
    await prisma.principalBalanceSnapshot.deleteMany({ where: { user_id: { in: users } } });
    await prisma.wallet.deleteMany({ where: { user_id: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await prisma.roiRun.deleteMany({ where: {} });
    console.log('[cleanup] done.');
  } catch (e) {
    console.error('[cleanup] FAILED:', e.message);
  }
}

main()
  .catch((e) => { console.error('\nFATAL:', e); failed += 1; })
  .finally(async () => { await cleanup(); await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
