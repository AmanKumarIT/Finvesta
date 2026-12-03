const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  const now = new Date();
  const ist = new Date(now.getTime() + IST);
  const todayDate = ist.toISOString().split('T')[0];
  const istMid = new Date(ist);
  istMid.setUTCHours(0, 0, 0, 0);
  const todayStart = new Date(istMid.getTime() - IST);

  // All commission transactions today
  const comms = await prisma.transaction.findMany({
    where: {
      type: { in: ['L1_COMMISSION', 'L2_COMMISSION', 'L3_COMMISSION'] },
      created_at: { gte: todayStart },
    },
    include: { user: { select: { full_name: true } } },
    orderBy: { created_at: 'asc' },
  });

  // All ROI transactions today (each one should have matching commissions)
  const roiTxns = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: todayStart } },
    include: { user: { select: { full_name: true, sponsor_id: true } } },
    orderBy: { created_at: 'asc' },
  });

  console.log('=== REFERRAL COMMISSION CHECK FOR', todayDate, '===');
  console.log('ROI transactions today:', roiTxns.length);
  console.log('Commission transactions today:', comms.length);

  // Group commissions by reference_id (ROI txn id)
  const commByRef = new Map();
  for (const c of comms) {
    if (!commByRef.has(c.reference_id)) commByRef.set(c.reference_id, []);
    commByRef.get(c.reference_id).push(c);
  }

  // Group commissions by user (recipient)
  const commByUser = new Map();
  for (const c of comms) {
    if (!commByUser.has(c.user_id)) commByUser.set(c.user_id, { name: c.user.full_name, L1: 0, L2: 0, L3: 0, total: 0 });
    const entry = commByUser.get(c.user_id);
    const level = c.type.split('_')[0];
    const amt = parseFloat(c.amount);
    entry[level] += amt;
    entry.total += amt;
  }

  // Check each ROI txn has commissions
  console.log('\n--- ROI → Commission Mapping ---');
  let missingCommissions = [];
  for (const roi of roiTxns) {
    const linked = commByRef.get(roi.id) || [];
    const hasL1 = linked.some(c => c.type === 'L1_COMMISSION');
    const hasSponsor = !!roi.user.sponsor_id;

    const commStr = linked.map(c => `${c.type}=₹${c.amount} (${c.user.full_name})`).join(', ');
    const status = (hasSponsor && !hasL1) ? '❌ MISSING' : '✅';

    console.log(`  ${status} ${roi.user.full_name}: ROI ₹${roi.amount} → ${linked.length} commissions ${commStr ? '[ ' + commStr + ' ]' : '[ no sponsor ]'}`);

    if (hasSponsor && !hasL1) {
      missingCommissions.push({ user: roi.user.full_name, userId: roi.user_id, roiAmount: roi.amount, roiId: roi.id });
    }
  }

  // Summary by commission recipient
  console.log('\n--- Commission Recipients ---');
  let grandTotal = 0;
  for (const [uid, data] of commByUser) {
    console.log(`  ${data.name.padEnd(20)} | L1: ₹${data.L1.toFixed(2).padStart(8)} | L2: ₹${data.L2.toFixed(2).padStart(8)} | L3: ₹${data.L3.toFixed(2).padStart(8)} | Total: ₹${data.total.toFixed(2)}`);
    grandTotal += data.total;
  }
  console.log('  Grand total commissions: ₹' + grandTotal.toFixed(2));

  // Wallet referral_balance check
  console.log('\n--- Wallet Referral Balances ---');
  const wallets = await prisma.wallet.findMany({
    where: { referral_balance: { gt: 0 } },
    include: { user: { select: { full_name: true } } },
  });
  wallets.forEach(w => {
    console.log(`  ${w.user.full_name.padEnd(20)} | referral_balance: ₹${w.referral_balance}`);
  });

  // Final verdict
  console.log('\n=== VERDICT ===');
  if (missingCommissions.length === 0) {
    console.log('✅ ALL referral commissions delivered correctly for', todayDate);
  } else {
    console.log('❌ MISSING commissions for', missingCommissions.length, 'ROI transactions:');
    missingCommissions.forEach(m => console.log(`   ${m.user} (ROI ₹${m.roiAmount})`));
  }
}

main().catch(console.error).finally(() => prisma.$disconnect());
