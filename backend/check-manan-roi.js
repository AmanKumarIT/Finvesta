const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  const user = await p.user.findFirst({
    where: { full_name: { contains: 'Manan', mode: 'insensitive' } },
    select: { id: true, full_name: true, referral_code: true, created_at: true }
  });
  if (!user) { console.log('User not found'); return; }

  const joinedIST = new Date(user.created_at.getTime() + IST).toISOString().slice(0,10);
  console.log('\n=== Manan Singh ROI Status ===');
  console.log('Name:', user.full_name, '| Code:', user.referral_code, '| Joined (IST):', joinedIST);

  const wallet = await p.wallet.findUnique({ where: { user_id: user.id } });
  console.log('Wallet — Principal:', wallet.principal_balance.toString(), '| ROI:', wallet.roi_balance.toString(), '| Referral:', wallet.referral_balance.toString());

  const deposits = await p.deposit.findMany({ where: { user_id: user.id } });
  const totalDeposit = deposits.reduce((s, d) => s + parseFloat(d.amount), 0);
  console.log('\nDeposits:', deposits.length, '| Total:', totalDeposit);
  deposits.forEach(d => {
    const lra = d.last_roi_at ? new Date(d.last_roi_at.getTime() + IST).toISOString().slice(0,19) + ' IST' : 'NEVER';
    console.log('  ₹' + d.amount + ' | active:', d.is_active, '| last_roi_at:', lra);
  });

  const roiTxns = await p.transaction.findMany({
    where: { user_id: user.id, type: 'ROI' },
    orderBy: { created_at: 'desc' },
    take: 15
  });
  const totalROI = roiTxns.reduce((s, t) => s + parseFloat(t.amount), 0);
  console.log('\nROI transactions (last 15) — total:', totalROI.toFixed(2));
  roiTxns.forEach(t => {
    const ist = new Date(t.created_at.getTime() + IST).toISOString().slice(0,19) + ' IST';
    console.log(' ', ist, '| ₹' + t.amount);
  });

  // Days since joining
  const daysSince = Math.floor((Date.now() - user.created_at.getTime()) / (86400000));
  const expectedROI = (totalDeposit * 0.01 * daysSince).toFixed(2);
  const actualROI = wallet.roi_balance.toString();
  console.log('\nDays since joining:', daysSince);
  console.log('Expected total ROI (approx):', expectedROI);
  console.log('Actual ROI balance:', actualROI);
  console.log('Today IST ROI received:', roiTxns.filter(t => {
    const d = new Date(t.created_at.getTime() + IST).toISOString().slice(0,10);
    return d === new Date(Date.now() + IST).toISOString().slice(0,10);
  }).reduce((s,t) => s + parseFloat(t.amount), 0).toFixed(2));
}

main().catch(console.error).finally(() => p.$disconnect());
