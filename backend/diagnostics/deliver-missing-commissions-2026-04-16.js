const prisma = require('../src/config/database');
const commissionService = require('../src/services/CommissionService');
const { Decimal } = require('@prisma/client/runtime/library');

async function main() {
  const IST_OFFSET = 5.5 * 60 * 60 * 1000;
  // 2026-04-16 IST midnight -> 2026-04-15 18:30:00 UTC
  const start = new Date(Date.UTC(2026, 3, 15, 18, 30, 0));
  // 2026-04-17 IST midnight -> 2026-04-16 18:30:00 UTC
  const end = new Date(Date.UTC(2026, 3, 16, 18, 30, 0));

  console.log('Scanning ROI transactions on 2026-04-16 for missing commissions...');

  const roiTxns = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: start, lt: end } },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Found ${roiTxns.length} ROI transactions on 2026-04-16`);

  let createdCount = 0;
  let createdAmount = new Decimal('0');
  let failedCount = 0;
  for (const roi of roiTxns) {
    console.log(`Processing ROI ${roi.id} for user ${roi.user_id}...`);
    try {
      const hasActive = await commissionService._hasActiveLockedInvestment(prisma, roi.user_id);
      if (!hasActive) {
        console.log(`  SKIP ROI ${roi.id} for user ${roi.user_id}: no active locked investment`);
        continue;
      }

      const existing = await prisma.transaction.findMany({
        where: { reference_id: roi.id, type: { in: commissionService.getAllCommissionTypes() } },
        select: { type: true },
      });
      const existingLevels = new Set(existing.map(e => {
        const m = e.type.match(/^L(\d+)_COMMISSION$/);
        return m ? Number(m[1]) : null;
      }).filter(Boolean));

      let currentUserId = roi.user_id;
      for (let level = 1; level <= commissionService.constructor.MAX_LEVEL; level++) {
        if (existingLevels.has(level)) continue; // already paid

        const cur = await prisma.user.findUnique({
          where: { id: currentUserId },
          select: { sponsor: { select: { id: true, sponsor_id: true, _count: { select: { referrals: true } } } } },
        });
        const upline = cur?.sponsor;
        if (!upline?.id) break; // no more uplines

        const unlockedLevels = commissionService.constructor.getUnlockedLevels(upline._count.referrals || 0);
        if (level <= unlockedLevels) {
          const percent = commissionService.constructor.getLevelPercent(level);
          const commission = new Decimal(roi.amount).mul(percent);
          if (commission.gt(0)) {
            await prisma.$transaction([
              prisma.wallet.update({ where: { user_id: upline.id }, data: { referral_balance: { increment: commission } } }),
              prisma.transaction.create({
                data: {
                  user_id: upline.id,
                  wallet_type: 'REFERRAL',
                  type: commissionService.constructor.getCommissionType(level),
                  reference_id: roi.id,
                  amount: commission,
                  description: commissionService.constructor.getCommissionDescription(level),
                },
              }),
            ], { timeout: 60000 });
            createdCount += 1;
            createdAmount = createdAmount.add(commission);
            console.log(`  Created L${level} commission ₹${commission.toString()} for user ${upline.id} (ref ROI ${roi.id})`);
          }
        }

        currentUserId = upline.id;
      }
    } catch (err) {
      failedCount += 1;
      console.error(`  ERROR processing ROI ${roi.id}:`, err.message || err);
    }
  }

  console.log(`\nCreated ${createdCount} commission transactions totaling ₹${createdAmount.toString()}`);
  console.log(`Failed ROI processes: ${failedCount}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
