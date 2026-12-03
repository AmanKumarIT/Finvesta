// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/adjust-roi-deposits.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function adjustDeposits() {
  try {
    console.log('Connecting to Railway PostgreSQL...\n');
    const now = new Date();
    
    // Get all active deposits
    const deposits = await prisma.deposit.findMany({
      where: { is_active: true },
      include: { 
        user: { select: { full_name: true, email: true } }
      },
      orderBy: { created_at: 'asc' }
    });

    console.log('=== Current Active Deposits ===\n');
    
    for (const deposit of deposits) {
      const createdAt = new Date(deposit.created_at);
      const lastRoiAt = deposit.last_roi_at ? new Date(deposit.last_roi_at) : null;
      
      // Calculate when next ROI is due
      const referenceTime = lastRoiAt || createdAt;
      const nextRoiDue = new Date(referenceTime.getTime() + 24 * 60 * 60 * 1000);
      const hoursUntilNextRoi = (nextRoiDue - now) / (1000 * 60 * 60);
      
      console.log(`User: ${deposit.user.full_name}`);
      console.log(`  Deposit ID: ${deposit.id}`);
      console.log(`  Amount: ₹${deposit.amount}`);
      console.log(`  Created: ${createdAt.toISOString()}`);
      console.log(`  Last ROI: ${lastRoiAt ? lastRoiAt.toISOString() : 'Never'}`);
      console.log(`  Next ROI Due: ${nextRoiDue.toISOString()}`);
      
      if (hoursUntilNextRoi <= 0) {
        console.log(`  Status: ELIGIBLE NOW (${Math.abs(hoursUntilNextRoi).toFixed(1)} hours overdue)`);
      } else {
        console.log(`  Status: In ${hoursUntilNextRoi.toFixed(1)} hours`);
      }
      console.log('');
    }

    // Check ROI transactions for each user
    console.log('\n=== ROI History Per User ===\n');
    
    const users = await prisma.user.findMany({
      where: {
        deposits: { some: { is_active: true } }
      },
      include: {
        deposits: { where: { is_active: true } }
      }
    });

    for (const user of users) {
      const roiTransactions = await prisma.transaction.findMany({
        where: { 
          user_id: user.id,
          type: 'roi'
        },
        orderBy: { created_at: 'desc' }
      });

      console.log(`${user.full_name}:`);
      console.log(`  Total Investments: ₹${user.deposits.reduce((sum, d) => sum + Number(d.amount), 0)}`);
      console.log(`  Total ROI Received: ₹${roiTransactions.reduce((sum, t) => sum + Number(t.amount), 0)}`);
      console.log(`  ROI Transactions: ${roiTransactions.length}`);
      
      if (roiTransactions.length > 0) {
        console.log(`  Last ROI: ${roiTransactions[0].created_at.toISOString()} - ₹${roiTransactions[0].amount}`);
      }
      console.log('');
    }

    console.log('\n=== New ROI System Info ===');
    console.log('- ROI cron runs every hour');
    console.log('- Each deposit receives ROI exactly 24 hours after:');
    console.log('  1. Initial investment (first ROI)');
    console.log('  2. Last ROI received (subsequent ROI)');
    console.log('- Maximum delay: ~1 hour from exact 24-hour mark');

  } catch (error) {
    console.error('Error:', error);
  } finally {
    await prisma.$disconnect();
  }
}

adjustDeposits();
