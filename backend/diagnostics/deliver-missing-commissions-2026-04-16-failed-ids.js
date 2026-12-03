const prisma = require('../src/config/database');
const commissionService = require('../src/services/CommissionService');
const { Decimal } = require('@prisma/client/runtime/library');

const FAILED_ROI_IDS = [
  '3e129145-afb9-4c9a-be35-c378f12ecb78',
  '5bc6a88d-4020-40b9-8582-c549dd2a9e8e',
  '5d4d4dae-ef36-4341-b58b-a35763c0699b',
  '035a9f9c-17d2-4076-a28c-905e4e9eac',
  'dd1e100c-2d99-4ba3-913f-3e98c2a47427',
];

async function main() {
  const roiTxns = await prisma.transaction.findMany({
    where: { id: { in: FAILED_ROI_IDS } },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Reprocessing ${roiTxns.length} failed ROI transactions...`);

  let createdCount = 0;
  let createdAmount = new Decimal('0');

  for (const roi of roiTxns) {
    await prisma.$transaction(async (tx) => {
      const existing = await tx.transaction.findMany({
        where: {
          reference_id: roi.id,
          type: { in: commissionService.getAllCommissionTypes() },
        },
        select: { type: true },
      });
      const existingLevels = new Set(existing.map((e) => {
        const m = e.type.match(/^L(\d+)_COMMISSION$/);
        return m ? Number(m[1]) : null;
      }).filter(Boolean));

      let currentUserId = roi.user_id;
      for (let level = 1; level <= commissionService.constructor.MAX_LEVEL; level++) {
        if (existingLevels.has(level)) continue;

        const cur = await tx.user.findUnique({
          where: { id: currentUserId },
          select: {
            sponsor: {
              select: {
                id: true,
                sponsor_id: true,
                _count: { select: { referrals: true } },
              },
            },
          },
        });

        const upline = cur?.sponsor;
        if (!upline?.id) break;

        const unlockedLevels = commissionService.constructor.getUnlockedLevels(upline._count.referrals || 0);
        if (level > unlockedLevels) {
          currentUserId = upline.id;
          continue;
        }

        const percent = commissionService.constructor.getLevelPercent(level);
        const commission = new Decimal(roi.amount).mul(percent);
        if (commission.gt(0)) {
          await tx.wallet.update({
            where: { user_id: upline.id },
            data: { referral_balance: { increment: commission } },
          });
          await tx.transaction.create({
            data: {
              user_id: upline.id,
              wallet_type: 'REFERRAL',
              type: commissionService.constructor.getCommissionType(level),
              reference_id: roi.id,
              amount: commission,
              description: commissionService.constructor.getCommissionDescription(level),
            },
          });
          createdCount += 1;
          createdAmount = createdAmount.add(commission);
          console.log(`  Created ${commissionService.constructor.getCommissionType(level)} ₹${commission.toString()} for ROI ${roi.id} -> user ${upline.id}`);
        }

        currentUserId = upline.id;
      }
    }, { timeout: 30000 }).catch((err) => {
      console.error(`  ERROR processing ROI ${roi.id}:`, err.message || err);
    });
  }

  console.log(`\nReprocessed ${roiTxns.length} ROI transactions.`);
  console.log(`Created ${createdCount} missing commission entries totaling ₹${createdAmount.toString()}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
