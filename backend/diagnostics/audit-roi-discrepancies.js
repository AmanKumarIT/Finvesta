/**
 * Diagnostic: Audit Past ROI Transactions & Identify Discrepancies
 * 
 * This script:
 * 1. Compares delivered ROI against what it SHOULD have been
 * 2. Identifies users who got overpaid or underpaid
 * 3. Generates a reconciliation report
 * 4. (Optional) Creates correction transactions
 * 
 * Usage:
 *   node audit-roi-discrepancies.js --mode analyze
 *   node audit-roi-discrepancies.js --mode report --format csv
 *   node audit-roi-discrepancies.js --mode fix --from 2026-03-01 --to 2026-03-14
 */

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const fs = require('fs');
const path = require('path');

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

function getISTMidnightUTC(forDate) {
  const d = forDate ? new Date(forDate) : new Date();
  const istMs = d.getTime() + 5.5 * 60 * 60 * 1000;
  const istMidnight = new Date(istMs);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return new Date(istMidnight.getTime() - 5.5 * 60 * 60 * 1000);
}

/**
 * Analyze ROI discrepancies for a given date range
 */
async function analyzeROIDiscrepancies(fromDate = null, toDate = null) {
  console.log('\n[AUDIT] Analyzing ROI Discrepancies...\n');

  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const dailyRoiPercentage = new Decimal(settings?.daily_roi_percentage || 1.0);
  const roiRate = dailyRoiPercentage.div(100);

  let startDate = fromDate || new Date();
  startDate.setDate(startDate.getDate() - 30); // Last 30 days by default
  const startDateStr = getISTDateString(startDate);
  const endDateStr = toDate || getISTDateString(new Date());

  console.log(`Date Range: ${startDateStr} to ${endDateStr}`);
  console.log(`ROI Rate: ${dailyRoiPercentage}% daily\n`);

  // Get all ROI transactions in date range
  const dayStart = new Date(startDateStr + 'T00:00:00Z');
  const dayEnd = new Date(endDateStr + 'T23:59:59Z');

  const roiTransactions = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: {
        gte: dayStart,
        lte: dayEnd,
      },
    },
    include: {
      user: {
        select: {
          id: true,
          full_name: true,
          email: true,
          wallet: true,
          deposits: {
            where: { is_active: true },
          },
        },
      },
    },
    orderBy: [
      { user_id: 'asc' },
      { created_at: 'asc' },
    ],
  });

  console.log(`Found ${roiTransactions.length} ROI transactions\n`);

  let totalOverpaid = new Decimal(0);
  let totalUnderpaid = new Decimal(0);
  let overpaidCount = 0;
  let underpaidCount = 0;
  let fairCount = 0;

  const discrepancies = [];

  for (const tx of roiTransactions) {
    const txDate = getISTDateString(tx.created_at);
    const currentWallet = new Decimal(tx.user.wallet?.principal_balance || 0);

    // Calculate what ROI SHOULD have been
    const expectedROI = currentWallet.mul(roiRate);
    const actualROI = new Decimal(tx.amount);
    const difference = actualROI.sub(expectedROI);

    if (!difference.equals(0)) {
      discrepancies.push({
        userId: tx.user.id,
        userName: tx.user.full_name,
        email: tx.user.email,
        txDate: txDate,
        txId: tx.id,
        currentWallet: currentWallet.toNumber(),
        expectedROI: expectedROI.toNumber(),
        actualROI: actualROI.toNumber(),
        difference: difference.toNumber(),
        status: difference.greaterThan(0) ? 'OVERPAID' : 'UNDERPAID',
      });

      if (difference.greaterThan(0)) {
        totalOverpaid = totalOverpaid.add(difference);
        overpaidCount++;
      } else {
        totalUnderpaid = totalUnderpaid.add(difference.abs());
        underpaidCount++;
      }
    } else {
      fairCount++;
    }
  }

  console.log('='.repeat(100));
  console.log('📊 AUDIT SUMMARY');
  console.log('='.repeat(100));
  console.log(`Total Transactions Audited: ${roiTransactions.length}`);
  console.log(`  ✓ Fair (no discrepancy):     ${fairCount}`);
  console.log(`  ⬆️ Overpaid:                 ${overpaidCount} (Total: ₹${totalOverpaid.toFixed(2)})`);
  console.log(`  ⬇️ Underpaid:                ${underpaidCount} (Total: ₹${totalUnderpaid.toFixed(2)})`);
  console.log(`  Net Discrepancy:            ₹${totalOverpaid.sub(totalUnderpaid).toFixed(2)}`);
  console.log('='.repeat(100));

  if (discrepancies.length > 0) {
    console.log('\nDetailed Discrepancies:\n');
    for (const disc of discrepancies) {
      console.log(`${disc.status === 'OVERPAID' ? '⬆️' : '⬇️'} ${disc.userName} (${disc.email})`);
      console.log(`   Date: ${disc.txDate}`);
      console.log(`   Current Principal: ₹${disc.currentWallet.toFixed(2)}`);
      console.log(`   Expected ROI:      ₹${disc.expectedROI.toFixed(2)}`);
      console.log(`   Actual ROI:        ₹${disc.actualROI.toFixed(2)}`);
      console.log(`   Difference:        ₹${Math.abs(disc.difference).toFixed(2)} (${disc.status})`);
      console.log();
    }
  }

  return {
    discrepancies,
    summary: {
      totalTransactions: roiTransactions.length,
      fairTransactions: fairCount,
      overpaidCount,
      underpaidCount,
      totalOverpaid: totalOverpaid.toFixed(2),
      totalUnderpaid: totalUnderpaid.toFixed(2),
      netDiscrepancy: totalOverpaid.sub(totalUnderpaid).toFixed(2),
    },
  };
}

/**
 * Export audit results to CSV
 */
async function exportToCSV(discrepancies, summary) {
  const filename = `roi-audit-${getISTDateString(new Date())}.csv`;
  const filepath = path.join(__dirname, filename);

  let csv = 'User Name,Email,Date,Current Principal,Expected ROI,Actual ROI,Difference,Status\n';

  for (const disc of discrepancies) {
    csv += `"${disc.userName}","${disc.email}",${disc.txDate},${disc.currentWallet},${disc.expectedROI},${disc.actualROI},${disc.difference},${disc.status}\n`;
  }

  csv += '\n\nSUMMARY\n';
  csv += `Total Transactions,${summary.totalTransactions}\n`;
  csv += `Fair Transactions,${summary.fairTransactions}\n`;
  csv += `Overpaid Count,${summary.overpaidCount}\n`;
  csv += `Underpaid Count,${summary.underpaidCount}\n`;
  csv += `Total Overpaid,${summary.totalOverpaid}\n`;
  csv += `Total Underpaid,${summary.totalUnderpaid}\n`;
  csv += `Net Discrepancy,${summary.netDiscrepancy}\n`;

  fs.writeFileSync(filepath, csv);
  console.log(`\n📄 Report exported to: ${filepath}`);
}

/**
 * Create correction transactions for underpaid users
 */
async function createCorrectionTransactions(discrepancies, dryRun = true) {
  console.log(`\n[CORRECTION] ${dryRun ? 'DRY RUN - ' : ''}Creating correction transactions...`);
  console.log('='.repeat(100));

  const underpaidUsers = discrepancies.filter(d => d.status === 'UNDERPAID');

  if (underpaidUsers.length === 0) {
    console.log('No underpaid users found. No corrections needed.');
    return;
  }

  let totalCorrection = new Decimal(0);

  for (const disc of underpaidUsers) {
    const correctionAmount = new Decimal(disc.difference).abs(); // Make positive

    try {
      if (!dryRun) {
        // Create correction transaction
        await prisma.transaction.create({
          data: {
            user_id: disc.userId,
            wallet_type: 'ROI',
            type: 'ROI_CORRECTION',
            amount: correctionAmount,
            description: `ROI Correction for ${disc.txDate}: ₹${disc.difference.toFixed(2)} underpaid`,
          },
        });

        // Credit to roi_balance
        await prisma.wallet.update({
          where: { user_id: disc.userId },
          data: {
            roi_balance: { increment: correctionAmount },
          },
        });
      }

      totalCorrection = totalCorrection.add(correctionAmount);

      console.log(
        `${dryRun ? '[DRY] ' : '✓ '} ${disc.userName}: +₹${correctionAmount.toFixed(2)} correction`
      );
    } catch (error) {
      console.error(`❌ Error processing ${disc.userName}:`, error.message);
    }
  }

  console.log('='.repeat(100));
  console.log(`Total Corrections: ₹${totalCorrection.toFixed(2)}`);
  if (dryRun) {
    console.log('[DRY RUN] No changes were made. Run with --confirm to apply.');
  }
}

// Main
async function main() {
  const args = process.argv.slice(2);
  const modeIndex = args.indexOf('--mode');
  const mode = modeIndex >= 0 ? args[modeIndex + 1] : 'analyze';
  const formatIndex = args.indexOf('--format');
  const format = formatIndex >= 0 ? args[formatIndex + 1] : 'console';
  const fromIndex = args.indexOf('--from');
  const fromDate = fromIndex >= 0 ? args[fromIndex + 1] : null;
  const toIndex = args.indexOf('--to');
  const toDate = toIndex >= 0 ? args[toIndex + 1] : null;
  const confirm = args.includes('--confirm');

  try {
    console.log(`\n╔═══════════════════════════════════════════╗`);
    console.log(`║     ROI TRANSACTION AUDIT & RECONCILIATION     ║`);
    console.log(`╚═══════════════════════════════════════════╝\n`);

    if (mode === 'analyze') {
      const result = await analyzeROIDiscrepancies(fromDate ? new Date(fromDate) : null, toDate);

      if (format === 'csv') {
        await exportToCSV(result.discrepancies, result.summary);
      }

      if (result.discrepancies.length > 0 && result.summary.underpaidCount > 0) {
        console.log('\n📝 Run with --mode fix to create corrections.');
      }
    } else if (mode === 'fix') {
      const result = await analyzeROIDiscrepancies(fromDate ? new Date(fromDate) : null, toDate);
      const dryRun = !confirm;
      await createCorrectionTransactions(result.discrepancies, dryRun);
    }
  } catch (error) {
    console.error('[ERROR]', error.message);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
}

main();
