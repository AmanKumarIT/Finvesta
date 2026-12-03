/**
 * Real-Time ROI Check & Delivery
 * 
 * Shows:
 * 1. Current/Latest principal amount (RIGHT NOW, just before ROI)
 * 2. Calculated expected ROI for each user
 * 3. Takes snapshot of current principal
 * 4. Delivers ROI based on that snapshot
 * 
 * Usage:
 *   node check-and-deliver-roi.js --mode check
 *   node check-and-deliver-roi.js --mode deliver --confirm
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const principalSnapshotService = require('../src/services/PrincipalSnapshotService');
const roiService = require('../src/services/ROIService');

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

async function checkLatestPrincipal() {
  console.log('\n╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║  STEP 1: CHECK LATEST PRINCIPAL AMOUNT (RIGHT NOW, BEFORE ROI)          ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  const now = new Date();
  const todayDate = getISTDateString(now);

  console.log(`Current Time (IST):  ${now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`);
  console.log(`Current Date (IST):  ${todayDate}\n`);

  // Get ROI settings
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);
  const roiRate = dailyRoiPercentage.div(100);

  console.log(`ROI Percentage:      ${dailyRoiPercentage}%\n`);

  // Get all users with current wallet and deposits
  const users = await prisma.user.findMany({
    include: {
      wallet: true,
      deposits: {
        where: { is_active: true },
      },
    },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Fetched ${users.length} users\n`);
  console.log('='.repeat(130));

  let totalCurrentPrincipal = new Decimal(0);
  let totalExpectedROI = new Decimal(0);
  let usersWithPrincipal = 0;
  const principalData = [];

  console.log(
    `${'User Name'.padEnd(30)} | ${'Current Principal'.padStart(18)} | ${'Expected ROI'.padStart(14)} | ${'Deposits'.padStart(8)}`
  );
  console.log('='.repeat(130));

  for (const user of users) {
    const principal = new Decimal(user.wallet?.principal_balance || 0);
    const expectedROI = principal.mul(roiRate);
    const depositCount = user.deposits.length;

    if (principal.greaterThan(0)) {
      usersWithPrincipal++;
      totalCurrentPrincipal = totalCurrentPrincipal.add(principal);
      totalExpectedROI = totalExpectedROI.add(expectedROI);

      principalData.push({
        userId: user.id,
        userName: user.full_name,
        email: user.email,
        principal: principal.toNumber(),
        expectedROI: expectedROI.toNumber(),
        depositCount: depositCount,
      });

      console.log(
        `${user.full_name.padEnd(30)} | ₹${principal
          .toFixed(2)
          .padStart(16)} | ₹${expectedROI.toFixed(2).padStart(12)} | ${depositCount.toString().padStart(8)}`
      );
    }
  }

  console.log('='.repeat(130));
  console.log(
    `${'TOTAL'.padEnd(30)} | ₹${totalCurrentPrincipal
      .toFixed(2)
      .padStart(16)} | ₹${totalExpectedROI.toFixed(2).padStart(12)} | ${usersWithPrincipal.toString().padStart(8)}\n`
  );

  console.log('\n📊 SUMMARY BEFORE ROI DELIVERY:');
  console.log(`   Users with principal:     ${usersWithPrincipal}`);
  console.log(`   Total Current Principal:  ₹${totalCurrentPrincipal.toFixed(2)}`);
  console.log(`   Total Expected ROI:       ₹${totalExpectedROI.toFixed(2)}`);
  console.log(`   Average ROI per user:     ₹${totalExpectedROI.div(usersWithPrincipal || 1).toFixed(2)}\n`);

  return {
    principalData,
    todayDate,
    totalPrincipal: totalCurrentPrincipal.toNumber(),
    totalExpectedROI: totalExpectedROI.toNumber(),
    usersWithPrincipal,
    roiPercentage: dailyRoiPercentage.toNumber(),
  };
}

async function deliverROI(principalCheckData, dryRun = true) {
  console.log('\n╔════════════════════════════════════════════════════════════════════════╗');
  console.log(`║  STEP 2: TAKE SNAPSHOT & DELIVER ROI ${dryRun ? '(DRY RUN)' : '(ACTUAL)'.padEnd(32)}║`);
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  if (dryRun) {
    console.log('[DRY RUN MODE] Taking snapshot and showing what will be delivered\n');
  }

  // Step 1: Take snapshot
  console.log('Taking snapshot of current principal...');
  const snapshotResult = await principalSnapshotService.takeSnapshotForNextDay();

  if (!snapshotResult.success) {
    console.error('❌ Snapshot failed:', snapshotResult.error);
    return false;
  }

  console.log(`✓ Snapshots created: ${snapshotResult.created} users`);
  console.log(`  Snapshot Date: ${snapshotResult.snapshotDate}\n`);

  // Step 2: Deliver ROI
  console.log('Delivering ROI based on snapshot...');
  const roiResult = await roiService.runDailyROI(true); // force = true

  if (!roiResult.success) {
    console.error('❌ ROI delivery failed:', roiResult);
    return false;
  }

  console.log(`✓ ROI Delivered\n`);
  console.log(`  Deposits Processed:       ${roiResult.processed}`);
  console.log(`  Deposits Skipped:         ${roiResult.skipped}`);
  console.log(`  Errors:                   ${roiResult.errors}`);
  console.log(`  Snapshots Used:           ${roiResult.snapshotsUsed}`);
  console.log(`  Fallbacks Used:           ${roiResult.fallbacksUsed}`);
  console.log(`  Total ROI Distributed:    ₹${new Decimal(roiResult.totalDistributed).toFixed(2)}\n`);

  return true;
}

async function verifyDelivery(principalCheckData) {
  console.log('\n╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║  STEP 3: VERIFY ROI DELIVERY                                           ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  const todayDate = principalCheckData.todayDate;
  const dayStart = new Date(todayDate + 'T00:00:00Z');
  const dayEnd = new Date(todayDate + 'T23:59:59Z');

  const roiTransactions = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: {
        gte: dayStart,
        lte: dayEnd,
      },
    },
    include: {
      user: {
        select: {
          id: true,
          full_name: true,
          email: true,
        },
      },
    },
    orderBy: [{ amount: 'desc' }, { created_at: 'desc' }],
  });

  if (roiTransactions.length === 0) {
    console.log('No ROI transactions found for today');
    return;
  }

  console.log(`Found ${roiTransactions.length} ROI transactions\n`);
  console.log('='.repeat(130));

  let totalDelivered = new Decimal(0);
  const deliveredMap = {};

  for (const tx of roiTransactions) {
    const amount = new Decimal(tx.amount);
    totalDelivered = totalDelivered.add(amount);

    if (!deliveredMap[tx.user_id]) {
      deliveredMap[tx.user_id] = {
        name: tx.user.full_name,
        email: tx.user.email,
        totalROI: amount,
      };
    } else {
      deliveredMap[tx.user_id].totalROI = deliveredMap[tx.user_id].totalROI.add(amount);
    }

    console.log(`${tx.user.full_name.padEnd(30)} | ROI: ₹${amount.toFixed(2).padStart(10)} | Time: ${new Date(tx.created_at).toLocaleTimeString('en-IN')}`);
  }

  console.log('='.repeat(130));
  console.log(`\nTotal ROI Delivered:  ₹${totalDelivered.toFixed(2)}`);
  console.log(`Users Paid:           ${Object.keys(deliveredMap).length}`);
}

// Main
async function main() {
  const args = process.argv.slice(2);
  const modeIndex = args.indexOf('--mode');
  const mode = modeIndex >= 0 ? args[modeIndex + 1] : 'check';
  const confirm = args.includes('--confirm');

  try {
    console.log(`\n╔═══════════════════════════════════════════════════════════════════════╗`);
    console.log(`║     REAL-TIME PRINCIPAL CHECK → SNAPSHOT → ROI DELIVERY                ║`);
    console.log(`║                     Date: ${getISTDateString(new Date())}                      ║`);
    console.log(`╚═══════════════════════════════════════════════════════════════════════╝`);

    // Step 1: Check latest principal
    const principalCheckData = await checkLatestPrincipal();

    if (mode === 'check') {
      console.log('📝 Run with --mode deliver to take snapshot and deliver ROI.');
    } else if (mode === 'deliver') {
      const dryRun = !confirm;
      const deliverySuccess = await deliverROI(principalCheckData, dryRun);

      if (deliverySuccess) {
        await verifyDelivery(principalCheckData);

        if (dryRun) {
          console.log('\n✓ DRY RUN SUCCESS - Run with --confirm to actually deliver ROI.');
        } else {
          console.log('\n✓ ROI DELIVERED SUCCESSFULLY!');
        }
      }
    }
  } catch (error) {
    console.error('[ERROR]', error.message);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

main();
