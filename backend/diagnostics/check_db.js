
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function checkData() {
  console.log('--- Withdrawals ---');
  const withdrawals = await prisma.withdrawal.findMany();
  console.log('Total Withdrawals:', withdrawals.length);
  withdrawals.forEach(w => console.log(`ID: ${w.id}, Status: "${w.status}"`));

  console.log('\n--- InvestmentPayments ---');
  const payments = await prisma.investmentPayment.findMany();
  console.log('Total Payments:', payments.length);
  payments.forEach(p => console.log(`ID: ${p.id}, Status: "${p.status}"`));
}

checkData()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
