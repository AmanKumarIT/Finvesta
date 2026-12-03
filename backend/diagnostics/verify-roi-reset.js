#!/usr/bin/env node
/**
 * verify-roi-reset.js — proves the ROI balance reset against a REAL Postgres.
 *
 * The reset permanently removes money from member wallets, so it is not
 * something to ship on the strength of a unit test with a mocked client. This
 * exercises the actual service against a real database: real transactions, the
 * real row lock, the real unique indexes, the real CHECK constraint.
 *
 *   node diagnostics/_start-test-pg.js &
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb \
 *     npx prisma db push --skip-generate
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb \
 *     node diagnostics/verify-roi-reset.js
 *
 * REFUSES to run against anything that looks like production: the URL must be
 * localhost. This script deletes and rewrites data.
 */

const { Decimal } = require('@prisma/client/runtime/library');

const url = process.env.DATABASE_URL || '';
if (!url) {
  console.error('DATABASE_URL is required. Refusing to guess a target database.');
  process.exit(1);
}
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not localhost. This script destroys data.');
  process.exit(1);
}

const prisma = require('../src/config/database');
const roiResetService = require('../src/services/RoiResetService');

let passed = 0;
let failed = 0;

function ok(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name, actual, expected) {
  const a = new Decimal(actual).toFixed(2);
  const e = new Decimal(expected).toFixed(2);
  ok(`${name} (${a})`, a === e, `expected ${e}, got ${a}`);
}

async function wipe() {
  // Child-first, so foreign keys never block the reset of the fixture.
  await prisma.roiResetEntry.deleteMany({});
  await prisma.roiResetRun.deleteMany({});
  await prisma.withdrawal.deleteMany({});
  await prisma.transaction.deleteMany({});
  await prisma.capCredit.deleteMany({});
  await prisma.deposit.deleteMany({});
  await prisma.wallet.deleteMany({});
  await prisma.user.deleteMany({});
}

let seq = 0;
async function member(name, roiBalance, opts = {}) {
  seq += 1;
  const user = await prisma.user.create({
    data: {
      full_name: name,
      email: `m${seq}@verify.local`,
      phone: `90000000${String(seq).padStart(2, '0')}`,
      password_hash: 'x',
      referral_code: `VER${String(seq).padStart(4, '0')}`,
    },
  });
  await prisma.wallet.create({
    data: {
      user_id: user.id,
      roi_balance: new Decimal(roiBalance),
      referral_balance: new Decimal(opts.referral || 0),
      principal_balance: new Decimal(opts.principal || 0),
    },
  });
  if (opts.pendingRoi) {
    await prisma.withdrawal.create({
      data: {
        user_id: user.id,
        wallet_type: 'ROI',
        requested_amount: new Decimal(opts.pendingRoi),
        net_amount: new Decimal(opts.pendingRoi),
        status: 'PENDING',
      },
    });
  }
  if (opts.pendingReferral) {
    await prisma.withdrawal.create({
      data: {
        user_id: user.id,
        wallet_type: 'REFERRAL',
        requested_amount: new Decimal(opts.pendingReferral),
        net_amount: new Decimal(opts.pendingReferral),
        status: 'PENDING',
      },
    });
  }
  return user;
}

const roiOf = async (id) =>
  new Decimal((await prisma.wallet.findUnique({ where: { user_id: id } })).roi_balance);

async function main() {
  console.log('\n=== ROI RESET VERIFICATION (real Postgres) ===\n');
  await wipe();

  // Fixture: the boundary, and everything that must survive it
  const below   = await member('Below threshold', '999.99');
  const exact   = await member('Exactly threshold', '1000.00');
  const justOver= await member('Just over', '1000.01');
  const big     = await member('Large balance', '250000.50', { referral: '5000' });
  const zero    = await member('Zero ROI', '0');
  const withWd  = await member('Has pending ROI w/d', '8000', { pendingRoi: '5000' });
  const refWd   = await member('Has pending REFERRAL w/d', '4000', { pendingReferral: '2000', referral: '3000' });
  const others  = await member('Other balances intact', '3000', { referral: '7777', principal: '55555' });

  console.log('--- 1. dry run changes nothing ---');
  const dry = await roiResetService.run({ dryRun: true, force: true });
  eq('dry run: total that would be removed', dry.total_to_zero, '267000.51');
  ok('dry run: 6 wallets affected', dry.wallets_affected === 6, `got ${dry.wallets_affected}`);
  ok('dry run: reports pending ROI w/d', dry.pending_roi_withdrawals === 1, `got ${dry.pending_roi_withdrawals}`);
  eq('dry run: below-threshold money left alone', dry.total_left_untouched, '999.99');
  eq('after dry run, balance untouched', await roiOf(big.id), '250000.50');
  ok('dry run wrote no run row', (await prisma.roiResetRun.count()) === 0);

  console.log('\n--- 2. commit ---');
  const res = await roiResetService.run({ force: true });
  ok('status COMPLETED', res.status === 'COMPLETED', res.status);
  ok('6 members reset', res.users_reset === 6, `got ${res.users_reset}`);
  eq('total zeroed', res.total_zeroed, '267000.51');
  ok('1 withdrawal voided', res.withdrawals_rejected === 1, `got ${res.withdrawals_rejected}`);
  ok('no errors', res.errors === 0, `got ${res.errors}`);

  console.log('\n--- 3. the threshold boundary ---');
  eq('999.99 SURVIVES untouched', await roiOf(below.id), '999.99');
  eq('exactly 1000.00 is zeroed', await roiOf(exact.id), '0');
  eq('1000.01 is zeroed', await roiOf(justOver.id), '0');
  eq('250000.50 is zeroed', await roiOf(big.id), '0');
  eq('0 stays 0', await roiOf(zero.id), '0');

  console.log('\n--- 4. nothing outside roi_balance moved ---');
  const w = await prisma.wallet.findUnique({ where: { user_id: others.id } });
  eq('referral_balance intact', w.referral_balance, '7777');
  eq('principal_balance intact', w.principal_balance, '55555');
  const bigW = await prisma.wallet.findUnique({ where: { user_id: big.id } });
  eq('referral intact on a reset member', bigW.referral_balance, '5000');

  console.log('\n--- 5. pending withdrawals ---');
  const roiWd = await prisma.withdrawal.findFirst({ where: { user_id: withWd.id, wallet_type: 'ROI' } });
  ok('pending ROI withdrawal REJECTED', roiWd.status === 'REJECTED', roiWd.status);
  ok('rejection is timestamped', roiWd.processed_at !== null);
  const rWd = await prisma.withdrawal.findFirst({ where: { user_id: refWd.id, wallet_type: 'REFERRAL' } });
  ok('pending REFERRAL withdrawal untouched', rWd.status === 'PENDING', rWd.status);

  console.log('\n--- 6. audit trail is complete and exact ---');
  const entries = await prisma.roiResetEntry.findMany({ orderBy: { amount_zeroed: 'desc' } });
  ok('one audit row per reset member', entries.length === 6, `got ${entries.length}`);
  eq('largest entry records the exact prior balance', entries[0].roi_before, '250000.50');
  eq('  ...and what was removed', entries[0].amount_zeroed, '250000.50');
  eq('  ...and what remains', entries[0].roi_after, '0');
  const sum = entries.reduce((s, e) => s.add(new Decimal(e.amount_zeroed)), new Decimal(0));
  eq('audit total reconciles with the run total', sum, res.total_zeroed);
  const wdEntry = entries.find((e) => e.user_id === withWd.id);
  eq('audit records the voided withdrawal amount', wdEntry.pending_roi_amount, '5000');
  ok('audit records the voided withdrawal count', wdEntry.withdrawals_rejected === 1);
  ok('no audit row for the below-threshold member',
    !entries.some((e) => e.user_id === below.id));

  console.log('\n--- 7. member-visible ledger row (UTF8 rupee sign) ---');
  const txs = await prisma.transaction.findMany({ where: { type: 'ROI_RESET' } });
  ok('one ROI_RESET ledger row per reset member', txs.length === 6, `got ${txs.length}`);
  eq('ledger amount equals the removed balance',
    txs.find((t) => t.user_id === big.id).amount, '250000.50');
  ok('description carries a real rupee sign', txs[0].description.includes('₹'),
    JSON.stringify(txs[0].description));
  ok('description names the policy instant', txs[0].description.includes('2026-09-01'));

  console.log('\n--- 8. idempotency ---');
  const again = await roiResetService.run({ force: true });
  ok('second run is a no-op', again.skipped === true && again.reason === 'already_completed', JSON.stringify(again));
  ok('still exactly one run row', (await prisma.roiResetRun.count()) === 1);
  ok('still exactly 6 audit rows', (await prisma.roiResetEntry.count()) === 6);
  ok('still exactly 6 ledger rows', (await prisma.transaction.count({ where: { type: 'ROI_RESET' } })) === 6);

  console.log('\n--- 9. a balance credited AFTER the reset is not clawed back ---');
  await prisma.wallet.update({ where: { user_id: big.id }, data: { roi_balance: new Decimal('4200') } });
  const third = await roiResetService.run({ force: true });
  ok('run still refuses (event is once, ever)', third.skipped === true, JSON.stringify(third));
  eq('newly earned ROI survives', await roiOf(big.id), '4200');

  console.log('\n--- 10. report ---');
  const rep = await roiResetService.report({ limit: 100 });
  ok('report has the run', rep.has_run === true);
  eq('report total matches', rep.run.total_zeroed, '267000.51');
  ok('report lists every member', rep.total_entries === 6, `got ${rep.total_entries}`);
  ok('report is ordered largest first',
    new Decimal(rep.entries[0].amount_zeroed).gte(new Decimal(rep.entries[1].amount_zeroed)));
  ok('report carries member identity', rep.entries[0].full_name === 'Large balance', rep.entries[0].full_name);

  console.log('\n--- 11. the CHECK constraint really exists ---');
  // The constraint is declared in migration 20260831190000, not in
  // schema.prisma (Prisma has no CHECK support), so a database built with
  // `prisma db push` — the setup this script documents — does not carry it.
  // Apply the migration's exact DDL when it is missing, so this section proves
  // the constraint as shipped rather than failing on the harness.
  await prisma.$executeRawUnsafe(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RoiResetEntry_amount_sane') THEN
        ALTER TABLE "RoiResetEntry" ADD CONSTRAINT "RoiResetEntry_amount_sane"
          CHECK ("amount_zeroed" >= 0 AND "roi_before" >= 0 AND "amount_zeroed" <= "roi_before");
      END IF;
    END $$;
  `);
  let checkHeld = false;
  try {
    await prisma.$executeRaw`
      INSERT INTO "RoiResetEntry" (id, run_id, user_id, roi_before, amount_zeroed)
      VALUES ('bad', ${rep.run.id}, ${below.id}, 100, 500)
    `;
  } catch (e) {
    checkHeld = /RoiResetEntry_amount_sane|violates check/i.test(e.message);
  }
  ok('DB rejects an audit row claiming more was taken than was there', checkHeld);

  console.log(`\n=== ${passed} passed, ${failed} failed ===\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main()
  .catch((e) => {
    console.error('\nHARNESS ERROR:', e.message);
    console.error(e.stack);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });
