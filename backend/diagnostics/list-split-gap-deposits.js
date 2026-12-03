/**
 * READ-ONLY. Deposits funded from 2 Oct 2026 00:00 IST that were paid the OLD
 * 5%-to-sponsor bonus because the member registered before that date.
 *
 * Owner rule, 6 Oct 2026: every deposit from 2 Oct pays 3% / 2% / 1% whatever
 * the registration date. The new code treats these already-paid deposits as
 * settled (a 5% hop-1 row is never topped up), so this lists what converting
 * them would mean, per deposit and in total:
 *   hop 1  sponsor           5% paid -> 3%   (2% to take back)
 *   hop 2  sponsor's sponsor 0%      -> 2%   (to pay)
 *   hop 3  third upline      0%      -> 1%   (to pay)
 *
 * Usage (from backend/, typed by the user — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/list-split-gap-deposits.js'
 *
 * Never prints a connection string. Writes nothing.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');
const { REFERRAL_SPLIT_CUTOFF_UTC } = require('../src/utils/activationPolicy');
const { isLegacyRateHop1 } = require('../src/services/DirectBonusService');

const ist = (d) => new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');

async function uplineCode(userId) {
  if (!userId) return null;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { referral_code: true, sponsor_id: true } });
  return u;
}

(async () => {
  // ORM date compare (not $queryRaw) — see the Prisma raw Date timezone trap.
  const deposits = await prisma.deposit.findMany({
    where: {
      OR: [
        { funds_received_at: { gte: REFERRAL_SPLIT_CUTOFF_UTC } },
        { funds_received_at: null, created_at: { gte: REFERRAL_SPLIT_CUTOFF_UTC } },
      ],
    },
    orderBy: { created_at: 'asc' },
    select: {
      id: true, amount: true, source: true, funds_received_at: true, created_at: true,
      user: { select: { referral_code: true, created_at: true, sponsor_id: true } },
    },
  });

  let count = 0;
  let back = new Decimal(0);
  let pay2 = new Decimal(0);
  let pay3 = new Decimal(0);
  console.log('Deposits funded from 2 Oct 2026 IST that were paid the old 5% (hop 1 only):\n');
  for (const d of deposits) {
    const rows = await prisma.transaction.findMany({
      where: { reference_id: d.id, type: { in: ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3'] } },
      select: { type: true, amount: true, corrected_amount: true },
    });
    const hop1 = rows.find((r) => r.type === 'DIRECT_BONUS');
    if (!hop1 || !isLegacyRateHop1(hop1.corrected_amount ?? hop1.amount, d.amount)) continue;
    if (rows.some((r) => r.type !== 'DIRECT_BONUS')) continue; // already has hops 2/3 — not this case

    const amt = new Decimal(d.amount);
    const s1 = await uplineCode(d.user.sponsor_id);
    const s2 = s1 ? await uplineCode(s1.sponsor_id) : null;
    const s3 = s2 ? await uplineCode(s2.sponsor_id) : null;
    count += 1;
    back = back.add(amt.mul('0.02'));
    if (s2) pay2 = pay2.add(amt.mul('0.02'));
    if (s3) pay3 = pay3.add(amt.mul('0.01'));
    console.log(
      `${ist(d.funds_received_at || d.created_at)} IST  ${d.user.referral_code} (joined ${ist(d.user.created_at).slice(0, 10)})  ` +
      `₹${amt.toFixed(2)} [${d.source || 'PAYMENT'}]  paid ₹${new Decimal(hop1.corrected_amount ?? hop1.amount).toFixed(2)} → ${s1?.referral_code || '?'}` +
      `  | would pay 2% → ${s2?.referral_code || '(none)'}, 1% → ${s3?.referral_code || '(none)'}`
    );
  }

  console.log(`\n${count} deposit(s).`);
  console.log(`To convert them to 3/2/1: take back ₹${back.toFixed(2)} from sponsors (5% -> 3%), ` +
    `pay ₹${pay2.toFixed(2)} at hop 2 and ₹${pay3.toFixed(2)} at hop 3.`);
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  await prisma.$disconnect();
  process.exit(1);
});
