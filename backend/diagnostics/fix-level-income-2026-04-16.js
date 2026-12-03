const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const CommissionService = require('../src/services/CommissionService');

const prisma = new PrismaClient();
const IST_START = new Date(Date.UTC(2026, 3, 15, 18, 30, 0)); // 2026-04-16 00:00 IST
const IST_END = new Date(Date.UTC(2026, 3, 16, 18, 30, 0));   // 2026-04-17 00:00 IST

function makeKey(level, userId) {
  return `${level}:${userId}`;
}

async function getExpectedCommissionMap(tx, roi) {
  const expected = new Map();
  let currentUserId = roi.user_id;
  let level = 1;

  while (level <= CommissionService.MAX_LEVEL) {
    const currentUser = await tx.user.findUnique({
      where: { id: currentUserId },
      select: {
        sponsor: {
          select: {
            id: true,
            _count: { select: { referrals: true } },
          },
        },
      },
    });

    const sponsor = currentUser?.sponsor;
    if (!sponsor?.id) break;

    const unlockedLevels = CommissionService.getUnlockedLevels(sponsor._count.referrals || 0);
    if (level <= unlockedLevels) {
      const amount = new Decimal(roi.amount).mul(CommissionService.getLevelPercent(level));
      if (amount.gt(0)) {
        expected.set(makeKey(level, sponsor.id), {
          level,
          userId: sponsor.id,
          amount,
        });
      }
    }

    currentUserId = sponsor.id;
    level += 1;
  }

  return expected;
}

async function fixRoi(roi) {
  return prisma.$transaction(async (tx) => {
    const expected = await getExpectedCommissionMap(tx, roi);

    const actual = await tx.transaction.findMany({
      where: {
        reference_id: roi.id,
        type: { in: CommissionService.LEVEL_TYPES },
      },
      orderBy: { created_at: 'asc' },
    });

    const actualGroups = new Map();
    for (const txn of actual) {
      const match = txn.type.match(/^L(\d+)_COMMISSION$/);
      if (!match) continue;
      const level = Number(match[1]);
      const key = makeKey(level, txn.user_id);
      if (!actualGroups.has(key)) actualGroups.set(key, []);
      actualGroups.get(key).push(txn);
    }

    let created = 0;
    let updated = 0;
    let removed = 0;
    let walletDelta = new Decimal(0);

    for (const [key, txns] of actualGroups.entries()) {
      const [levelString, userId] = key.split(':');
      const level = Number(levelString);
      const expectedEntry = expected.get(key);
      const primaryTxn = txns[0];
      const duplicateTxns = txns.slice(1);

      const actualAmount = new Decimal(primaryTxn.amount);

      if (!expectedEntry) {
        const removeAmount = txns.reduce((sum, item) => sum.add(new Decimal(item.amount)), new Decimal(0));
        await tx.wallet.update({ where: { user_id: userId }, data: { referral_balance: { increment: removeAmount.neg() } } });
        await tx.transaction.deleteMany({ where: { id: { in: txns.map((item) => item.id) } } });
        removed += txns.length;
        walletDelta = walletDelta.sub(removeAmount);
        console.log(`ROI ${roi.id}: removed invalid L${level} commission(s) for user ${userId} totaling ₹${removeAmount.toString()}`);
        continue;
      }

      if (!actualAmount.equals(expectedEntry.amount)) {
        const diff = expectedEntry.amount.sub(actualAmount);
        await tx.wallet.update({ where: { user_id: userId }, data: { referral_balance: { increment: diff } } });
        await tx.transaction.update({
          where: { id: primaryTxn.id },
          data: { amount: expectedEntry.amount, corrected_amount: expectedEntry.amount },
        });
        updated += 1;
        walletDelta = walletDelta.add(diff);
        console.log(`ROI ${roi.id}: adjusted L${level} commission for user ${userId} from ₹${actualAmount.toString()} to ₹${expectedEntry.amount.toString()}`);
      } else if (primaryTxn.corrected_amount?.toString() !== expectedEntry.amount.toString()) {
        await tx.transaction.update({
          where: { id: primaryTxn.id },
          data: { corrected_amount: expectedEntry.amount },
        });
        updated += 1;
      }

      if (duplicateTxns.length > 0) {
        const duplicateSum = duplicateTxns.reduce((sum, item) => sum.add(new Decimal(item.amount)), new Decimal(0));
        await tx.wallet.update({ where: { user_id: userId }, data: { referral_balance: { increment: duplicateSum.neg() } } });
        await tx.transaction.deleteMany({ where: { id: { in: duplicateTxns.map((item) => item.id) } } });
        removed += duplicateTxns.length;
        walletDelta = walletDelta.sub(duplicateSum);
        console.log(`ROI ${roi.id}: removed ${duplicateTxns.length} duplicate L${level} transaction(s) for user ${userId} totaling ₹${duplicateSum.toString()}`);
      }

      expected.delete(key);
    }

    for (const expectedEntry of expected.values()) {
      await tx.wallet.update({ where: { user_id: expectedEntry.userId }, data: { referral_balance: { increment: expectedEntry.amount } } });
      await tx.transaction.create({
        data: {
          user_id: expectedEntry.userId,
          wallet_type: 'REFERRAL',
          type: CommissionService.getCommissionType(expectedEntry.level),
          reference_id: roi.id,
          amount: expectedEntry.amount,
          corrected_amount: expectedEntry.amount,
          description: CommissionService.getCommissionDescription(expectedEntry.level),
        },
      });
      created += 1;
      walletDelta = walletDelta.add(expectedEntry.amount);
      console.log(`ROI ${roi.id}: created missing L${expectedEntry.level} commission for user ${expectedEntry.userId} ₹${expectedEntry.amount.toString()}`);
    }

    return { created, updated, removed, walletDelta };
  }, { timeout: 60000 });
}

async function main() {
  console.log('Fixing April 16, 2026 level income based on unlocked referral levels...');

  const rois = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: { gte: IST_START, lt: IST_END },
    },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Found ${rois.length} ROI transactions in IST 2026-04-16 window`);

  let totalCreated = 0;
  let totalUpdated = 0;
  let totalRemoved = 0;
  let totalWalletDelta = new Decimal(0);

  for (const roi of rois) {
    const result = await fixRoi(roi);
    totalCreated += result.created;
    totalUpdated += result.updated;
    totalRemoved += result.removed;
    totalWalletDelta = totalWalletDelta.add(result.walletDelta);
  }

  console.log('---');
  console.log(`Total ROI processed: ${rois.length}`);
  console.log(`Created commissions: ${totalCreated}`);
  console.log(`Updated commissions: ${totalUpdated}`);
  console.log(`Removed commissions: ${totalRemoved}`);
  console.log(`Referral balance net delta: ₹${totalWalletDelta.toString()}`);
}

main()
  .catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
