const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const istOffset = 5.5 * 60 * 60 * 1000;

  // The cron fires at 31 18 * * * UTC = 12:01 AM IST
  // March 15 12:01 AM IST = 2026-03-14T18:31:00Z UTC
  // Give a 10-min window to catch all batch transactions
  const cronStart = new Date('2026-03-14T18:30:00.000Z');
  const cronEnd   = new Date('2026-03-14T18:45:00.000Z');

  // Transactions from this exact run
  const roiTxns = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: cronStart, lte: cronEnd } },
    include: { user: { select: { full_name: true, referral_code: true } } },
    orderBy: { created_at: 'asc' }
  });

  // All active deposits
  const deposits = await prisma.deposit.findMany({
    where: { is_active: true },
    include: { user: { select: { full_name: true, referral_code: true } } }
  });

  // Map user_id → credited amount in this run
  const credited = {};
  roiTxns.forEach(t => {
    credited[t.user_id] = (credited[t.user_id] || 0) + parseFloat(t.amount);
  });

  // Map user_id → total deposit amount
  const depositByUser = {};
  deposits.forEach(d => {
    if (!depositByUser[d.user_id]) depositByUser[d.user_id] = { name: d.user.full_name, code: d.user.referral_code, total: 0 };
    depositByUser[d.user_id].total += parseFloat(d.amount);
  });

  console.log(`\n=== ROI RUN: March 15, 2026 @ 12:01 AM IST ===`);
  console.log(`Window: ${cronStart.toISOString()} → ${cronEnd.toISOString()}`);
  console.log(`Total ROI transactions found in this window: ${roiTxns.length}\n`);

  console.log('--- Per-User Check ---');
  console.log('Name'.padEnd(22), 'Code'.padEnd(10), 'Deposit'.padStart(10), 'Expected ROI'.padStart(14), 'Got ROI'.padStart(10), 'Status');
  console.log('-'.repeat(80));

  let missed = 0;
  for (const [userId, info] of Object.entries(depositByUser)) {
    const expected = (info.total * 0.01).toFixed(2);
    const got = (credited[userId] || 0).toFixed(2);
    const status = credited[userId] ? (Math.abs(parseFloat(expected) - parseFloat(got)) < 0.01 ? '✅ OK' : '⚠️ WRONG AMT') : '❌ MISSED';
    if (!credited[userId]) missed++;
    console.log(info.name.padEnd(22), info.code.padEnd(10), ('₹'+info.total).padStart(10), ('₹'+expected).padStart(14), ('₹'+got).padStart(10), status);
  }

  console.log('-'.repeat(80));
  console.log(`\nMissed: ${missed} | Credited: ${roiTxns.length}`);

  if (roiTxns.length === 0) {
    console.log('\n⚠️  NO ROI TRANSACTIONS FOUND IN 12:01 AM IST WINDOW');
    // Check broader window
    const todayStart = new Date('2026-03-14T00:00:00.000Z');
    const allToday = await prisma.transaction.findMany({
      where: { type: 'ROI', created_at: { gte: todayStart } },
      orderBy: { created_at: 'desc' },
      take: 5,
      select: { created_at: true, amount: true, user_id: true }
    });
    console.log('\nLast 5 ROI transactions ever:');
    allToday.forEach(t => {
      const tIST = new Date(t.created_at.getTime() + istOffset);
      console.log(' ', tIST.toISOString().slice(0,19), 'IST | user:', t.user_id.slice(0,8), '| ₹'+t.amount);
    });
  }
}

main().catch(console.error).finally(() => prisma.$disconnect());
