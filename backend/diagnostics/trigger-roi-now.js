// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/trigger-roi-now.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = new PrismaClient();

async function triggerROI() {
  try {
    console.log('Connecting to Railway PostgreSQL...\n');
    const now = new Date();
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // Get system settings
    let settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const roiPercentage = new Decimal(settings?.daily_roi_percentage || '1.0').div(100);
    
    console.log(`ROI Percentage: ${roiPercentage.mul(100)}%`);
    console.log(`Current Time: ${now.toISOString()}`);
    console.log(`24h Ago: ${twentyFourHoursAgo.toISOString()}\n`);

    // Get eligible deposits
    const eligibleDeposits = await prisma.deposit.findMany({
      where: {
        is_active: true,
        created_at: { lte: twentyFourHoursAgo },
        OR: [
          { last_roi_at: null },
          { last_roi_at: { lte: twentyFourHoursAgo } },
        ],
      },
      include: {
        user: { select: { id: true, full_name: true } },
      },
    });

    console.log(`Found ${eligibleDeposits.length} eligible deposits:\n`);

    for (const deposit of eligibleDeposits) {
      const roiAmount = new Decimal(deposit.amount).mul(roiPercentage);
      console.log(`Processing: ${deposit.user.full_name}`);
      console.log(`  Deposit: ₹${deposit.amount}`);
      console.log(`  ROI Amount: ₹${roiAmount}`);
      console.log(`  Created: ${deposit.created_at.toISOString()}`);
      console.log(`  Last ROI: ${deposit.last_roi_at ? deposit.last_roi_at.toISOString() : 'Never'}`);
      
      // Process ROI
      await prisma.$transaction(async (tx) => {
        // Update wallet roi_balance
        await tx.wallet.update({
          where: { user_id: deposit.user_id },
          data: { roi_balance: { increment: roiAmount } },
        });

        // Create transaction
        await tx.transaction.create({
          data: {
            user_id: deposit.user_id,
            type: 'ROI',
            wallet_type: 'ROI',
            reference_id: deposit.id,
            amount: roiAmount,
            description: `Daily ROI (1%) on deposit ₹${deposit.amount}`,
          },
        });

        // Update deposit last_roi_at
        await tx.deposit.update({
          where: { id: deposit.id },
          data: { last_roi_at: now },
        });
      });

      console.log(`  ✅ ROI credited!\n`);
    }

    if (eligibleDeposits.length === 0) {
      console.log('No deposits are currently eligible for ROI.');
      console.log('Deposits become eligible 24 hours after creation or last ROI.');
    }

    // Show updated state
    console.log('\n=== Updated Deposit Status ===\n');
    
    const allDeposits = await prisma.deposit.findMany({
      where: { is_active: true },
      include: { user: { select: { full_name: true } } },
      orderBy: { created_at: 'asc' }
    });

    for (const d of allDeposits) {
      const nextRoiDue = new Date((d.last_roi_at || d.created_at).getTime() + 24 * 60 * 60 * 1000);
      const hoursUntil = (nextRoiDue - now) / (1000 * 60 * 60);
      
      console.log(`${d.user.full_name}: ₹${d.amount}`);
      console.log(`  Last ROI: ${d.last_roi_at ? d.last_roi_at.toISOString() : 'Never'}`);
      console.log(`  Next ROI: ${nextRoiDue.toISOString()} (${hoursUntil > 0 ? `in ${hoursUntil.toFixed(1)}h` : 'ELIGIBLE'})\n`);
    }

  } catch (error) {
    console.error('Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

triggerROI();
