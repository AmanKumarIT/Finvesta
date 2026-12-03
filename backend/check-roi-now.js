const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function main() {
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setUTCHours(0, 0, 0, 0);

  // IST offset: UTC+5:30
  const istOffset = 5.5 * 60 * 60 * 1000;
  const nowIST = new Date(now.getTime() + istOffset);

  // Last 5 ROI transactions
  const lastRoi = await prisma.transaction.findMany({
    where: { type: 'ROI' },
    orderBy: { created_at: 'desc' },
    take: 5,
    select: { id: true, user_id: true, amount: true, created_at: true }
  });

  // Eligible deposits (missed ROI today)
  const eligible = await prisma.deposit.count({
    where: { is_active: true, last_roi_at: { lt: todayStart } }
  });

  const totalActive = await prisma.deposit.count({ where: { is_active: true } });

  const todayRoi = await prisma.transaction.count({
    where: { type: 'ROI', created_at: { gte: todayStart } }
  });

  // last_roi_at for a few deposits
  const sampleDeposits = await prisma.deposit.findMany({
    where: { is_active: true },
    take: 5,
    select: { id: true, amount: true, last_roi_at: true, user: { select: { full_name: true } } }
  });

  console.log('=== ROI STATUS ===');
  console.log('Now UTC  :', now.toISOString());
  console.log('Now IST  :', nowIST.toISOString().replace('T', ' ').slice(0, 19), '+05:30');
  console.log('Today start (UTC midnight):', todayStart.toISOString());
  console.log('');
  console.log('Active deposits          :', totalActive);
  console.log('ROI credits today        :', todayRoi);
  console.log('Still eligible (no ROI today):', eligible);
  console.log('');
  console.log('--- Sample active deposits (last_roi_at) ---');
  sampleDeposits.forEach(d => {
    console.log(' ', d.user.full_name.padEnd(20), '| amount:', d.amount.toString().padStart(8), '| last_roi_at:', d.last_roi_at ? d.last_roi_at.toISOString() : 'NEVER');
  });
  console.log('');
  console.log('--- Last 5 ROI transactions ---');
  lastRoi.forEach(t => {
    const tIST = new Date(t.created_at.getTime() + istOffset);
    console.log(' ', tIST.toISOString().replace('T', ' ').slice(0, 19), 'IST | user:', t.user_id.slice(0, 8), '| amount:', t.amount.toString());
  });
}

main().catch(console.error).finally(() => prisma.$disconnect());
