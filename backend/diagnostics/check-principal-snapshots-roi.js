#!/usr/bin/env node

/**
 * Check Principal Balance Snapshots for ROI Delivery
 * Verifies if snapshots were taken on April 14-15, 2026 for ROI delivery
 * Usage: node check-principal-snapshots-roi.js
 */

require('dotenv').config();
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const COLORS = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  magenta: '\x1b[35m',
  bold: '\x1b[1m',
  white: '\x1b[37m',
};

function log(color, text) {
  console.log(`${color}${text}${COLORS.reset}`);
}

function formatAmount(amount) {
  return new Decimal(amount).toFixed(2);
}

function formatDate(date) {
  return new Date(date).toLocaleDateString('en-IN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function formatTime(date) {
  return new Date(date).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

async function checkPrincipalSnapshots() {
  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║   PRINCIPAL BALANCE SNAPSHOTS - ROI DELIVERY VERIFICATION  ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    // Check snapshots for April 15, 2026 (ROI delivery date)
    const roiDeliveryDate = '2026-04-15';
    
    log(COLORS.blue, `📅 Checking snapshots for ROI Delivery Date: ${roiDeliveryDate}\n`);

    // Get all snapshots for April 15, 2026
    const snapshotsFor15 = await prisma.principalBalanceSnapshot.findMany({
      where: {
        snapshot_date: roiDeliveryDate,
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

    if (snapshotsFor15.length === 0) {
      log(COLORS.red, '❌ No snapshots found for April 15, 2026\n');
      
      // Check if snapshots exist for April 14
      log(COLORS.yellow, '📋 Checking for snapshots from April 14, 2026 (previous day)...\n');
      
      const snapshotsFor14 = await prisma.principalBalanceSnapshot.findMany({
        where: {
          snapshot_date: '2026-04-14',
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

      if (snapshotsFor14.length > 0) {
        log(COLORS.green, `✓ Found ${snapshotsFor14.length} snapshots from April 14, 2026`);
        log(COLORS.yellow, '   These snapshots from April 14 could be used for April 15 ROI delivery\n');
        
        // Display April 14 snapshots
        displaySnapshots(snapshotsFor14, '2026-04-14');
      } else {
        log(COLORS.red, '❌ No snapshots found for April 14, 2026 either\n');
      }
    } else {
      log(COLORS.green, `✅ Found ${snapshotsFor15.length} snapshots for April 15, 2026 (ROI Delivery Date)\n`);
      displaySnapshots(snapshotsFor15, '2026-04-15');
    }

    // Check ROI run history
    log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
    log(COLORS.magenta, 'ROI RUN HISTORY');
    log(COLORS.magenta, '═══════════════════════════════════════════════════════════\n');

    const roiRuns = await prisma.roiRun.findMany({
      where: {
        run_date: { in: ['2026-04-14', '2026-04-15'] },
      },
      orderBy: { executed_at: 'desc' },
    });

    if (roiRuns.length === 0) {
      log(COLORS.yellow, '⚠️ No ROI runs recorded for April 14-15, 2026\n');
    } else {
      for (const run of roiRuns) {
        log(COLORS.bold + COLORS.white, `📅 Run Date: ${run.run_date}`);
        log(COLORS.cyan, `   Status: ${run.status}`);
        log(COLORS.cyan, `   Executed At: ${formatTime(run.executed_at)}`);
        log(COLORS.white, '');
      }
    }

    // Summary
    log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
    log(COLORS.magenta, 'SNAPSHOT VERIFICATION FOR ROI DELIVERY');
    log(COLORS.magenta, '═══════════════════════════════════════════════════════════\n');

    if (snapshotsFor15.length > 0) {
      log(COLORS.green, `✅ SNAPSHOTS READY FOR ROI DELIVERY ON 2026-04-15`);
      log(COLORS.cyan, `   Total Snapshots: ${snapshotsFor15.length} users`);
      
      const totalPrincipal = snapshotsFor15.reduce((sum, snap) => {
        return sum.add(new Decimal(snap.principal_balance));
      }, new Decimal(0));
      
      log(COLORS.cyan, `   Total Principal Balance: ₹${formatAmount(totalPrincipal)}`);
    } else if (snapshotsFor14.length > 0) {
      log(COLORS.yellow, `⚠️ Snapshots found from April 14, 2026`);
      log(COLORS.yellow, `   ${snapshotsFor14.length} users have principal balance snapshots`);
      log(COLORS.yellow, `   These can be used for April 15 ROI if ROI was triggered with force flag`);
    } else {
      log(COLORS.red, `❌ NO PRINCIPAL BALANCE SNAPSHOTS FOUND FOR ROI DELIVERY`);
      log(COLORS.red, `   ROI cannot be delivered without principal balance snapshots`);
    }

    log(COLORS.white, '');

  } catch (error) {
    log(COLORS.red, `❌ Error: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

function displaySnapshots(snapshots, date) {
  log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
  log(COLORS.magenta, `PRINCIPAL BALANCE SNAPSHOTS FOR ${date}`);
  log(COLORS.magenta, '═══════════════════════════════════════════════════════════\n');

  let totalPrincipal = new Decimal(0);
  let totalDeposits = 0;
  let totalActiveDeposits = 0;

  for (const snapshot of snapshots) {
    totalPrincipal = totalPrincipal.add(snapshot.principal_balance);
    totalDeposits += snapshot.total_deposits;
    totalActiveDeposits += snapshot.num_active_deposits;

    log(COLORS.bold + COLORS.white, `👤 ${snapshot.user.full_name}`);
    log(COLORS.yellow, `   Email: ${snapshot.user.email}`);
    log(COLORS.green, `   Principal Balance: ₹${formatAmount(snapshot.principal_balance)}`);
    log(COLORS.cyan, `   Total Deposits: ${snapshot.total_deposits}`);
    log(COLORS.cyan, `   Active Deposits: ${snapshot.num_active_deposits}`);
    log(COLORS.cyan, `   Snapshot Created: ${formatTime(snapshot.created_at)}`);
    log(COLORS.white, '');
  }

  log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
  log(COLORS.magenta, `SNAPSHOT SUMMARY FOR ${date}`);
  log(COLORS.magenta, '═══════════════════════════════════════════════════════════\n');

  log(COLORS.cyan, `Total Users with Snapshots: ${snapshots.length}`);
  log(COLORS.cyan, `Total Principal Balance: ₹${formatAmount(totalPrincipal)}`);
  log(COLORS.cyan, `Total All Deposits: ${totalDeposits}`);
  log(COLORS.cyan, `Total Active Deposits: ${totalActiveDeposits}\n`);
}

checkPrincipalSnapshots();
