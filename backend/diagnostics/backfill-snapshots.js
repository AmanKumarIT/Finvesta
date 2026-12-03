/**
 * Utility: Backfill Principal Balance Snapshots
 * 
 * This script creates historical snapshots for past days.
 * Useful for:
 * - Backfilling snapshots after deploying the feature
 * - Testing ROI calculations against historical data
 * 
 * Usage:
 *   node backfill-snapshots.js --days 30
 *   (Creates snapshots for the last 30 days)
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const principalSnapshotService = require('../services/PrincipalSnapshotService');

async function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

async function backfillSnapshots(daysCount = 30) {
  console.log(`\n[BACKFILL] Starting snapshot backfill for last ${daysCount} days...`);

  const users = await prisma.user.findMany({
    include: {
      wallet: true,
      deposits: {
        where: { is_active: true },
      },
    },
  });

  let snapshotCount = 0;
  let errorCount = 0;

  // Generate snapshots for each day going backwards
  for (let daysAgo = daysCount; daysAgo >= 1; daysAgo--) {
    const snapshotDate = new Date();
    snapshotDate.setDate(snapshotDate.getDate() - daysAgo);
    const dateStr = await getISTDateString(snapshotDate);

    console.log(`\n[BACKFILL] Processing date: ${dateStr}`);

    for (const user of users) {
      try {
        const wallet = user.wallet;
        const activeDeposits = user.deposits;

        const totalDeposits = activeDeposits.reduce(
          (sum, dep) => sum.add(new Decimal(dep.amount)),
          new Decimal(0)
        );

        const principalBalance = new Decimal(wallet?.principal_balance || 0);

        // Create snapshot (skip if already exists)
        const existing = await prisma.principalBalanceSnapshot.findUnique({
          where: {
            user_id_snapshot_date: {
              user_id: user.id,
              snapshot_date: dateStr,
            },
          },
        });

        if (!existing) {
          await prisma.principalBalanceSnapshot.create({
            data: {
              user_id: user.id,
              snapshot_date: dateStr,
              principal_balance: principalBalance,
              total_deposits: totalDeposits,
              num_active_deposits: activeDeposits.length,
            },
          });
          snapshotCount++;
        }
      } catch (error) {
        console.error(`[BACKFILL] Error for user ${user.id}:`, error.message);
        errorCount++;
      }
    }
  }

  console.log(`\n[BACKFILL] Complete!`);
  console.log(`  ✓ Snapshots created: ${snapshotCount}`);
  console.log(`  ✗ Errors: ${errorCount}`);
  console.log(`  📊 Total users processed: ${users.length} × ${daysCount} days`);
}

// Run backfill
const args = process.argv.slice(2);
const daysIndex = args.indexOf('--days');
const days = daysIndex >= 0 ? parseInt(args[daysIndex + 1]) : 30;

backfillSnapshots(days)
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('[BACKFILL] Fatal error:', error);
    process.exit(1);
  });
