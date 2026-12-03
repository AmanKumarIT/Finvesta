#!/usr/bin/env node

/**
 * Comprehensive Detailed User Report
 * Shows all data including investments, ROI, transactions, referrals
 * Usage: node detailed-user-report.js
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

function formatDateTime(date) {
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

async function generateDetailedReport() {
  const targetUsers = [
    'Bittu Rai',
    'Manan Singh',
    'Desi Boy',
    'Nandan Kumar',
  ];

  log(COLORS.cyan, '\n╔══════════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║        COMPREHENSIVE DETAILED USER REPORT                          ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚══════════════════════════════════════════════════════════════════╝\n');

  try {
    const roiSettings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const dailyROI = roiSettings?.daily_roi_percentage || 1;

    for (const userName of targetUsers) {
      // Find user with all related data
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
            orderBy: { created_at: 'asc' },
          },
          transactions: {
            orderBy: { created_at: 'asc' },
          },
          sponsor: {
            select: {
              id: true,
              full_name: true,
              email: true,
              referral_code: true,
            },
          },
          referrals: {
            select: {
              id: true,
              full_name: true,
              email: true,
              referral_code: true,
              created_at: true,
            },
            orderBy: { created_at: 'asc' },
          },
          investmentPayments: {
            orderBy: { created_at: 'desc' },
          },
          withdrawals: {
            orderBy: { created_at: 'desc' },
          },
        },
      });

      if (!user) {
        log(COLORS.red, `❌ User "${userName}" not found`);
        continue;
      }

      log(COLORS.magenta, `\n${'═'.repeat(70)}`);
      log(COLORS.bold + COLORS.blue, `${userName.toUpperCase()}`);
      log(COLORS.magenta, `${'═'.repeat(70)}\n`);

      // 1. USER PROFILE
      log(COLORS.blue, '👤 USER PROFILE');
      log(COLORS.reset, `  ID:                    ${user.id}`);
      log(COLORS.reset, `  Full Name:             ${user.full_name}`);
      log(COLORS.reset, `  Email:                 ${user.email}`);
      log(COLORS.reset, `  Phone:                 ${user.phone}`);
      log(COLORS.reset, `  Referral Code:         ${user.referral_code}`);
      log(COLORS.reset, `  Role:                  ${user.role}`);
      log(COLORS.reset, `  Account Created:       ${formatDateTime(user.created_at)}`);
      log(COLORS.reset, `  Account Age:           ${getDaysAgo(user.created_at)} days`);
      log(COLORS.reset, `  Saved UPI ID:          ${user.saved_upi_id || 'None'}`);

      // 2. SPONSOR INFO
      log(COLORS.blue, '\n🎯 SPONSOR & NETWORK');
      if (user.sponsor) {
        log(COLORS.reset, `  Sponsor:               ${user.sponsor.full_name}`);
        log(COLORS.reset, `  Sponsor Email:         ${user.sponsor.email}`);
        log(COLORS.reset, `  Sponsor Code:          ${user.sponsor.referral_code}`);
      } else {
        log(COLORS.yellow, `  Sponsor:               None (Root User)`);
      }
      log(COLORS.reset, `  Direct Referrals:      ${user.referrals.length}`);
      if (user.referrals.length > 0) {
        user.referrals.forEach((ref, idx) => {
          console.log(
            `    ${idx + 1}. ${ref.full_name} (${ref.email}) - Joined: ${formatDateTime(ref.created_at)}`
          );
        });
      }

      // 3. WALLET BALANCES
      log(COLORS.blue, '\n💰 WALLET BALANCES');
      const principal = user.wallet?.principal_balance || new Decimal(0);
      const roi = user.wallet?.roi_balance || new Decimal(0);
      const referral = user.wallet?.referral_balance || new Decimal(0);
      const total = principal.add(roi).add(referral);

      console.log(`  Principal Balance:     ₹${principal}`);
      console.log(`  ROI Balance:           ₹${roi}`);
      console.log(`  Referral Balance:      ₹${referral}`);
      console.log(`  Last Updated:          ${formatDateTime(user.wallet?.updated_at || 'N/A')}`);
      log(COLORS.green, `  ═════════════════════════════════════`);
      log(COLORS.green, `  TOTAL BALANCE:         ₹${total}`);

      // 4. DEPOSITS & INVESTMENTS
      log(COLORS.blue, '\n📦 INVESTMENTS & DEPOSITS');
      log(COLORS.reset, `Total Deposits: ${user.deposits.length}\n`);

      if (user.deposits.length === 0) {
        log(COLORS.yellow, `No investments yet`);
      } else {
        let totalInvested = new Decimal(0);
        let totalAutoROI = new Decimal(0);

        // Count auto-earned ROI
        user.transactions
          .filter((t) => t.type === 'ROI')
          .forEach((t) => {
            totalAutoROI = totalAutoROI.add(t.amount);
          });

        user.deposits.forEach((deposit, idx) => {
          totalInvested = totalInvested.add(deposit.amount);
          const daysAgo = getDaysAgo(deposit.created_at);
          const status = deposit.is_active ? '🟢 ACTIVE' : '🔴 INACTIVE';

          console.log(
            `\n  Deposit #${idx + 1}: ₹${deposit.amount} ${status}`
          );
          console.log(`    ID:                  ${deposit.id}`);
          console.log(`    Amount:              ₹${deposit.amount}`);
          console.log(`    Created:             ${formatDateTime(deposit.created_at)}`);
          console.log(`    Days Old:            ${daysAgo} days`);
          console.log(`    Status:              ${deposit.is_active ? 'Active' : 'Inactive'}`);

          if (deposit.last_roi_at) {
            console.log(
              `    Last ROI:            ${formatDateTime(deposit.last_roi_at)} (${getDaysAgo(deposit.last_roi_at)} days ago)`
            );
          } else {
            console.log(`    Last ROI:            Never`);
          }

          // Calculate expected ROI
          const dailyAmount = new Decimal(deposit.amount).mul(
            new Decimal(dailyROI).div(100)
          );
          console.log(`    Expected Daily ROI:  ₹${dailyAmount}`);
        });

        console.log(
          `\n  Total Invested:        ₹${totalInvested}`
        );
        console.log(
          `  Total Auto-Earned ROI: ₹${totalAutoROI}`
        );
        const earnedPercent = totalInvested.gt(0)
          ? ((totalAutoROI / totalInvested) * 100).toFixed(2)
          : '0';
        console.log(
          `  ROI Percentage:        ${earnedPercent}% of principal`
        );
      }

      // 5. ROI TRANSACTIONS
      log(COLORS.blue, '\n💸 ROI TRANSACTION HISTORY');
      const roiTransactions = user.transactions.filter((t) => t.type === 'ROI');

      if (roiTransactions.length === 0) {
        log(COLORS.yellow, `No ROI transactions yet`);
      } else {
        log(COLORS.reset, `Total ROI Transactions: ${roiTransactions.length}\n`);
        let cumulativeROI = new Decimal(0);

        roiTransactions.forEach((tx, idx) => {
          cumulativeROI = cumulativeROI.add(tx.amount);
          console.log(
            `  ${idx + 1}. ${formatDateTime(tx.created_at)} - ₹${tx.amount}`
          );
          console.log(
            `     Reference: ${tx.reference_id} | Cumulative: ₹${cumulativeROI}`
          );
          if (tx.description) {
            console.log(`     Description: ${tx.description}`);
          }
        });

        log(COLORS.green, `\n  Total ROI Earned: ₹${cumulativeROI}`);
      }

      // 6. COMMISSION TRANSACTIONS
      log(COLORS.blue, '\n🤝 COMMISSION TRANSACTIONS');
      const commissionTransactions = user.transactions.filter((t) =>
        ['L1_COMMISSION', 'L2_COMMISSION', 'L3_COMMISSION', 'DIRECT_BONUS'].includes(
          t.type
        )
      );

      if (commissionTransactions.length === 0) {
        log(COLORS.yellow, `No commission transactions yet`);
      } else {
        log(COLORS.reset, `Total Commission Transactions: ${commissionTransactions.length}\n`);
        let l1Total = new Decimal(0);
        let l2Total = new Decimal(0);
        let l3Total = new Decimal(0);
        let bonusTotal = new Decimal(0);

        commissionTransactions.forEach((tx) => {
          if (tx.type === 'L1_COMMISSION') l1Total = l1Total.add(tx.amount);
          if (tx.type === 'L2_COMMISSION') l2Total = l2Total.add(tx.amount);
          if (tx.type === 'L3_COMMISSION') l3Total = l3Total.add(tx.amount);
          if (tx.type === 'DIRECT_BONUS') bonusTotal = bonusTotal.add(tx.amount);
        });

        console.log(`  L1 Commission (25%):   ₹${l1Total}`);
        console.log(`  L2 Commission (5%):    ₹${l2Total}`);
        console.log(`  L3 Commission (3%):    ₹${l3Total}`);
        console.log(`  Direct Bonus (5%):     ₹${bonusTotal}`);
        const totalCommission = l1Total.add(l2Total).add(l3Total).add(bonusTotal);
        log(
          COLORS.green,
          `  TOTAL COMMISSIONS:     ₹${totalCommission}`
        );

        log(COLORS.reset, `\nDetailed Commission Log:`);
        commissionTransactions.forEach((tx, idx) => {
          console.log(
            `  ${idx + 1}. ${formatDateTime(tx.created_at)} - ${tx.type} - ₹${tx.amount}`
          );
        });
      }

      // 7. ALL TRANSACTIONS
      log(COLORS.blue, '\n📋 ALL TRANSACTIONS (COMPLETE HISTORY)');
      log(COLORS.reset, `Total Transactions: ${user.transactions.length}\n`);

      // Group by type
      const txTypes = {};
      user.transactions.forEach((tx) => {
        if (!txTypes[tx.type]) txTypes[tx.type] = [];
        txTypes[tx.type].push(tx);
      });

      Object.keys(txTypes).forEach((type) => {
        const txs = txTypes[type];
        const total = txs.reduce((sum, t) => sum.add(t.amount), new Decimal(0));
        console.log(`\n  ${type} (${txs.length} transactions) - Total: ₹${total}`);
        txs.slice(0, 5).forEach((tx) => {
          console.log(
            `    • ${formatDateTime(tx.created_at)} - ₹${tx.amount}`
          );
        });
        if (txs.length > 5) {
          console.log(`    ... and ${txs.length - 5} more`);
        }
      });

      // 8. WITHDRAWAL REQUESTS
      log(COLORS.blue, '\n💸 WITHDRAWAL REQUESTS');
      if (user.withdrawals.length === 0) {
        log(COLORS.yellow, `No withdrawal requests yet`);
      } else {
        log(COLORS.reset, `Total Requests: ${user.withdrawals.length}\n`);
        user.withdrawals.forEach((wd, idx) => {
          const statusColor =
            wd.status === 'PENDING'
              ? COLORS.yellow
              : wd.status === 'APPROVED'
              ? COLORS.green
              : COLORS.red;
          console.log(
            `  ${idx + 1}. ${formatDateTime(wd.created_at)} - ${statusColor}${wd.status}${COLORS.reset}`
          );
          console.log(`     Wallet Type:         ${wd.wallet_type}`);
          console.log(`     Requested Amount:    ₹${wd.requested_amount}`);
          console.log(`     Admin Charge:        ₹${wd.admin_charge}`);
          console.log(`     Net Amount:          ₹${wd.net_amount}`);
          console.log(`     UPI ID:              ${wd.upi_id || 'Not provided'}`);
          if (wd.processed_at) {
            console.log(
              `     Processed:           ${formatDateTime(wd.processed_at)}`
            );
          }
        });
      }

      // 9. PAYMENT SUBMISSIONS
      log(COLORS.blue, '\n📸 PAYMENT SUBMISSIONS');
      if (user.investmentPayments.length === 0) {
        log(COLORS.yellow, `No payment submissions yet`);
      } else {
        log(COLORS.reset, `Total Submissions: ${user.investmentPayments.length}\n`);
        user.investmentPayments.forEach((payment, idx) => {
          const statusColor =
            payment.status === 'pending'
              ? COLORS.yellow
              : payment.status === 'approved'
              ? COLORS.green
              : COLORS.red;
          console.log(
            `  ${idx + 1}. ${formatDateTime(payment.created_at)} - ${statusColor}${payment.status}${COLORS.reset}`
          );
          console.log(`     Amount Entered:      ₹${payment.amount_entered}`);
          console.log(
            `     Amount Credited:     ${payment.amount_credited ? `₹${payment.amount_credited}` : 'Pending'}`
          );
          console.log(`     Screenshot:          ${payment.screenshot_url}`);
          if (payment.admin_note) {
            console.log(`     Admin Note:          ${payment.admin_note}`);
          }
        });
      }

      // 10. SUMMARY STATISTICS
      log(COLORS.blue, '\n📊 SUMMARY STATISTICS');

      const totalInvested = user.deposits.reduce(
        (sum, d) => sum.add(d.amount),
        new Decimal(0)
      );
      const totalROI = user.transactions
        .filter((t) => t.type === 'ROI')
        .reduce((sum, t) => sum.add(t.amount), new Decimal(0));
      const totalCommission = user.transactions
        .filter((t) =>
          ['L1_COMMISSION', 'L2_COMMISSION', 'L3_COMMISSION', 'DIRECT_BONUS'].includes(
            t.type
          )
        )
        .reduce((sum, t) => sum.add(t.amount), new Decimal(0));

      console.log(`  Active Deposits:       ${user.deposits.filter((d) => d.is_active).length}`);
      console.log(`  Total Invested:        ₹${totalInvested}`);
      console.log(`  Auto-Earned ROI:       ₹${totalROI}`);
      console.log(`  Total Commissions:     ₹${totalCommission}`);
      console.log(`  Pending Withdrawals:   ${user.withdrawals.filter((w) => w.status === 'PENDING').length}`);
      console.log(`  Completed Withdrawals: ${user.withdrawals.filter((w) => w.status === 'APPROVED').length}`);
      console.log(`  Total Transactions:    ${user.transactions.length}`);

      const allEarnings = totalROI.add(totalCommission);
      log(COLORS.green, `\n  TOTAL EARNINGS:        ₹${allEarnings}`);
      const totalBalance = principal.add(roi).add(referral);
      log(COLORS.green, `  CURRENT TOTAL BALANCE: ₹${totalBalance}`);
    }

    log(COLORS.cyan, '\n╚══════════════════════════════════════════════════════════════════╝\n');
  } catch (error) {
    log(COLORS.red, `\n❌ Error: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

// Run report
generateDetailedReport().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
