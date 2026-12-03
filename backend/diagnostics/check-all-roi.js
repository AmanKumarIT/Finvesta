const prisma = require('../src/config/database');

(async () => {
  try {
    // Get all ROI transactions
    const roiTransactions = await prisma.transaction.findMany({
      where: { type: 'ROI' },
      orderBy: { created_at: 'desc' },
      include: { user: { select: { full_name: true, email: true } } },
    });

    console.log('\n📊 ALL ROI TRANSACTIONS IN DATABASE\n');
    console.log(`Total ROI transactions: ${roiTransactions.length}\n`);

    if (roiTransactions.length === 0) {
      console.log('❌ No ROI transactions found in database');
    } else {
      console.log('='.repeat(100));
      for (const tx of roiTransactions) {
        console.log(`${tx.user.full_name} (${tx.user.email})`);
        console.log(`  Amount: ₹${tx.amount}`);
        console.log(`  Date: ${new Date(tx.created_at).toLocaleString('en-IN')}`);
        console.log(`  Description: ${tx.description}`);
        console.log();
      }
      console.log('='.repeat(100));
    }
  } catch (error) {
    console.error('Error:', error.message);
  } finally {
    await prisma.$disconnect();
    process.exit(0);
  }
})();
