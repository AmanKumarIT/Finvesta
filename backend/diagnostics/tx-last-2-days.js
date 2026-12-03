require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

(async () => {
  const cutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

  const byType = await prisma.transaction.groupBy({
    by: ['type', 'wallet_type'],
    where: { created_at: { gte: cutoff } },
    _count: { _all: true },
    _sum: { amount: true },
  });
  byType.sort((a, b) => b._count._all - a._count._all);
  console.log(`=== Transaction breakdown (since ${fmt(cutoff)}) ===`);
  let grand = 0;
  for (const r of byType) {
    console.log(`  ${r.type.padEnd(32)} ${String(r.wallet_type).padEnd(12)} count=${String(r._count._all).padStart(5)}  sum=${r._sum.amount}`);
    grand += Number(r._sum.amount || 0);
  }
  console.log(`  TOTAL rows: ${byType.reduce((s,r)=>s+r._count._all,0)}   grand_sum=₹${grand.toFixed(2)}`);

  // Spot-check the reversal rows applied earlier
  const reversals = await prisma.transaction.count({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL', created_at: { gte: cutoff } },
  });
  const debits = await prisma.transaction.count({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT', created_at: { gte: cutoff } },
  });
  console.log(`\nReversal pairs still balanced: DEBIT=${debits}  REVERSAL=${reversals}`);

  // Users registered in last 2 days (regression check)
  const newUsers = await prisma.user.findMany({
    where: { created_at: { gte: cutoff } },
    select: { id: true, full_name: true, email: true, referral_code: true, sponsor_id: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\n=== New registrations in last 2 days: ${newUsers.length} ===`);
  for (const u of newUsers) {
    console.log(`  [${fmt(u.created_at)}]  ${u.referral_code}  ${u.full_name}  <${u.email}>  sponsor=${u.sponsor_id || '-'}`);
  }

  // Newest 25 transactions overall (tail view)
  const latest = await prisma.transaction.findMany({
    where: { created_at: { gte: cutoff } },
    orderBy: { created_at: 'desc' },
    take: 25,
    include: { user: { select: { full_name: true } } },
  });
  console.log(`\n=== Last 25 transactions ===`);
  for (const t of latest) {
    console.log(`  [${fmt(t.created_at)}] ${t.type.padEnd(30)} ${String(t.wallet_type).padEnd(10)} ${String(t.amount).padStart(12)}  ${t.user.full_name}`);
  }

  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
