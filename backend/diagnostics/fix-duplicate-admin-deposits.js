/**
 * Repair ONE admin wallet save that the old wallet editor recorded N times
 * (the double-save race fixed on 6 Oct 2026): the wallet principal was raised
 * once, but N identical ADMIN Deposits were created and the referral bonus
 * was paid N times.
 *
 * DRY RUN BY DEFAULT — prints exactly what it would do and writes nothing.
 * Pass --apply to write, in ONE transaction:
 *
 *   1. keep the EARLIEST deposit of the burst; the wallet principal is NOT
 *      touched (it was only ever credited once);
 *   2. move each duplicate's 3X progress onto the keeper — total_received is
 *      added, CapCredit rows are merged per (source, IST day) — so the 3X
 *      payout already made is still counted and no headroom is handed back;
 *   3. take back every referral-bonus hop paid on a duplicate from the upline
 *      who received it (their row is corrected to 0 and annotated; their
 *      referral wallet can go negative if they already withdrew it);
 *   4. annotate each duplicate's ADMIN_PRINCIPAL_ADD ledger row and correct
 *      it to 0, so the member's statement shows one top-up, not N;
 *   5. reopen any renewal slot a duplicate cleared; delete the duplicates.
 *
 * A burst = same member, source ADMIN, same amount, created within 2 seconds
 * of the previous one. Only bursts whose deposits add up to MORE than the
 * member's wallet principal are touched — a burst the wallet actually holds
 * was deliberate.
 *
 * Usage (from backend/, typed by the user):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/fix-duplicate-admin-deposits.js TFG22332'
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/fix-duplicate-admin-deposits.js TFG22332 --apply'
 *
 * Uses updateMany for wallets so it also runs against a database that has not
 * yet received the 20261006120000_admin_principal_adjustment migration.
 * Never prints a connection string.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');

const BURST_MS = 2000;
const BONUS_TYPES = ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3'];
const ist = (d) => new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().replace('T', ' ').replace('Z', '') + ' IST';

async function plan(db, code) {
  const user = await db.user.findUnique({ where: { referral_code: code }, select: { id: true, full_name: true } });
  if (!user) throw new Error(`${code}: member not found`);
  const wallet = await db.wallet.findUnique({ where: { user_id: user.id }, select: { principal_balance: true } });
  const deposits = await db.deposit.findMany({
    where: { user_id: user.id },
    orderBy: { created_at: 'asc' },
    select: { id: true, amount: true, source: true, created_at: true, total_received: true },
  });
  const sum = deposits.reduce((a, d) => a.add(d.amount), new Decimal(0));
  // Principal that ever came in = what is in the wallet now + what was
  // withdrawn as principal. Deposits beyond THAT are deposits no money stands
  // behind; comparing against the wallet alone would misread a legacy member
  // who withdrew principal as a duplicate. An admin principal cut is a
  // principal withdrawal too (owner, 15 Oct 2026), booked as
  // ADMIN_PRINCIPAL_WITHDRAWAL, so it is added back the same way.
  const withdrawn = await db.transaction.aggregate({
    where: { user_id: user.id, type: { in: ['WITHDRAWAL_PRINCIPAL', 'ADMIN_PRINCIPAL_WITHDRAWAL'] } },
    _sum: { amount: true },
  });
  const principal = new Decimal(wallet?.principal_balance || 0).add(withdrawn._sum.amount || 0);

  const bursts = [];
  let cur = null;
  for (const d of deposits.filter((x) => x.source === 'ADMIN')) {
    const amt = new Decimal(d.amount);
    const prev = cur && cur[cur.length - 1];
    if (prev && amt.eq(prev.amount) && d.created_at - prev.created_at <= BURST_MS) cur.push(d);
    else { cur = [d]; bursts.push(cur); }
  }
  const dupBursts = bursts.filter((b) => b.length > 1);
  return { user, principal, sum, dupBursts };
}

(async () => {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const codes = args.filter((a) => !a.startsWith('--'));
  if (codes.length === 0) {
    console.error('Usage: node diagnostics/fix-duplicate-admin-deposits.js <TFGcode> [...] [--apply]');
    process.exit(1);
  }
  console.log(apply ? '*** APPLY MODE — writing ***\n' : 'DRY RUN — nothing will be written (add --apply to write)\n');

  for (const code of codes) {
    const { user, principal, sum, dupBursts } = await plan(prisma, code);
    console.log(`== ${code} (${user.full_name}): principal in (wallet + principal withdrawn) ₹${principal.toFixed(2)}, deposits ₹${sum.toFixed(2)}`);
    if (dupBursts.length === 0) { console.log('   no duplicate ADMIN burst — nothing to do\n'); continue; }
    if (sum.lte(principal)) {
      console.log('   deposits do not exceed the wallet — bursts look deliberate, NOT touching\n');
      continue;
    }

    for (const burst of dupBursts) {
      const [keeper, ...dups] = burst;
      const dupIds = dups.map((d) => d.id);
      const progress = dups.reduce((a, d) => a.add(d.total_received || 0), new Decimal(0));
      const bonus = await prisma.transaction.findMany({
        where: { reference_id: { in: dupIds }, type: { in: BONUS_TYPES } },
        select: { id: true, user_id: true, type: true, amount: true, corrected_amount: true, description: true, user: { select: { referral_code: true } } },
      });
      const live = bonus.filter((b) => new Decimal(b.corrected_amount ?? b.amount).gt(0));
      const byRecipient = {};
      for (const b of live) {
        const k = b.user?.referral_code || b.user_id;
        byRecipient[k] = (byRecipient[k] || new Decimal(0)).add(b.corrected_amount ?? b.amount);
      }
      const recipientIds = [...new Set(live.map((b) => b.user_id))];
      const recipientWallets = await prisma.wallet.findMany({
        where: { user_id: { in: recipientIds } }, select: { user_id: true, referral_balance: true },
      });
      const pendingW = await prisma.withdrawal.findMany({
        where: { user_id: { in: recipientIds }, status: 'PENDING' },
        select: { user_id: true, wallet_type: true, requested_amount: true },
      });

      console.log(`   burst of ${burst.length} x ₹${new Decimal(keeper.amount).toFixed(2)} at ${ist(keeper.created_at)}`);
      console.log(`   keep   ${keeper.id.slice(0, 8)} (3X paid ₹${new Decimal(keeper.total_received || 0).toFixed(2)})`);
      console.log(`   remove ${dupIds.map((i) => i.slice(0, 8)).join(', ')} — move ₹${progress.toFixed(2)} of 3X progress onto the keeper`);
      for (const [rc, amt] of Object.entries(byRecipient)) {
        const rid = live.find((b) => (b.user?.referral_code || b.user_id) === rc).user_id;
        const w = recipientWallets.find((x) => x.user_id === rid);
        const bal = new Decimal(w?.referral_balance || 0);
        const pend = pendingW.filter((p) => p.user_id === rid);
        console.log(`   take back ₹${amt.toFixed(2)} bonus from ${rc}: referral wallet ₹${bal.toFixed(2)} → ₹${bal.sub(amt).toFixed(2)}` +
          (bal.lt(amt) ? '  ⚠ goes NEGATIVE (already withdrawn)' : '') +
          (pend.length ? `  ⚠ ${pend.length} pending withdrawal(s): ${pend.map((p) => `${p.wallet_type} ₹${p.requested_amount}`).join(', ')}` : ''));
      }
      console.log(`   wallet principal untouched; deposits become ₹${sum.sub(dups.reduce((a, d) => a.add(d.amount), new Decimal(0))).toFixed(2)}`);

      if (!apply) continue;

      await prisma.$transaction(async (tx) => {
        // Re-check inside the transaction that the duplicates still exist.
        const still = await tx.deposit.count({ where: { id: { in: dupIds } } });
        if (still !== dupIds.length) throw new Error('duplicates changed since the plan was made — rerun');

        // 2. 3X progress → keeper.
        await tx.deposit.update({ where: { id: keeper.id }, data: { total_received: { increment: progress } } });
        const credits = await tx.capCredit.findMany({
          where: { deposit_id: { in: dupIds } },
          select: { id: true, source_type: true, credit_date: true, amount: true },
        });
        for (const c of credits) {
          const target = await tx.capCredit.findFirst({
            where: { deposit_id: keeper.id, source_type: c.source_type, credit_date: c.credit_date },
            select: { id: true },
          });
          if (target) {
            await tx.capCredit.update({ where: { id: target.id }, data: { amount: { increment: c.amount } } });
            await tx.capCredit.delete({ where: { id: c.id } });
          } else {
            await tx.capCredit.update({ where: { id: c.id }, data: { deposit_id: keeper.id } });
          }
        }

        // 3. Bonus back.
        for (const b of live) {
          const paid = new Decimal(b.corrected_amount ?? b.amount);
          await tx.wallet.updateMany({ where: { user_id: b.user_id }, data: { referral_balance: { decrement: paid } } });
          await tx.transaction.update({
            where: { id: b.id },
            data: {
              corrected_amount: new Decimal(0),
              description: `${b.description || b.type} — REVERSED: paid on a duplicate of one admin top-up (double save, ${ist(keeper.created_at)})`,
            },
          });
        }

        // 4. Ledger rows of the duplicates.
        const adds = await tx.transaction.findMany({
          where: { reference_id: { in: dupIds }, type: 'ADMIN_PRINCIPAL_ADD' },
          select: { id: true, description: true },
        });
        for (const a of adds) {
          await tx.transaction.update({
            where: { id: a.id },
            data: {
              corrected_amount: new Decimal(0),
              description: `${a.description || 'Admin added principal'} — DUPLICATE of ${keeper.id.slice(0, 8)} (one save recorded twice); removed`,
            },
          });
        }

        // 5. Renewal slots, then the duplicates themselves.
        await tx.deposit.updateMany({
          where: { renewed_by_deposit_id: { in: dupIds } },
          data: { renewed_by_deposit_id: null, renewed_at: null },
        });
        await tx.deposit.deleteMany({ where: { id: { in: dupIds } } });
      }, { timeout: 60000 });
      console.log('   ✔ applied');
    }
    console.log('');
  }
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error('FAILED (nothing written for the failing member):', err.message);
  await prisma.$disconnect();
  process.exit(1);
});
