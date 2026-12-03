const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  const user = await p.user.findFirst({
    where: { full_name: { contains: 'Manan', mode: 'insensitive' } },
    select: { id: true, full_name: true, referral_code: true, created_at: true }
  });
  if (!user) { console.log('User not found'); return; }

  console.log('\n========== Manan Singh — ALL TIME REFERRAL INCOME ==========');
  console.log('Name:', user.full_name, '| Code:', user.referral_code);

  const wallet = await p.wallet.findUnique({ where: { user_id: user.id } });
  console.log('Referral Wallet Balance: Rs.' + wallet.referral_balance.toString());

  // Direct referrals
  const referrals = await p.user.findMany({
    where: { sponsor_id: user.id },
    select: { id: true, full_name: true, referral_code: true, created_at: true }
  });
  console.log('\n--- Direct Referrals (' + referrals.length + ') ---');
  for (const r of referrals) {
    const joined = new Date(r.created_at.getTime() + IST).toISOString().slice(0, 19) + ' IST';
    const deps = await p.deposit.findMany({ where: { user_id: r.id } });
    const totalDep = deps.reduce((s, d) => s + parseFloat(d.amount), 0);
    console.log('  ' + r.full_name + ' (' + r.referral_code + ') | Joined: ' + joined + ' | Deposits: Rs.' + totalDep);
  }

  // All referral transactions (by type)
  const refTxns = await p.transaction.findMany({
    where: { user_id: user.id, type: { in: ['REFERRAL', 'REFERRAL_BONUS', 'LEVEL_BONUS', 'LEVEL_INCOME'] } },
    orderBy: { created_at: 'asc' }
  });

  // Also check wallet_type = referral
  const refTxns2 = await p.transaction.findMany({
    where: { user_id: user.id, wallet_type: 'referral' },
    orderBy: { created_at: 'asc' }
  });

  // Merge unique
  const seen = new Set();
  const allRef = [];
  [...refTxns, ...refTxns2].forEach(t => {
    if (!seen.has(t.id)) { seen.add(t.id); allRef.push(t); }
  });
  allRef.sort((a, b) => a.created_at - b.created_at);

  const totalRefIncome = allRef.reduce((s, t) => s + parseFloat(t.amount), 0);
  console.log('\n--- ALL Referral Transactions (' + allRef.length + ') | Total: Rs.' + totalRefIncome.toFixed(2) + ' ---');

  const byDate = {};
  allRef.forEach(t => {
    const dateIST = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 10);
    if (!byDate[dateIST]) byDate[dateIST] = [];
    byDate[dateIST].push(t);
  });

  let running = 0;
  Object.keys(byDate).sort().forEach(date => {
    const txns = byDate[date];
    const dayTotal = txns.reduce((s, t) => s + parseFloat(t.amount), 0);
    running += dayTotal;
    console.log('  ' + date + ': Rs.' + dayTotal.toFixed(2) + ' (' + txns.length + ' txn) | cumulative: Rs.' + running.toFixed(2));
    txns.forEach(t => {
      const time = new Date(t.created_at.getTime() + IST).toISOString().slice(11, 19);
      console.log('    ' + time + ' | Rs.' + t.amount + ' | type: ' + t.type + ' | ' + (t.description || 'no desc'));
    });
  });

  // Referral withdrawals
  const refWith = await p.withdrawal.findMany({
    where: { user_id: user.id, wallet_type: 'referral' },
    orderBy: { created_at: 'asc' }
  });
  const totalRefWith = refWith.reduce((s, w) => s + parseFloat(w.net_amount), 0);
  console.log('\n--- Referral Withdrawals (' + refWith.length + ') | Total Net: Rs.' + totalRefWith.toFixed(2) + ' ---');
  refWith.forEach((w, i) => {
    const created = new Date(w.created_at.getTime() + IST).toISOString().slice(0, 19) + ' IST';
    console.log('  ' + (i + 1) + '. Req: Rs.' + w.requested_amount + ' | Charge: Rs.' + w.admin_charge + ' | Net: Rs.' + w.net_amount + ' | Status: ' + w.status + ' | ' + created);
  });

  console.log('\n--- Summary ---');
  console.log('Total referral income (txns): Rs.' + totalRefIncome.toFixed(2));
  console.log('Current referral balance: Rs.' + wallet.referral_balance.toString());
  console.log('Referral withdrawn: Rs.' + totalRefWith.toFixed(2));
  console.log('Accounted (balance + withdrawn): Rs.' + (parseFloat(wallet.referral_balance) + totalRefWith).toFixed(2));
  console.log('==========================================================\n');
}

main().catch(console.error).finally(() => p.$disconnect());
