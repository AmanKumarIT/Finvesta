/**
 * One-off corrective: remove DUPLICATE backfilled level-commission rows and
 * reverse their (equal) wallet over-credit.
 *
 * Background: two interrupted runs of the level-commission backfill (per-ROI
 * writes) hit a lost-commit-ack + retry race that re-wrote a handful of rows.
 * Each duplicate row was created in the same transaction as its wallet
 * increment, so a duplicate row == a duplicate referral_balance increment. This
 * keeps exactly one row per (reference_id, user_id, type) and decrements each
 * affected wallet by the removed amount.
 *
 * Idempotent: re-running after a successful fix finds no duplicates and is a
 * no-op. Read-only unless --confirm is passed.
 *
 *   node backend/diagnostics/fix-duplicate-level-commissions.js [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--confirm]
 */
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const CommissionService = require('../src/services/CommissionService');

function parseDateParts(s) {
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`Invalid date: ${s}`);
  return { y, m, d };
}
function dayBounds(s) {
  const { y, m, d } = parseDateParts(s);
  const start = new Date(Date.UTC(y, m - 1, d, -5, -30, 0, 0));
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}
function readArg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function isBackfilledRow(row) {
  // Backfill rows carry corrected_amount and a null description; live rows carry
  // a human description and no corrected_amount.
  return row.corrected_amount != null || row.description == null;
}

async function main() {
  const from = readArg('--from', '2026-05-31');
  const to = readArg('--to', '2026-06-04');
  const confirm = process.argv.includes('--confirm');

  const { start } = dayBounds(from);
  const { end } = dayBounds(to);

  console.log('='.repeat(78));
  console.log('Fix duplicate backfilled level commissions');
  console.log(`Window: ${from} .. ${to}   |   Mode: ${confirm ? 'CONFIRMED (writing)' : 'DRY RUN'}`);
  console.log('='.repeat(78));

  const rois = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: start, lt: end } },
    select: { id: true },
  });
  const roiIds = rois.map((r) => r.id);
  if (roiIds.length === 0) {
    console.log('No ROI transactions in window.');
    return;
  }

  const comm = await prisma.transaction.findMany({
    where: { type: { in: CommissionService.getAllCommissionTypes() }, reference_id: { in: roiIds } },
    select: { id: true, user_id: true, reference_id: true, type: true, amount: true, corrected_amount: true, description: true },
  });

  const groups = new Map();
  for (const c of comm) {
    const k = `${c.reference_id}|${c.user_id}|${c.type}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }

  const toDelete = [];            // rows to remove
  const decByUser = new Map();    // user_id -> Decimal amount to decrement
  for (const [key, rows] of groups) {
    if (rows.length <= 1) continue;
    // Keep exactly one row: prefer a LIVE row if present (never delete live
    // credits), otherwise the lexicographically smallest id (deterministic).
    rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const liveRows = rows.filter((r) => !isBackfilledRow(r));
    const keep = liveRows.length ? liveRows[0] : rows[0];
    for (const r of rows) {
      if (r.id === keep.id) continue;
      if (!isBackfilledRow(r)) {
        console.warn(`  WARNING: would skip a LIVE duplicate row ${r.id} in ${key} — leaving it for manual review`);
        continue; // never auto-delete a live row
      }
      toDelete.push({ id: r.id, user_id: r.user_id, amount: new Decimal(r.amount), key });
      decByUser.set(r.user_id, (decByUser.get(r.user_id) || new Decimal(0)).add(r.amount));
    }
  }

  console.log(`\nDuplicate groups: ${[...groups.values()].filter((r) => r.length > 1).length}`);
  console.log(`Rows to delete:   ${toDelete.length}`);
  for (const d of toDelete) console.log(`  - delete tx ${d.id}  user=${d.user_id}  amount=${d.amount.toFixed(2)}  [${d.key}]`);
  console.log('Wallet decrements:');
  let totalDec = new Decimal(0);
  for (const [u, amt] of decByUser) { console.log(`  - user ${u}: -${amt.toFixed(2)}`); totalDec = totalDec.add(amt); }
  console.log(`Total reversed:   ${totalDec.toFixed(2)}`);

  if (toDelete.length === 0) {
    console.log('\nNo duplicates — nothing to fix.');
    return;
  }
  if (!confirm) {
    console.log('\nDRY RUN — re-run with --confirm to delete the rows and reverse the over-credit.');
    return;
  }

  await prisma.$transaction(async (tx) => {
    await tx.transaction.deleteMany({ where: { id: { in: toDelete.map((d) => d.id) } } });
    for (const [userId, amt] of decByUser) {
      await tx.wallet.update({ where: { user_id: userId }, data: { referral_balance: { decrement: amt } } });
    }
  }, { timeout: 60000 });

  console.log(`\nAPPLIED — deleted ${toDelete.length} duplicate rows, reversed ${totalDec.toFixed(2)} across ${decByUser.size} wallet(s).`);
}

main()
  .catch((err) => { console.error('FATAL:', err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
