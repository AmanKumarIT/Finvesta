/**
 * Fetch & Compare: Principal Snapshot (March 14 11:59 PM) vs ROI Delivered (March 15 12:01 AM)
 * 
 * This shows:
 * 1. Principal balance captured on March 14 at 11:59 PM (snapshot)
 * 2. ROI delivered on March 15 at 12:01 AM (using that snapshot)
 * 3. Verification that ROI was calculated correctly
 * 4. Identify any discrepancies
 * 
 * Usage:
 *   node fetch-march14-roi.js
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

async function fetchMarch14Snapshots() {
  console.log('\n╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║  PRINCIPAL BALANCE SNAPSHOT - MARCH 14, 2026 (11:59 PM IST)              ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  // Get snapshots for March 14
  const snapshots = await prisma.principalBalanceSnapshot.findMany({
    where: {
      snapshot_date: '2026-03-14',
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
    orderBy: { principal_balance: 'desc' },
  });

  if (snapshots.length === 0) {
    console.log('❌ No snapshots found for March 14, 2026');
    console.log('   Snapshots might not have been taken that day.');
    return null;
  }

  console.log(`✓ Found ${snapshots.length} snapshots for March 14, 2026\n`);
  console.log('='.repeat(130));

  let totalPrincipal = new Decimal(0);
  let usersWithBalance = 0;

  for (const snapshot of snapshots) {
    const principal = new Decimal(snapshot.principal_balance);
    totalPrincipal = totalPrincipal.add(principal);
    usersWithBalance++;

    console.log(`${snapshot.user.full_name.padEnd(30)}`);
    console.log(`  Email:              ${snapshot.user.email}`);
    console.log(`  Principal Balance:  ₹${principal.toFixed(2)}`);
    console.log(`  Active Deposits:    ${snapshot.num_active_deposits}`);
    console.log(`  Snapshot Created:   ${new Date(snapshot.created_at).toLocaleString('en-IN')}`);
    console.log();
  }

  console.log('='.repeat(130));
  console.log(`\n📊 MARCH 14 SNAPSHOT SUMMARY:`);
  console.log(`   Total Users Snapped:  ${usersWithBalance}`);
  console.log(`   Total Principal:      ₹${totalPrincipal.toFixed(2)}\n`);

  return snapshots;
}

async function fetchMarch15ROI() {
  console.log('╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║  ROI DELIVERED - MARCH 15, 2026 (12:01 AM IST)                          ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  // Get ROI transactions for March 15
  const march15Start = new Date('2026-03-15T00:00:00Z');
  const march15End = new Date('2026-03-15T23:59:59Z');

  const roiTransactions = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: {
        gte: march15Start,
        lte: march15End,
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
    orderBy: [{ amount: 'desc' }, { created_at: 'asc' }],
  });

  if (roiTransactions.length === 0) {
    console.log('❌ No ROI transactions found for March 15, 2026');
    return null;
  }

  console.log(`✓ Found ${roiTransactions.length} ROI transactions for March 15, 2026\n`);
  console.log('='.repeat(130));

  let totalROI = new Decimal(0);

  for (const tx of roiTransactions) {
    const amount = new Decimal(tx.amount);
    totalROI = totalROI.add(amount);

    console.log(`${tx.user.full_name.padEnd(30)}`);
    console.log(`  Email:           ${tx.user.email}`);
    console.log(`  ROI Amount:      ₹${amount.toFixed(2)}`);
    console.log(`  ROI Balance:     ₹${new Decimal(tx.user.wallet?.roi_balance || 0).toFixed(2)}`);
    console.log(`  Time Delivered:  ${new Date(tx.created_at).toLocaleString('en-IN')}`);
    console.log(`  Description:     ${tx.description}`);
    console.log();
  }

  console.log('='.repeat(130));
  console.log(`\n📊 MARCH 15 ROI DELIVERY SUMMARY:`);
  console.log(`   Total Deliveries: ${roiTransactions.length}`);
  console.log(`   Total ROI:        ₹${totalROI.toFixed(2)}\n`);

  return roiTransactions;
}

async function verifyROICalculation(snapshots, roiTransactions) {
  console.log('╔════════════════════════════════════════════════════════════════════════╗');
  console.log('║  VERIFICATION: SNAPSHOT → ROI CALCULATION                              ║');
  console.log('╚════════════════════════════════════════════════════════════════════════╝\n');

  // Get ROI percentage
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);
  const roiRate = dailyRoiPercentage.div(100);

  console.log(`ROI Percentage: ${dailyRoiPercentage}%\n`);
  console.log('='.repeat(130));

  // Create map of transactions by user
  const txByUser = {};
  for (const tx of roiTransactions) {
    txByUser[tx.user.id] = tx;
  }

  let correct = 0;
  let incorrect = 0;
  const discrepancies = [];

  for (const snapshot of snapshots) {
    const principal = new Decimal(snapshot.principal_balance);
    const expectedROI = principal.mul(roiRate);

    const tx = txByUser[snapshot.user_id];

    if (tx) {
      const actualROI = new Decimal(tx.amount);
      const difference = actualROI.sub(expectedROI);
      const percentDiff = expectedROI.greaterThan(0)
        ? difference.div(expectedROI).mul(100)
        : new Decimal(0);

      const status = difference.equals(0) ? '✓ CORRECT' : '❌ MISMATCH';

      console.log(`${status} | ${snapshot.user.full_name.padEnd(30)}`);
      console.log(
        `       Principal (March 14):  ₹${principal.toFixed(2).padStart(12)} | Expected ROI: ₹${expectedROI.toFixed(2).padStart(10)}`
      );
      console.log(
        `       ROI Delivered (March 15): ₹${actualROI.toFixed(2).padStart(12)} | Difference: ₹${difference.toFixed(2).padStart(10)} (${percentDiff.toFixed(2)}%)`
      );
      console.log();

      if (!difference.equals(0)) {
        incorrect++;
        discrepancies.push({
          userName: snapshot.user.full_name,
          principal: principal.toNumber(),
          expectedROI: expectedROI.toNumber(),
          actualROI: actualROI.toNumber(),
          difference: difference.toNumber(),
        });
      } else {
        correct++;
      }
    } else {
      console.log(`⚠️  NO ROI FOUND | ${snapshot.user.full_name.padEnd(30)}`);
      console.log(
        `       Principal (March 14):  ₹${principal.toFixed(2).padStart(12)} | Expected ROI: ₹${expectedROI.toFixed(2).padStart(10)}`
      );
      console.log(`       ❌ ROI WAS NOT DELIVERED\n`);
      discrepancies.push({
        userName: snapshot.user.full_name,
        principal: principal.toNumber(),
        expectedROI: expectedROI.toNumber(),
        actualROI: 0,
        difference: -expectedROI.toNumber(),
        status: 'NOT_DELIVERED',
      });
    }
  }

  console.log('='.repeat(130));
  console.log(`\n✓ Correct Calculations: ${correct}`);
  console.log(`❌ Incorrect Calculations: ${incorrect}`);

  if (discrepancies.length > 0) {
    console.log('\n⚠️  DISCREPANCIES FOUND:');
    for (const disc of discrepancies) {
      console.log(`   ${disc.userName}: Expected ₹${disc.expectedROI.toFixed(2)}, Got ₹${disc.actualROI.toFixed(2)}`);
    }
  } else {
    console.log('\n✓ All ROI calculations are CORRECT and MATCH snapshots!');
  }
}

// Main
async function main() {
  try {
    console.log(`\n╔═══════════════════════════════════════════════════════════════════════╗`);
    console.log(`║     MARCH 14 SNAPSHOT → MARCH 15 ROI VERIFICATION                      ║`);
    console.log(`╚═══════════════════════════════════════════════════════════════════════╝`);

    // Fetch snapshots from March 14
    const snapshots = await fetchMarch14Snapshots();

    // Fetch ROI from March 15
    const roiTransactions = await fetchMarch15ROI();

    // Verify if ROI was calculated correctly
    if (snapshots && roiTransactions) {
      await verifyROICalculation(snapshots, roiTransactions);
    }

    console.log('\n');
  } catch (error) {
    console.error('[ERROR]', error.message);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

main();
