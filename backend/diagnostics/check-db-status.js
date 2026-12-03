const prisma = require('./src/config/database');

(async () => {
  const users = await prisma.user.findMany({
    select: { id: true, email: true, role: true }
  });
  console.log('Users in database:');
  console.table(users);
  
  const counts = {
    transactions: await prisma.transaction.count(),
    withdrawals: await prisma.withdrawal.count(),
    deposits: await prisma.deposit.count(),
    investmentPayments: await prisma.investmentPayment.count(),
    wallets: await prisma.wallet.count(),
  };
  console.log('\nRecord counts:', counts);
  
  await prisma.$disconnect();
})();
