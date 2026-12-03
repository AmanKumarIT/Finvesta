require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient({ log: [] });

// New level income system went live with commit e437bc6 on 2026-04-18 11:45 IST.
// Earlier referral-rate refactor was 8811e5b on 2026-04-14. We report both cutoffs.
const NEW_SYSTEM_CUTOFF = new Date('2026-04-18T06:15:00Z'); // 11:45 IST
const EARLIER_CUTOFF    = new Date('2026-04-13T21:41:00Z'); // 2026-04-14 03:11 IST

const fmtDT = (d) => new Date(d).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const fmtN  = (n) => Number(n).toLocaleString('en-IN', { maximumFractionDigits: 4 });

const LEVEL_TYPES = Array.from({ length: 11 }, (_, i) => `L${i + 1}_COMMISSION`);

async function main() {
  const email = process.argv[2] || 'pummy5699@gmail.com';

  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      sponsor: { select: { id: true, full_name: true, email: true, referral_code: true, created_at: true } },
      referrals: {
        select: { id: true, full_name: true, email: true, phone: true, referral_code: true, created_at: true },
        orderBy: { created_at: 'asc' },
      },
    },
  });

  if (!user) {
    console.log('User not found:', email);
    return;
  }

  console.log('\n=== USER ===');
  console.log(`  Name        : ${user.full_name}`);
  console.log(`  Email       : ${user.email}`);
  console.log(`  Phone       : ${user.phone}`);
  console.log(`  Referral cd : ${user.referral_code}`);
  console.log(`  Joined      : ${fmtDT(user.created_at)}`);

  console.log('\n=== SPONSOR (who referred this user) ===');
  if (!user.sponsor) {
    console.log('  (none — direct signup, no sponsor)');
  } else {
    console.log(`  Name        : ${user.sponsor.full_name}`);
    console.log(`  Email       : ${user.sponsor.email}`);
    console.log(`  Referral cd : ${user.sponsor.referral_code}`);
  }

  console.log(`\n=== DIRECT REFERRALS (${user.referrals.length}) ===`);
  if (!user.referrals.length) {
    console.log('  (none)');
  } else {
    console.log('  #  Joined               Name                           Email                               Phone');
    user.referrals.forEach((r, i) => {
      console.log(
        `  ${String(i + 1).padStart(2)} ${fmtDT(r.created_at)}  ${(r.full_name || '').padEnd(28).slice(0, 28)}   ${(r.email || '').padEnd(32).slice(0, 32)}   ${r.phone || ''}`
      );
    });
  }

  // Pull all referral-wallet earning transactions
  const txns = await prisma.transaction.findMany({
    where: {
      user_id: user.id,
      type: { in: ['DIRECT_BONUS', ...LEVEL_TYPES] },
    },
    orderBy: { created_at: 'asc' },
  });

  const direct = txns.filter(t => t.type === 'DIRECT_BONUS');
  const level  = txns.filter(t => t.type !== 'DIRECT_BONUS');

  console.log(`\n=== DIRECT REFERRAL BONUS (5%) — ${direct.length} rows ===`);
  if (!direct.length) console.log('  (none)');
  else {
    let total = 0;
    direct.forEach(t => {
      total += Number(t.amount);
      console.log(`  ${fmtDT(t.created_at)}  +${fmtN(t.amount).padStart(10)}   ref=${t.reference_id || ''}`);
    });
    console.log(`  TOTAL direct bonus: ${fmtN(total)}`);
  }

  console.log(`\n=== LEVEL INCOME (L1..L11 commissions) — ${level.length} rows total ===`);
  if (!level.length) console.log('  (none)');
  else {
    console.log('  Date/Time             Level  Amount        Reference');
    let total = 0;
    level.forEach(t => {
      total += Number(t.amount);
      console.log(`  ${fmtDT(t.created_at)}   ${t.type.padEnd(6)}  +${fmtN(t.amount).padStart(10)}   ${t.reference_id || ''}`);
    });
    console.log(`  TOTAL level income (all-time): ${fmtN(total)}`);
  }

  // Breakdown since new-system cutoff
  const sinceNew = level.filter(t => new Date(t.created_at) >= NEW_SYSTEM_CUTOFF);
  const sinceEarlier = level.filter(t => new Date(t.created_at) >= EARLIER_CUTOFF);

  const sumBy = (rows, key) => {
    const by = {};
    rows.forEach(t => { by[key(t)] = (by[key(t)] || 0) + Number(t.amount); });
    return by;
  };

  console.log(`\n=== LEVEL INCOME SINCE NEW SYSTEM (commit e437bc6, ${fmtDT(NEW_SYSTEM_CUTOFF)}) ===`);
  console.log(`  Rows: ${sinceNew.length}, total: ${fmtN(sinceNew.reduce((a, t) => a + Number(t.amount), 0))}`);
  if (sinceNew.length) {
    const byLvl = sumBy(sinceNew, t => t.type);
    Object.keys(byLvl).sort().forEach(l => console.log(`    ${l}: ${fmtN(byLvl[l])}`));
    console.log('  Detail:');
    sinceNew.forEach(t => {
      console.log(`    ${fmtDT(t.created_at)}   ${t.type.padEnd(6)}  +${fmtN(t.amount).padStart(10)}`);
    });
  }

  console.log(`\n=== LEVEL INCOME SINCE REFERRAL RATES UPDATE (commit 8811e5b, ${fmtDT(EARLIER_CUTOFF)}) ===`);
  console.log(`  Rows: ${sinceEarlier.length}, total: ${fmtN(sinceEarlier.reduce((a, t) => a + Number(t.amount), 0))}`);
  if (sinceEarlier.length) {
    const byLvl = sumBy(sinceEarlier, t => t.type);
    Object.keys(byLvl).sort().forEach(l => console.log(`    ${l}: ${fmtN(byLvl[l])}`));
  }

  // Grand totals
  const wallet = await prisma.wallet.findUnique({ where: { user_id: user.id } });
  console.log('\n=== CURRENT WALLET ===');
  console.log(`  PRINCIPAL    : ${fmtN(wallet.principal_balance)}`);
  console.log(`  ROI          : ${fmtN(wallet.roi_balance)}`);
  console.log(`  REFERRAL     : ${fmtN(wallet.referral_balance)}`);

  await prisma.$disconnect();
}

main().catch((e) => { console.error(e); process.exit(1); });
