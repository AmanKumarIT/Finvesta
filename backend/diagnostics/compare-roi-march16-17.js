/**
 * Deep comparison: March 16 vs March 17 ROI delivery
 * Check if ROI was actually credited vs only referral commissions
 */
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

function istStr(d) { return new Date(d.getTime() + IST).toISOString().slice(0, 19) + ' IST'; }
function getISTDate(d) { return new Date(d.getTime() + IST).toISOString().split('T')[0]; }

async function main() {
  // 1. ROI RUNS comparison
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║    DEEP ROI COMPARISON: MARCH 16 vs MARCH 17           ║');
  console.log('╚══════════════════════════════════════════════════════════╝\n');

  const runs = await p.roiRun.findMany({ orderBy: { executed_at: 'desc' }, take: 10 });
  console.log('=== ROI RUN RECORDS ===');
  for (const r of runs) {
    console.log(`  ${r.run_date} | ${r.status} | executed: ${istStr(r.executed_at)}`);
  }

  // 2. All transactions for March 16 and 17
  // March 16 IST = 2026-03-15T18:30 UTC to 2026-03-16T18:30 UTC
  // March 17 IST = 2026-03-16T18:30 UTC to 2026-03-17T18:30 UTC
  const mar16Start = new Date('2026-03-15T18:30:00.000Z');
  const mar16End   = new Date('2026-03-16T18:30:00.000Z');
  const mar17Start = new Date('2026-03-16T18:30:00.000Z');
  const mar17End   = new Date('2026-03-17T18:30:00.000Z');

  const tx16 = await p.transaction.findMany({
    where: { created_at: { gte: mar16Start, lt: mar16End } },
    include: { user: { select: { full_name: true } } },
    orderBy: { created_at: 'asc' }
  });

  const tx17 = await p.transaction.findMany({
    where: { created_at: { gte: mar17Start, lt: mar17End } },
    include: { user: { select: { full_name: true } } },
    orderBy: { created_at: 'asc' }
  });

  // Categorize by type
  function categorize(txList) {
    const roi = txList.filter(t => t.type === 'ROI');
    const l1 = txList.filter(t => t.type === 'L1_COMMISSION');
    const l2 = txList.filter(t => t.type === 'L2_COMMISSION');
    const l3 = txList.filter(t => t.type === 'L3_COMMISSION');
    const other = txList.filter(t => !['ROI','L1_COMMISSION','L2_COMMISSION','L3_COMMISSION'].includes(t.type));
    return { roi, l1, l2, l3, other };
  }

  function sumAmount(arr) {
    return arr.reduce((s, t) => s + parseFloat(t.amount), 0);
  }

  const cat16 = categorize(tx16);
  const cat17 = categorize(tx17);

  console.log('\n=== MARCH 16 TRANSACTION SUMMARY ===');
  console.log(`  Total transactions: ${tx16.length}`);
  console.log(`  ROI transactions:          ${cat16.roi.length}  total: ₹${sumAmount(cat16.roi).toFixed(2)}`);
  console.log(`  L1_COMMISSION transactions: ${cat16.l1.length}  total: ₹${sumAmount(cat16.l1).toFixed(2)}`);
  console.log(`  L2_COMMISSION transactions: ${cat16.l2.length}  total: ₹${sumAmount(cat16.l2).toFixed(2)}`);
  console.log(`  L3_COMMISSION transactions: ${cat16.l3.length}  total: ₹${sumAmount(cat16.l3).toFixed(2)}`);
  console.log(`  Other transactions:         ${cat16.other.length}  total: ₹${sumAmount(cat16.other).toFixed(2)}`);

  console.log('\n=== MARCH 17 TRANSACTION SUMMARY ===');
  console.log(`  Total transactions: ${tx17.length}`);
  console.log(`  ROI transactions:          ${cat17.roi.length}  total: ₹${sumAmount(cat17.roi).toFixed(2)}`);
  console.log(`  L1_COMMISSION transactions: ${cat17.l1.length}  total: ₹${sumAmount(cat17.l1).toFixed(2)}`);
  console.log(`  L2_COMMISSION transactions: ${cat17.l2.length}  total: ₹${sumAmount(cat17.l2).toFixed(2)}`);
  console.log(`  L3_COMMISSION transactions: ${cat17.l3.length}  total: ₹${sumAmount(cat17.l3).toFixed(2)}`);
  console.log(`  Other transactions:         ${cat17.other.length}  total: ₹${sumAmount(cat17.other).toFixed(2)}`);

  // 3. Per-User ROI comparison
  console.log('\n=== PER-USER ROI COMPARISON (March 16 vs March 17) ===');
  console.log('User Name                | Mar 16 ROI   | Mar 17 ROI   | Mar 16 Ref   | Mar 17 Ref   | ');

  const allUsers = await p.user.findMany({
    include: { wallet: true, deposits: { where: { is_active: true } } },
    orderBy: { full_name: 'asc' }
  });

  for (const u of allUsers) {
    const roi16 = cat16.roi.filter(t => t.user_id === u.id);
    const roi17 = cat17.roi.filter(t => t.user_id === u.id);
    const ref16 = [...cat16.l1, ...cat16.l2, ...cat16.l3].filter(t => t.user_id === u.id);
    const ref17 = [...cat17.l1, ...cat17.l2, ...cat17.l3].filter(t => t.user_id === u.id);

    const r16 = sumAmount(roi16);
    const r17 = sumAmount(roi17);
    const rf16 = sumAmount(ref16);
    const rf17 = sumAmount(ref17);

    if (r16 > 0 || r17 > 0 || rf16 > 0 || rf17 > 0) {
      const name = u.full_name.padEnd(24);
      const flag = (r16 > 0 && r17 === 0) ? ' ⚠️ ROI MISSING on 17!' : '';
      console.log(`  ${name} | ₹${r16.toFixed(2).padStart(10)} | ₹${r17.toFixed(2).padStart(10)} | ₹${rf16.toFixed(2).padStart(10)} | ₹${rf17.toFixed(2).padStart(10)} |${flag}`);
    }
  }

  // 4. Detailed March 17 transaction listing
  console.log('\n=== ALL MARCH 17 TRANSACTIONS (DETAIL) ===');
  for (const t of tx17) {
    console.log(`  ${t.user.full_name.padEnd(20)} | ${t.type.padEnd(15)} | ₹${parseFloat(t.amount).toFixed(2).padStart(10)} | ${t.wallet_type.padEnd(8)} | ${istStr(t.created_at)} | ${t.description || ''}`);
  }

  // 5. Detailed March 16 transaction listing
  console.log('\n=== ALL MARCH 16 TRANSACTIONS (DETAIL) ===');
  for (const t of tx16) {
    console.log(`  ${t.user.full_name.padEnd(20)} | ${t.type.padEnd(15)} | ₹${parseFloat(t.amount).toFixed(2).padStart(10)} | ${t.wallet_type.padEnd(8)} | ${istStr(t.created_at)} | ${t.description || ''}`);
  }

  // 6. Snapshots comparison
  console.log('\n=== SNAPSHOTS COMPARISON ===');
  const snap16 = await p.principalBalanceSnapshot.findMany({
    where: { snapshot_date: '2026-03-16' },
    include: { user: { select: { full_name: true } } },
    orderBy: { user: { full_name: 'asc' } }
  });
  const snap17 = await p.principalBalanceSnapshot.findMany({
    where: { snapshot_date: '2026-03-17' },
    include: { user: { select: { full_name: true } } },
    orderBy: { user: { full_name: 'asc' } }
  });

  console.log(`  March 16 snapshots: ${snap16.length}`);
  console.log(`  March 17 snapshots: ${snap17.length}`);

  console.log('\n  User Name              | Snap 16 Principal | Snap 17 Principal | Snap 16 Deposits | Snap 17 Deposits | Active16 | Active17');
  for (const s17 of snap17) {
    const s16 = snap16.find(s => s.user_id === s17.user_id);
    const name = s17.user.full_name.padEnd(24);
    const p16 = s16 ? parseFloat(s16.principal_balance).toFixed(0).padStart(10) : 'N/A'.padStart(10);
    const p17 = parseFloat(s17.principal_balance).toFixed(0).padStart(10);
    const d16 = s16 ? parseFloat(s16.total_deposits).toFixed(0).padStart(10) : 'N/A'.padStart(10);
    const d17 = parseFloat(s17.total_deposits).toFixed(0).padStart(10);
    const a16 = s16 ? String(s16.num_active_deposits).padStart(5) : 'N/A'.padStart(5);
    const a17 = String(s17.num_active_deposits).padStart(5);
    console.log(`  ${name} | ${p16}        | ${p17}        | ${d16}         | ${d17}         | ${a16}    | ${a17}`);
  }

  // 7. Current wallet balances
  console.log('\n=== CURRENT WALLET BALANCES ===');
  console.log('  User Name              | Principal     | ROI Balance   | Referral Bal  ');
  for (const u of allUsers) {
    if (!u.wallet) continue;
    const name = u.full_name.padEnd(24);
    const pb = parseFloat(u.wallet.principal_balance).toFixed(2).padStart(12);
    const rb = parseFloat(u.wallet.roi_balance).toFixed(2).padStart(12);
    const rfb = parseFloat(u.wallet.referral_balance).toFixed(2).padStart(12);
    console.log(`  ${name} | ₹${pb} | ₹${rb} | ₹${rfb}`);
  }

  // 8. Deposit last_roi_at check
  console.log('\n=== DEPOSIT last_roi_at STATUS ===');
  const allDeposits = await p.deposit.findMany({
    where: { is_active: true },
    include: { user: { select: { full_name: true } } },
    orderBy: [{ user: { full_name: 'asc' } }, { created_at: 'asc' }]
  });

  for (const d of allDeposits) {
    const lra = d.last_roi_at ? `${getISTDate(d.last_roi_at)} (${istStr(d.last_roi_at)})` : 'NEVER';
    const lraDate = d.last_roi_at ? getISTDate(d.last_roi_at) : '';
    const flag = lraDate === '2026-03-17' ? '✅ Mar 17' : (lraDate === '2026-03-16' ? '⚠️ STUCK on Mar 16!' : `⚠️ ${lraDate}`);
    console.log(`  ${d.user.full_name.padEnd(20)} | ₹${parseFloat(d.amount).toFixed(0).padStart(8)} | last_roi_at: ${lra} | ${d.last_roi_at ? flag : '⚠️ NEVER'}`);
  }

  // 9. Key diagnostic: did ROI service use snapshot or fallback?
  console.log('\n=== KEY DIAGNOSTIC ===');
  // Check if March 17 ROI transactions have the expected description format
  const mar17ROI = cat17.roi;
  if (mar17ROI.length === 0) {
    console.log('⚠️⚠️⚠️  NO ROI TRANSACTIONS FOUND FOR MARCH 17!');
    console.log('   Only referral commissions were generated.');
    console.log('   This means the ROI cron did NOT credit ROI to user wallets.');
    console.log('   But referral commissions WERE delivered (which come from distributeCommission).');
    console.log('');
    console.log('   POSSIBLE CAUSES:');
    console.log('   1. All users had principal_balance = 0 in snapshots → ROI = 0 → skipped');
    console.log('   2. roiAmount calculated as 0 due to snapshot having 0 principal');
    console.log('   3. Code bug: ROI credited but transaction not created');
  } else {
    console.log(`✅ Found ${mar17ROI.length} ROI transactions for March 17`);
    for (const t of mar17ROI) {
      console.log(`   ${t.user.full_name}: ₹${parseFloat(t.amount).toFixed(2)} — ${t.description}`);
    }
  }

  // Check: are there commissions without matching ROI?
  const mar17Commissions = [...cat17.l1, ...cat17.l2, ...cat17.l3];
  if (mar17Commissions.length > 0 && mar17ROI.length === 0) {
    console.log('\n⚠️ CRITICAL: Commissions exist WITHOUT ROI transactions!');
    console.log('   This should not happen — commissions are derived from ROI.');
    console.log('   Checking if commission reference_ids match any ROI transaction...');
    
    const refIds = [...new Set(mar17Commissions.filter(c => c.reference_id).map(c => c.reference_id))];
    console.log(`   Unique reference_ids in commissions: ${refIds.length}`);
    for (const rid of refIds) {
      const refTx = await p.transaction.findUnique({ where: { id: rid } });
      if (refTx) {
        console.log(`   ref ${rid.slice(0,8)}... → type: ${refTx.type}, wallet: ${refTx.wallet_type}, amount: ₹${parseFloat(refTx.amount).toFixed(2)}, user_id: ${refTx.user_id}`);
        const refUser = await p.user.findUnique({ where: { id: refTx.user_id }, select: { full_name: true } });
        console.log(`     → belongs to: ${refUser?.full_name}`);
      } else {
        console.log(`   ref ${rid.slice(0,8)}... → NOT FOUND in transactions!`);
      }
    }
  }

  console.log('\n=== END OF DEEP COMPARISON ===');
}

main().catch(console.error).finally(() => p.$disconnect());
