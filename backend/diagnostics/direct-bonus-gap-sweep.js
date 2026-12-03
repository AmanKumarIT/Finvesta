/**
 * READ-ONLY. System-wide sweep for direct referral bonus that is owed but was
 * never paid, on money funded from 2 Oct 2026 IST (the 3/2/1 split).
 *
 *   A. Deposits of members whose ID is active NOW where a hop (DIRECT_BONUS /
 *      _L2 / _L3) has no ledger row, the upline exists with a wallet, and the
 *      deposit was not settled at the legacy 5%. An inactive member's gaps are
 *      listed separately — those are deferred by design, not owed yet.
 *      Catches: payment/bill-approval races, IDs activated by a route that
 *      never ran the settlement, enforcement toggled off after deferral.
 *   B. Admin "Recalculate 3X cycle" saves that RAISED principal
 *      (ADMIN_CYCLE_RECALC, principal X -> Y with Y > X). That mode creates no
 *      Deposit and pays no bonus; if the raise was really new money, 6% of the
 *      raise was never paid.
 *
 * Usage (from backend/; the user types it — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/direct-bonus-gap-sweep.js'
 *
 * Never prints a connection string. Writes nothing.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');
const {
  REFERRAL_SPLIT_CUTOFF_UTC,
  directBonusSplitForDeposit,
  DIRECT_BONUS_TYPES,
} = require('../src/utils/activationPolicy');
const { isLegacyRateHop1 } = require('../src/services/DirectBonusService');
const activationService = require('../src/services/ActivationService');

const ist = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : '-');
const money = (v) => `₹${new Decimal(v).toFixed(2)}`;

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
    select: { id: true, user_id: true, amount: true, source: true, created_at: true, funds_received_at: true },
  });

  const rows = deposits.length ? await prisma.transaction.findMany({
    where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: { in: deposits.map((d) => d.id) } },
    select: { type: true, reference_id: true, amount: true },
  }) : [];
  const byDep = new Map();
  for (const r of rows) {
    if (!byDep.has(r.reference_id)) byDep.set(r.reference_id, []);
    byDep.get(r.reference_id).push(r);
  }

  const userCache = new Map();
  async function user(id) {
    if (!userCache.has(id)) {
      userCache.set(id, await prisma.user.findUnique({
        where: { id },
        select: { id: true, full_name: true, referral_code: true, sponsor_id: true, wallet: { select: { user_id: true } } },
      }));
    }
    return userCache.get(id);
  }
  const activeCache = new Map();
  async function active(id) {
    if (!activeCache.has(id)) activeCache.set(id, await activationService.isMemberActivated(prisma, id));
    return activeCache.get(id);
  }

  const owed = [];
  const deferred = [];
  for (const d of deposits) {
    const member = await user(d.user_id);
    if (!member?.sponsor_id) continue;
    const split = directBonusSplitForDeposit(d);
    const paid = byDep.get(d.id) || [];
    const hop1 = paid.find((r) => r.type === split[0].type);
    if (split.length > 1 && hop1 && isLegacyRateHop1(hop1.amount, d.amount)) continue;

    const seen = new Set([member.id]);
    let cur = member.sponsor_id;
    for (const entry of split) {
      if (!cur || seen.has(cur)) break;
      seen.add(cur);
      const up = await user(cur);
      if (!up) break;
      if (up.wallet && !paid.some((r) => r.type === entry.type)) {
        const line = {
          member: `${member.full_name} [${member.referral_code}]`,
          deposit: d.id,
          amount: new Decimal(d.amount).toFixed(2),
          funded: ist(d.funds_received_at || d.created_at),
          src: d.source || '-',
          hop: entry.type,
          upline: `${up.full_name} [${up.referral_code}]`,
          owed: new Decimal(d.amount).mul(entry.rate).toFixed(2),
        };
        ((await active(member.id)) ? owed : deferred).push(line);
      }
      cur = up.sponsor_id;
    }
  }

  const sum = (xs) => xs.reduce((a, x) => a.add(x.owed), new Decimal(0));
  console.log(`\nPost-cutoff deposits checked: ${deposits.length}`);
  console.log(`\nA. OWED NOW (member active, hop never paid): ${owed.length} rows, ${money(sum(owed))}`);
  if (owed.length) console.table(owed);
  console.log(`\n   Deferred by design (member not active yet): ${deferred.length} rows, ${money(sum(deferred))}`);
  if (deferred.length) console.table(deferred);

  const recalcs = await prisma.transaction.findMany({
    where: { type: 'ADMIN_CYCLE_RECALC' },
    orderBy: { created_at: 'asc' },
    select: { id: true, user_id: true, amount: true, description: true, created_at: true },
  });
  // 16 Oct 2026 back-pay: the bonus on a recalc raise was paid as DIRECT_BONUS*
  // rows whose reference_id is the recalc row itself (owner rule: any admin
  // principal raise pays the referral bonus). Those raises are settled.
  const paidOnRecalc = recalcs.length ? await prisma.transaction.findMany({
    where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: { in: recalcs.map((r) => r.id) } },
    select: { reference_id: true, amount: true },
  }) : [];
  const paidByRecalc = new Map();
  for (const p of paidOnRecalc) paidByRecalc.set(p.reference_id, (paidByRecalc.get(p.reference_id) || new Decimal(0)).add(p.amount));
  const raises = [];
  let unpaid = 0;
  for (const r of recalcs) {
    const m = /principal\s+([\d.,]+)\s*->\s*([\d.,]+)/i.exec(r.description || '');
    if (!m) continue;
    const from = new Decimal(m[1].replace(/,/g, ''));
    const to = new Decimal(m[2].replace(/,/g, ''));
    if (!to.gt(from)) continue;
    const u = await user(r.user_id);
    const paid = paidByRecalc.get(r.id);
    if (!paid) unpaid += 1;
    raises.push({
      when: ist(r.created_at),
      member: `${u?.full_name} [${u?.referral_code}]`,
      from: from.toFixed(2),
      to: to.toFixed(2),
      raise: to.sub(from).toFixed(2),
      bonus_due_6pct: to.sub(from).mul('0.06').toFixed(2),
      bonus_paid_on_row: paid ? paid.toFixed(2) : '0.00',
      status: paid ? 'settled (bonus rows on the recalc row)' : 'NOT PAID',
    });
  }
  console.log(`\nB. "Recalculate 3X cycle" saves that RAISED principal (no deposit): ${raises.length} of ${recalcs.length} recalcs; ${unpaid} with no bonus paid`);
  if (raises.length) console.table(raises);
})()
  .catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
