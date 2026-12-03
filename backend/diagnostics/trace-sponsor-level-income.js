/**
 * trace-sponsor-level-income.js — READ-ONLY. Why did a sponsor earn (or not
 * earn) level income from their recently registered directs last night?
 *
 * For every user whose name/email matches the search term, lists each direct
 * registered since the 1 Sept cutoff with: ID-activation state (approved bill
 * total, override/hold, exactly the decision isMemberActivated makes), their
 * deposits, their ROI rows for the last two IST days, and the commission rows
 * that each ROI row produced for the sponsor. Nothing is written.
 *
 *   DATABASE_URL=<production or copy> node diagnostics/trace-sponsor-level-income.js manu
 *   DATABASE_URL=... node diagnostics/trace-sponsor-level-income.js manu 2026-09-05   # IST day to inspect
 *
 * Reading the output: an upline earns L1–L11 on a member's ROI only if ALL of
 *   (a) the member's ID is ACTIVE (post-cutoff registrations need ₹2,000 of
 *       admin-approved bills, or an override, and no hold) — withheld level
 *       income is forfeited, not paid later;
 *   (b) the member holds an active deposit and was paid ROI that day;
 *   (c) the sponsor's own principal is at least ₹1,000;
 *   (d) the sponsor has enough directs to unlock that level (L1 needs one).
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const { isActivePrincipal } = require('../src/utils/activeStatus');
const { isGatedRegistration, SHOPPING_REQUIRED_RUPEES } = require('../src/utils/activationPolicy');

const TERM = process.argv[2];
if (!TERM) { console.error('Usage: node diagnostics/trace-sponsor-level-income.js <name-or-email> [YYYY-MM-DD IST day]'); process.exit(1); }
const dayArg = process.argv[3] || '2026-09-05';

// The IST day YYYY-MM-DD spans 18:30Z of the previous UTC date to 18:30Z of that date.
const DAY_END = new Date(`${dayArg}T18:30:00.000Z`);
const DAY_START = new Date(DAY_END.getTime() - 86400000);
const PREV_START = new Date(DAY_START.getTime() - 86400000);

const fmt = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '-');
const money = (x) => new Decimal(x || 0).toFixed(2);

async function main() {
  const runs = await prisma.roiRun.findMany({ orderBy: { executed_at: 'desc' }, take: 3 });
  console.log('Recent ROI runs:', runs.map((r) => `${r.run_date} ${r.status} @${fmt(r.executed_at)}`).join(' | '));

  const candidates = await prisma.user.findMany({
    where: { OR: [{ full_name: { contains: TERM, mode: 'insensitive' } }, { email: { contains: TERM, mode: 'insensitive' } }] },
    select: { id: true, full_name: true, email: true, created_at: true, role: true, wallet: { select: { principal_balance: true, referral_balance: true } }, _count: { select: { referrals: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\nUsers matching "manu": ${candidates.length}`);
  for (const c of candidates) {
    console.log(`  ${c.full_name} <${c.email}> id=${c.id} created=${fmt(c.created_at)} role=${c.role} principal=${money(c.wallet?.principal_balance)} activeMember=${isActivePrincipal(c.wallet?.principal_balance)} directs=${c._count.referrals}`);
  }

  // Focus on sponsors that have directs registered since the cutoff.
  for (const s of candidates) {
    const newDirects = await prisma.user.findMany({
      where: { sponsor_id: s.id, created_at: { gte: new Date('2026-08-31T18:30:00.000Z') } },
      select: { id: true, full_name: true, created_at: true, role: true, wallet: { select: { principal_balance: true } } },
      orderBy: { created_at: 'asc' },
    });
    if (newDirects.length === 0) continue;

    console.log(`\n=== ${s.full_name} (${s.id}) — ${newDirects.length} direct(s) registered since the 1 Sept cutoff ===`);
    const lastNight = await prisma.transaction.findMany({
      where: { user_id: s.id, wallet_type: 'REFERRAL', created_at: { gte: DAY_START, lt: DAY_END } },
      select: { type: true, amount: true, reference_id: true, created_at: true },
    });
    const prevNight = await prisma.transaction.aggregate({
      where: { user_id: s.id, wallet_type: 'REFERRAL', type: { startsWith: 'L' }, created_at: { gte: PREV_START, lt: DAY_START } },
      _sum: { amount: true }, _count: { _all: true },
    });
    const lvl = lastNight.filter((t) => t.type.startsWith('L'));
    console.log(`Sponsor's REFERRAL-wallet rows last night (IST ${dayArg}): ${lastNight.length} total, level rows=${lvl.length} sum=${money(lvl.reduce((a, t) => a.add(t.amount), new Decimal(0)))}; previous night level rows=${prevNight._count._all} sum=${money(prevNight._sum.amount)}`);

    for (const d of newDirects) {
      const gated = d.role !== 'admin' && isGatedRegistration(d.created_at);
      const [bills, events, deposits, roiTx] = await Promise.all([
        prisma.shoppingBill.findMany({ where: { user_id: d.id }, select: { status: true, claimed_amount: true, verified_amount: true, created_at: true, reviewed_at: true } }),
        prisma.activationEvent.findMany({ where: { user_id: d.id }, orderBy: { created_at: 'asc' }, select: { kind: true, created_at: true, reason: true } }),
        prisma.deposit.findMany({ where: { user_id: d.id }, select: { id: true, amount: true, is_active: true, policy_version: true, max_eligible: true, is_capped: true, last_roi_at: true, created_at: true }, orderBy: { created_at: 'asc' } }),
        prisma.transaction.findMany({ where: { user_id: d.id, type: 'ROI', created_at: { gte: PREV_START, lt: DAY_END } }, select: { id: true, amount: true, created_at: true }, orderBy: { created_at: 'asc' } }),
      ]);
      const approved = bills.filter((b) => b.status === 'APPROVED').reduce((a, b) => a.add(b.verified_amount || 0), new Decimal(0));
      const override = [...events].reverse().find((e) => e.kind.startsWith('OVERRIDE_'));
      const hold = [...events].reverse().find((e) => e.kind.startsWith('HOLD_'));
      const active = !gated || (!(hold && hold.kind === 'HOLD_ON') && ((override && override.kind === 'OVERRIDE_ON') || approved.gte(SHOPPING_REQUIRED_RUPEES)));
      console.log(`\n  • ${d.full_name} (${d.id}) registered ${fmt(d.created_at)} principal=${money(d.wallet?.principal_balance)}`);
      console.log(`    ID gate: gated=${gated} approvedBills=₹${money(approved)} (${bills.length} bill(s): ${bills.map((b) => `${b.status}${b.verified_amount ? ' ₹' + money(b.verified_amount) : ''}`).join(', ') || 'none'}) override=${override ? override.kind : '-'} hold=${hold ? hold.kind : '-'} → ID ACTIVE=${active}`);
      console.log(`    Deposits: ${deposits.map((x) => `₹${money(x.amount)} ${x.policy_version || 'legacy'} active=${x.is_active} capped=${x.is_capped} lastRoi=${fmt(x.last_roi_at)}`).join(' | ') || 'none'}`);
      console.log(`    ROI rows (${dayArg} and the day before, IST): ${roiTx.map((r) => `${fmt(r.created_at)} ₹${money(r.amount)} id=${r.id.slice(0, 8)}`).join(' | ') || 'none'}`);
      for (const r of roiTx) {
        const comm = await prisma.transaction.findMany({ where: { reference_id: r.id, wallet_type: 'REFERRAL' }, select: { user_id: true, type: true, amount: true } });
        const mine = comm.filter((c) => c.user_id === s.id);
        console.log(`      → commissions on ROI ${r.id.slice(0, 8)}: ${comm.length} row(s) total; to ${s.full_name}: ${mine.map((c) => `${c.type} ₹${money(c.amount)}`).join(', ') || 'NONE'}`);
      }
      const events2 = events.map((e) => `${e.kind}@${fmt(e.created_at)}`).join(', ');
      if (events2) console.log(`    Activation events: ${events2}`);
    }
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error('ERROR', e.message); await prisma.$disconnect(); process.exit(1); });
