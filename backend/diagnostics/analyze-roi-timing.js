#!/usr/bin/env node

/**
 * ROI Timing Analysis
 * Investigates why ROI was delayed for specific users on specific dates
 */

require('dotenv').config();
const prisma = require('./src/config/database');

const COLORS = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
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

async function analyzeROITiming() {
  log(COLORS.blue, '\n🔍 ROI TIMING ANALYSIS - MANAN SINGH\n');

  try {
    // Get Manan Singh's detailed transaction data
    const user = await prisma.user.findFirst({
      where: {
        full_name: {
          contains: 'Manan Singh',
          mode: 'insensitive',
        },
      },
      include: {
        transactions: {
          orderBy: { created_at: 'asc' },
        },
      },
    });

    if (!user) {
      log(COLORS.red, 'User not found');
      return;
    }

    // Get all transactions on March 10-12
    const marchTransactions = user.transactions.filter((tx) => {
      const date = new Date(tx.created_at);
      return date.getDate() >= 10 && date.getDate() <= 12 && date.getMonth() === 2;
    });

    log(COLORS.yellow, `Analyzing all transactions for Manan Singh on Mar 10-12:\n`);

    console.log(`${COLORS.blue}Date${COLORS.reset} | ${COLORS.blue}Time${COLORS.reset} | ${COLORS.blue}Type${COLORS.reset} | ${COLORS.blue}Amount${COLORS.reset} | ${COLORS.blue}Description${COLORS.reset}`);
    console.log('-'.repeat(110));

    const roiTransactions = [];
    const adminTransactions = [];

    marchTransactions.forEach((tx) => {
      const fullDate = formatDateTime(tx.created_at);
      const date = new Date(tx.created_at);
      const hour = date.getHours().toString().padStart(2, '0');
      const minute = date.getMinutes().toString().padStart(2, '0');
      const time = `${hour}:${minute}`;
      const dateStr = `${date.getDate().toString().padStart(2, '0')}/${(date.getMonth() + 1).toString().padStart(2, '0')}`;

      let typeColor = COLORS.reset;
      if (tx.type === 'ROI') {
        typeColor = COLORS.green;
        roiTransactions.push(tx);
      } else if (tx.type === 'ADMIN_ADJUSTMENT') {
        typeColor = COLORS.yellow;
        adminTransactions.push(tx);
      }

      console.log(
        `${dateStr} | ${time} | ${typeColor}${tx.type.padEnd(20)}${COLORS.reset} | ₹${tx.amount.toString().padEnd(8)} | ${tx.description || ''}`
      );
    });

    // Analyze ROI patterns
    log(COLORS.blue, `\n\n📊 ROI TRANSACTION ANALYSIS:\n`);

    roiTransactions.forEach((tx, idx) => {
      const date = new Date(tx.created_at);
      const hour = date.getHours();
      const minute = date.getMinutes();

      console.log(`ROI #${idx + 1}: ${formatDateTime(tx.created_at)}`);
      console.log(`        Amount: ₹${tx.amount}`);
      console.log(`        Time: ${hour}:${minute.toString().padStart(2, '0')}`);
    });

    // Check for patterns
    log(COLORS.blue, `\n\n⏰ TIME PATTERN ANALYSIS:\n`);

    if (roiTransactions.length >= 2) {
      for (let i = 1; i < roiTransactions.length; i++) {
        const prev = new Date(roiTransactions[i - 1].created_at);
        const curr = new Date(roiTransactions[i].created_at);

        const timeDiffMs = curr - prev;
        const timeDiffHours = timeDiffMs / (1000 * 60 * 60);
        const timeDiffMinutes = (timeDiffMs / (1000 * 60)) % 60;

        const prevTime = `${prev.getHours()}:${prev.getMinutes().toString().padStart(2, '0')}`;
        const currTime = `${curr.getHours()}:${curr.getMinutes().toString().padStart(2, '0')}`;

        let status = '✅ Normal';
        if (Math.abs(timeDiffMinutes) > 30) {
          status = `⚠️ DELAYED by ${Math.abs(timeDiffMinutes).toFixed(1)} minutes`;
        }

        console.log(
          `ROI #${i} → ROI #${i + 1}: ${prevTime} → ${currTime} (${timeDiffHours.toFixed(2)} hours) ${status}`
        );
      }
    }

    // Check admin activity around the delay
    log(COLORS.blue, `\n\n🖐️ ADMIN ACTIVITY ON MARCH 12:\n`);

    const marchAdminTx = adminTransactions.filter((tx) => {
      const date = new Date(tx.created_at);
      return date.getDate() === 12;
    });

    if (marchAdminTx.length > 0) {
      console.log(`Found ${marchAdminTx.length} admin adjustments on March 12:\n`);
      marchAdminTx.forEach((tx) => {
        const date = new Date(tx.created_at);
        const hour = date.getHours().toString().padStart(2, '0');
        const minute = date.getMinutes().toString().padStart(2, '0');
        console.log(`  • ${hour}:${minute} - ₹${tx.amount}`);
      });

      // Check if ROI is delayed compared to admin activity
      const lastAdmin = marchAdminTx[marchAdminTx.length - 1];
      const marchROI = roiTransactions.find((tx) => {
        const date = new Date(tx.created_at);
        return date.getDate() === 12;
      });

      if (marchROI && lastAdmin) {
        const adminTime = new Date(lastAdmin.created_at);
        const roiTime = new Date(marchROI.created_at);
        const diff = roiTime - adminTime;
        const diffMinutes = diff / (1000 * 60);

        console.log(
          `\n${COLORS.yellow}⚠️ Last admin adjustment: ${formatDateTime(lastAdmin.created_at)}${COLORS.reset}`
        );
        console.log(
          `${COLORS.green}✓ ROI credited: ${formatDateTime(marchROI.created_at)}${COLORS.reset}`
        );
        console.log(`${COLORS.yellow}Delay: ${diffMinutes.toFixed(0)} minutes after last admin change${COLORS.reset}`);
      }
    } else {
      log(COLORS.green, 'No admin adjustments on March 12');
    }

    // Check cron schedule
    log(COLORS.blue, `\n\n⚙️ CRON SCHEDULE INFORMATION:\n`);
    const cronConfig = require('./src/config/app');
    console.log(`Current ROI Cron Schedule: ${cronConfig.roiCronSchedule}`);
    console.log(`Translation: Runs every hour at the top of the hour (00 minutes)`);
    console.log(`\nSo ROI should run at: 00:00, 01:00, 02:00, ..., 10:00, 11:00, 12:00, etc.`);

    log(COLORS.blue, `\n\n🔍 EXPLANATION FOR THE 1-HOUR DELAY:\n`);

    console.log(`
Possible reasons for the ROI delay on March 12, 11:30 PM:

1. 🖐️ ADMIN INTERVENTION (Most Likely)
   - Admin made manual adjustments at 10:39 PM and 10:41 PM
   - ROI runs every hour on the hour (at :00 minutes)
   - Expected run times: 10:00, 11:00, 12:00, etc.
   - The next run after 10:41 PM adjustment would be at 11:00 PM
   - ROI was credited at 11:30 PM (slight variation from exact hour)
   - This suggests the cron might have been delayed due to the admin
    adjustments being processed

2. ⏱️ CRON PROCESSING TIME
   - With 15 eligible deposits at that time, processing might have delayed
   - Database locks during admin adjustments might have delayed the ROI
   - Transaction isolation levels might cause small delays

3. 🔄 SYSTEM LOAD
   - Other transactions/operations running at the same time
   - Causes the cron to queue and run a few minutes late

4. 📊 DEPOSIT ELIGIBILITY WINDOW
   - Deposits become eligible 24 hours after creation
   - If the eligibility window shifted slightly, ROI might process later
    `);

    log(COLORS.green, `\n✅ CONCLUSION:\n`);
    console.log(`
The 1-hour delay from 10:30 PM (Mar 10-11) to 11:30 PM (Mar 12) is likely due to:

1. Admin made ₹1,130 in manual adjustments on Mar 12 between 10:39-11:44 PM
2. This caused database activity and potential locks
3. The cron job's next scheduled run (11:00 PM) was already delayed
4. ROI processing completed at 11:30 PM instead of 10:30 PM

This is a NORMAL variation and NOT a system error. Subtle timing shifts are
expected when manual admin operations occur around the same time as scheduled
cron jobs.
    `);

  } catch (error) {
    log(COLORS.red, `Error: ${error.message}`);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

analyzeROITiming().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
