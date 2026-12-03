#!/usr/bin/env node

/**
 * ROI Audit Script
 * Checks that ROI of all users is credited on time
 * Usage: node check-roi-audit.js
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

async function auditROI() {
  log(COLORS.cyan, '\n╔════════════════════════════════════════════════════════════╗');
  log(COLORS.cyan, '║          ROI CREDIT AUDIT REPORT                          ║');
  log(COLORS.cyan, `║  Generated: ${new Date().toLocaleString('en-IN')}  ║`);
  log(COLORS.cyan, '╚════════════════════════════════════════════════════════════╝\n');

  try {
    // 1. Check ROI Run History
    log(COLORS.blue, '🔍 ROI RUN HISTORY');
    const roiRuns = await prisma.roiRun.findMany({
      orderBy: { executed_at: 'desc' },
      take: 30,
    });

    log(COLORS.reset, `Total ROI runs: ${roiRuns.length}`);
    
    if (roiRuns.length > 0) {
      log(COLORS.reset, '\nLast 10 runs:');
      roiRuns.slice(0, 10).forEach((run, idx) => {
        const status = run.status === 'COMPLETED' ? `${COLORS.green}✓${COLORS.reset}` : `${COLORS.red}✗${COLORS.reset}`;
        console.log(`  ${idx + 1}. ${run.run_date} - ${status} ${run.status} (${formatDate(run.executed_at)})`);
      });
    }

    // 2. Get system settings
    log(COLORS.blue, '\n⚙️  SYSTEM SETTINGS');
    const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    log(COLORS.reset, `Daily ROI Percentage: ${settings?.daily_roi_percentage || 'Not set'}%`);

    // 3. Check all users and their deposits
    log(COLORS.blue, '\n👥 USER ROI AUDIT');
    const users = await prisma.user.findMany({
      include: {
        deposits: {
          where: { is_active: true },
          orderBy: { created_at: 'asc' },
        },
        wallet: true,
        transactions: {
          where: { type: 'ROI' },
          orderBy: { created_at: 'desc' },
          take: 3,
        },
      },
      orderBy: { created_at: 'asc' },
    });

    log(COLORS.reset, `Total users: ${users.length}`);

    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    let summary = {
      usersWithDeposits: 0,
      depositsTotal: 0,
      depositsEligibleForROI: 0,
      depositsMissingROI: 0,
      roiCreditedTotal: new Decimal(0),
      issues: [],
    };

    users.forEach((user) => {
      if (user.deposits.length === 0) return;

      summary.usersWithDeposits++;

      let userHasIssues = false;
      let userIssueCount = 0;

      user.deposits.forEach((deposit) => {
        summary.depositsTotal++;

        const daysAgo = getDaysAgo(deposit.created_at);
        const isEligibleForROI = deposit.created_at <= twentyFourHoursAgo;

        if (isEligibleForROI) {
          summary.depositsEligibleForROI++;

          // Check if needs ROI
          if (!deposit.last_roi_at) {
            // Never received ROI but should have
            const issueMsg = `User: ${user.full_name} (${user.email}) - Deposit ${deposit.id.substring(0, 8)} (₹${deposit.amount}) created ${daysAgo} days ago - NO ROI CREDITED AT ALL`;
            summary.issues.push(issueMsg);
            summary.depositsMissingROI++;
            userHasIssues = true;
            userIssueCount++;
          } else {
            // Check if ROI is overdue
            const lastRoiDaysAgo = getDaysAgo(deposit.last_roi_at);
            if (lastRoiDaysAgo > 1) {
              const issueMsg = `User: ${user.full_name} (${user.email}) - Deposit ${deposit.id.substring(0, 8)} - Last ROI: ${lastRoiDaysAgo} days ago (should be daily)`;
              summary.issues.push(issueMsg);
              userHasIssues = true;
              userIssueCount++;
            }
          }
        }
      });

      // Print user details
      if (user.deposits.length > 0) {
        const roiBalance = user.wallet?.roi_balance || new Decimal(0);
        const hasIssueIndic = userHasIssues ? `${COLORS.red}⚠️ ${userIssueCount} ISSUE(S)${COLORS.reset}` : `${COLORS.green}✓ OK${COLORS.reset}`;

        console.log(
          `\n  ${user.full_name} (${user.email}) - ${user.deposits.length} deposits - ROI Balance: ₹${roiBalance} - ${hasIssueIndic}`
        );

        user.deposits.forEach((deposit) => {
          const daysAgo = getDaysAgo(deposit.created_at);
          const isEligibleForROI = deposit.created_at <= twentyFourHoursAgo;
          const eligibilityStatus =
            isEligibleForROI && !deposit.last_roi_at
              ? `${COLORS.red}🔴 MISSING ROI${COLORS.reset}`
              : isEligibleForROI && deposit.last_roi_at
              ? `${COLORS.green}🟢 ACTIVE${COLORS.reset}`
              : `${COLORS.yellow}🟡 TOO NEW${COLORS.reset}`;

          const roiInfo = deposit.last_roi_at
            ? ` | Last ROI: ${getDaysAgo(deposit.last_roi_at)} days ago`
            : '';

          console.log(
            `    • Deposit ₹${deposit.amount} created ${daysAgo} days ago ${eligibilityStatus}${roiInfo}`
          );
        });

        summary.roiCreditedTotal = summary.roiCreditedTotal.add(roiBalance);
      }
    });

    // 4. Summary Report
    log(COLORS.blue, '\n📊 AUDIT SUMMARY');
    console.log(`  Users with deposits: ${summary.usersWithDeposits}`);
    console.log(`  Total deposits: ${summary.depositsTotal}`);
    console.log(`  Deposits eligible for ROI: ${summary.depositsEligibleForROI}`);
    console.log(`  Deposits MISSING ROI: ${summary.depositsMissingROI}`);
    console.log(`  Total ROI credited (all wallets): ₹${summary.roiCreditedTotal}`);

    // 5. Critical Issues
    if (summary.issues.length > 0) {
      log(COLORS.red, '\n🚨 CRITICAL ISSUES FOUND:');
      summary.issues.forEach((issue, idx) => {
        console.log(`  ${idx + 1}. ${issue}`);
      });
    } else {
      log(COLORS.green, '\n✅ NO ISSUES FOUND - All users ROI is credited on time!');
    }

    // 6. Deposit eligibility check
    log(COLORS.blue, '\n📋 DEPOSITS AWAITING NEXT ROI');
    const recentEligibleDeposits = await prisma.deposit.findMany({
      where: {
        is_active: true,
        created_at: { lte: twentyFourHoursAgo },
        OR: [
          { last_roi_at: null },
          { last_roi_at: { lte: twentyFourHoursAgo } },
        ],
      },
      include: {
        user: { select: { full_name: true, email: true } },
      },
      take: 20,
    });

    if (recentEligibleDeposits.length > 0) {
      log(COLORS.yellow, `Found ${recentEligibleDeposits.length} deposits eligible for next ROI:${COLORS.reset}`);
      recentEligibleDeposits.slice(0, 10).forEach((dep) => {
        const lastRoiStatus = dep.last_roi_at ? `last ${getDaysAgo(dep.last_roi_at)} days ago` : 'never';
        console.log(
          `  • ${dep.user.full_name} - ₹${dep.amount} (created ${getDaysAgo(dep.created_at)} days ago, ROI ${lastRoiStatus})`
        );
      });
    }

    // 7. ROI transaction check
    log(COLORS.blue, '\n💰 RECENT ROI TRANSACTIONS');
    const recentROI = await prisma.transaction.findMany({
      where: { type: 'ROI' },
      include: { user: { select: { full_name: true, email: true } } },
      orderBy: { created_at: 'desc' },
      take: 10,
    });

    if (recentROI.length > 0) {
      log(COLORS.reset, `Last 10 ROI transactions:`);
      recentROI.forEach((tx) => {
        console.log(
          `  • ${formatDate(tx.created_at)} - ${tx.user.full_name} - ₹${tx.amount} (${tx.description || 'ROI'})`
        );
      });
    } else {
      log(COLORS.yellow, 'No ROI transactions found');
    }

    // Final Assessment
    log(COLORS.blue, '\n🎯 FINAL ASSESSMENT');
    if (summary.depositsMissingROI === 0) {
      log(COLORS.green, '✅ ALL USER ROI CREDITS ARE ON TIME');
    } else {
      log(COLORS.red, `❌ CRITICAL: ${summary.depositsMissingROI} deposits missing ROI credits`);
    }

    log(COLORS.cyan, '\n╚════════════════════════════════════════════════════════════╝\n');
  } catch (error) {
    log(COLORS.red, `\n❌ Error during audit: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

// Run audit
auditROI().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
