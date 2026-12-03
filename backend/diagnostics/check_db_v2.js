
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function checkData() {
  console.log('--- Users ---');
  const users = await prisma.user.findMany();
  console.log('Total Users:', users.length);
  users.forEach(u => console.log(`ID: ${u.id}, Name: ${u.full_name}, Email: ${u.email}`));

  console.log('\n--- Withdrawals ---');
  const withdrawals = await prisma.withdrawal.findMany({ include: { user: true } });
  console.log('Total Withdrawals:', withdrawals.length);
  withdrawals.forEach(w => console.log(`ID: ${w.id}, Status: "${w.status}", User: ${w.user ? w.user.full_name : 'NULL'}`));

  console.log('\n--- InvestmentPayments ---');
  const payments = await prisma.investmentPayment.findMany({ include: { user: true } });
  console.log('Total Payments:', payments.length);
  payments.forEach(p => console.log(`ID: ${p.id}, Status: "${p.status}", User: ${p.user ? p.user.full_name : 'NULL'}`));
}

checkData()
  .catch(console.error)
  .finally(() => prisma.$disconnect());
