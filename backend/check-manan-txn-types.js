const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();
const IST = 5.5 * 60 * 60 * 1000;

async function main() {
  const u = await p.user.findFirst({ where: { full_name: { contains: 'Manan', mode: 'insensitive' } } });
  const txns = await p.transaction.findMany({ where: { user_id: u.id }, orderBy: { created_at: 'asc' } });

  const types = [...new Set(txns.map(t => t.type))];
  console.log('All txn types:', types);
  const walletTypes = [...new Set(txns.map(t => t.wallet_type))];
  console.log('All wallet_types:', walletTypes);

  console.log('\n--- Non-ROI Transactions ---');
  txns.filter(t => t.type !== 'ROI').forEach(t => {
    const d = new Date(t.created_at.getTime() + IST).toISOString().slice(0, 19);
    console.log(d, '|', t.type, '|', t.wallet_type, '| Rs.' + t.amount, '|', t.description || '');
  });
}

main().catch(console.error).finally(() => p.$disconnect());
