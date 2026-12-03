const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  const user = await p.user.findFirst({
    where: { full_name: { contains: 'Manan', mode: 'insensitive' } },
    select: { id: true, full_name: true, referral_code: true, created_at: true }
  });
  if (!user) { console.log('User not found'); return; }

  const joinedIST = new Date(user.created_at.getTime() + IST).toISOString().slice(0, 10);
  console.log('\n========== Manan Singh — ALL TIME ROI DATA ==========');
  console.log('Name:', user.full_name, '| Code:', user.referral_code, '| Joined (IST):', joinedIST);

  // Wallet balances
  const wallet = await p.wallet.findUnique({ where: { user_id: user.id } });
  console.log('\n--- Wallet Balances ---');
  console.log('Principal:', wallet.principal_balance.toString());
  console.log('ROI:', wallet.roi_balance.toString());
  console.log('Referral:', wallet.referral_balance.toString());

  // All deposits
  const deposits = await p.deposit.findMany({ where: { user_id: user.id }, orderBy: { created_at: 'asc' } });
  const totalDeposit = deposits.reduce((s, d) => s + parseFloat(d.amount), 0);
  console.log('\n--- Deposits (' + deposits.length + ') | Total: ₹' + totalDeposit + ' ---');
  deposits.forEach((d, i) => {
    const created = new Date(d.created_at.getTime() + IST).toISOString().slice(0, 19) + ' IST';
    const lra = d.last_roi_at ? new Date(d.last_roi_at.getTime() + IST).toISOString().slice(0, 19) + ' IST' : 'NEVER';
    console.log(`  ${i + 1}. ₹${d.amount} | active: ${d.is_active} | source: ${d.source || 'regular'} | created: ${created} | last_roi_at: ${lra}`);
  });

  // ALL ROI transactions
  const roiTxns = await p.transaction.findMany({
    where: { user_id: user.id, type: 'ROI' },
    orderBy: { created_at: 'asc' }
  });
  const totalROIFromTxns = roiTxns.reduce((s, t) => s + parseFloat(t.amount), 0);
  console.log('\n--- ALL ROI Transactions (' + roiTxns.length + ') | Total: ₹' + totalROIFromTxns.toFixed(2) + ' ---');

  // Group by date
  const byDate = {};
  roiTxns.forEach(t => {
    const dateIST = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 10);
    if (!byDate[dateIST]) byDate[dateIST] = { count: 0, total: 0, txns: [] };
    byDate[dateIST].count++;
    byDate[dateIST].total += parseFloat(t.amount);
    byDate[dateIST].txns.push(t);
  });

  let runningTotal = 0;
  Object.keys(byDate).sort().forEach(date => {
    const d = byDate[date];
    runningTotal += d.total;
    console.log(`  ${date}: ₹${d.total.toFixed(2)} (${d.count} txn${d.count > 1 ? 's' : ''}) | cumulative: ₹${runningTotal.toFixed(2)}`);
  });

  // All ROI withdrawals
  const roiWithdrawals = await p.withdrawal.findMany({
    where: { user_id: user.id, wallet_type: 'roi' },
    orderBy: { created_at: 'asc' }
  });
  const totalWithdrawn = roiWithdrawals.reduce((s, w) => s + parseFloat(w.net_amount), 0);
  console.log('\n--- ROI Withdrawals (' + roiWithdrawals.length + ') | Total Net: ₹' + totalWithdrawn.toFixed(2) + ' ---');
  roiWithdrawals.forEach((w, i) => {
    const created = new Date(w.created_at.getTime() + IST).toISOString().slice(0, 19) + ' IST';
    console.log(`  ${i + 1}. Requested: ₹${w.requested_amount} | Charge: ₹${w.admin_charge} | Net: ₹${w.net_amount} | Status: ${w.status} | ${created}`);
  });

  // Principal snapshots
  const snapshots = await p.principalBalanceSnapshot.findMany({
    where: { user_id: user.id },
    orderBy: { snapshot_date: 'asc' }
  });
  if (snapshots.length > 0) {
    console.log('\n--- Principal Snapshots (' + snapshots.length + ') ---');
    snapshots.forEach((s, i) => {
      console.log(`  ${i + 1}. ${s.snapshot_date} | Principal: ₹${s.principal_balance} | Deposits: ₹${s.total_deposits} | Active: ${s.num_active_deposits}`);
    });
  }

  // Summary
  const daysSince = Math.floor((Date.now() - user.created_at.getTime()) / 86400000);
  const expectedROI = totalDeposit * 0.01 * daysSince;
  console.log('\n--- Summary ---');
  console.log('Days since joining:', daysSince);
  console.log('Total deposited: ₹' + totalDeposit);
  console.log('Expected ROI (1%/day × days):', '₹' + expectedROI.toFixed(2));
  console.log('Actual ROI received (sum of txns):', '₹' + totalROIFromTxns.toFixed(2));
  console.log('Current ROI wallet balance:', '₹' + wallet.roi_balance.toString());
  console.log('ROI withdrawn:', '₹' + totalWithdrawn.toFixed(2));
  console.log('ROI accounted (balance + withdrawn):', '₹' + (parseFloat(wallet.roi_balance) + totalWithdrawn).toFixed(2));
  console.log('================================================\n');
}

main().catch(console.error).finally(() => p.$disconnect());
