/**
 * Permanently delete the paired LEVEL_INCOME_ADJUSTMENT_DEBIT + _REVERSAL rows
 * from the Transaction table. Safe because every DEBIT has a matching REVERSAL
 * with identical amount and timestamp, so net wallet effect is already zero.
 *
 * Usage:
 *   node diagnostics/purge-level-income-adjustment.js        # dry run
 *   node diagnostics/purge-level-income-adjustment.js --apply
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

const APPLY = process.argv.includes('--apply');

(async () => {
  const debits = await prisma.transaction.findMany({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT' },
  });
  const reversals = await prisma.transaction.findMany({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL' },
  });

  console.log(`DEBIT rows: ${debits.length}`);
  console.log(`REVERSAL rows: ${reversals.length}`);

  const revByRef = new Map(reversals.map((r) => [r.reference_id, r]));
  const toDelete = [];
  const unpaired = [];
  for (const d of debits) {
    const r = revByRef.get(d.id);
    if (!r) {
      unpaired.push(d);
      continue;
    }
    if (String(d.amount) !== String(r.amount)) {
      console.error(`AMOUNT MISMATCH for debit ${d.id} — aborting`);
      process.exit(1);
    }
    toDelete.push(d.id, r.id);
  }
  if (unpaired.length > 0) {
    console.error(`UNPAIRED debits found (${unpaired.length}) — aborting. They must be reversed first.`);
    for (const d of unpaired) console.error(`  ${d.id} ${d.amount} ${d.created_at}`);
    process.exit(1);
  }

  console.log(`\nWill delete ${toDelete.length} rows (${debits.length} DEBIT + ${reversals.length} REVERSAL).`);
  if (!APPLY) {
    console.log('DRY RUN. Re-run with --apply to execute deletion.');
    await prisma.$disconnect();
    return;
  }

  const result = await prisma.transaction.deleteMany({
    where: { id: { in: toDelete } },
  });
  console.log(`Deleted ${result.count} rows.`);

  // Sanity check
  const remaining = await prisma.transaction.count({
    where: { type: { in: ['LEVEL_INCOME_ADJUSTMENT_DEBIT', 'LEVEL_INCOME_ADJUSTMENT_REVERSAL'] } },
  });
  console.log(`Remaining LEVEL_INCOME_ADJUSTMENT_* rows: ${remaining} (expected 0)`);

  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
