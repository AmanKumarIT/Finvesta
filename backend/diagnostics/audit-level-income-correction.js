/**
 * ⛔ DISABLED — this script is BROKEN. DO NOT RUN.
 *
 * Bugs:
 *   1. getExpectedIncome() only counts ROI from DIRECT children (ignores
 *      L2-L11 downline) — drastically under-estimates expected income.
 *   2. It uses the child's absolute tree depth as the commission level, so
 *      every upline gets pct[absoluteDepth] instead of pct[relativeDepth].
 *   3. When expected < actual it silently DEBITS the user's wallet.
 *
 * On 2026-04-18 this script ran 3 times and wrongfully debited 30 users a
 * combined ₹23,508.73. Those debits were reversed by
 * diagnostics/fix-level-income-debits.js (type LEVEL_INCOME_ADJUSTMENT_REVERSAL).
 *
 * Use diagnostics/recalc-legitimate-commissions.js to audit commission
 * correctness instead. That script uses the proper relative-depth MLM rule.
 */
console.error('audit-level-income-correction.js is DISABLED — see file header for details.');
process.exit(1);

// eslint-disable-next-line no-unreachable
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const CommissionService = require('../src/services/CommissionService');

const prisma = new PrismaClient();

const START_DATE = new Date('2026-04-16T00:00:00.000Z');
const END_DATE = new Date('2026-04-18T00:00:00.000Z');

async function getDirectChildren(tx, userId) {
  const db = tx || prisma;
  const children = await db.user.findMany({
    where: { sponsor_id: userId },
    select: { id: true },
  });
  return children.map(c => c.id);
}

async function getUnlockedLevels(tx, userId) {
  const db = tx || prisma;
  const count = await db.user.count({
    where: { sponsor_id: userId },
  });
  return CommissionService.getUnlockedLevels(count);
}

async function getUserLevel(tx, userId) {
  const db = tx || prisma;
  let level = 1;
  let currentId = userId;
  while (true) {
    const user = await db.user.findUnique({
      where: { id: currentId },
      select: { sponsor_id: true },
    });
    if (!user || !user.sponsor_id) break;
    level++;
    currentId = user.sponsor_id;
  }
  return level;
}

async function getExpectedIncome(tx, userId) {
  const unlocked = await getUnlockedLevels(tx, userId);
  const children = await getDirectChildren(tx, userId);
  let total = new Decimal(0);

  for (const dId of children) {
    const level = await getUserLevel(tx, dId);
    if (level <= unlocked) {
      const db = tx || prisma;
      const roiTxns = await db.transaction.findMany({
        where: {
          user_id: dId,
          type: 'ROI',
          created_at: { gte: START_DATE, lte: END_DATE },
        },
        select: { amount: true },
      });
      for (const roi of roiTxns) {
        const pct = CommissionService.getLevelPercent(level);
        total = total.add(new Decimal(roi.amount).mul(pct));
      }
    }
  }

  return total;
}

async function getActualIncome(tx, userId) {
  const db = tx || prisma;
  const txns = await db.transaction.findMany({
    where: {
      user_id: userId,
      type: { in: CommissionService.LEVEL_TYPES },
      created_at: { gte: START_DATE, lte: END_DATE },
    },
    select: { amount: true },
  });

  return txns.reduce((sum, t) => sum.add(new Decimal(t.amount)), new Decimal(0));
}

async function adjustWallet(tx, userId, amount, walletType) {
  const wallet = await tx.wallet.findUnique({
    where: { user_id: userId },
    select: { referral_balance: true, roi_balance: true },
  });

  if (!wallet) return false;

  let balanceField;
  if (walletType === 'REFERRAL') {
    balanceField = 'referral_balance';
  } else if (walletType === 'ROI') {
    balanceField = 'roi_balance';
  } else {
    return false;
  }

  const currentBalance = new Decimal(wallet[balanceField]);
  const newBalance = currentBalance.add(amount);

  if (newBalance.lt(0)) return false; // Prevent negative

  await tx.wallet.update({
    where: { user_id: userId },
    data: { [balanceField]: newBalance },
  });

  return true;
}

async function createAdjustmentTransaction(tx, userId, amount, type, description) {
  await tx.transaction.create({
    data: {
      user_id: userId,
      wallet_type: type === 'LEVEL_INCOME_ADJUSTMENT_CREDIT' ? 'REFERRAL' : 'REFERRAL', // Assuming referral for credits, but for debits may be roi
      type: type,
      amount: amount.abs(),
      description: description,
    },
  });
}

async function logCorrection(userId, date, original, corrected, difference, action, reason, levels) {
  const logEntry = {
    user_id: userId,
    date: date,
    original_income: original.toString(),
    corrected_income: corrected.toString(),
    difference: difference.toString(),
    action: action,
    reason: reason,
    affected_levels: levels,
    timestamp: new Date().toISOString(),
  };

  console.log(JSON.stringify(logEntry, null, 2));

  // Also save to a log file or DB, but for now console
}

async function processUser(tx, userId) {
  const expected = await getExpectedIncome(tx, userId);
  const actual = await getActualIncome(tx, userId);
  const difference = expected.sub(actual);

  if (difference.eq(0)) return { action: 'NONE', amount: 0 };

  const action = difference.gt(0) ? 'CREDIT' : 'DEBIT';
  const absDiff = difference.abs();

  let adjusted = false;
  let walletUsed = 'REFERRAL';

  if (action === 'CREDIT') {
    adjusted = await adjustWallet(tx, userId, absDiff, 'REFERRAL');
  } else {
    // Try referral first
    adjusted = await adjustWallet(tx, userId, difference, 'REFERRAL');
    if (!adjusted) {
      // Try ROI
      adjusted = await adjustWallet(tx, userId, difference, 'ROI');
      walletUsed = 'ROI';
    }
  }

  if (adjusted) {
    const type = action === 'CREDIT' ? 'LEVEL_INCOME_ADJUSTMENT_CREDIT' : 'LEVEL_INCOME_ADJUSTMENT_DEBIT';
    const desc = `Level income correction: ${action} ₹${absDiff.toString()}`;
    await createAdjustmentTransaction(tx, userId, difference, type, desc);

    await logCorrection(userId, '2026-04-16 to 2026-04-18', actual, expected, difference, action, 'LEVEL_INCOME_CORRECTION', []);
  }

  return { action, amount: absDiff, adjusted };
}

async function main() {
  const users = await prisma.user.findMany({ select: { id: true } });

  let processed = 0;
  let errors = 0;
  let underpaid = 0;
  let overpaid = 0;
  let totalCredited = new Decimal(0);
  let totalDeducted = new Decimal(0);
  let logs = 0;

  for (const user of users) {
    try {
      // Compute without transaction
      const expected = await getExpectedIncome(null, user.id);
      const actual = await getActualIncome(null, user.id);
      const difference = expected.sub(actual);

      if (difference.eq(0)) {
        processed++;
        continue;
      }

      const action = difference.gt(0) ? 'CREDIT' : 'DEBIT';
      const absDiff = difference.abs();

      // Now use transaction for correction
      await prisma.$transaction(async (tx) => {
        let adjusted = false;
        let walletUsed = 'REFERRAL';

        if (action === 'CREDIT') {
          adjusted = await adjustWallet(tx, user.id, absDiff, 'REFERRAL');
        } else {
          // Try referral first
          adjusted = await adjustWallet(tx, user.id, difference, 'REFERRAL');
          if (!adjusted) {
            // Try ROI
            adjusted = await adjustWallet(tx, user.id, difference, 'ROI');
            walletUsed = 'ROI';
          }
        }

        if (adjusted) {
          const type = action === 'CREDIT' ? 'LEVEL_INCOME_ADJUSTMENT_CREDIT' : 'LEVEL_INCOME_ADJUSTMENT_DEBIT';
          const desc = `Level income correction: ${action} ₹${absDiff.toString()}`;
          await createAdjustmentTransaction(tx, user.id, difference, type, desc);

          await logCorrection(user.id, '2026-04-16 to 2026-04-18', actual, expected, difference, action, 'LEVEL_INCOME_CORRECTION', []);
        }
      });

      processed++;
      if (action === 'CREDIT') {
        underpaid++;
        totalCredited = totalCredited.add(absDiff);
        logs++;
      } else if (action === 'DEBIT') {
        overpaid++;
        totalDeducted = totalDeducted.add(absDiff);
        logs++;
      }
    } catch (err) {
      console.error(`Error processing user ${user.id}:`, err.message);
      errors++;
    }
  }

  console.log({
    total_users_processed: processed,
    errors_detected: errors,
    underpaid_cases: underpaid,
    overpaid_cases: overpaid,
    total_credited: totalCredited.toString(),
    total_deducted: totalDeducted.toString(),
    logs_created: logs,
    final_system_accuracy: errors === 0 ? '100%' : `${((processed) / (processed + errors) * 100).toFixed(2)}%`,
  });
}

main().catch(console.error).finally(() => prisma.$disconnect());