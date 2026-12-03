require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

(async () => {
  const email = process.argv[2] || 'pooam668@gmail.com';
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, full_name: true } });
  if (!user) { console.log('not found'); process.exit(1); }

  const txns = await prisma.transaction.findMany({
    where: { user_id: user.id, type: { startsWith: 'L' } },
    orderBy: { created_at: 'asc' },
  });

  console.log(`\n${user.full_name} level commissions: ${txns.length}\n`);
  for (const t of txns) {
    const ref = await prisma.transaction.findUnique({ where: { id: t.reference_id } }).catch(() => null);
    const fromUser = ref ? await prisma.user.findUnique({ where: { id: ref.user_id }, select: { full_name: true, email: true } }) : null;
    console.log(`  [${t.created_at.toISOString().slice(0,19)}] ${t.type.padEnd(15)} +${t.amount}`);
    console.log(`    ref tx: ${ref ? `${ref.type} ${ref.amount} from ${fromUser?.full_name} <${fromUser?.email}>  at ${ref.created_at.toISOString().slice(0,19)}` : '(reference not found)'}`);
  }
  await prisma.$disconnect();
})().catch(async e => { console.error(e); await prisma.$disconnect(); process.exit(1); });
