/**
 * REVERSAL FIX — safer approach.
 *
 * For each LEVEL_INCOME_ADJUSTMENT_DEBIT row (48 found), post a matching
 * LEVEL_INCOME_ADJUSTMENT_REVERSAL that credits the EXACT amount back to the
 * user's REFERRAL wallet — the same wallet the debit row was logged against.
 *
 * Properties of the fix:
 *   • NO ADMIN_ADJUSTMENT name is used.
 *   • created_at = original debit's created_at (so debit+reversal net to zero at the same moment).
 *   • reference_id = original debit's id.
 *   • Idempotent: skips debits that already have a reversal row.
 *   • All writes inside ONE Prisma transaction.
 *
 * Usage:
 *   node diagnostics/fix-level-income-debits.js          # dry run
 *   node diagnostics/fix-level-income-debits.js --apply  # execute
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const APPLY = process.argv.includes('--apply');

async function main() {
  const debits = await prisma.transaction.findMany({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT' },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });

  if (debits.length === 0) {
    console.log('Nothing to do — no LEVEL_INCOME_ADJUSTMENT_DEBIT rows.');
    return;
  }

  const existingReversals = await prisma.transaction.findMany({
    where: {
      type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL',
      reference_id: { in: debits.map((d) => d.id) },
    },
    select: { reference_id: true },
  });
  const reversedSet = new Set(existingReversals.map((r) => r.reference_id));

  const pending = debits.filter((d) => !reversedSet.has(d.id));
  const total = pending.reduce((s, d) => s.add(new Decimal(d.amount)), new Decimal(0));

  // Aggregate by user for display
  const byUser = new Map();
  for (const d of pending) {
    const k = d.user_id;
    if (!byUser.has(k)) byUser.set(k, { name: d.user.full_name, email: d.user.email, amount: new Decimal(0), count: 0 });
    const e = byUser.get(k);
    e.amount = e.amount.add(new Decimal(d.amount));
    e.count += 1;
  }

  console.log(`Found ${debits.length} debit rows; ${reversedSet.size} already reversed; ${pending.length} pending.`);
  console.log(`Total amount to credit back: ₹${total.toString()}`);
  console.log(`Affected users: ${byUser.size}`);
  console.log('\nPer-user reversal amounts (credited to REFERRAL wallet):');
  for (const [, e] of byUser) {
    console.log(`  ${e.name.padEnd(30)} <${e.email.padEnd(35)}> rows=${e.count} amount=₹${e.amount.toString()}`);
  }

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to execute.');
    await prisma.$disconnect();
    return;
  }

  console.log(`\n🚀 Applying ${pending.length} reversals in a single Prisma transaction...`);

  let successCount = 0;
  await prisma.$transaction(
    async (tx) => {
      for (const d of pending) {
        // Create paired reversal transaction
        await tx.transaction.create({
          data: {
            user_id: d.user_id,
            wallet_type: 'REFERRAL',
            type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL',
            reference_id: d.id,
            amount: new Decimal(d.amount),
            created_at: d.created_at,
            description: `Reversal of erroneous level-income correction (original tx ${d.id})`,
          },
        });

        // Credit REFERRAL wallet
        await tx.wallet.update({
          where: { user_id: d.user_id },
          data: { referral_balance: { increment: new Decimal(d.amount) } },
        });

        successCount++;
      }
    },
    { timeout: 120000 }
  );

  console.log(`✅ Applied ${successCount} reversals totalling ₹${total.toString()}.`);

  // Verify
  const postReversal = await prisma.transaction.count({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL' },
  });
  console.log(`Total LEVEL_INCOME_ADJUSTMENT_REVERSAL rows now in DB: ${postReversal}`);

  await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
