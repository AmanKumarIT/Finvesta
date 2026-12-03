require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

// Since 15 Oct 2026 an admin principal cut (Top-up or Correction mode) is
// booked as ADMIN_PRINCIPAL_WITHDRAWAL instead of a PRINCIPAL ADMIN_ADJUSTMENT,
// so both types are listed or those cuts would drop out of this audit.
const TYPES = ['ADMIN_ADJUSTMENT', 'ADMIN_PRINCIPAL_WITHDRAWAL'];

(async () => {
  const rows = await prisma.transaction.findMany({
    where: { type: { in: TYPES } },
    include: { user: { select: { full_name: true, email: true, referral_code: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`Total ${TYPES.join(' / ')} rows: ${rows.length}\n`);

  const byWallet = {};
  for (const r of rows) {
    const k = r.type === 'ADMIN_ADJUSTMENT' ? r.wallet_type : `${r.wallet_type} (withdrawal)`;
    byWallet[k] = byWallet[k] || { count: 0, sum: 0 };
    byWallet[k].count++;
    byWallet[k].sum += Number(r.amount);
  }
  console.log('By wallet:', byWallet);

  console.log('\n--- All rows ---');
  for (const r of rows) {
    console.log(`[${fmt(r.created_at)}] ${r.type.padEnd(26)} ${r.wallet_type.padEnd(10)} ${String(r.amount).padStart(12)} ref=${r.reference_id || '-'}  ${r.user.full_name} <${r.user.email}> ${r.user.referral_code}`);
    console.log(`    desc: ${r.description}`);
  }
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
