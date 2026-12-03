require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

(async () => {
  const refIds = ['4e38c022-f65c-49d7-9dfa-8f4326f8ce65', '23fc23f2-b850-4f7e-8258-baf7a85c2498'];
  const t = await prisma.transaction.findMany({ where: { reference_id: { in: refIds } }, orderBy: { created_at: 'asc' } });
  for (const x of t) {
    const u = await prisma.user.findUnique({ where: { id: x.user_id }, select: { full_name: true, email: true } });
    console.log(x.created_at.toISOString().slice(0,19), x.wallet_type.padEnd(8), x.type.padEnd(16), '+'+String(x.amount).padStart(8), '->', u.full_name, '<'+u.email+'>');
  }
  await prisma.$disconnect();
})();
