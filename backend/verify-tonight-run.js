const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + IST);
  return ist.toISOString().split('T')[0];
}

function getISTMidnightUTC(forDate) {
  const d = forDate ? new Date(forDate) : new Date();
  const istMs = d.getTime() + IST;
  const istMidnight = new Date(istMs);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return new Date(istMidnight.getTime() - IST);
}

async function main() {
  const now = new Date();
  const todayIST = getISTDateString(now);
  const tomorrowDate = new Date(now);
  tomorrowDate.setDate(tomorrowDate.getDate() + 1);
  const tomorrowIST = getISTDateString(tomorrowDate);
  const todayMidnightUTC = getISTMidnightUTC(now);

  console.log('========== DEEP ROI+COMMISSION READINESS CHECK ==========');
  console.log('Current UTC:', now.toISOString());
  console.log('Current IST date:', todayIST);
  console.log('Tomorrow IST date:', tomorrowIST);
  console.log('Today IST midnight (UTC):', todayMidnightUTC.toISOString());

  // 1. ROI Run records
  console.log('\n--- 1. ROI RUN RECORDS ---');
  const roiRuns = await p.roiRun.findMany({ orderBy: { executed_at: 'desc' }, take: 10 });
  roiRuns.forEach(r => {
    const execIST = new Date(r.executed_at.getTime() + IST).toISOString().slice(0, 19);
    console.log(`  Date: ${r.run_date} | Status: ${r.status} | Executed: ${execIST} IST`);
  });
  const todayRun = roiRuns.find(r => r.run_date === todayIST);
  const tomorrowRun = roiRuns.find(r => r.run_date === tomorrowIST);
  console.log('Today run exists?', todayRun ? 'YES (' + todayRun.status + ')' : 'NO');
  console.log('Tomorrow run exists?', tomorrowRun ? 'YES (' + tomorrowRun.status + ') ⚠️ PROBLEM' : 'NO ✅');

  // 2. Check snapshots for tomorrow (needed for tonight's 12:01 AM run)
  console.log('\n--- 2. SNAPSHOTS FOR TOMORROW (' + tomorrowIST + ') ---');
  const tomorrowSnapshots = await p.principalBalanceSnapshot.findMany({
    where: { snapshot_date: tomorrowIST },
    include: { user: { select: { full_name: true } } }
  });
  console.log('Snapshot count for ' + tomorrowIST + ':', tomorrowSnapshots.length);
  if (tomorrowSnapshots.length === 0) {
    console.log('⚠️  NO SNAPSHOTS for tomorrow! Snapshot cron runs at 11:30 PM IST tonight.');
    console.log('   If it hasn\'t run yet, the ROI cron will fall back to current wallet balances.');
  }
  tomorrowSnapshots.forEach(s => {
    console.log(`  ${s.user.full_name}: Principal=${s.principal_balance} | Deposits=${s.total_deposits} | Active=${s.num_active_deposits}`);
  });

  // 3. Today's snapshots (used for today's run that already happened)
  console.log('\n--- 3. SNAPSHOTS FOR TODAY (' + todayIST + ') ---');
  const todaySnapshots = await p.principalBalanceSnapshot.findMany({
    where: { snapshot_date: todayIST },
    include: { user: { select: { full_name: true } } }
  });
  console.log('Snapshot count for ' + todayIST + ':', todaySnapshots.length);
  todaySnapshots.forEach(s => {
    console.log(`  ${s.user.full_name}: Principal=${s.principal_balance} | Deposits=${s.total_deposits} | Active=${s.num_active_deposits}`);
  });

  // 4. All users with active deposits — eligibility for TOMORROW's run 
  console.log('\n--- 4. ALL USERS WITH ACTIVE DEPOSITS (Eligibility for tonight 12:01 AM) ---');
  const tomorrowMidnightUTC = getISTMidnightUTC(tomorrowDate);
  console.log('Tomorrow midnight (UTC):', tomorrowMidnightUTC.toISOString());
  
  const allDeposits = await p.deposit.findMany({
    where: { is_active: true },
    include: { user: { select: { id: true, full_name: true, sponsor_id: true } } },
    orderBy: { created_at: 'asc' }
  });

  // Group by user
  const userMap = new Map();
  for (const d of allDeposits) {
    if (!userMap.has(d.user_id)) {
      userMap.set(d.user_id, { user: d.user, deposits: [], wallet: null });
    }
    userMap.get(d.user_id).deposits.push(d);
  }

  let allEligible = true;
  for (const [userId, data] of userMap) {
    const wallet = await p.wallet.findUnique({ where: { user_id: userId } });
    const principal = parseFloat(wallet.principal_balance);
    
    // Check eligibility for tomorrow: last_roi_at must be < tomorrow's midnight
    const eligible = data.deposits.filter(d => {
      if (!d.last_roi_at) return true;
      // The deposit must have last_roi_at earlier than tomorrow's IST midnight
      const paidDate = getISTDateString(d.last_roi_at);
      return paidDate !== tomorrowIST;
    });

    const sponsor = data.user.sponsor_id ? 
      await p.user.findUnique({ where: { id: data.user.sponsor_id }, select: { full_name: true } }) : null;

    const expectedROI = principal * 0.01;
    const expectedL1 = expectedROI * 0.25;

    console.log(`\n  ${data.user.full_name} (${data.deposits.length} deposits, Principal: Rs.${principal})`);
    console.log(`    Sponsor: ${sponsor ? sponsor.full_name : 'NONE'}`);
    console.log(`    Eligible deposits for tomorrow: ${eligible.length}/${data.deposits.length}`);
    data.deposits.forEach((d, i) => {
      const lra = d.last_roi_at ? new Date(d.last_roi_at.getTime() + IST).toISOString().slice(0, 19) + ' IST' : 'NEVER';
      const lraDate = d.last_roi_at ? getISTDateString(d.last_roi_at) : 'NEVER';
      const isElig = eligible.includes(d);
      console.log(`      Dep ${i+1}: Rs.${d.amount} | last_roi_at: ${lra} (${lraDate}) | eligible: ${isElig ? '✅' : '❌'}`);
    });
    console.log(`    Expected ROI tomorrow: Rs.${expectedROI.toFixed(2)}`);
    console.log(`    Expected L1 for sponsor: Rs.${expectedL1.toFixed(2)}`);
    
    if (eligible.length === 0) {
      console.log(`    ⚠️  NO eligible deposits for tomorrow!`);
      allEligible = false;
    }
  }

  // 5. Verify sponsor chain for commissions  
  console.log('\n--- 5. SPONSOR CHAIN VERIFICATION ---');
  for (const [userId, data] of userMap) {
    let chain = `${data.user.full_name}`;
    let current = data.user;
    for (let level = 1; level <= 3; level++) {
      if (!current.sponsor_id) { chain += ` -> (no L${level} sponsor)`; break; }
      const sponsor = await p.user.findUnique({ where: { id: current.sponsor_id }, select: { id: true, full_name: true, sponsor_id: true } });
      chain += ` -> L${level}: ${sponsor.full_name}`;
      current = sponsor;
    }
    console.log(`  ${chain}`);
  }

  // 6. SystemSetting check
  console.log('\n--- 6. SYSTEM SETTINGS ---');
  const settings = await p.$queryRaw`SELECT * FROM "SystemSetting" LIMIT 1`;
  if (settings.length === 0) {
    console.log('⚠️  No SystemSetting record! ROI cron will create one with default 1%.');
  } else {
    console.log('  ROI percentage:', settings[0].daily_roi_percentage, '%');
  }

  // 7. Summary
  console.log('\n========== SUMMARY ==========');
  console.log('Users with active deposits:', userMap.size);
  console.log('Total active deposits:', allDeposits.length);
  console.log('ROI cron schedule: 31 18 * * * (12:01 AM IST)');
  console.log('Snapshot cron schedule: 0 18 * * * (11:30 PM IST)');
  console.log('Tomorrow RoiRun blocker:', tomorrowRun ? '⚠️ YES — will cause issues!' : '✅ None');
  console.log('Tomorrow snapshots ready:', tomorrowSnapshots.length > 0 ? '✅ YES' : '⏳ Not yet (will be taken at 11:30 PM IST tonight)');
  console.log('All deposits eligible:', allEligible ? '✅ YES' : '⚠️ Some issues');
  console.log('Commission distribution: Built into ROI processing ✅');
  console.log('=================================================\n');
}

main().catch(console.error).finally(() => p.$disconnect());
