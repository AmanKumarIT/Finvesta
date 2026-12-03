/**
 * Backfill ROI for March 15 2026 missed users.
 * Uses IST date comparison so it correctly skips users already credited today.
 */
const { PrismaClient, Decimal } = require('@prisma/client');
const prisma = new PrismaClient();

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function getISTDateString(date) {
  const ist = new Date((date || new Date()).getTime() + IST_OFFSET_MS);
  return ist.toISOString().split('T')[0];
}

function getISTMidnightUTC(d) {
  const base = d ? new Date(d) : new Date();
  const istMs = base.getTime() + IST_OFFSET_MS;
  const istMidnight = new Date(istMs);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return new Date(istMidnight.getTime() - IST_OFFSET_MS);
}

async function main() {
  const now = new Date();
  const todayIST = getISTDateString(now);
  const todayStart = getISTMidnightUTC(now);

  console.log(`\n=== ROI BACKFILL for IST date: ${todayIST} ===`);
  console.log(`IST midnight UTC boundary: ${todayStart.toISOString()}`);
  console.log(`Now UTC: ${now.toISOString()}\n`);

  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const roiPercentage = new Decimal(settings?.daily_roi_percentage || '1.0').div(100);

  // Eligible deposits: active + last_roi_at is before TODAY's IST midnight
  const eligible = await prisma.deposit.findMany({
    where: {
      is_active: true,
      OR: [
        { last_roi_at: null },
        { last_roi_at: { lt: todayStart } },
      ],
    },
    include: { user: { select: { full_name: true, referral_code: true } } },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Eligible deposits to backfill: ${eligible.length}`);

  if (eligible.length === 0) {
    console.log('Nothing to backfill — all users already got ROI today.');
    return;
  }

  let ok = 0, skipped = 0, failed = 0;

  for (const deposit of eligible) {
    try {
      // Final idempotency check inside transaction
      const fresh = await prisma.deposit.findUnique({
        where: { id: deposit.id },
        select: { last_roi_at: true, is_active: true },
      });

      if (!fresh.is_active) { skipped++; continue; }
      if (fresh.last_roi_at && getISTDateString(fresh.last_roi_at) === todayIST) {
        console.log(`  SKIP (already done today): ${deposit.user.full_name}`);
        skipped++;
        continue;
      }

      const roiAmount = new Decimal(deposit.amount).mul(roiPercentage);

      // Credit ROI
      await prisma.wallet.update({
        where: { user_id: deposit.user_id },
        data: { roi_balance: { increment: roiAmount } },
      });

      // Update last_roi_at
      await prisma.deposit.update({
        where: { id: deposit.id },
        data: { last_roi_at: now },
      });

      // Transaction record
      await prisma.transaction.create({
        data: {
          user_id: deposit.user_id,
          wallet_type: 'ROI',
          type: 'ROI',
          reference_id: deposit.id,
          amount: roiAmount,
          description: `Daily ROI (${settings.daily_roi_percentage}%) on deposit [backfill ${todayIST}]`,
        },
      });

      console.log(`  ✅ ${deposit.user.full_name.padEnd(22)} (${deposit.user.referral_code}) ₹${deposit.amount} → ROI ₹${roiAmount}`);
      ok++;
    } catch (err) {
      console.error(`  ❌ FAILED: ${deposit.user.full_name} — ${err.message}`);
      failed++;
    }
  }

  console.log(`\n=== Backfill complete: ${ok} credited, ${skipped} skipped, ${failed} failed ===`);
}

main().catch(console.error).finally(() => prisma.$disconnect());
