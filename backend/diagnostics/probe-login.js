require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const bcrypt = require('bcrypt');
const p = new PrismaClient({ log: [] });

(async () => {
  const email = process.argv[2];
  const testPw = process.argv[3];
  const u = await p.user.findMany({
    where: { email: { contains: email.split('@')[0], mode: 'insensitive' } },
    select: { id: true, email: true, full_name: true, password_hash: true, created_at: true },
  });
  console.log('Matches:', JSON.stringify(u.map(x => ({ ...x, password_hash: x.password_hash?.slice(0, 12) + '...len=' + x.password_hash?.length })), null, 2));

  if (testPw) {
    for (const r of u) {
      const ok = await bcrypt.compare(testPw, r.password_hash || '');
      console.log(`bcrypt(${testPw}) vs ${r.email} => ${ok}`);
    }
  }
  await p.$disconnect();
})().catch(async (e) => { console.error(e); await p.$disconnect(); process.exit(1); });
