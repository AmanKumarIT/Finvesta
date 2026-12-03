#!/usr/bin/env node

/**
 * Comprehensive All-Users ROI Report
 * Shows all investments and auto-earned ROI for every user
 * Usage: node all-users-roi-report.js
 */

require('dotenv').config();
const prisma = require('./src/config/database');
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
};

function log(color, text) {
  console.log(`${color}${text}${COLORS.reset}`);
}

function formatDate(date) {
  return new Date(date).toLocaleDateString('en-IN', {
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  });
}

function getDaysAgo(date) {
  const now = new Date();
  const diffMs = now - new Date(date);
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  return diffDays;
}

async function generateAllUsersReport() {
  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║     COMPREHENSIVE ALL-USERS ROI & INVESTMENT REPORT       ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    const roiSettings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const dailyROI = roiSettings?.daily_roi_percentage || 1;

    // Get all users with their data
    const users = await prisma.user.findMany({
      where: { role: { not: 'admin' } }, // Exclude admin for cleaner report
      include: {
        wallet: true,
        deposits: {
          where: { is_active: true },
          orderBy: { created_at: 'asc' },
        },
        transactions: {
          where: { type: 'ROI' },
          orderBy: { created_at: 'asc' },
        },
        sponsor: {
          select: { full_name: true },
        },
      },
      orderBy: { created_at: 'asc' },
    });

    let grandTotalDeposited = new Decimal(0);
    let grandTotalAutoROI = new Decimal(0);
    let grandTotalWalletROI = new Decimal(0);
    let grandTotalManualAdded = new Decimal(0);
    let usersWithDeposits = 0;
    let usersWithManualAdditions = 0;

    // Create detailed user records
    const userReports = [];

    for (const user of users) {
      if (user.deposits.length === 0) continue;

      usersWithDeposits++;

      let userTotalDeposited = new Decimal(0);
      let userTotalAutoROI = new Decimal(0);

      // Calculate auto-earned ROI from transactions
      user.transactions.forEach((tx) => {
        userTotalAutoROI = userTotalAutoROI.add(tx.amount);
      });

      // Sum all deposits
      user.deposits.forEach((dep) => {
        userTotalDeposited = userTotalDeposited.add(dep.amount);
      });

      const walletROI = user.wallet?.roi_balance || new Decimal(0);
      const manualAdded = walletROI.sub(userTotalAutoROI);

      if (manualAdded.gt(0)) {
        usersWithManualAdditions++;
        grandTotalManualAdded = grandTotalManualAdded.add(manualAdded);
      }

      grandTotalDeposited = grandTotalDeposited.add(userTotalDeposited);
      grandTotalAutoROI = grandTotalAutoROI.add(userTotalAutoROI);
      grandTotalWalletROI = grandTotalWalletROI.add(walletROI);

      userReports.push({
        name: user.full_name,
        email: user.email,
        sponsor: user.sponsor?.full_name || 'None',
        deposits: user.deposits,
        totalDeposited: userTotalDeposited,
        autoROI: userTotalAutoROI,
        walletROI: walletROI,
        manualAdded: manualAdded,
        totalBalance: (user.wallet?.principal_balance || new Decimal(0))
          .add(user.wallet?.roi_balance || new Decimal(0))
          .add(user.wallet?.referral_balance || new Decimal(0)),
      });
    }

    // Sort by total invested
    userReports.sort((a, b) => b.totalDeposited.sub(a.totalDeposited));

    // Print table
    log(COLORS.blue, '\n📊 ALL USERS - INVESTMENT & ROI SUMMARY\n');

    console.log(`${COLORS.bold}Sr. Name (Email)                         Invested      Auto-ROI    Wallet     Manual   Total${COLORS.reset}`);
    console.log(`${COLORS.bold}${'-'.repeat(105)}${COLORS.reset}`);

    userReports.forEach((user, idx) => {
      const manualTag = user.manualAdded.gt(0) ? `${COLORS.yellow}✋${COLORS.reset}` : ' ';
      const name = `${user.name} (${user.email.substring(0, 25)})`;
      const namePad = name.substring(0, 40);

      console.log(
        `${(idx + 1).toString().padEnd(3)} ${namePad.padEnd(40)} ₹${user.totalDeposited
          .toString()
          .padStart(9)} ₹${user.autoROI
          .toString()
          .padStart(9)} ₹${user.walletROI
          .toString()
          .padStart(9)} ${manualTag}₹${user.manualAdded
          .toString()
          .padStart(7)} ₹${user.totalBalance.toString().padStart(10)}`
      );
    });

    console.log(`${COLORS.bold}${'-'.repeat(105)}${COLORS.reset}`);
    console.log(
      `${COLORS.bold}${'TOTAL'.padEnd(43)} ₹${grandTotalDeposited
        .toString()
        .padStart(9)} ₹${grandTotalAutoROI
        .toString()
        .padStart(9)} ₹${grandTotalWalletROI
        .toString()
        .padStart(9)}   ₹${grandTotalManualAdded.toString().padStart(7)}${COLORS.reset}`
    );

    // Detailed breakdown
    log(COLORS.blue, '\n\n📋 DETAILED BREAKDOWN BY USER\n');

    userReports.forEach((user, idx) => {
      log(COLORS.magenta, `${'═'.repeat(70)}`);
      log(
        COLORS.bold + COLORS.blue,
        `${idx + 1}. ${user.name} (${user.email})`
      );
      log(COLORS.magenta, `${'═'.repeat(70)}`);

      log(COLORS.reset, `Sponsor: ${user.sponsor}`);
      log(COLORS.reset, `\n💰 INVESTMENTS (${user.deposits.length} deposits):`);

      let depositTotal = new Decimal(0);
      user.deposits.forEach((dep, depIdx) => {
        depositTotal = depositTotal.add(dep.amount);
        const daysAgo = getDaysAgo(dep.created_at);
        const status = dep.last_roi_at
          ? `${COLORS.green}✓${COLORS.reset}`
          : `${COLORS.red}✗${COLORS.reset}`;
        console.log(
          `  ${depIdx + 1}. ₹${dep.amount.toString().padStart(8)} (${daysAgo} days old) ${status} `
        );
      });

      log(COLORS.reset, `\n💵 ROI DETAILS:`);
      log(COLORS.reset, `  Total Invested:        ₹${user.totalDeposited}`);
      log(COLORS.reset, `  Auto-Earned ROI:       ₹${user.autoROI}`);
      log(COLORS.reset, `  Wallet ROI Balance:    ₹${user.walletROI}`);

      if (user.manualAdded.gt(0)) {
        log(COLORS.yellow, `  Manual Addition (🖐️): ₹${user.manualAdded}`);
      }

      log(COLORS.reset, `\n  Daily ROI Rate:        ${dailyROI}%`);
      const expectedMonthly = user.totalDeposited
        .mul(new Decimal(dailyROI).div(100))
        .mul(30);
      log(COLORS.reset, `  Expected Monthly ROI:  ₹${expectedMonthly}`);

      // ROI percentage
      const roiPercent = user.totalDeposited.gt(0)
        ? ((user.autoROI / user.totalDeposited) * 100).toFixed(2)
        : '0';
      log(COLORS.reset, `  ROI Earned %:          ${roiPercent}% of principal`);

      log(COLORS.reset, `\n📊 WALLET BALANCES:`);
      const principal = user.deposits.reduce((sum, d) => sum.add(d.amount), new Decimal(0));
      const roi = user.walletROI;
      const referral = new Decimal(0); // We'll calculate from actual wallet data

      // Get actual wallet from user object
      if (user.wallet) {
        log(COLORS.reset, `  Principal Balance:     ₹${user.wallet.principal_balance}`);
        log(COLORS.reset, `  ROI Balance:           ₹${user.wallet.roi_balance}`);
        log(COLORS.reset, `  Referral Balance:      ₹${user.wallet.referral_balance}`);
      }

      log(COLORS.green, `  TOTAL:                 ₹${user.totalBalance}\n`);
    });

    // Grand summary
    log(COLORS.blue, '\n\n📈 GRAND SUMMARY\n');
    log(COLORS.reset, `Total Users (with deposits): ${usersWithDeposits}`);
    log(COLORS.reset, `Users with manual ROI additions: ${usersWithManualAdditions}`);
    log(COLORS.reset, `\nTotal System Statistics:`);
    log(COLORS.reset, `  Total Deposited (All Users):   ₹${grandTotalDeposited}`);
    log(COLORS.reset, `  Total Auto-Earned ROI:         ₹${grandTotalAutoROI}`);
    log(COLORS.reset, `  Total Wallet ROI Balance:      ₹${grandTotalWalletROI}`);

    if (grandTotalManualAdded.gt(0)) {
      log(
        COLORS.yellow,
        `  Total Manual Additions (🖐️):   ₹${grandTotalManualAdded}`
      );
    }

    const totalAutoROIPercent = grandTotalDeposited.gt(0)
      ? ((grandTotalAutoROI / grandTotalDeposited) * 100).toFixed(2)
      : '0';
    log(
      COLORS.reset,
      `  System Average ROI Earned:     ${totalAutoROIPercent}% of total principal`
    );

    const combinedAverage = grandTotalDeposited.gt(0)
      ? ((grandTotalWalletROI / grandTotalDeposited) * 100).toFixed(2)
      : '0';
    log(
      COLORS.reset,
      `  Combined (auto + manual):      ${combinedAverage}% of total principal`
    );

    log(COLORS.cyan, '\n╚════════════════════════════════════════════════════════════╝\n');
  } catch (error) {
    log(COLORS.red, `\n❌ Error: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

// Run report
generateAllUsersReport().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
