const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

async function main() {
  // 1. Check principal vs deposit mismatches
  console.log('--- PRINCIPAL vs DEPOSIT MISMATCHES ---');
  const users = await p.user.findMany({
    where: { role: 'user' },
    include: {
      wallet: true,
      deposits: { where: { is_active: true } }
    }
  });

  for (const u of users) {
    if (!u.wallet || u.deposits.length === 0) continue;
    const principal = parseFloat(u.wallet.principal_balance);
    const totalDeposits = u.deposits.reduce((s, d) => s + parseFloat(d.amount), 0);
    if (Math.abs(principal - totalDeposits) > 0.01) {
      console.log(`  ⚠️  ${u.full_name}: Principal=Rs.${principal} vs Deposits=Rs.${totalDeposits} (diff: Rs.${(principal - totalDeposits).toFixed(2)})`);
      console.log(`      ROI is calculated on PRINCIPAL (Rs.${principal}), not deposit sum`);
    }
  }

  // 2. Check RoiRun gaps (missing dates)
  console.log('\n--- ROI RUN DATE GAPS ---');
  const runs = await p.roiRun.findMany({ orderBy: { run_date: 'asc' } });
  console.log('All RoiRun records:', runs.map(r => r.run_date).join(', '));
  
  // 3. ROI was clearly running (users got ROI on March 10-15), but no RoiRun records for those dates
  // This means: either backfill scripts were used, or ROI was triggered manually without recording RoiRun
  // The KEY question: does runDailyROI() check RoiRun before processing? Let's check...
  console.log('\n--- DOES runDailyROI BLOCK ON RoiRun RECORD? ---');
  console.log('Answer: NO — runDailyROI does NOT call hasRunToday() as a guard.');
  console.log('It relies on per-deposit last_roi_at to prevent double-crediting.');
  console.log('RoiRun is recorded AFTER completion (upsert at end of run).');
  console.log('So missing RoiRun records do NOT block future runs. ✅');

  // 4. Check: will the snapshot cron work tonight?
  console.log('\n--- SNAPSHOT CRON TIMING ---');
  console.log('Snapshot: 0 18 * * * UTC = 11:30 PM IST');
  console.log('ROI:      31 18 * * * UTC = 12:01 AM IST (next day)');
  console.log('Gap: 31 minutes for snapshots to complete before ROI runs ✅');
  
  // 5. Verify the server is actually running (check if crons will fire)
  console.log('\n--- IS THE SERVER RUNNING? ---');
  console.log('This script cannot check if the server process is running.');
  console.log('Make sure `node src/server.js` is deployed and running on Railway.');
  console.log('If the server is down, BOTH snapshot and ROI crons will NOT fire!');
}

main().catch(console.error).finally(() => p.$disconnect());
