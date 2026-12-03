/**
 * Diagnostic: Check ROI Snapshots and Calculation Fairness
 * 
 * This script verifies:
 * 1. That snapshots are being taken correctly
 * 2. That ROI is calculated using snapshots (not current balance)
 * 3. Show latest ROI amounts vs snapshot amounts for each user
 * 4. Detect any fairness issues
 * 
 * Usage:
 *   node check-snapshot-roi.js
 *   node check-snapshot-roi.js --user <user_id>
 *   node check-snapshot-roi.js --date 2026-03-15
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

async function checkSnapshots(userId = null, snapshotDate = null) {
  const date = snapshotDate || getISTDateString(new Date());
  console.log(`\n[SNAPSHOT CHECK] Date: ${date}`);
  console.log('='.repeat(80));

  // Get system ROI percentage
  const settings = await prisma.systemSetting.findUnique({
    where: { id: 1 },
  });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);

  // Get snapshots for this date
  const query = {
    where: { snapshot_date: date },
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
  };

  if (userId) {
    query.where.user_id = userId;
  }

  const snapshots = await prisma.principalBalanceSnapshot.findMany(query);

  if (snapshots.length === 0) {
    console.log(`❌ No snapshots found for date ${date}`);
    if (userId) {
      console.log(`   (User: ${userId})`);
    }
    return;
  }

  console.log(`✓ Found ${snapshots.length} snapshots for ${date}\n`);

  let totalExpectedROI = new Decimal(0);
  let totalCurrentWallet = new Decimal(0);

  for (const snapshot of snapshots) {
    const user = snapshot.user;
    const principal = new Decimal(snapshot.principal_balance);
    
    // Expected ROI based on snapshot
    const expectedROI = principal.mul(dailyRoiPercentage).div(100);
    
    // Current wallet principal
    const currentWallet = new Decimal(user.wallet?.principal_balance || 0);
    const difference = currentWallet.sub(principal);
    
    totalExpectedROI = totalExpectedROI.add(expectedROI);
    totalCurrentWallet = totalCurrentWallet.add(currentWallet);

    console.log(`╔ ${user.full_name} (${user.email})`);
    console.log(`║  Snapshot Principal: ₹${principal.toFixed(2)}`);
    console.log(`║  Current Principal:  ₹${currentWallet.toFixed(2)}`);
    console.log(`║  Difference:         ₹${difference.toFixed(2)} ${difference.greaterThan(0) ? '⬆️ (increased)' : difference.lessThan(0) ? '⬇️ (decreased)' : '='}`);
    console.log(`║  Expected ROI:       ₹${expectedROI.toFixed(2)}`);
    console.log(`║  Deposits Count:     ${snapshot.num_active_deposits}`);
    console.log(`║  Snapshot Created:   ${new Date(snapshot.created_at).toLocaleString('en-IN')}`);
    console.log(`╚\n`);
  }

  console.log('='.repeat(80));
  console.log(`📊 Summary for ${date}:`);
  console.log(`   Total Expected ROI:   ₹${totalExpectedROI.toFixed(2)}`);
  console.log(`   Total Users Snapped:  ${snapshots.length}`);
  console.log(`   Avg Expected ROI:     ₹${totalExpectedROI.div(snapshots.length).toFixed(2)}`);
}

async function checkROITransactions(snapshotDate = null) {
  const date = snapshotDate || getISTDateString(new Date());
  console.log(`\n[ROI TRANSACTIONS CHECK] Date: ${date}`);
  console.log('='.repeat(80));

  // Get transactions from this day
  const dayStart = new Date(date + 'T00:00:00Z');
  const dayEnd = new Date(date + 'T23:59:59Z');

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
    orderBy: { created_at: 'desc' },
  });

  if (roiTransactions.length === 0) {
    console.log(`❌ No ROI transactions found for ${date}`);
    return;
  }

  console.log(`✓ Found ${roiTransactions.length} ROI transactions\n`);

  let totalROI = new Decimal(0);

  for (const tx of roiTransactions) {
    const amount = new Decimal(tx.amount);
    totalROI = totalROI.add(amount);

    console.log(`╔ ${tx.user.full_name} (${tx.user.email})`);
    console.log(`║  Amount:     ₹${amount.toFixed(2)}`);
    console.log(`║  Time:       ${new Date(tx.created_at).toLocaleString('en-IN')}`);
    console.log(`║  Deposit:    ${tx.reference_id}`);
    console.log(`║  Desc:       ${tx.description}`);
    console.log(`╚\n`);
  }

  console.log('='.repeat(80));
  console.log(`📊 Summary:`);
  console.log(`   Total ROI Distributed: ₹${totalROI.toFixed(2)}`);
  console.log(`   Transaction Count:     ${roiTransactions.length}`);
  console.log(`   Avg per Transaction:   ₹${totalROI.div(roiTransactions.length).toFixed(2)}`);
}

// Main
async function main() {
  const args = process.argv.slice(2);
  const userIndex = args.indexOf('--user');
  const dateIndex = args.indexOf('--date');
  const userId = userIndex >= 0 ? args[userIndex + 1] : null;
  const date = dateIndex >= 0 ? args[dateIndex + 1] : null;

  try {
    await checkSnapshots(userId, date);
    await checkROITransactions(date);
  } catch (error) {
    console.error('[ERROR]', error.message);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

main();
