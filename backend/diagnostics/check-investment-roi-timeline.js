#!/usr/bin/env node

/**
 * Investment Timing & All-Time ROI Status Report
 * Shows investment dates, ROI eligibility timeline, and all-time ROI status
 * Usage: node check-investment-roi-timeline.js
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
  return new Date(date).toLocaleString('en-IN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDateOnly(date) {
  return new Date(date).toLocaleDateString('en-IN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function getHoursAgo(date) {
  const now = new Date();
  const diffMs = now - new Date(date);
  const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
  return diffHours;
}

function getDaysAgo(date) {
  const now = new Date();
  const diffMs = now - new Date(date);
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  return diffDays;
}

async function checkInvestmentROITimeline() {
  const targetUsers = [
    'Bittu Rai',
    'Manan Singh',
    'Desi Boy',
    'Nandan Kumar',
  ];

  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║   INVESTMENT TIMING & ALL-TIME ROI STATUS REPORT             ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    const now = new Date();
    const roiSettings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const dailyROI = roiSettings?.daily_roi_percentage || 1;

    for (const userName of targetUsers) {
      log(COLORS.magenta, `\n${'═'.repeat(65)}`);
      log(COLORS.blue, `👤 ${userName.toUpperCase()}`);
      log(COLORS.magenta, `${'═'.repeat(65)}`);

      // Find user by full_name (case-insensitive)
      const user = await prisma.user.findFirst({
        where: {
          full_name: {
            contains: userName,
            mode: 'insensitive',
          },
        },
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
        },
      });

      if (!user) {
        log(COLORS.red, `❌ User "${userName}" not found in database`);
        continue;
      }

      // Basic info
      log(COLORS.reset, `Email: ${user.email}`);

      if (user.deposits.length === 0) {
        log(COLORS.yellow, `\n⚠️  NO ACTIVE DEPOSITS - No ROI earned yet\n`);
        continue;
      }

      log(COLORS.reset, `\n${'─'.repeat(65)}\n`);

      let totalExpectedROI = new Decimal(0);
      let totalActualROI = new Decimal(0); // Will be calculated from actual transactions
      let totalDeposited = new Decimal(0);

      // Calculate actual earned ROI from transactions (excluding any manual additions)
      user.transactions.forEach((tx) => {
        totalActualROI = totalActualROI.add(tx.amount);
      });

      user.deposits.forEach((deposit, idx) => {
        const investmentDate = new Date(deposit.created_at);
        const hoursAgo = getHoursAgo(deposit.created_at);
        const daysAgo = getDaysAgo(deposit.created_at);
        const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const isEligibleForROI = deposit.created_at <= twentyFourHoursAgo;

        totalDeposited = totalDeposited.add(deposit.amount);

        // Header for deposit
        log(COLORS.bold + COLORS.blue, `\n📦 DEPOSIT #${idx + 1}: ₹${deposit.amount}`);
        log(COLORS.reset, `${'─'.repeat(65)}`);

        // Investment details
        log(COLORS.reset, `Investment Date/Time: ${formatDate(deposit.created_at)}`);
        log(COLORS.reset, `Age: ${daysAgo} days, ${hoursAgo % 24} hours (${hoursAgo} hours total)`);

        // ROI Eligibility Timeline
        const roiEligibleDate = new Date(deposit.created_at.getTime() + 24 * 60 * 60 * 1000);
        const daysUntilROI = getDaysAgo(roiEligibleDate);

        log(COLORS.reset, `\n🔔 ROI ELIGIBILITY TIMELINE:`);
        log(COLORS.reset, `   First ROI eligible: ${formatDate(roiEligibleDate)}`);

        if (isEligibleForROI) {
          const daysSinceEligible = getDaysAgo(roiEligibleDate);
          log(
            COLORS.green,
            `   ✅ ROI ELIGIBLE for ${daysSinceEligible} day(s)`
          );
        } else {
          const hoursUntilEligible = getHoursAgo(roiEligibleDate);
          log(
            COLORS.yellow,
            `   ⏳ Eligible in ${Math.abs(hoursUntilEligible)} hours`
          );
        }

        // ROI Calculation
        const dailyROIAmount = new Decimal(deposit.amount).mul(
          new Decimal(dailyROI).div(100)
        );
        
        log(COLORS.reset, `\n💰 ROI CALCULATION:`);
        log(COLORS.reset, `   Principal: ₹${deposit.amount}`);
        log(COLORS.reset, `   Daily ROI Rate: ${dailyROI}%`);
        log(COLORS.reset, `   Daily ROI Amount: ₹${dailyROIAmount}`);

        // Calculate expected ROI based on days since investment (excluding deposit day)
        let expectedROI = new Decimal(0);
        let roiEarnedDays = 0;

        if (isEligibleForROI) {
          // Count only FULL completed days (not including partial days or deposit day)
          const fullDaysEarned = getDaysAgo(new Date(deposit.created_at.getTime() + 48 * 60 * 60 * 1000)); // After 48 hours, count 1 full day
          roiEarnedDays = Math.max(0, fullDaysEarned);
          expectedROI = dailyROIAmount.mul(new Decimal(roiEarnedDays));
          log(COLORS.reset, `   Days earning ROI: ${roiEarnedDays} full day(s) (excluding deposit day)`);
          log(COLORS.reset, `   Expected Total ROI: ₹${expectedROI}`);
        } else {
          log(COLORS.yellow, `   Days earning ROI: 0 (Not yet eligible)`);
        }

        // Actual ROI Status
        log(COLORS.reset, `\n✅ ACTUAL AUTO-EARNED ROI STATUS:`);
        if (deposit.last_roi_at) {
          const lastROITime = formatDate(deposit.last_roi_at);
          const lastROIDaysAgo = getDaysAgo(deposit.last_roi_at);
          log(COLORS.green, `   Last auto ROI credited: ${lastROITime}`);
          log(
            COLORS.green,
            `   (${lastROIDaysAgo} day(s) ago, ${getHoursAgo(deposit.last_roi_at) % 24} hours ago)`
          );
        } else if (isEligibleForROI) {
          log(COLORS.red, `   ❌ MISSING AUTO ROI - Should have been credited by now!`);
        } else {
          log(COLORS.yellow, `   ⏳ Awaiting first auto ROI (due in 24 hours)`);
        }

        // ROI Status check
        totalExpectedROI = totalExpectedROI.add(expectedROI);

        log(COLORS.reset, `\n📊 DEPOSIT ROI SUMMARY:`);
        if (isEligibleForROI) {
          const roiReceived = deposit.last_roi_at ? 'YES' : 'NO';
          log(COLORS.green, `   Status: ${roiReceived === 'YES' ? '✅ ACTIVE' : '❌ MISSING'}`);
          log(COLORS.reset, `   Expected ROI (${roiEarnedDays} full days): ₹${expectedROI}`);
          log(COLORS.reset, `   (Auto-earned ROI only, excludes manual additions)`);
        } else {
          log(COLORS.yellow, `   Status: 🟡 TOO NEW (eligible in 24 hours)`);
        }
      });

      // Overall summary
      log(COLORS.reset, `\n${'═'.repeat(65)}`);
      log(COLORS.bold + COLORS.blue, `📈 ALL-TIME ROI SUMMARY`);
      log(COLORS.reset, `${'─'.repeat(65)}`);
      log(COLORS.yellow, `(Counting only auto-earned ROI from cron, excluding manual additions)`);

      log(COLORS.reset, `Total Deposited (All Deposits): ₹${totalDeposited}`);
      log(COLORS.reset, `Daily ROI Rate: ${dailyROI}%`);

      // Check which deposits are eligible
      const eligibleDeposits = user.deposits.filter(
        (d) => d.created_at <= new Date(now.getTime() - 24 * 60 * 60 * 1000)
      );

      if (eligibleDeposits.length > 0) {
        const oldestEligibleDeposit = eligibleDeposits[0];
        const fullDaysSinceOldest = getDaysAgo(
          new Date(oldestEligibleDeposit.created_at.getTime() + 48 * 60 * 60 * 1000)
        );

        log(COLORS.reset, `\nEligible for ROI: ${eligibleDeposits.length} deposit(s)`);
        log(COLORS.reset, `Oldest investment: ${fullDaysSinceOldest} full completed day(s)`);
        log(COLORS.green, `Expected Total ROI (all eligible): ₹${totalExpectedROI}`);
        log(COLORS.green, `Auto-Earned ROI (from transactions): ₹${totalActualROI}`);

        // Check if wallet balance has manual additions
        const walletROI = user.wallet?.roi_balance || new Decimal(0);
        if (walletROI.gt(totalActualROI)) {
          const manualAddition = walletROI.sub(totalActualROI);
          log(COLORS.blue, `Wallet ROI Balance: ₹${walletROI}`);
          log(COLORS.yellow, `  (Includes ₹${manualAddition} manually added by admin)`);
        } else if (walletROI.eq(totalActualROI)) {
          log(COLORS.green, `Wallet ROI Balance: ₹${walletROI} (all from auto-earn)`);
        }

        // Check if there's a discrepancy
        const difference = totalActualROI.sub(totalExpectedROI);
        if (difference.lt(0)) {
          log(
            COLORS.red,
            `❌ MISSING: ₹${totalExpectedROI.sub(totalActualROI)} (${((totalActualROI / totalExpectedROI) * 100).toFixed(1)}% auto-earned)`
          );
        } else if (difference.eq(0)) {
          log(COLORS.green, `✅ PERFECT - All expected ROI auto-earned!`);
        } else {
          log(COLORS.green, `✅ BONUS - More auto-earned than expected: ₹${difference}`);
        }

        // Efficiency calculation
        const percentage = totalExpectedROI.gt(0) 
          ? ((totalActualROI / totalExpectedROI) * 100).toFixed(1)
          : '0';
        log(COLORS.reset, `\nROI Efficiency: ${percentage}%`);

        if (percentage >= 99) {
          log(COLORS.green, `✅ Auto-earned ROI matches expectations!`);
        } else if (percentage >= 80) {
          log(COLORS.yellow, `⚠️  Most auto-earned, some pending`);
        } else {
          log(COLORS.red, `❌ Significant auto-earned ROI missing`);
        }
      } else {
        log(COLORS.yellow, `\n⏳ No deposits eligible for ROI yet (< 24 hours old)`);
      }
    }

    log(COLORS.cyan, '\n╚════════════════════════════════════════════════════════════╝\n');
  } catch (error) {
    log(COLORS.red, `\n❌ Error during check: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

// Run check
checkInvestmentROITimeline().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
