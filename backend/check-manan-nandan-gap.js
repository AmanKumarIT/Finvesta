const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  // Find both users
  const manan = await p.user.findFirst({ where: { full_name: { contains: 'Manan', mode: 'insensitive' } } });
  const nandan = await p.user.findFirst({ where: { full_name: { contains: 'Nandan', mode: 'insensitive' } } });

  if (!nandan) { console.log('Nandan not found'); return; }

  console.log('\n=== Nandan Kumar Info ===');
  console.log('Name:', nandan.full_name, '| Code:', nandan.referral_code);
  console.log('Sponsor ID:', nandan.sponsor_id);
  console.log('Manan ID:', manan.id);
  console.log('Is Manan the sponsor?', nandan.sponsor_id === manan.id);

  // Nandan's deposits
  const deps = await p.deposit.findMany({ where: { user_id: nandan.id }, orderBy: { created_at: 'asc' } });
  console.log('\n--- Nandan Deposits ---');
  deps.forEach((d, i) => {
    const created = new Date(d.created_at.getTime() + IST).toISOString().slice(0, 19) + ' IST';
    const lra = d.last_roi_at ? new Date(d.last_roi_at.getTime() + IST).toISOString().slice(0, 19) + ' IST' : 'NEVER';
    console.log(`  ${i + 1}. Rs.${d.amount} | active: ${d.is_active} | source: ${d.source || 'regular'} | created: ${created} | last_roi_at: ${lra}`);
  });

  // Nandan's ALL transactions
  const allTxns = await p.transaction.findMany({ where: { user_id: nandan.id }, orderBy: { created_at: 'asc' } });
  console.log('\n--- Nandan ALL Transactions (' + allTxns.length + ') ---');
  allTxns.forEach(t => {
    const d = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 19);
    console.log(`  ${d} | ${t.type} | ${t.wallet_type} | Rs.${t.amount} | ${t.description || ''}`);
  });

  // Nandan's ROI txns specifically
  const roiTxns = allTxns.filter(t => t.type === 'ROI');
  console.log('\n--- Nandan ROI Summary ---');
  console.log('Total ROI txns:', roiTxns.length);
  const totalROI = roiTxns.reduce((s, t) => s + parseFloat(t.amount), 0);
  console.log('Total ROI amount: Rs.' + totalROI.toFixed(2));

  // What Manan SHOULD have received as L1 (25% of each Nandan ROI)
  console.log('\n--- Expected L1 Commission for Manan (25% of Nandan ROI) ---');
  let expectedTotal = 0;
  roiTxns.forEach(t => {
    const d = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 10);
    const commission = parseFloat(t.amount) * 0.25;
    expectedTotal += commission;
    console.log(`  ${d}: Nandan ROI Rs.${t.amount} -> Manan should get Rs.${commission.toFixed(2)}`);
  });
  console.log('Expected total L1 commission: Rs.' + expectedTotal.toFixed(2));

  // Also check: 5% DIRECT_BONUS on deposit
  const totalDep = deps.reduce((s, d) => s + parseFloat(d.amount), 0);
  const expectedDirectBonus = totalDep * 0.05;
  console.log('\nExpected DIRECT_BONUS (5% of Rs.' + totalDep + '): Rs.' + expectedDirectBonus.toFixed(2));

  // What Manan ACTUALLY received from referrals
  const mananRefTxns = await p.transaction.findMany({
    where: { user_id: manan.id, wallet_type: 'REFERRAL' },
    orderBy: { created_at: 'asc' }
  });
  console.log('\n--- Manan ACTUAL Referral Transactions ---');
  let actualTotal = 0;
  mananRefTxns.forEach(t => {
    const d = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 19);
    console.log(`  ${d} | ${t.type} | Rs.${t.amount} | ${t.description || ''}`);
    actualTotal += parseFloat(t.amount);
  });
  console.log('Actual total: Rs.' + actualTotal.toFixed(2));

  console.log('\n--- GAP ANALYSIS ---');
  console.log('Expected DIRECT_BONUS: Rs.' + expectedDirectBonus.toFixed(2));
  console.log('Expected L1_COMMISSION: Rs.' + expectedTotal.toFixed(2));
  console.log('Expected total: Rs.' + (expectedDirectBonus + expectedTotal).toFixed(2));
  console.log('Actual total: Rs.' + actualTotal.toFixed(2));
  console.log('Missing: Rs.' + (expectedDirectBonus + expectedTotal - actualTotal).toFixed(2));
}

main().catch(console.error).finally(() => p.$disconnect());
