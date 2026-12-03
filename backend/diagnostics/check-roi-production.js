// SECURITY: this script used to carry the production Postgres password inline,
// which meant anyone who cloned the repo held production credentials and a
// careless `node diagnostics/<this>` hit the live database by accident. It now
// reads DATABASE_URL from the environment and refuses to run without one.
//
// That password is in this repository's git history and MUST BE ROTATED.

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set. Run this deliberately, for example:');
  console.error('  DATABASE_URL="postgresql://..." node diagnostics/check-roi-production.js');
  process.exit(1);
}

const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function checkROISystem() {
  try {
    console.log('Connecting to Railway PostgreSQL...\n');
    
    // Get counts
    const users = await prisma.user.count();
    const deposits = await prisma.deposit.count();
    const transactions = await prisma.transaction.count();
    const activeDeposits = await prisma.deposit.count({ where: { is_active: true } });
    
    console.log('=== Database Status ===');
    console.log('Total Users:', users);
    console.log('Total Deposits:', deposits);
    console.log('Active Deposits:', activeDeposits);
    console.log('Total Transactions:', transactions);
    
    // Get recent ROI transactions
    const recentROI = await prisma.transaction.findMany({
      where: { type: 'roi' },
      orderBy: { created_at: 'desc' },
      take: 10
    });
    
    console.log('\n=== Recent ROI Transactions ===');
    if (recentROI.length === 0) {
      console.log('No ROI transactions found yet.');
    } else {
      recentROI.forEach(t => {
        console.log(`${t.created_at.toISOString()} - User ${t.user_id} - Amount: ₹${t.amount}`);
      });
    }
    
    // Check active deposits details
    const activeDepositsList = await prisma.deposit.findMany({
      where: { is_active: true },
      include: { user: { select: { full_name: true, email: true } } },
      take: 10
    });
    
    console.log('\n=== Active Deposits (Investments) ===');
    if (activeDepositsList.length === 0) {
      console.log('No active deposits found.');
    } else {
      activeDepositsList.forEach(dep => {
        console.log(`User: ${dep.user.full_name} - Amount: ₹${dep.amount} - Last ROI: ${dep.last_roi_at ? dep.last_roi_at.toISOString() : 'Never'} - Started: ${dep.created_at.toISOString()}`);
      });
    }
    
    // Check ROI runs
    const roiRuns = await prisma.roiRun.findMany({
      orderBy: { executed_at: 'desc' },
      take: 5
    });
    
    console.log('\n=== Recent ROI Runs ===');
    if (roiRuns.length === 0) {
      console.log('No ROI runs recorded yet.');
    } else {
      roiRuns.forEach(r => {
        console.log(`Date: ${r.run_date} - Status: ${r.status} - Executed: ${r.executed_at.toISOString()}`);
      });
    }
    
    // Check system settings
    const settings = await prisma.systemSetting.findFirst();
    console.log('\n=== System Settings ===');
    if (settings) {
      console.log(`Daily ROI Percentage: ${settings.daily_roi_percentage}%`);
    } else {
      console.log('No system settings found.');
    }
    
    console.log('\n=== ROI System Status: OK ===');
    
    // Check all recent transactions
    const allTxs = await prisma.transaction.findMany({
      orderBy: { created_at: 'desc' },
      take: 15,
      include: { user: { select: { full_name: true } } }
    });
    
    console.log('\n=== All Recent Transactions ===');
    allTxs.forEach(t => {
      console.log(`${t.type} - ${t.wallet_type} - ₹${t.amount} - ${t.user.full_name} - ${t.created_at.toISOString()}`);
    });
    
    // Check wallet balances
    const wallets = await prisma.wallet.findMany({
      include: { user: { select: { full_name: true } } }
    });
    
    console.log('\n=== Wallet Balances ===');
    wallets.forEach(w => {
      console.log(`${w.user.full_name}: Principal=₹${w.principal_balance}, ROI=₹${w.roi_balance}, Referral=₹${w.referral_balance}`);
    });
    
  } catch (error) {
    console.error('Error connecting to database:', error.message);
    console.error(error);
  } finally {
    await prisma.$disconnect();
  }
}

checkROISystem();
