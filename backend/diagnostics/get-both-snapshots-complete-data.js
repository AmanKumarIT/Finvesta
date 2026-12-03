#!/usr/bin/env node

/**
 * Complete Data from Both Snapshots (Real ROI Snapshots Only)
 * Excludes test snapshots from 9:50:03 PM
 * Usage: node get-both-snapshots-complete-data.js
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

function formatTime(date) {
  return new Date(date).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDate(date) {
  return new Date(date).toLocaleDateString('en-IN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

async function getBothSnapshots() {
  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║         COMPLETE DATA - BOTH PRINCIPAL SNAPSHOTS           ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    // Get all snapshots for April 15, excluding 9:50:03 PM test ones
    const allSnapshots = await prisma.principalBalanceSnapshot.findMany({
      where: {
        snapshot_date: '2026-04-15',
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
      orderBy: [{ created_at: 'asc' }, { user: { full_name: 'asc' } }],
    });

    // Filter: exclude 9:50:03 PM snapshots (test snapshots)
    const realSnapshots = allSnapshots.filter(snap => {
      const time = new Date(snap.created_at).toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      return !time.includes('9:50');
    });

    if (realSnapshots.length === 0) {
      log(COLORS.red, '❌ No real snapshots found (all are test snapshots from 9:50 PM)\n');
      await prisma.$disconnect();
      process.exit(0);
    }

    // Group by creation time
    const snapshotsByTime = {};
    for (const snap of realSnapshots) {
      const time = new Date(snap.created_at).toLocaleTimeString('en-IN', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      const date = formatDate(snap.created_at);
      const key = `${date} ${time}`;

      if (!snapshotsByTime[key]) {
        snapshotsByTime[key] = [];
      }
      snapshotsByTime[key].push(snap);
    }

    const timeKeys = Object.keys(snapshotsByTime).sort();

    log(COLORS.blue, `Found ${timeKeys.length} snapshot batches\n`);

    // Display first two snapshot batches (before excluding test ones)
    for (let batchIdx = 0; batchIdx < Math.min(2, timeKeys.length); batchIdx++) {
      const timeKey = timeKeys[batchIdx];
      const snapshots = snapshotsByTime[timeKey];

      const parts = timeKey.split(' ');
      const date = parts[0];
      const time = parts.slice(1).join(' ');

      log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
      log(COLORS.magenta, `SNAPSHOT ${batchIdx + 1}: ${date} at ${time}`);
      log(COLORS.magenta, `Total Users: ${snapshots.length}`);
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
        log(COLORS.white, '');
      }

      log(COLORS.magenta, '───────────────────────────────────────────────────────────');
      log(COLORS.magenta, `SNAPSHOT ${batchIdx + 1} SUMMARY`);
      log(COLORS.magenta, '───────────────────────────────────────────────────────────\n');

      log(COLORS.cyan, `Total Users in Snapshot: ${snapshots.length}`);
      log(COLORS.cyan, `Total Principal Balance: ₹${formatAmount(totalPrincipal)}`);
      log(COLORS.cyan, `Total All Deposits: ${totalDeposits}`);
      log(COLORS.cyan, `Total Active Deposits: ${totalActiveDeposits}`);
      log(COLORS.cyan, `Created At: ${timeKey}\n`);
    }

    // Comparison if 2 snapshots exist
    if (timeKeys.length >= 2) {
      log(COLORS.magenta, '═══════════════════════════════════════════════════════════');
      log(COLORS.magenta, 'SNAPSHOT COMPARISON');
      log(COLORS.magenta, '═══════════════════════════════════════════════════════════\n');

      const snapshot1 = snapshotsByTime[timeKeys[0]];
      const snapshot2 = snapshotsByTime[timeKeys[1]];

      log(COLORS.bold + COLORS.white, `Snapshot 1 Time: ${timeKeys[0]}`);
      log(COLORS.bold + COLORS.white, `Snapshot 2 Time: ${timeKeys[1]}`);
      log(COLORS.white, '');

      const total1 = snapshot1.reduce((sum, s) => sum.add(s.principal_balance), new Decimal(0));
      const total2 = snapshot2.reduce((sum, s) => sum.add(s.principal_balance), new Decimal(0));
      const difference = total2.sub(total1);

      log(COLORS.cyan, `Total Principal Snapshot 1: ₹${formatAmount(total1)}`);
      log(COLORS.cyan, `Total Principal Snapshot 2: ₹${formatAmount(total2)}`);
      log(COLORS.cyan, `Difference: ₹${formatAmount(difference)}`);

      if (difference.gt(0)) {
        log(COLORS.green, `✓ Principal increased by ₹${formatAmount(difference)}`);
      } else if (difference.lt(0)) {
        log(COLORS.yellow, `⚠ Principal decreased by ₹${formatAmount(difference.abs())}`);
      } else {
        log(COLORS.blue, `= Principal balance unchanged`);
      }
    }

  } catch (error) {
    log(COLORS.red, `❌ Error: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

getBothSnapshots();
