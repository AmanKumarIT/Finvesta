/**
 * trace-sponsor-by-code.js — READ-ONLY. Given a sponsor's TFG referral code,
 * explain per direct why the sponsor did or did not earn level income and the
 * shopping-activation bonus. Nothing is written.
 *
 *   DATABASE_URL=... node diagnostics/trace-sponsor-by-code.js TFG49813 [YYYY-MM-DD IST day]
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const { isActivePrincipal } = require('../src/utils/activeStatus');
const { isGatedRegistration, SHOPPING_REQUIRED_RUPEES } = require('../src/utils/activationPolicy');

const CODE = process.argv[2];
if (!CODE) { console.error('Usage: node diagnostics/trace-sponsor-by-code.js <TFG code> [YYYY-MM-DD]'); process.exit(1); }
const dayArg = process.argv[3] || new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const DAY_END = new Date(`${dayArg}T18:30:00.000Z`);
const DAY_START = new Date(DAY_END.getTime() - 86400000);
const WINDOW_START = new Date(DAY_END.getTime() - 4 * 86400000);
const fmt = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '-');
const money = (x) => new Decimal(x || 0).toFixed(2);

async function main() {
  const runs = await prisma.roiRun.findMany({ orderBy: { executed_at: 'desc' }, take: 3 });
  console.log('Recent ROI runs:', runs.map((r) => `${r.run_date} ${r.status} @${fmt(r.executed_at)}`).join(' | '));

  const s = await prisma.user.findUnique({
    where: { referral_code: CODE },
    select: { id: true, full_name: true, email: true, created_at: true, role: true, wallet: { select: { principal_balance: true, referral_balance: true } } },
  });
  if (!s) { console.log('No user with referral_code', CODE); return; }
  console.log(`\nSponsor ${CODE}: ${s.full_name} <${s.email}> id=${s.id} created=${fmt(s.created_at)} principal=₹${money(s.wallet?.principal_balance)} activeMember=${isActivePrincipal(s.wallet?.principal_balance)} referral_balance=₹${money(s.wallet?.referral_balance)}`);

  const refTx = await prisma.transaction.groupBy({
    by: ['type'], where: { user_id: s.id, wallet_type: 'REFERRAL', created_at: { gte: WINDOW_START, lt: DAY_END } }, _sum: { amount: true }, _count: { _all: true },
  });
  console.log(`REFERRAL-wallet rows in the 4 IST days ending ${dayArg}: ${refTx.map((t) => `${t.type}×${t._count._all}=₹${money(t._sum.amount)}`).join(', ') || 'none'}`);

  const directs = await prisma.user.findMany({
    where: { sponsor_id: s.id },
    select: { id: true, full_name: true, referral_code: true, created_at: true, role: true, wallet: { select: { principal_balance: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\nDirects of ${CODE}: ${directs.length}`);
  for (const d of directs) {
    const gated = d.role !== 'admin' && isGatedRegistration(d.created_at);
    const [bills, events, deposits, roiTx, actBonus] = await Promise.all([
      prisma.shoppingBill.findMany({ where: { user_id: d.id }, select: { status: true, claimed_amount: true, verified_amount: true, created_at: true, reviewed_at: true, admin_note: true }, orderBy: { created_at: 'asc' } }),
      prisma.activationEvent.findMany({ where: { user_id: d.id }, orderBy: { created_at: 'asc' }, select: { kind: true, created_at: true, reason: true } }),
      prisma.deposit.findMany({ where: { user_id: d.id }, select: { id: true, amount: true, is_active: true, policy_version: true, is_capped: true, last_roi_at: true, created_at: true }, orderBy: { created_at: 'asc' } }),
      prisma.transaction.findMany({ where: { user_id: d.id, type: 'ROI', created_at: { gte: WINDOW_START, lt: DAY_END } }, select: { id: true, amount: true, created_at: true }, orderBy: { created_at: 'asc' } }),
      prisma.transaction.findMany({ where: { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: d.id }, select: { user_id: true, amount: true, created_at: true } }),
    ]);
    const approved = bills.filter((b) => b.status === 'APPROVED').reduce((a, b) => a.add(b.verified_amount || 0), new Decimal(0));
    const override = [...events].reverse().find((e) => e.kind.startsWith('OVERRIDE_'));
    const hold = [...events].reverse().find((e) => e.kind.startsWith('HOLD_'));
    const active = !gated || (!(hold && hold.kind === 'HOLD_ON') && ((override && override.kind === 'OVERRIDE_ON') || approved.gte(SHOPPING_REQUIRED_RUPEES)));
    console.log(`\n  • ${d.referral_code} ${d.full_name} (${d.id.slice(0, 8)}) registered ${fmt(d.created_at)} principal=₹${money(d.wallet?.principal_balance)}`);
    console.log(`    ID gate: gated=${gated} approvedBills=₹${money(approved)} override=${override ? override.kind : '-'} hold=${hold ? hold.kind : '-'} → ID ACTIVE=${active}`);
    console.log(`    Bills: ${bills.map((b) => `${b.status} claimed=₹${money(b.claimed_amount)} verified=${b.verified_amount == null ? '-' : '₹' + money(b.verified_amount)} uploaded=${fmt(b.created_at)} reviewed=${fmt(b.reviewed_at)}${b.admin_note ? ' note=' + JSON.stringify(b.admin_note) : ''}`).join(' | ') || 'none'}`);
    console.log(`    Deposits: ${deposits.map((x) => `₹${money(x.amount)} ${x.policy_version || 'legacy'} active=${x.is_active} capped=${x.is_capped} created=${fmt(x.created_at)} lastRoi=${fmt(x.last_roi_at)}`).join(' | ') || 'none'}`);
    console.log(`    Activation bonus (10%) paid to sponsor: ${actBonus.map((b) => `₹${money(b.amount)} @${fmt(b.created_at)}`).join(', ') || 'NONE'}`);
    console.log(`    ROI rows (last 4 IST days): ${roiTx.map((r) => `${fmt(r.created_at)} ₹${money(r.amount)}`).join(' | ') || 'none'}`);
    for (const r of roiTx) {
      const mine = await prisma.transaction.findMany({ where: { reference_id: r.id, wallet_type: 'REFERRAL', user_id: s.id }, select: { type: true, amount: true } });
      console.log(`      → to ${CODE} on ROI ${fmt(r.created_at)}: ${mine.map((c) => `${c.type} ₹${money(c.amount)}`).join(', ') || 'NONE'}`);
    }
    if (events.length) console.log(`    Activation events: ${events.map((e) => `${e.kind}@${fmt(e.created_at)}`).join(', ')}`);
  }
  await prisma.$disconnect();
}
main().catch(async (e) => { console.error('ERROR', e.message); await prisma.$disconnect(); process.exit(1); });
