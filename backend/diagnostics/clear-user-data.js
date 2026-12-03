const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

async function clearUserData() {
  console.log('Starting data cleanup (preserving admin accounts)...\n');

  try {
    // Get all non-admin user IDs
    const nonAdminUsers = await prisma.user.findMany({
      where: { role: { not: 'admin' } },
      select: { id: true, email: true }
    });

    const userIds = nonAdminUsers.map(u => u.id);
    
    console.log(`Found ${nonAdminUsers.length} non-admin users to clear`);
    
    if (userIds.length === 0) {
      console.log('No non-admin users found. Nothing to clear.');
      return;
    }

    // Delete in order due to foreign key constraints
    console.log('\n1. Deleting transactions...');
    const txResult = await prisma.transaction.deleteMany({
      where: { user_id: { in: userIds } }
    });
    console.log(`   Deleted ${txResult.count} transactions`);

    console.log('2. Deleting withdrawals...');
    const wdResult = await prisma.withdrawal.deleteMany({
      where: { user_id: { in: userIds } }
    });
    console.log(`   Deleted ${wdResult.count} withdrawals`);

    console.log('3. Deleting deposits...');
    const dpResult = await prisma.deposit.deleteMany({
      where: { user_id: { in: userIds } }
    });
    console.log(`   Deleted ${dpResult.count} deposits`);

    console.log('4. Deleting investment payments...');
    const ipResult = await prisma.investmentPayment.deleteMany({
      where: { user_id: { in: userIds } }
    });
    console.log(`   Deleted ${ipResult.count} investment payments`);

    console.log('5. Deleting wallets...');
    const walletResult = await prisma.wallet.deleteMany({
      where: { user_id: { in: userIds } }
    });
    console.log(`   Deleted ${walletResult.count} wallets`);

    console.log('6. Deleting ROI runs...');
    const roiResult = await prisma.roiRun.deleteMany({});
    console.log(`   Deleted ${roiResult.count} ROI runs`);

    // Clear sponsor_id references before deleting users
    console.log('7. Clearing sponsor references...');
    await prisma.user.updateMany({
      where: { sponsor_id: { in: userIds } },
      data: { sponsor_id: null }
    });

    console.log('8. Deleting non-admin users...');
    const userResult = await prisma.user.deleteMany({
      where: { role: { not: 'admin' } }
    });
    console.log(`   Deleted ${userResult.count} users`);

    console.log('\n✓ Data cleanup completed successfully!');
    console.log('Admin accounts have been preserved.');

  } catch (error) {
    console.error('Error during cleanup:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

clearUserData();
