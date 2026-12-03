/**
 * READ-ONLY. For each member code given, prints:
 *   - wallet principal vs the sum of their deposits (a gap means deposits that
 *     no money stands behind, or principal with no deposit);
 *   - every deposit (ms-precision timestamp, source, 3X fields);
 *   - the principal ledger rows (ADMIN_PRINCIPAL_ADD with the admin's typed
 *     reason, DEPOSIT, ADMIN_ADJUSTMENT, withdrawals, ...);
 *   - the direct-bonus rows paid on each deposit, and to whom.
 *
 * Built to answer "were these N identical admin deposits one save or N?".
 *
 * Usage (from backend/, typed by the user — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/trace-member-deposits.js TFG22332 TFG21299'
 *
 * Selects columns explicitly, so it also runs against a database that has not
 * yet received the 20261006120000_admin_principal_adjustment migration.
 * Never prints a connection string. Writes nothing.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');

const ist = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().replace('T', ' ').replace('Z', '') + ' IST' : '—');

(async () => {
  const codes = process.argv.slice(2);
  if (codes.length === 0) {
    console.error('Usage: node diagnostics/trace-member-deposits.js <TFGcode> [<TFGcode> ...]');
    process.exit(1);
  }

  for (const code of codes) {
    const user = await prisma.user.findUnique({
      where: { referral_code: code },
      select: { id: true, full_name: true, created_at: true, sponsor: { select: { referral_code: true } } },
    });
    if (!user) { console.log(`== ${code}: not found\n`); continue; }

    const wallet = await prisma.wallet.findUnique({
      where: { user_id: user.id },
      select: { principal_balance: true, roi_balance: true, referral_balance: true },
    });
    const deposits = await prisma.deposit.findMany({
      where: { user_id: user.id },
      orderBy: { created_at: 'asc' },
      select: {
        id: true, amount: true, source: true, created_at: true, funds_received_at: true,
        is_active: true, policy_version: true, max_eligible: true, total_received: true,
      },
    });
    const ledger = await prisma.transaction.findMany({
      where: { user_id: user.id, wallet_type: 'PRINCIPAL' },
      orderBy: { created_at: 'asc' },
      select: { type: true, amount: true, reference_id: true, description: true, created_at: true },
    });
    const bonus = deposits.length ? await prisma.transaction.findMany({
      where: {
        reference_id: { in: deposits.map((d) => d.id) },
        type: { in: ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3'] },
      },
      select: { type: true, amount: true, corrected_amount: true, reference_id: true, user: { select: { referral_code: true } } },
    }) : [];

    const sumDeposits = deposits.reduce((a, d) => a.add(d.amount), new Decimal(0));
    console.log(`== ${code} (${user.full_name}) joined ${ist(user.created_at).slice(0, 10)}, sponsor ${user.sponsor?.referral_code || '—'}`);
    console.log(`   wallet principal ₹${new Decimal(wallet?.principal_balance || 0).toFixed(2)} | sum of deposits ₹${sumDeposits.toFixed(2)}` +
      ` | roi ₹${new Decimal(wallet?.roi_balance || 0).toFixed(2)} | referral ₹${new Decimal(wallet?.referral_balance || 0).toFixed(2)}`);
    console.log('   deposits:');
    for (const d of deposits) {
      const paid = bonus.filter((b) => b.reference_id === d.id)
        .map((b) => `${b.type} ₹${new Decimal(b.corrected_amount ?? b.amount).toFixed(2)}→${b.user?.referral_code}`).join(', ');
      console.log(`     ${ist(d.created_at)}  ₹${new Decimal(d.amount).toFixed(2)}  ${d.source || 'PAYMENT'}  ${d.policy_version || 'LEGACY'}` +
        `${d.is_active ? '' : ' INACTIVE'}  3X paid ₹${new Decimal(d.total_received || 0).toFixed(2)}/${d.max_eligible ? new Decimal(d.max_eligible).toFixed(0) : '∞'}` +
        `  id ${d.id.slice(0, 8)}  bonus: ${paid || 'none'}`);
    }
    console.log('   principal ledger:');
    for (const t of ledger) {
      console.log(`     ${ist(t.created_at)}  ${t.type}  ₹${new Decimal(t.amount).toFixed(2)}  ref ${t.reference_id ? t.reference_id.slice(0, 8) : '—'}  "${t.description || ''}"`);
    }
    console.log('');
  }
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  await prisma.$disconnect();
  process.exit(1);
});
