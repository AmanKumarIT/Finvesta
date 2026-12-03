/**
 * READ-ONLY. Why did the direct referral bonus (3% / 2% / 1%, or legacy 5%)
 * not reach the uplines of the members whose name matches a pattern?
 *
 * For every matching member it prints:
 *   - registration date, referral code, sponsor chain (3 hops) and whether
 *     each upline has a wallet row (no wallet = that hop is skipped)
 *   - activation state (an inactive gated ID DEFERS every hop until activation)
 *   - every Deposit with the scheme it should pay and each hop's ledger row
 *     (DIRECT_BONUS / _L2 / _L3 by reference_id = deposit id), flagging MISSING
 *   - principal that reached the wallet WITHOUT a Deposit row (admin
 *     Recalculate / Correction / plain adjustment) — those never pay a bonus
 *   - payment / USDT requests and their status
 *
 * Usage (from backend/; the user types it — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/direct-bonus-by-name.js anushka'
 *
 * Never prints a connection string. Writes nothing.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');
const {
  directBonusSplitForDeposit,
  depositFundedAt,
  isSplitDeposit,
  DIRECT_BONUS_TYPES,
} = require('../src/utils/activationPolicy');
const { isLegacyRateHop1 } = require('../src/services/DirectBonusService');
const activationService = require('../src/services/ActivationService');

const pattern = process.argv[2] || 'anushka';
const ist = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ') : '-');
const money = (v) => (v === null || v === undefined ? '-' : `₹${new Decimal(v).toFixed(2)}`);

async function who(id) {
  if (!id) return null;
  const u = await prisma.user.findUnique({
    where: { id },
    select: { id: true, full_name: true, referral_code: true, sponsor_id: true, role: true, wallet: { select: { user_id: true } } },
  });
  return u;
}

(async () => {
  const members = await prisma.user.findMany({
    where: { full_name: { contains: pattern, mode: 'insensitive' } },
    select: {
      id: true, full_name: true, referral_code: true, email: true, sponsor_id: true,
      role: true, created_at: true,
      wallet: { select: { principal_balance: true, referral_balance: true, admin_principal_adjustment: true } },
    },
    orderBy: { created_at: 'asc' },
  });

  console.log(`\nMembers matching "${pattern}": ${members.length}\n`);
  const summary = [];

  for (const m of members) {
    console.log('='.repeat(100));
    console.log(`${m.full_name}  [${m.referral_code}]  id=${m.id}  role=${m.role}`);
    console.log(`  registered ${ist(m.created_at)} IST   wallet: ${m.wallet ? `principal ${money(m.wallet.principal_balance)}, referral ${money(m.wallet.referral_balance)}, admin_adj ${money(m.wallet.admin_principal_adjustment)}` : 'NONE'}`);

    // Sponsor chain, three hops, with the same cycle guard the payer uses.
    const chain = [];
    const seen = new Set([m.id]);
    let cur = m.sponsor_id;
    for (let hop = 1; hop <= 3; hop += 1) {
      if (!cur || seen.has(cur)) break;
      seen.add(cur);
      const u = await who(cur);
      if (!u) { chain.push({ hop, id: cur, missing: true }); break; }
      chain.push({ hop, id: u.id, name: u.full_name, code: u.referral_code, wallet: !!u.wallet });
      cur = u.sponsor_id;
    }
    console.log(`  upline: ${chain.length ? chain.map((c) => (c.missing ? `L${c.hop} ${c.id} (USER ROW MISSING)` : `L${c.hop} ${c.name} [${c.code}]${c.wallet ? '' : ' (NO WALLET)'}`)).join('  ->  ') : 'NONE (no sponsor -> no bonus ever)'}`);

    let state;
    try { state = await activationService.getState(prisma, m.id); } catch (e) { state = { status: `ERR ${e.message}` }; }
    const activeNow = await activationService.isMemberActivated(prisma, m.id);
    console.log(`  activation: status=${state.status} active=${state.active} gated=${state.gated} approved_bills=${state.approved_bill_total} pending_bills=${state.pending_bill_count} | isMemberActivated=${activeNow}`);

    const events = await prisma.activationEvent.findMany({
      where: { user_id: m.id }, orderBy: { created_at: 'asc' }, select: { kind: true, created_at: true, reason: true },
    });
    if (events.length) console.log(`  activation events: ${events.map((e) => `${e.kind}@${ist(e.created_at)}`).join(', ')}`);

    const deposits = await prisma.deposit.findMany({
      where: { user_id: m.id },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, amount: true, source: true, created_at: true, funds_received_at: true, policy_version: true, cycle_amount: true, is_active: true },
    });
    const bonusRows = deposits.length ? await prisma.transaction.findMany({
      where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: { in: deposits.map((d) => d.id) } },
      select: { type: true, reference_id: true, amount: true, corrected_amount: true, user_id: true, created_at: true },
    }) : [];

    let missingTotal = new Decimal(0);
    let missingRows = 0;
    console.log(`  deposits: ${deposits.length}`);
    for (const d of deposits) {
      const split = directBonusSplitForDeposit(d);
      const scheme = isSplitDeposit(d) ? 'SPLIT 3/2/1' : 'LEGACY 5%';
      console.log(`   - ${d.id}  ${money(d.amount)}  src=${d.source || '-'}  created ${ist(d.created_at)}  funded ${ist(d.funds_received_at)}  ${scheme}  policy=${d.policy_version || '-'}${d.cycle_amount ? ` cycle=${money(d.cycle_amount)}` : ''}${d.is_active ? '' : ' (inactive)'}`);
      const rows = bonusRows.filter((r) => r.reference_id === d.id);
      const hop1 = rows.find((r) => r.type === split[0].type);
      const legacySettled = split.length > 1 && hop1 && isLegacyRateHop1(hop1.amount, d.amount);
      split.forEach((entry, i) => {
        const r = rows.find((x) => x.type === entry.type);
        const expectedTo = chain[i];
        const expected = new Decimal(d.amount).mul(entry.rate);
        if (r) {
          const to = r.user_id === expectedTo?.id ? `L${entry.hop} ok` : `PAID TO ${r.user_id} (expected ${expectedTo?.id || 'none'})`;
          console.log(`       hop${entry.hop} ${entry.type.padEnd(16)} paid ${money(r.amount)}${r.corrected_amount !== null ? ` corrected->${money(r.corrected_amount)}` : ''} @${ist(r.created_at)}  ${to}`);
        } else if (legacySettled) {
          console.log(`       hop${entry.hop} ${entry.type.padEnd(16)} -- settled by legacy 5% hop-1 row (not owed)`);
        } else if (!expectedTo) {
          console.log(`       hop${entry.hop} ${entry.type.padEnd(16)} -- no upline at this hop (not owed)`);
        } else if (expectedTo.missing || !expectedTo.wallet) {
          console.log(`       hop${entry.hop} ${entry.type.padEnd(16)} -- upline has no wallet (skipped by rule)`);
        } else {
          missingTotal = missingTotal.add(expected);
          missingRows += 1;
          console.log(`       hop${entry.hop} ${entry.type.padEnd(16)} ** MISSING ** owed ${money(expected)} to ${expectedTo.name} [${expectedTo.code}]`);
        }
      });
    }

    // Principal that did not come through a Deposit row never pays a bonus.
    const adminRows = await prisma.transaction.findMany({
      where: { user_id: m.id, type: { startsWith: 'ADMIN_' } },
      orderBy: { created_at: 'asc' },
      select: { type: true, amount: true, wallet_type: true, reference_id: true, created_at: true, description: true },
    });
    if (adminRows.length) {
      console.log(`  admin rows on this member: ${adminRows.length}`);
      for (const r of adminRows) {
        console.log(`   - ${ist(r.created_at)} ${r.type} ${r.wallet_type} ${money(r.amount)} ref=${r.reference_id || '-'} | ${(r.description || '').slice(0, 110)}`);
      }
    }

    const otherTypes = await prisma.transaction.groupBy({
      by: ['type'], where: { user_id: m.id }, _count: { _all: true }, _sum: { amount: true },
    });
    console.log(`  own txn types: ${otherTypes.map((t) => `${t.type}x${t._count._all}=${money(t._sum.amount)}`).join(', ') || 'none'}`);

    const payments = await prisma.investmentPayment.findMany({
      where: { user_id: m.id }, orderBy: { created_at: 'asc' },
      select: { id: true, amount_entered: true, amount_credited: true, status: true, approved_at: true, created_at: true },
    });
    for (const p of payments) {
      console.log(`  payment ${p.id} entered ${money(p.amount_entered)} credited ${money(p.amount_credited)} ${p.status} created ${ist(p.created_at)} approved ${ist(p.approved_at)}`);
    }
    const usdt = await prisma.usdtDeposit.findMany({
      where: { user_id: m.id }, select: { id: true, amount_credited: true, status: true, created_at: true },
    });
    for (const u of usdt) console.log(`  usdt ${u.id} credited ${money(u.amount_credited)} ${u.status} ${ist(u.created_at)}`);

    const depositSum = deposits.reduce((a, d) => a.add(d.amount), new Decimal(0));
    console.log(`  >> deposit total ${money(depositSum)} vs wallet principal ${money(m.wallet?.principal_balance)} | missing hops ${missingRows} = ${money(missingTotal)}`);
    summary.push({ name: m.full_name, code: m.referral_code, status: state.status, active: activeNow, deposits: deposits.length, missingRows, missing: missingTotal.toFixed(2) });
  }

  console.log('\n' + '='.repeat(100) + '\nSUMMARY');
  console.table(summary);
})()
  .catch((e) => { console.error('FAILED:', e.message); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
