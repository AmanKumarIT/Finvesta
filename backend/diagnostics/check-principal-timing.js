/**
 * Check: Current Principal vs Previous Snapshot
 * 
 * Shows:
 * 1. Latest principal balance (RIGHT NOW)
 * 2. Previous snapshot (from 11:59 PM yesterday or last snapshot date)
 * 3. ROI that WILL be calculated (based on snapshot)
 * 4. Difference (how much principal changed since snapshot)
 * 
 * Usage:
 *   node check-principal-timing.js
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

async function checkPrincipalTiming() {
  console.log('\n╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║     PRINCIPAL BALANCE TIMING CHECK                                      ║');
  console.log('║     Current vs Snapshot vs Expected ROI                                 ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  const now = new Date();
  const todayDate = getISTDateString(now);
  const yesterdayDate = new Date();
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterdayStr = getISTDateString(yesterdayDate);

  // Get ROI settings
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);
  const roiRate = dailyRoiPercentage.div(100);

  console.log(`Current Time (IST):   ${now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`);
  console.log(`Current Date (IST):   ${todayDate}`);
  console.log(`ROI Percentage:       ${dailyRoiPercentage}%\n`);

  console.log('='.repeat(130));
  console.log('TIMING EXPLANATION:');
  console.log('='.repeat(130));
  console.log(`
  11:59 PM (Yesterday ${yesterdayStr})  → SNAPSHOT taken (captures principal balance)
  12:01 AM (Today ${todayDate})        → ROI calculated & delivered (based on snapshot)
  
  Right Now (${todayDate})                → This check (shows current vs snapshot)
  
  What this means:
  ✓ "Latest Principal"  = Your current balance RIGHT NOW
  ✓ "Snapshot Principal" = Balance captured at 11:59 PM (from snapshot table)
  ✓ "Expected ROI"       = Will be calculated on SNAPSHOT (not current)
  ✓ "Difference"         = How much you changed balance since snapshot
  `);
  console.log('='.repeat(130));
  console.log('\n');

  // Get all users with current wallet and latest snapshot
  const users = await prisma.user.findMany({
    include: {
      wallet: true,
      principalSnapshots: {
        orderBy: { snapshot_date: 'desc' },
        take: 1,
      },
    },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Checking ${users.length} users...\n`);
  console.log('='.repeat(130));

  let totalCurrentPrincipal = new Decimal(0);
  let totalSnapshotPrincipal = new Decimal(0);
  let totalExpectedROI = new Decimal(0);
  let totalDifference = new Decimal(0);
  let usersChanged = 0;

  for (const user of users) {
    const currentPrincipal = new Decimal(user.wallet?.principal_balance || 0);
    const snapshot = user.principalSnapshots[0];
    const snapshotPrincipal = snapshot ? new Decimal(snapshot.principal_balance) : null;
    const expectedROI = snapshotPrincipal ? snapshotPrincipal.mul(roiRate) : new Decimal(0);
    const difference = snapshotPrincipal ? currentPrincipal.sub(snapshotPrincipal) : null;

    if (currentPrincipal.greaterThan(0)) {
      totalCurrentPrincipal = totalCurrentPrincipal.add(currentPrincipal);
      if (snapshotPrincipal) {
        totalSnapshotPrincipal = totalSnapshotPrincipal.add(snapshotPrincipal);
        totalExpectedROI = totalExpectedROI.add(expectedROI);
        totalDifference = totalDifference.add(difference);

        if (!difference.equals(0)) {
          usersChanged++;
        }

        const changeIndicator =
          difference.greaterThan(0)
            ? `⬆️ +₹${difference.toFixed(2)} (increased)`
            : difference.lessThan(0)
              ? `⬇️ -₹${difference.abs().toFixed(2)} (decreased)`
              : '➡️ No change';

        console.log(`${user.full_name.padEnd(30)}`);
        console.log(`  Latest Principal (NOW):   ₹${currentPrincipal.toFixed(2).padStart(12)}`);
        console.log(`  Snapshot Principal:       ₹${snapshotPrincipal.toFixed(2).padStart(12)} (from ${snapshot.snapshot_date})`);
        console.log(`  Change Since Snapshot:    ${changeIndicator}`);
        console.log(`  Expected ROI (on snapshot): ₹${expectedROI.toFixed(2).padStart(10)}`);
        console.log();
      } else {
        console.log(`${user.full_name.padEnd(30)}`);
        console.log(`  ⚠️  Latest Principal:       ₹${currentPrincipal.toFixed(2)}`);
        console.log(`  ⚠️  NO SNAPSHOT FOUND - Will use current balance if ROI runs`);
        console.log();
      }
    }
  }

  console.log('='.repeat(130));
  console.log('\n📊 SUMMARY:\n');
  console.log(`Total Users:                  ${users.length}`);
  console.log(`Users with current principal: ${users.filter((u) => new Decimal(u.wallet?.principal_balance || 0).greaterThan(0)).length}`);
  console.log(`Users who changed principal:  ${usersChanged} (since last snapshot)\n`);
  console.log(`Total Current Principal:      ₹${totalCurrentPrincipal.toFixed(2)}`);
  console.log(`Total Snapshot Principal:     ₹${totalSnapshotPrincipal.toFixed(2)}`);
  console.log(`Total Difference:             ₹${totalDifference.toFixed(2)}`);
  console.log(`Total Expected ROI:           ₹${totalExpectedROI.toFixed(2)}\n`);

  console.log('='.repeat(130));
  console.log('\n💡 KEY POINTS:\n');
  console.log('1. Snapshots are taken at 11:59 PM IST (6:29 PM UTC) daily');
  console.log('2. ROI is calculated on SNAPSHOT principal, NOT current principal');
  console.log('3. If you change principal between snapshot and ROI run, it does NOT affect today\'s ROI');
  console.log('4. Tomorrow\'s ROI will be calculated on tomorrow\'s snapshot');
  console.log('5. Missing snapshots will use current principal as fallback\n');
}

async function main() {
  try {
    await checkPrincipalTiming();
  } catch (error) {
    console.error('[ERROR]', error.message);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

main();
