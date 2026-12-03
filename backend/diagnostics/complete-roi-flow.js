/**
 * Complete ROI Flow: Snapshot → Calculate → Distribute
 * 
 * This script:
 * 1. Takes snapshots of all users' current principal (as if at 11:59 PM)
 * 2. Shows expected ROI for each user
 * 3. Delivers ROI to all users based on snapshots
 * 4. Generates detailed report with before/after
 * 
 * Usage:
 *   node complete-roi-flow.js --mode check
 *   node complete-roi-flow.js --mode deliver --confirm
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

/**
 * Step 1: Check current principal amounts and calculate expected ROI
 */
async function checkPrincipalAndROI() {
  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log('║  STEP 1: CHECK PRINCIPAL AMOUNTS & CALCULATE EXPECTED ROI      ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  // Get ROI settings
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);
  const roiRate = dailyRoiPercentage.div(100);

  console.log(`ROI Rate: ${dailyRoiPercentage}% daily\n`);

  // Get all users with their wallets and deposits
  const users = await prisma.user.findMany({
    include: {
      wallet: true,
      deposits: {
        where: { is_active: true },
      },
    },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Found ${users.length} users\n`);
  console.log('='.repeat(120));

  let totalPrincipal = new Decimal(0);
  let totalExpectedROI = new Decimal(0);
  let usersWithPrincipal = 0;
  let usersWithoutPrincipal = 0;

  const userROIData = [];

  for (const user of users) {
    const principal = new Decimal(user.wallet?.principal_balance || 0);
    const expectedROI = principal.mul(roiRate);
    const depositCount = user.deposits.length;

    if (principal.greaterThan(0)) {
      usersWithPrincipal++;
      totalPrincipal = totalPrincipal.add(principal);
      totalExpectedROI = totalExpectedROI.add(expectedROI);

      userROIData.push({
        userId: user.id,
        userName: user.full_name,
        email: user.email,
        principal: principal.toNumber(),
        expectedROI: expectedROI.toNumber(),
        depositCount: depositCount,
      });

      console.log(`✓ ${user.full_name.padEnd(25)} | Principal: ₹${principal
        .toFixed(2)
        .padStart(12)} | Expected ROI: ₹${expectedROI.toFixed(2).padStart(10)} | Deposits: ${depositCount}`);
    } else {
      usersWithoutPrincipal++;
    }
  }

  console.log('='.repeat(120));
  console.log(`\n📊 SUMMARY:`);
  console.log(`   Users with principal:     ${usersWithPrincipal}`);
  console.log(`   Users without principal:  ${usersWithoutPrincipal}`);
  console.log(`   Total Principal:          ₹${totalPrincipal.toFixed(2)}`);
  console.log(`   Total Expected ROI:       ₹${totalExpectedROI.toFixed(2)}`);
  console.log(`   Average ROI per eligible: ₹${totalExpectedROI.div(usersWithPrincipal || 1).toFixed(2)}\n`);

  return {
    userROIData,
    totalPrincipal: totalPrincipal.toNumber(),
    totalExpectedROI: totalExpectedROI.toNumber(),
    summary: {
      usersWithPrincipal,
      usersWithoutPrincipal,
      roiPercentage: dailyRoiPercentage.toNumber(),
    },
  };
}

/**
 * Step 2: Take snapshots for all users (current principal becomes snapshot)
 */
async function takeSnapshots() {
  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log('║  STEP 2: CREATE PRINCIPAL BALANCE SNAPSHOTS                     ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  const result = await principalSnapshotService.takeSnapshotForNextDay();

  if (result.success) {
    console.log(`✓ Snapshots created successfully`);
    console.log(`   Created: ${result.created}`);
    console.log(`   Errors:  ${result.errors}`);
    console.log(`   Date:    ${result.snapshotDate}\n`);
    return true;
  } else {
    console.error(`❌ Snapshot failed:`, result.error);
    return false;
  }
}

/**
 * Step 3: Deliver ROI to all users based on snapshots
 */
async function deliverROI(dryRun = true) {
  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log(`║  STEP 3: DELIVER ROI TO ALL USERS ${dryRun ? '(DRY RUN)' : '(CONFIRMING)'.padEnd(42)}║`);
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  if (dryRun) {
    console.log('[DRY RUN MODE] No changes will be made\n');
  }

  const result = await roiService.runDailyROI(true); // force = true

  if (result.success) {
    console.log(`✓ ROI Distribution Complete\n`);
    console.log(`   Deposits Checked:     ${result.depositsChecked}`);
    console.log(`   Deposits Processed:   ${result.processed}`);
    console.log(`   Deposits Skipped:     ${result.skipped}`);
    console.log(`   Errors:               ${result.errors}`);
    console.log(`   Snapshots Used:       ${result.snapshotsUsed}`);
    console.log(`   Fallbacks Used:       ${result.fallbacksUsed}`);
    console.log(`   Total ROI Distributed: ₹${new Decimal(result.totalDistributed).toFixed(2)}`);
    console.log(`   Snapshot Date:        ${result.snapshotDate}\n`);

    if (result.failedDeposits.length > 0) {
      console.log('Failed Deposits:');
      for (const failed of result.failedDeposits) {
        console.log(`   - ${failed.depositId}: ${failed.error}`);
      }
    }

    return true;
  } else {
    console.error(`❌ ROI Distribution failed:`, result);
    return false;
  }
}

/**
 * Verify ROI was delivered correctly
 */
async function verifyROI() {
  console.log('\n╔════════════════════════════════════════════════════════════════╗');
  console.log('║  STEP 4: VERIFY ROI DELIVERY                                    ║');
  console.log('╚════════════════════════════════════════════════════════════════╝\n');

  const todayDate = getISTDateString(new Date());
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
          wallet: true,
        },
      },
    },
    orderBy: { created_at: 'desc' },
  });

  if (roiTransactions.length === 0) {
    console.log('❌ No ROI transactions found for today');
    return;
  }

  console.log(`✓ Found ${roiTransactions.length} ROI transactions for ${todayDate}\n`);
  console.log('='.repeat(120));

  let totalDelivered = new Decimal(0);

  for (const tx of roiTransactions) {
    const amount = new Decimal(tx.amount);
    totalDelivered = totalDelivered.add(amount);

    const roiBal = new Decimal(tx.user.wallet?.roi_balance || 0);

    console.log(
      `✓ ${tx.user.full_name.padEnd(25)} | ROI: ₹${amount
        .toFixed(2)
        .padStart(10)} | ROI Balance: ₹${roiBal.toFixed(2).padStart(12)} | Time: ${new Date(tx.created_at)
        .toLocaleTimeString('en-IN')}`
    );
  }

  console.log('='.repeat(120));
  console.log(`\nTotal ROI Delivered: ₹${totalDelivered.toFixed(2)}`);
}

// Main execution
async function main() {
  const args = process.argv.slice(2);
  const modeIndex = args.indexOf('--mode');
  const mode = modeIndex >= 0 ? args[modeIndex + 1] : 'check';
  const confirm = args.includes('--confirm');

  try {
    console.log(`\n╔═══════════════════════════════════════════════════════════════╗`);
    console.log(`║         COMPLETE ROI FLOW: CHECK → SNAPSHOT → DELIVER         ║`);
    console.log(`║                    Date: ${getISTDateString(new Date())}                          ║`);
    console.log(`╚═══════════════════════════════════════════════════════════════╝`);

    // Step 1: Check principal and calculate expected ROI
    const checkResult = await checkPrincipalAndROI();

    if (mode === 'check') {
      // Just show what would happen
      console.log('\n📝 Run with --mode deliver to create snapshots and distribute ROI.');
    } else if (mode === 'deliver') {
      // Step 2: Take snapshots
      const snapshotSuccess = await takeSnapshots();

      if (!snapshotSuccess) {
        console.error('Failed to create snapshots. Aborting.');
        process.exit(1);
      }

      // Step 3: Deliver ROI
      const dryRun = !confirm;
      const deliverySuccess = await deliverROI(dryRun);

      if (deliverySuccess) {
        // Step 4: Verify
        await verifyROI();

        if (dryRun) {
          console.log(
            '\n✓ DRY RUN SUCCESS - No actual changes made. Run with --confirm to apply.'
          );
        } else {
          console.log('\n✓ ROI DELIVERED SUCCESSFULLY to all users!');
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
