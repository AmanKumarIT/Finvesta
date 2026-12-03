/**
 * READ-ONLY. Lists admin top-ups (Deposit.source = 'ADMIN') in a time window
 * and the direct referral bonus rows paid on each, so "I topped up an ID and
 * the 3-2-1 didn't go" can be answered from the ledger.
 *
 * For each top-up it prints the member's registration date, which bonus
 * scheme that date selects (LEGACY 5% to the sponsor only, or the 3/2/1 split
 * for members registered from 2 Oct 2026 IST), whether the member's ID is
 * active (an inactive ID's bonus is deferred until activation), and every
 * DIRECT_BONUS / _L2 / _L3 row referencing the deposit.
 *
 * Usage (from backend/, typed by the user — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/trace-admin-topups.js 2026-10-04T00:00:00Z 2026-10-06T00:00:00Z'
 *
 * Never prints a connection string. Writes nothing.
 */
const prisma = require('../src/config/database');
const activationService = require('../src/services/ActivationService');
const {
  DIRECT_BONUS_TYPES,
  isSplitReferralRegistration,
} = require('../src/utils/activationPolicy');

const ist = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' IST' : '—');

(async () => {
  const from = new Date(process.argv[2] || Date.now() - 3 * 86400 * 1000);
  const to = new Date(process.argv[3] || Date.now());
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    console.error('Usage: node diagnostics/trace-admin-topups.js <fromISO> <toISO>');
    process.exit(1);
  }
  console.log(`Admin top-ups from ${ist(from)} to ${ist(to)}\n`);

  const deposits = await prisma.deposit.findMany({
    where: { source: 'ADMIN', created_at: { gte: from, lt: to } },
    orderBy: { created_at: 'asc' },
    select: {
      id: true, amount: true, created_at: true, policy_version: true,
      user: {
        select: {
          id: true, referral_code: true, full_name: true, created_at: true,
          sponsor: { select: { referral_code: true } },
        },
      },
    },
  });

  if (deposits.length === 0) console.log('No admin top-ups in this window.');

  for (const d of deposits) {
    const u = d.user;
    const split = isSplitReferralRegistration(u.created_at);
    const active = await activationService.isMemberActivated(prisma, u.id);
    const bonus = await prisma.transaction.findMany({
      where: { reference_id: d.id, type: { in: DIRECT_BONUS_TYPES } },
      orderBy: { type: 'asc' },
      select: { type: true, amount: true, corrected_amount: true, created_at: true, user: { select: { referral_code: true } } },
    });

    console.log(`── ${u.referral_code} (${u.full_name}) — top-up ₹${d.amount} at ${ist(d.created_at)} [${d.policy_version || 'LEGACY'}]`);
    console.log(`   registered ${ist(u.created_at)} → scheme ${split ? 'SPLIT 3% / 2% / 1% (registered from 2 Oct)' : 'LEGACY 5% to sponsor only (registered before 2 Oct)'}`);
    console.log(`   sponsor ${u.sponsor?.referral_code || '— none (nothing to pay)'} | ID active: ${active ? 'yes' : 'NO — bonus deferred until activation'}`);
    if (bonus.length === 0) {
      console.log('   bonus rows: NONE');
    } else {
      for (const b of bonus) {
        const amt = b.corrected_amount ?? b.amount;
        console.log(`   bonus row: ${b.type} ₹${amt} → ${b.user?.referral_code} at ${ist(b.created_at)}`);
      }
    }
    console.log('');
  }

  await prisma.$disconnect();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  await prisma.$disconnect();
  process.exit(1);
});
