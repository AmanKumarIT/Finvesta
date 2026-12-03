/**
 * audit-sponsor-income-ledger.js — READ-ONLY. Checks the production ledger of
 * every sponsor-income type against the rules that are supposed to produce it.
 *
 *   DATABASE_URL=... node diagnostics/audit-sponsor-income-ledger.js [since YYYY-MM-DD]
 *
 * DIRECT_BONUS (5% of a direct's deposit, reference_id = Deposit.id)
 *   - amount is exactly 5% of that deposit's amount
 *   - paid to the depositor's sponsor, into the REFERRAL wallet
 *   - at most one row per deposit
 *   - deposits since the gate (2026-09-02) whose member is ID-active NOW and whose
 *     sponsor is an active member NOW but which carry no bonus row are listed —
 *     these are either legitimately deferred (activated later, settles on the
 *     next activation/override/hold-lift) or worth a look.
 *
 * SHOPPING_ACTIVATION_BONUS (10% of the verified bill total at FIRST activation,
 *   reference_id = activated member's id)
 *   - exactly one per member
 *   - amount is 10% of `approved_total_after` recorded on that member's first
 *     ACTIVATED event
 *   - paid to the member's sponsor
 *   - members with an ACTIVATED event, a sponsor who is active NOW, and no bonus
 *     row are listed
 *
 * L1–L11 level income is covered by recalc-legitimate-commissions.js (last 3
 * days, expected vs actual per ROI row); this script only checks it for
 * duplicates.
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const { isActivePrincipal } = require('../src/utils/activeStatus');
const activationService = require('../src/services/ActivationService');
const commissionService = require('../src/services/CommissionService');

const since = new Date(`${process.argv[2] || '2026-09-01'}T00:00:00.000Z`);
const money = (x) => new Decimal(x || 0).toFixed(2);
const RATE_DIRECT = new Decimal('0.05');
const RATE_ACTIVATION = new Decimal('0.10');
const GATE_LIVE = new Date('2026-09-02T12:00:00.000Z');

async function main() {
  console.log(`Auditing sponsor income since ${since.toISOString().slice(0, 10)} (UTC)\n`);

  // DIRECT_BONUS
  const bonuses = await prisma.transaction.findMany({
    where: { type: 'DIRECT_BONUS', created_at: { gte: since } },
    select: { id: true, user_id: true, wallet_type: true, amount: true, reference_id: true, created_at: true },
  });
  let dbOk = 0; const dbBad = []; const perDeposit = new Map();
  for (const b of bonuses) {
    perDeposit.set(b.reference_id, (perDeposit.get(b.reference_id) || 0) + 1);
    const dep = b.reference_id ? await prisma.deposit.findUnique({ where: { id: b.reference_id }, select: { amount: true, user: { select: { sponsor_id: true, full_name: true } } } }) : null;
    if (!dep) { dbBad.push(`no Deposit for reference_id=${b.reference_id} (row ${b.id})`); continue; }
    const expected = new Decimal(dep.amount).mul(RATE_DIRECT);
    if (!new Decimal(b.amount).eq(expected)) dbBad.push(`amount ₹${money(b.amount)} ≠ 5% of ₹${money(dep.amount)} (deposit ${b.reference_id})`);
    else if (b.user_id !== dep.user.sponsor_id) dbBad.push(`paid to ${b.user_id}, depositor's sponsor is ${dep.user.sponsor_id} (deposit ${b.reference_id})`);
    else if (b.wallet_type !== 'REFERRAL') dbBad.push(`wallet_type ${b.wallet_type} (row ${b.id})`);
    else dbOk += 1;
  }
  const dupDeposits = [...perDeposit.entries()].filter(([, n]) => n > 1);
  console.log(`DIRECT_BONUS rows: ${bonuses.length}  correct: ${dbOk}  problems: ${dbBad.length}  deposits paid twice: ${dupDeposits.length}`);
  dbBad.slice(0, 20).forEach((x) => console.log('   ✗ ' + x));
  dupDeposits.slice(0, 20).forEach(([id, n]) => console.log(`   ✗ deposit ${id} has ${n} DIRECT_BONUS rows`));

  // Deposits with no bonus row where every gate passes NOW.
  const unpaid = await prisma.$queryRaw`
    SELECT d.id, d.amount, d.created_at, d.user_id, u.full_name, u.sponsor_id, u.created_at AS registered
    FROM "Deposit" d JOIN "User" u ON u.id = d.user_id
    WHERE d.created_at >= ${GATE_LIVE}
      AND u.sponsor_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "Transaction" t WHERE t.type = 'DIRECT_BONUS' AND t.reference_id = d.id)
    ORDER BY d.created_at ASC
  `;
  let deferredInactiveId = 0, forfeitedSponsorInactive = 0; const suspicious = [];
  for (const d of unpaid) {
    const idActive = await activationService.isMemberActivated(prisma, d.user_id);
    if (!idActive) { deferredInactiveId += 1; continue; }
    const w = await prisma.wallet.findUnique({ where: { user_id: d.sponsor_id }, select: { principal_balance: true } });
    if (!isActivePrincipal(w?.principal_balance)) { forfeitedSponsorInactive += 1; continue; }
    const activated = await prisma.activationEvent.findFirst({ where: { user_id: d.user_id, kind: 'ACTIVATED' }, orderBy: { created_at: 'desc' }, select: { created_at: true } });
    const override = await prisma.activationEvent.findFirst({ where: { user_id: d.user_id, kind: 'OVERRIDE_ON' }, orderBy: { created_at: 'desc' }, select: { created_at: true } });
    suspicious.push(`${d.full_name} deposit ₹${money(d.amount)} @${new Date(d.created_at).toISOString().slice(0, 16)}Z — ID active now (ACTIVATED ${activated ? new Date(activated.created_at).toISOString().slice(0, 16) + 'Z' : '-'}${override ? ', OVERRIDE_ON ' + new Date(override.created_at).toISOString().slice(0, 16) + 'Z' : ''}), sponsor active, NO 5% row`);
  }
  console.log(`Deposits since the gate with no DIRECT_BONUS row: ${unpaid.length}`);
  console.log(`   deferred — member's ID still inactive (pays at activation): ${deferredInactiveId}`);
  console.log(`   forfeited — sponsor not an active member: ${forfeitedSponsorInactive}`);
  console.log(`   ID active AND sponsor active yet unpaid: ${suspicious.length}`);
  suspicious.slice(0, 30).forEach((x) => console.log('   ? ' + x));

  // SHOPPING_ACTIVATION_BONUS
  const actBonuses = await prisma.transaction.findMany({ where: { type: 'SHOPPING_ACTIVATION_BONUS' }, select: { id: true, user_id: true, amount: true, reference_id: true } });
  const perMember = new Map(); let abOk = 0; const abBad = [];
  for (const b of actBonuses) {
    perMember.set(b.reference_id, (perMember.get(b.reference_id) || 0) + 1);
    const member = await prisma.user.findUnique({ where: { id: b.reference_id }, select: { sponsor_id: true, full_name: true } });
    const first = await prisma.activationEvent.findFirst({ where: { user_id: b.reference_id, kind: 'ACTIVATED' }, orderBy: { created_at: 'asc' }, select: { meta: true } });
    const basis = first?.meta?.approved_total_after;
    if (!member) { abBad.push(`no member for reference_id=${b.reference_id}`); continue; }
    if (member.sponsor_id !== b.user_id) { abBad.push(`${member.full_name}: paid to ${b.user_id}, sponsor is ${member.sponsor_id}`); continue; }
    if (basis === undefined) { abBad.push(`${member.full_name}: no ACTIVATED event with approved_total_after to check ₹${money(b.amount)} against`); continue; }
    const expected = new Decimal(basis).mul(RATE_ACTIVATION);
    if (!new Decimal(b.amount).eq(expected)) abBad.push(`${member.full_name}: ₹${money(b.amount)} ≠ 10% of verified ₹${money(basis)}`);
    else abOk += 1;
  }
  const dupMembers = [...perMember.entries()].filter(([, n]) => n > 1);
  console.log(`\nSHOPPING_ACTIVATION_BONUS rows: ${actBonuses.length}  correct: ${abOk}  problems: ${abBad.length}  members paid twice: ${dupMembers.length}`);
  abBad.slice(0, 20).forEach((x) => console.log('   ✗ ' + x));

  const activatedMembers = await prisma.activationEvent.findMany({ where: { kind: 'ACTIVATED' }, distinct: ['user_id'], select: { user_id: true } });
  let noBonusSponsorInactive = 0, noBonusNoSponsor = 0; const noBonusSuspicious = [];
  for (const a of activatedMembers) {
    if (perMember.has(a.user_id)) continue;
    const m = await prisma.user.findUnique({ where: { id: a.user_id }, select: { full_name: true, sponsor_id: true } });
    if (!m?.sponsor_id) { noBonusNoSponsor += 1; continue; }
    const w = await prisma.wallet.findUnique({ where: { user_id: m.sponsor_id }, select: { principal_balance: true } });
    if (!isActivePrincipal(w?.principal_balance)) { noBonusSponsorInactive += 1; continue; }
    noBonusSuspicious.push(m.full_name);
  }
  console.log(`Members with an ACTIVATED event: ${activatedMembers.length}; without a 10% row: no sponsor ${noBonusNoSponsor}, sponsor inactive ${noBonusSponsorInactive}, sponsor ACTIVE yet unpaid ${noBonusSuspicious.length}`);
  noBonusSuspicious.slice(0, 20).forEach((x) => console.log('   ? ' + x));

  // Level income duplicates
  const dups = await prisma.$queryRaw`
    SELECT reference_id, user_id, type, COUNT(*)::int AS n
    FROM "Transaction"
    WHERE type IN (${commissionService.getAllCommissionTypes().join(',')}) AND created_at >= ${since}
    GROUP BY reference_id, user_id, type HAVING COUNT(*) > 1
  `.catch(async () => prisma.$queryRawUnsafe(
    `SELECT reference_id, user_id, type, COUNT(*)::int AS n FROM "Transaction" WHERE type LIKE 'L%_COMMISSION' AND created_at >= $1 GROUP BY reference_id, user_id, type HAVING COUNT(*) > 1`, since));
  console.log(`\nLevel-income rows paid twice for the same ROI+upline+level since ${since.toISOString().slice(0, 10)}: ${dups.length}`);

  await prisma.$disconnect();
}
main().catch(async (e) => { console.error('ERROR', e); await prisma.$disconnect(); process.exit(1); });
