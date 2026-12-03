/**
 * audit-new-id-level-income.js — READ-ONLY. For one IST day, take every ROI
 * credit paid to a member registered at/after the 1 Sept cutoff ("new ID"),
 * and say whether their L1 sponsor was paid level income on it — and if not,
 * which rule withheld it. Aggregated, so "many users did not get level income
 * from new IDs" turns into a count per cause.
 *
 *   DATABASE_URL=... node diagnostics/audit-new-id-level-income.js            # IST day = today
 *   DATABASE_URL=... node diagnostics/audit-new-id-level-income.js 2026-09-05
 *
 * Causes, in the order the engine tests them (CommissionService.distributeCommission):
 *   NO_ACTIVE_DEPOSIT   member had no is_active deposit (cannot happen if ROI was paid)
 *   LOCK_EXPIRED        pre-2026-09-05 engine only: oldest deposit past its 200-day window
 *   ID_INACTIVE         member's ID not active (no ₹2,000 approved bill / hold) — forfeited by rule
 *   NO_SPONSOR          member has no sponsor
 *   SPONSOR_INACTIVE    sponsor's own principal below ₹1,000
 *   PAID                the L1 row exists
 *   UNEXPLAINED         every gate passes as of NOW, yet no L1 row — needs a look
 *
 * Gates are evaluated as of NOW, not the run instant; an ID activated after
 * the run shows as ID-active here but was rightly withheld at 00:01.
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const { isActivePrincipal } = require('../src/utils/activeStatus');
const { isGatedRegistration, SHOPPING_REQUIRED_RUPEES, GATE_REGISTRATION_CUTOFF_UTC } = require('../src/utils/activationPolicy');

const dayArg = process.argv[2] || new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const DAY_END = new Date(`${dayArg}T18:30:00.000Z`);
const DAY_START = new Date(DAY_END.getTime() - 86400000);
const fmt = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '-');
const money = (x) => new Decimal(x || 0).toFixed(2);

async function idState(userId, createdAt, role) {
  if (role === 'admin' || !isGatedRegistration(createdAt)) return { active: true, why: 'exempt' };
  const [agg, override, hold] = await Promise.all([
    prisma.shoppingBill.aggregate({ where: { user_id: userId, status: 'APPROVED' }, _sum: { verified_amount: true } }),
    prisma.activationEvent.findFirst({ where: { user_id: userId, kind: { in: ['OVERRIDE_ON', 'OVERRIDE_OFF'] } }, orderBy: { created_at: 'desc' }, select: { kind: true } }),
    prisma.activationEvent.findFirst({ where: { user_id: userId, kind: { in: ['HOLD_ON', 'HOLD_OFF'] } }, orderBy: { created_at: 'desc' }, select: { kind: true, created_at: true } }),
  ]);
  const approved = new Decimal(agg._sum.verified_amount || 0);
  const activatedAt = await prisma.activationEvent.findFirst({ where: { user_id: userId, kind: 'ACTIVATED' }, orderBy: { created_at: 'asc' }, select: { created_at: true } });
  if (hold?.kind === 'HOLD_ON') return { active: false, why: 'HOLD_ON', approved };
  if (override?.kind === 'OVERRIDE_ON') return { active: true, why: 'override', approved };
  const pending = await prisma.shoppingBill.count({ where: { user_id: userId, status: 'PENDING' } });
  return { active: approved.gte(SHOPPING_REQUIRED_RUPEES), why: approved.gte(SHOPPING_REQUIRED_RUPEES) ? `bills ₹${money(approved)}` : `bills ₹${money(approved)} (${pending} pending)`, approved, activatedAt: activatedAt?.created_at };
}

async function main() {
  console.log(`IST day ${dayArg}  (${fmt(DAY_START)} → ${fmt(DAY_END)})`);
  const run = await prisma.roiRun.findUnique({ where: { run_date: dayArg } });
  console.log(`RoiRun: ${run ? `${run.status} @${fmt(run.executed_at)}` : 'none'}`);

  const rois = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: DAY_START, lt: DAY_END }, user: { created_at: { gte: GATE_REGISTRATION_CUTOFF_UTC } } },
    select: { id: true, amount: true, created_at: true, user: { select: { id: true, full_name: true, created_at: true, role: true, sponsor_id: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`ROI credits to NEW IDs (registered ≥ 1 Sept) on this day: ${rois.length}`);

  const newIdsNoRoi = await prisma.user.count({
    where: { created_at: { gte: GATE_REGISTRATION_CUTOFF_UTC }, deposits: { some: { is_active: true, created_at: { lt: DAY_START } } }, transactions: { none: { type: 'ROI', created_at: { gte: DAY_START, lt: DAY_END } } } },
  });
  console.log(`NEW IDs holding an active deposit from before the run but paid NO ROI this day: ${newIdsNoRoi}`);

  const buckets = {};
  const add = (k, row) => { (buckets[k] = buckets[k] || []).push(row); };
  const sponsorCache = new Map();

  for (const r of rois) {
    const m = r.user;
    const l1 = await prisma.transaction.findFirst({ where: { reference_id: r.id, type: 'L1_COMMISSION' }, select: { user_id: true, amount: true } });
    const activeDep = await prisma.deposit.findFirst({ where: { user_id: m.id, is_active: true }, orderBy: { lock_start: 'asc' }, select: { lock_start: true, lock_end: true } });
    const state = await idState(m.id, m.created_at, m.role);
    let sponsor = null;
    if (m.sponsor_id) {
      if (!sponsorCache.has(m.sponsor_id)) {
        sponsorCache.set(m.sponsor_id, await prisma.user.findUnique({ where: { id: m.sponsor_id }, select: { id: true, full_name: true, wallet: { select: { principal_balance: true } }, _count: { select: { referrals: true } } } }));
      }
      sponsor = sponsorCache.get(m.sponsor_id);
    }
    const row = {
      member: m.full_name, memberId: m.id, registered: fmt(m.created_at), roi: money(r.amount),
      id: state.why, activatedAt: fmt(state.activatedAt),
      sponsor: sponsor?.full_name || '-', sponsorPrincipal: money(sponsor?.wallet?.principal_balance), sponsorDirects: sponsor?._count.referrals,
      l1: l1 ? money(l1.amount) : '-',
    };
    if (l1) { add('PAID', row); continue; }
    if (!activeDep) { add('NO_ACTIVE_DEPOSIT', row); continue; }
    const lockEnd = activeDep.lock_end ? new Date(activeDep.lock_end) : new Date(new Date(activeDep.lock_start).getTime() + 200 * 86400000);
    if (DAY_START >= lockEnd) { add('LOCK_EXPIRED', row); continue; }
    if (!state.active) { add('ID_INACTIVE', row); continue; }
    if (!m.sponsor_id) { add('NO_SPONSOR', row); continue; }
    if (!isActivePrincipal(sponsor?.wallet?.principal_balance)) { add('SPONSOR_INACTIVE', row); continue; }
    if (state.activatedAt && new Date(state.activatedAt) > new Date(r.created_at)) { add('ACTIVATED_AFTER_RUN', row); continue; }
    add('UNEXPLAINED', row);
  }

  console.log('\nBy cause:');
  for (const [k, rows] of Object.entries(buckets).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  ${k.padEnd(22)} ${rows.length}`);
  }
  for (const k of ['UNEXPLAINED', 'ACTIVATED_AFTER_RUN', 'SPONSOR_INACTIVE', 'ID_INACTIVE', 'LOCK_EXPIRED']) {
    if (!buckets[k]) continue;
    console.log(`\n── ${k} (${buckets[k].length}) ──`);
    for (const x of buckets[k].slice(0, 40)) {
      console.log(`  ${x.member} (reg ${x.registered}) ROI ₹${x.roi} | ID: ${x.id}${x.activatedAt !== '-' ? ' activated ' + x.activatedAt : ''} | sponsor ${x.sponsor} principal ₹${x.sponsorPrincipal} directs ${x.sponsorDirects} | L1 ${x.l1}`);
    }
    if (buckets[k].length > 40) console.log(`  … ${buckets[k].length - 40} more`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error('ERROR', e.message); await prisma.$disconnect(); process.exit(1); });
