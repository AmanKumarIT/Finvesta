const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

async function main() {
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // Every LEVEL_INCOME_ADJUSTMENT_DEBIT ever
  const debits = await prisma.transaction.findMany({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT' },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`Total LEVEL_INCOME_ADJUSTMENT_DEBIT rows: ${debits.length}`);
  for (const d of debits) {
    console.log(`  [${fmt(d.created_at)}]  ${String(d.amount).padStart(10)}  ref=${d.reference_id}  ${d.user.full_name} <${d.user.email}>`);
    console.log(`     → ${d.description}`);
  }

  // Totals by user
  const byUser = new Map();
  for (const d of debits) {
    if (!byUser.has(d.user_id)) byUser.set(d.user_id, { name: d.user.full_name, email: d.user.email, total: 0, count: 0 });
    const e = byUser.get(d.user_id);
    e.total += Number(d.amount);
    e.count += 1;
  }
  console.log('\n### Per-user total of LEVEL_INCOME_ADJUSTMENT_DEBIT ###');
  for (const [id, e] of byUser) {
    console.log(`  ${e.name.padEnd(30)} <${e.email.padEnd(35)}> count=${e.count} total=${e.total.toFixed(4)}`);
  }

  // Also search for LEVEL_INCOME_ADJUSTMENT_CREDIT (counterpart)
  const credits = await prisma.transaction.findMany({
    where: { type: { in: ['LEVEL_INCOME_ADJUSTMENT_CREDIT', 'LEVEL_INCOME_ADJUSTMENT'] } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\nCounterpart CREDIT rows: ${credits.length}`);
  for (const c of credits.slice(0, 20)) {
    console.log(`  ${c.type} ${fmt(c.created_at)} ${c.amount} ${c.description}`);
  }

  // Search repo-wide for the code that creates these
  // (informational only)
  await prisma.$disconnect();
}
main().catch((e)=>{console.error(e); process.exit(1);});
