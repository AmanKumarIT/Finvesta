/** Additional probe: every NEGATIVE-impact or suspicious transaction in the last 2 days. */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

async function main() {
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

  // All transaction types that exist in window
  const byType = await prisma.transaction.groupBy({
    by: ['type', 'wallet_type'],
    where: { created_at: { gte: cutoff } },
    _count: { _all: true },
    _sum: { amount: true },
  });
  console.log('### Transaction type breakdown (last 3 days) ###');
  for (const r of byType) {
    console.log(`  ${r.type.padEnd(28)} ${String(r.wallet_type).padEnd(10)} count=${r._count._all.toString().padStart(5)}  sum=${r._sum.amount}`);
  }

  // Withdrawals in window
  const wds = await prisma.withdrawal.findMany({
    where: { created_at: { gte: cutoff } },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\n### Withdrawals in last 3 days: ${wds.length} ###`);
  for (const w of wds) {
    console.log(`  [${fmt(w.created_at)}] ${w.status.padEnd(10)} ${w.wallet_type.padEnd(10)} req=${w.requested_amount} chg=${w.admin_charge} net=${w.net_amount}  ${w.user.full_name}`);
  }

  // All wallet balances right now (quick snapshot)
  const wallets = await prisma.wallet.findMany({
    include: { user: { select: { full_name: true, email: true } } },
  });
  console.log(`\n### Current wallet balances (${wallets.length} users) ###`);
  // Show only non-zero or where ROI/REFERRAL < 0
  const suspicious = wallets.filter((w) =>
    Number(w.principal_balance) < 0 ||
    Number(w.roi_balance) < 0 ||
    Number(w.referral_balance) < 0
  );
  console.log(`Users with NEGATIVE wallet balances: ${suspicious.length}`);
  for (const w of suspicious) {
    console.log(`  ${w.user.full_name.padEnd(30)} P=${w.principal_balance}  R=${w.roi_balance}  Ref=${w.referral_balance}`);
  }

  // Principal snapshots for last 3 days
  const snapshots = await prisma.principalBalanceSnapshot.findMany({
    where: { snapshot_date: { in: ['2026-04-16', '2026-04-17', '2026-04-18'] } },
    orderBy: [{ snapshot_date: 'asc' }, { created_at: 'asc' }],
  });
  const byDate = {};
  for (const s of snapshots) {
    byDate[s.snapshot_date] = (byDate[s.snapshot_date] || 0) + 1;
  }
  console.log('\n### Principal snapshots count by date ###');
  console.log(byDate);

  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
