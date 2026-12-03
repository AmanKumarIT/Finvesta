/**
 * SIMULATE the exact March 17 ROI cron logic to find WHY 13 users were skipped.
 * This replays the exact same eligibility checks without modifying any data.
 */
const { PrismaClient, Decimal } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

function getISTMidnightUTC(forDate) {
  const d = forDate ? new Date(forDate) : new Date();
  const istMs = d.getTime() + IST;
  const istMidnight = new Date(istMs);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return new Date(istMidnight.getTime() - IST);
}

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + IST);
  return ist.toISOString().split('T')[0];
}

function istStr(d) { return new Date(d.getTime() + IST).toISOString().slice(0, 19) + ' IST'; }

async function main() {
  // Simulate the cron at exactly 12:01 AM IST on March 17
  // Which is 2026-03-16T18:31:00 UTC
  const simulatedNow = new Date('2026-03-16T18:31:00.000Z');
  const todayStart = getISTMidnightUTC(simulatedNow);
  const todayDate = getISTDateString(simulatedNow);

  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  SIMULATING MARCH 17 ROI CRON (without modifying data)      ║');
  console.log('╚══════════════════════════════════════════════════════════════╝\n');
  console.log('Simulated now (UTC):', simulatedNow.toISOString());
  console.log('todayStart (IST midnight as UTC):', todayStart.toISOString());
  console.log('todayDate (IST):', todayDate);

  // Step 1: Exact eligibility query from ROIService.runDailyROI
  console.log('\n=== STEP 1: ELIGIBLE DEPOSITS QUERY ===');
  console.log(`Query: is_active=true AND (last_roi_at IS NULL OR last_roi_at < ${todayStart.toISOString()})`);
  
  const allActiveDeposits = await p.deposit.findMany({
    where: { is_active: true },
    include: { user: { select: { id: true, full_name: true } } },
    orderBy: { created_at: 'asc' }
  });

  console.log(`\nAll active deposits: ${allActiveDeposits.length}`);
  
  const eligibleDeposits = [];
  const ineligibleDeposits = [];
  
  for (const d of allActiveDeposits) {
    const isEligible = !d.last_roi_at || d.last_roi_at < todayStart;
    if (isEligible) {
      eligibleDeposits.push(d);
    } else {
      ineligibleDeposits.push(d);
    }
    
    const lraUTC = d.last_roi_at ? d.last_roi_at.toISOString() : 'NULL';
    const lraIST = d.last_roi_at ? istStr(d.last_roi_at) : 'NULL';
    const comparison = d.last_roi_at ? `${lraUTC} < ${todayStart.toISOString()} = ${d.last_roi_at < todayStart}` : 'NULL (always eligible)';
    
    console.log(`  ${d.user.full_name.padEnd(20)} | ₹${parseFloat(d.amount).toFixed(0).padStart(8)} | last_roi_at UTC: ${lraUTC.padEnd(30)} | ${isEligible ? '✅ ELIGIBLE' : '❌ NOT ELIGIBLE'}`);
    console.log(`    Comparison: ${comparison}`);
  }

  console.log(`\n  ELIGIBLE: ${eligibleDeposits.length} deposits`);
  console.log(`  NOT ELIGIBLE: ${ineligibleDeposits.length} deposits`);

  if (ineligibleDeposits.length > 0) {
    console.log('\n  ⚠️ INELIGIBLE DEPOSITS (last_roi_at >= todayStart):');
    for (const d of ineligibleDeposits) {
      console.log(`    ${d.user.full_name}: last_roi_at=${d.last_roi_at.toISOString()} >= todayStart=${todayStart.toISOString()}`);
      console.log(`      Difference: ${(d.last_roi_at.getTime() - todayStart.getTime()) / 1000} seconds AFTER IST midnight`);
    }
  }

  // Step 2: Group by user
  console.log('\n=== STEP 2: GROUP BY USER ===');
  const userDepositsMap = new Map();
  for (const deposit of eligibleDeposits) {
    const uid = deposit.user_id;
    if (!userDepositsMap.has(uid)) {
      userDepositsMap.set(uid, {
        userId: uid,
        userName: deposit.user.full_name,
        depositIds: [],
      });
    }
    userDepositsMap.get(uid).depositIds.push(deposit.id);
  }
  const userEntries = Array.from(userDepositsMap.values());
  console.log(`  ${userEntries.length} users with eligible deposits`);
  for (const e of userEntries) {
    console.log(`    ${e.userName}: ${e.depositIds.length} deposits`);
  }

  // Step 3: For each user, simulate processUserROIWithRetry
  console.log('\n=== STEP 3: SIMULATE PROCESSING EACH USER ===');
  for (const entry of userEntries) {
    // Get snapshot
    const snapshot = await p.principalBalanceSnapshot.findUnique({
      where: { user_id_snapshot_date: { user_id: entry.userId, snapshot_date: todayDate } }
    });
    
    let principalBalance;
    let sourceType;
    if (snapshot) {
      principalBalance = parseFloat(snapshot.principal_balance);
      sourceType = 'snapshot';
    } else {
      const wallet = await p.wallet.findUnique({
        where: { user_id: entry.userId },
        select: { principal_balance: true },
      });
      principalBalance = parseFloat(wallet?.principal_balance || 0);
      sourceType = 'fallback';
    }

    const roiPercentage = 0.01; // 1%
    const roiAmount = principalBalance * roiPercentage;

    // Simulate inner transaction check
    const freshDeposits = await p.deposit.findMany({
      where: { id: { in: entry.depositIds }, is_active: true },
      select: { id: true, last_roi_at: true, is_active: true }
    });

    const stillEligible = freshDeposits.filter(d => {
      if (!d.is_active) return false;
      if (d.last_roi_at) {
        const paidDate = getISTDateString(d.last_roi_at);
        if (paidDate === todayDate) return false;
      }
      return true;
    });

    const status = stillEligible.length === 0 ? '⚠️ WOULD SKIP (all_deposits_already_processed)' :
                   roiAmount <= 0 ? '⚠️ WOULD SKIP (zero_principal)' :
                   `✅ WOULD PROCESS (ROI: ₹${roiAmount.toFixed(2)}, ${stillEligible.length} deposits)`;

    console.log(`  ${entry.userName.padEnd(24)} | Principal: ₹${principalBalance} (${sourceType}) | ${status}`);
    
    if (stillEligible.length === 0) {
      console.log(`    ⚠️ Inner check: ${freshDeposits.length} fresh deposits, ALL already processed`);
      for (const fd of freshDeposits) {
        const paidDate = fd.last_roi_at ? getISTDateString(fd.last_roi_at) : 'NULL';
        console.log(`      deposit ${fd.id.slice(0,8)}... | last_roi_at: ${fd.last_roi_at?.toISOString()} | paidDate: ${paidDate} === todayDate(${todayDate})? ${paidDate === todayDate}`);
      }
    }
  }

  // Step 4: Check what ACTUALLY happened on March 17
  console.log('\n=== STEP 4: ACTUAL MARCH 17 RESULTS ===');
  const mar17Start = new Date('2026-03-16T18:30:00.000Z');
  const mar17End = new Date('2026-03-17T18:30:00.000Z');
  
  const mar17Txns = await p.transaction.findMany({
    where: { created_at: { gte: mar17Start, lt: mar17End }, type: 'ROI' },
    include: { user: { select: { full_name: true } } }
  });
  
  console.log(`  ROI transactions actually created: ${mar17Txns.length}`);
  for (const t of mar17Txns) {
    console.log(`    ${t.user.full_name}: ₹${parseFloat(t.amount).toFixed(2)} — ${t.description}`);
  }

  // Step 5: The users who SHOULD have gotten ROI but didn't
  console.log('\n=== STEP 5: MISSING ROI USERS (should have gotten ROI on Mar 17) ===');
  const processedUserNames = new Set(mar17Txns.map(t => t.user.full_name));
  for (const entry of userEntries) {
    if (!processedUserNames.has(entry.userName)) {
      console.log(`  ⚠️ ${entry.userName} — eligible but NOT processed`);
    }
  }

  // Step 6: Check if deposits were updated on March 17 (by another process?)
  console.log('\n=== STEP 6: DEPOSITS WITH last_roi_at ON MARCH 17 ===');
  const mar17Deposits = await p.deposit.findMany({
    where: {
      last_roi_at: { gte: mar17Start, lt: mar17End }
    },
    include: { user: { select: { full_name: true } } }
  });
  console.log(`  Deposits with last_roi_at on March 17: ${mar17Deposits.length}`);
  for (const d of mar17Deposits) {
    console.log(`    ${d.user.full_name}: ₹${parseFloat(d.amount)} | last_roi_at: ${istStr(d.last_roi_at)}`);
  }

  console.log('\n=== END SIMULATION ===');
}

main().catch(console.error).finally(() => p.$disconnect());
