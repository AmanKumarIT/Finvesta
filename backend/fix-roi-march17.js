/**
 * Fix script: Deliver missed ROI for March 17, 2026
 * 
 * The ROI cron at 12:01 AM IST only processed 4 users (Sajid Ubaidi, Monu,
 * Saim, Crypto king) due to Serializable transaction contention.
 * 13 users are missing their daily ROI. This script picks up all remaining
 * eligible deposits and processes them sequentially.
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = new PrismaClient();
const IST_OFFSET = 5.5 * 60 * 60 * 1000;

function getISTDateString(date) {
  const d = date || new Date();
  const ist = new Date(d.getTime() + IST_OFFSET);
  return ist.toISOString().split('T')[0];
}

function getISTMidnightUTC(forDate) {
  const d = forDate ? new Date(forDate) : new Date();
  const istMs = d.getTime() + IST_OFFSET;
  const istMidnight = new Date(istMs);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return new Date(istMidnight.getTime() - IST_OFFSET);
}

// Commission rates per level
const COMMISSION_RATES = {
  1: new Decimal('0.25'), // 25% L1
  2: new Decimal('0.05'), // 5% L2
  3: new Decimal('0.03'), // 3% L3
};
const COMMISSION_TYPES = { 1: 'L1_COMMISSION', 2: 'L2_COMMISSION', 3: 'L3_COMMISSION' };

async function distributeCommission(tx, userId, roiAmount, referenceId) {
  let currentUserId = userId;
  for (let level = 1; level <= 3; level++) {
    const user = await tx.user.findUnique({
      where: { id: currentUserId },
      select: { sponsor_id: true },
    });
    if (!user?.sponsor_id) break;

    const sponsorId = user.sponsor_id;
    const commission = new Decimal(roiAmount).mul(COMMISSION_RATES[level]);

    await tx.wallet.update({
      where: { user_id: sponsorId },
      data: { referral_balance: { increment: commission } },
    });

    await tx.transaction.create({
      data: {
        user_id: sponsorId,
        wallet_type: 'REFERRAL',
        type: COMMISSION_TYPES[level],
        reference_id: referenceId,
        amount: commission,
      },
    });

    currentUserId = sponsorId;
  }
}

async function main() {
  const now = new Date();
  const todayDate = getISTDateString(now);
  const todayStart = getISTMidnightUTC(now);

  console.log('=== FIX: Deliver Missed ROI for', todayDate, '===');
  console.log('Now UTC:', now.toISOString());
  console.log('Today IST midnight (UTC):', todayStart.toISOString());

  // Get ROI percentage
  let settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  if (!settings) {
    console.error('No SystemSetting found!');
    return;
  }
  const roiPercentage = new Decimal(settings.daily_roi_percentage).div(100);
  console.log('ROI rate:', settings.daily_roi_percentage + '%');

  // Find all active deposits NOT yet paid today
  const eligibleDeposits = await prisma.deposit.findMany({
    where: {
      is_active: true,
      OR: [
        { last_roi_at: null },
        { last_roi_at: { lt: todayStart } },
      ],
    },
    include: {
      user: { select: { id: true, full_name: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  // Group by user
  const userMap = new Map();
  for (const dep of eligibleDeposits) {
    const uid = dep.user_id;
    if (!userMap.has(uid)) {
      userMap.set(uid, { userId: uid, userName: dep.user.full_name, depositIds: [] });
    }
    userMap.get(uid).depositIds.push(dep.id);
  }

  const users = Array.from(userMap.values());
  console.log(`\nFound ${eligibleDeposits.length} eligible deposits across ${users.length} users\n`);

  if (users.length === 0) {
    console.log('All users already received ROI today. Nothing to fix.');
    return;
  }

  let processed = 0;
  let skipped = 0;
  let errors = 0;
  let totalROI = new Decimal(0);

  // Process each user SEQUENTIALLY with delay between transactions
  for (const entry of users) {
    try {
      const result = await prisma.$transaction(async (tx) => {
        // Re-verify deposits inside transaction
        const freshDeposits = await tx.deposit.findMany({
          where: { id: { in: entry.depositIds }, is_active: true },
          select: { id: true, last_roi_at: true, is_active: true },
        });

        const stillEligible = freshDeposits.filter((d) => {
          if (!d.is_active) return false;
          if (d.last_roi_at) {
            const paidDate = getISTDateString(d.last_roi_at);
            if (paidDate === todayDate) return false;
          }
          return true;
        });

        if (stillEligible.length === 0) {
          return { skipped: true, reason: 'already_processed' };
        }

        // Get principal from snapshot, fallback to wallet
        const snapshot = await tx.principalBalanceSnapshot.findUnique({
          where: {
            user_id_snapshot_date: { user_id: entry.userId, snapshot_date: todayDate },
          },
        });

        let principalBalance;
        if (snapshot) {
          principalBalance = new Decimal(snapshot.principal_balance);
        } else {
          const wallet = await tx.wallet.findUnique({
            where: { user_id: entry.userId },
            select: { principal_balance: true },
          });
          principalBalance = new Decimal(wallet?.principal_balance || 0);
        }

        if (principalBalance.lte(0)) {
          return { skipped: true, reason: 'zero_principal' };
        }

        const roiAmount = principalBalance.mul(roiPercentage);

        // Credit ROI
        await tx.wallet.update({
          where: { user_id: entry.userId },
          data: { roi_balance: { increment: roiAmount } },
        });

        // Mark deposits as processed
        await tx.deposit.updateMany({
          where: { id: { in: stillEligible.map((d) => d.id) } },
          data: { last_roi_at: now },
        });

        // Record ROI transaction
        const roiTx = await tx.transaction.create({
          data: {
            user_id: entry.userId,
            wallet_type: 'ROI',
            type: 'ROI',
            amount: roiAmount,
            description: `Daily ROI (${settings.daily_roi_percentage}%) on principal ₹${principalBalance} (${stillEligible.length} deposits) [fix]`,
          },
        });

        // Distribute commissions
        await distributeCommission(tx, entry.userId, roiAmount, roiTx.id);

        return { success: true, amount: roiAmount, principal: principalBalance, deposits: stillEligible.length };
      }, { timeout: 30000 });

      if (result.skipped) {
        skipped++;
        console.log(`  SKIP ${entry.userName}: ${result.reason}`);
      } else if (result.success) {
        processed++;
        totalROI = totalROI.add(result.amount);
        console.log(`  ✅ ${entry.userName}: ROI ₹${result.amount} (principal ₹${result.principal}, ${result.deposits} deposits)`);
      }
    } catch (err) {
      errors++;
      console.error(`  ❌ ${entry.userName}: ${err.message}`);
    }

    // Small delay between users to avoid contention
    await new Promise(r => setTimeout(r, 500));
  }

  // Update ROI run record
  if (processed > 0) {
    await prisma.roiRun.upsert({
      where: { run_date: todayDate },
      create: { run_date: todayDate, status: 'COMPLETED' },
      update: { status: 'COMPLETED' },
    });
  }

  console.log('\n=== FIX COMPLETE ===');
  console.log('Processed:', processed);
  console.log('Skipped:', skipped);
  console.log('Errors:', errors);
  console.log('Total ROI distributed:', totalROI.toString());
}

main()
  .catch((e) => console.error('FATAL:', e))
  .finally(() => prisma.$disconnect());
