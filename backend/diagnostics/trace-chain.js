require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

(async () => {
  const startEmail = process.argv[2] || 'pummy5699@gmail.com';
  let cur = await prisma.user.findUnique({ where: { email: startEmail }, select: { id: true, full_name: true, email: true, sponsor_id: true } });
  if (!cur) { console.log('not found'); process.exit(1); }
  console.log(`Chain starting from ${cur.full_name} <${cur.email}>:`);
  let level = 0;
  while (cur) {
    console.log(`  L${level}: ${cur.full_name} <${cur.email}>`);
    if (!cur.sponsor_id) break;
    cur = await prisma.user.findUnique({ where: { id: cur.sponsor_id }, select: { id: true, full_name: true, email: true, sponsor_id: true } });
    level++;
  }
  await prisma.$disconnect();
})();
