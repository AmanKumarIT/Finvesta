const p = new (require('@prisma/client').PrismaClient)();
async function main() {
  // List ALL users
  const users = await p.user.findMany({
    include: { wallet: true, deposits: true },
    orderBy: { full_name: 'asc' }
  });
  console.log(`Total users: ${users.length}\n`);
  for (const u of users) {
    const activeDeps = u.deposits.filter(d => d.is_active);
    console.log(`${u.id} | ${u.full_name} | Principal: ${u.wallet?.principal_balance || 0} | ROI: ${u.wallet?.roi_balance || 0} | Deposits: ${activeDeps.length}`);
  }
}
main().catch(console.error).finally(() => p.$disconnect());
