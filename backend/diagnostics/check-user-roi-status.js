#!/usr/bin/env node

/**
 * User-Specific ROI Status Report
 * Checks ROI status for specific users
 * Usage: node check-user-roi-status.js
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

function getDaysAgo(date) {
  const now = new Date();
  const diffMs = now - new Date(date);
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  return diffDays;
}

async function checkUserROIStatus() {
  const targetUsers = [
    'Bittu Rai',
    'Manan Singh',
    'Desi Boy',
    'Nandan Kumar',
  ];

  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║        USER-SPECIFIC ROI STATUS REPORT                     ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const roiSettings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const dailyROI = roiSettings?.daily_roi_percentage || 1;

    for (const userName of targetUsers) {
      log(COLORS.magenta, `\n${'═'.repeat(62)}`);
      log(COLORS.blue, `👤 ${userName.toUpperCase()}`);
      log(COLORS.magenta, `${'═'.repeat(62)}`);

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
            orderBy: { created_at: 'desc' },
            take: 20,
          },
          sponsor: {
            select: { full_name: true, email: true },
          },
          referrals: {
            select: { id: true, full_name: true, email: true },
          },
        },
      });

      if (!user) {
        log(COLORS.red, `❌ User "${userName}" not found in database`);
        continue;
      }

      // Display user info
      log(COLORS.reset, `\n📧 Email: ${user.email}`);
      log(COLORS.reset, `📱 Phone: ${user.phone}`);
      log(COLORS.reset, `👥 Referral Code: ${user.referral_code}`);
      log(COLORS.reset, `📅 Joined: ${formatDate(user.created_at)}`);

      // Sponsor info
      if (user.sponsor) {
        log(COLORS.reset, `🎯 Sponsor: ${user.sponsor.full_name} (${user.sponsor.email})`);
      } else {
        log(COLORS.yellow, `🎯 Sponsor: None (Root user)`);
      }

      // Wallet balances
      log(COLORS.blue, '\n💰 WALLET BALANCES');
      const principal = user.wallet?.principal_balance || new Decimal(0);
      const roi = user.wallet?.roi_balance || new Decimal(0);
      const referral = user.wallet?.referral_balance || new Decimal(0);
      const total = principal.add(roi).add(referral);

      console.log(`  Principal: ₹${principal}`);
      console.log(`  ROI:       ₹${roi}`);
      console.log(`  Referral:  ₹${referral}`);
      console.log(`  ════════════════════`);
      log(COLORS.green, `  TOTAL:     ₹${total}`);

      // Deposits and ROI status
      log(COLORS.blue, '\n📊 DEPOSITS & ROI STATUS');
      
      if (user.deposits.length === 0) {
        log(COLORS.yellow, '⚠️  No active deposits');
      } else {
        console.log(`\nTotal Active Deposits: ${user.deposits.length}\n`);

        let totalDepositAmount = new Decimal(0);
        let allROICreditsToday = new Decimal(0);

        user.deposits.forEach((deposit, idx) => {
          const daysAgo = getDaysAgo(deposit.created_at);
          const isEligible = deposit.created_at <= twentyFourHoursAgo;
          const lastROIDaysAgo = deposit.last_roi_at ? getDaysAgo(deposit.last_roi_at) : null;

          totalDepositAmount = totalDepositAmount.add(deposit.amount);

          const status =
            !isEligible
              ? `${COLORS.yellow}🟡 TOO NEW${COLORS.reset}`
              : !deposit.last_roi_at
              ? `${COLORS.red}🔴 MISSING ROI${COLORS.reset}`
              : `${COLORS.green}🟢 ACTIVE${COLORS.reset}`;

          log(
            COLORS.reset,
            `${idx + 1}. Deposit ₹${deposit.amount} (${daysAgo} days old) - ${status}`
          );

          if (deposit.last_roi_at) {
            const expectedROI = new Decimal(deposit.amount).mul(new Decimal(dailyROI).div(100));
            console.log(`   Last ROI: ${formatDate(deposit.last_roi_at)} (${lastROIDaysAgo} day(s) ago)`);
            console.log(`   Expected Daily ROI: ₹${expectedROI}`);
          } else if (isEligible) {
            console.log(`   ⚠️  OVERDUE - Created ${daysAgo} days ago but no ROI credited yet`);
          }
        });

        log(COLORS.reset, `\nTotal Deposit Amount: ₹${totalDepositAmount}`);
        const expectedMonthlyROI = totalDepositAmount.mul(new Decimal(dailyROI).div(100)).mul(30);
        log(
          COLORS.reset,
          `Expected Monthly ROI (at ${dailyROI}%): ₹${expectedMonthlyROI}`
        );
      }

      // ROI transaction history
      log(COLORS.blue, '\n💸 ROI TRANSACTION HISTORY (Last 20)');
      
      if (user.transactions.length === 0) {
        log(COLORS.yellow, 'No ROI transactions yet');
      } else {
        let totalROIReceived = new Decimal(0);
        user.transactions.forEach((tx) => {
          totalROIReceived = totalROIReceived.add(tx.amount);
          console.log(
            `  ${formatDate(tx.created_at)} - ₹${tx.amount} (Ref: ${tx.reference_id.substring(0, 8)}...)`
          );
        });
        log(COLORS.green, `\nTotal ROI Received: ₹${totalROIReceived}`);
      }

      // Referral network
      log(COLORS.blue, '\n🌳 REFERRAL NETWORK');
      log(COLORS.reset, `Direct Referrals: ${user.referrals.length}`);
      if (user.referrals.length > 0) {
        user.referrals.forEach((ref) => {
          console.log(`  • ${ref.full_name} (${ref.email})`);
        });
      }

      // Summary
      log(COLORS.blue, '\n✅ STATUS SUMMARY');
      if (user.deposits.length === 0) {
        log(COLORS.yellow, '⚠️  No deposits - No active ROI earnings');
      } else {
        const activeDepositsEligible = user.deposits.filter(
          (d) => d.created_at <= twentyFourHoursAgo
        ).length;
        const needsROI = user.deposits.filter(
          (d) => d.created_at <= twentyFourHoursAgo && !d.last_roi_at
        ).length;

        if (needsROI > 0) {
          log(
            COLORS.red,
            `❌ ${needsROI} deposit(s) missing ROI - NEEDS IMMEDIATE ATTENTION`
          );
        } else {
          log(COLORS.green, `✅ All ${activeDepositsEligible} eligible deposits receiving ROI on time`);
        }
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
checkUserROIStatus().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
