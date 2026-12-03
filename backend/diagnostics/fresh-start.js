const prisma = require('./src/config/database');

async function freshStart() {
  console.log('🔄 Starting fresh reset (preserving admin account)...\n');

  try {
    // Get admin user ID to preserve
    const admin = await prisma.user.findFirst({
      where: { role: 'admin' },
      select: { id: true, email: true }
    });

    if (!admin) {
      console.log('⚠️  No admin found!');
      return;
    }

    console.log(`✓ Preserving admin: ${admin.email}\n`);

    // Get all non-admin user IDs
    const nonAdminUsers = await prisma.user.findMany({
      where: { role: { not: 'admin' } },
      select: { id: true }
    });
    const userIds = nonAdminUsers.map(u => u.id);

    // 1. Delete all transactions
    console.log('1. Clearing transactions...');
    const txResult = await prisma.transaction.deleteMany({});
    console.log(`   Deleted ${txResult.count} transactions`);

    // 2. Delete all withdrawals
    console.log('2. Clearing withdrawals...');
    const wdResult = await prisma.withdrawal.deleteMany({});
    console.log(`   Deleted ${wdResult.count} withdrawals`);

    // 3. Delete all deposits
    console.log('3. Clearing deposits...');
    const dpResult = await prisma.deposit.deleteMany({});
    console.log(`   Deleted ${dpResult.count} deposits`);

    // 4. Delete all investment payments
    console.log('4. Clearing investment payments...');
    const ipResult = await prisma.investmentPayment.deleteMany({});
    console.log(`   Deleted ${ipResult.count} investment payments`);

    // 5. Delete non-admin wallets
    console.log('5. Clearing non-admin wallets...');
    if (userIds.length > 0) {
      const walletResult = await prisma.wallet.deleteMany({
        where: { user_id: { in: userIds } }
      });
      console.log(`   Deleted ${walletResult.count} wallets`);
    }

    // 6. Reset admin wallet to 0
    console.log('6. Resetting admin wallet to 0...');
    await prisma.wallet.update({
      where: { user_id: admin.id },
      data: {
        principal_balance: 0,
        roi_balance: 0,
        referral_balance: 0
      }
    });
    console.log('   Admin wallet reset to 0');

    // 7. Clear ROI runs
    console.log('7. Clearing ROI runs...');
    const roiResult = await prisma.roiRun.deleteMany({});
    console.log(`   Deleted ${roiResult.count} ROI runs`);

    // 8. Clear sponsor references before deleting users
    console.log('8. Clearing sponsor references...');
    if (userIds.length > 0) {
      await prisma.user.updateMany({
        where: { sponsor_id: { in: userIds } },
        data: { sponsor_id: null }
      });
    }

    // 9. Delete non-admin users
    console.log('9. Deleting non-admin users...');
    const userResult = await prisma.user.deleteMany({
      where: { role: { not: 'admin' } }
    });
    console.log(`   Deleted ${userResult.count} users`);

    console.log('\n✅ Fresh start complete!');
    console.log('   - All user data cleared');
    console.log('   - All transactions cleared');
    console.log('   - Admin wallet reset to ₹0');
    console.log('   - Admin account preserved');

  } catch (error) {
    console.error('❌ Error:', error.message);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

freshStart();
