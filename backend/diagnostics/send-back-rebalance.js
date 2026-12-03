/**
 * Send-back rebalance for the remaining drift users.
 *
 * For each affected user where the earlier buggy debit hit ROI but the reversal
 * credited REFERRAL, move exactly the amount that is missing from ROI back from
 * REFERRAL -> ROI. Net change to total wallet is zero. Any surplus that was
 * over-credited by the reversal stays in REFERRAL (we never take money away
 * from a user).
 *
 * move = min(max(0, ledger_ROI - wallet_ROI),   // ROI shortfall
 *            max(0, wallet_REF - ledger_REF))   // REFERRAL surplus
 *
 * No new transaction rows are created; only direct wallet updates.
 *
 * Usage:
 *   node diagnostics/send-back-rebalance.js          # dry run
 *   node diagnostics/send-back-rebalance.js --apply  # execute
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const fs = require('fs');
const path = require('path');

const APPLY = process.argv.includes('--apply');

const SIGN = {
  PRINCIPAL: { DEPOSIT: +1, ADMIN_PRINCIPAL_ADD: +1, ADMIN_PRINCIPAL_RETROACTIVE: +1, ADMIN_ADJUSTMENT: -1, WITHDRAWAL_PRINCIPAL: -1, ADMIN_PRINCIPAL_WITHDRAWAL: -1, FUTURE_STAKE: -1 },
  ROI: { ROI: +1, ROI_RESET: -1, ROI_RESTORED: +1, ROI_RESET_REVERSAL: +1, WITHDRAWAL_ROI: -1, ADMIN_CHARGE: -1, ADMIN_ADJUSTMENT: -1 },
  REFERRAL: { DIRECT_BONUS: +1, SHOPPING_ACTIVATION_BONUS: +1, L1_COMMISSION: +1, L2_COMMISSION: +1, L3_COMMISSION: +1, L4_COMMISSION: +1, L5_COMMISSION: +1, L6_COMMISSION: +1, L7_COMMISSION: +1, L8_COMMISSION: +1, L9_COMMISSION: +1, L10_COMMISSION: +1, L11_COMMISSION: +1, WITHDRAWAL_REFERRAL: -1, ADMIN_CHARGE: -1, ADMIN_ADJUSTMENT: -1 },
  FUTURE_STAKE: { FUTURE_STAKE: +1, FUTURE_STAKE_UNLOCK: 0, WITHDRAWAL_FUTURE_STAKE: -1 },
};

const min = (a, b) => (a.lt(b) ? a : b);
const max = (a, b) => (a.gt(b) ? a : b);
const ZERO = new Decimal(0);

(async () => {
  const planPath = path.join(__dirname, 'reversal-plan-v2.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const userIds = [...new Set(plan.operations.map((o) => o.user_id))];

  const wallets = await prisma.wallet.findMany({
    where: { user_id: { in: userIds } },
    include: { user: { select: { full_name: true, email: true } } },
  });
  const walletMap = new Map(wallets.map((w) => [w.user_id, w]));

  const txns = await prisma.transaction.findMany({
    where: { user_id: { in: userIds } },
    orderBy: { created_at: 'asc' },
  });
  const byUser = new Map();
  for (const uid of userIds) byUser.set(uid, []);
  for (const t of txns) byUser.get(t.user_id)?.push(t);

  const moves = [];

  for (const uid of userIds) {
    const w = walletMap.get(uid);
    if (!w) continue;
    const userTxns = byUser.get(uid) || [];

    const ledger = { ROI: new Decimal(0), REFERRAL: new Decimal(0) };
    for (const t of userTxns) {
      if (t.wallet_type !== 'ROI' && t.wallet_type !== 'REFERRAL') continue;
      const sgn = SIGN[t.wallet_type]?.[t.type];
      if (sgn == null) continue;
      ledger[t.wallet_type] = ledger[t.wallet_type].add(new Decimal(t.amount).mul(sgn));
    }

    const roi = new Decimal(w.roi_balance);
    const ref = new Decimal(w.referral_balance);

    const roiShort = max(ZERO, ledger.ROI.sub(roi));     // ROI is lower than it should be
    const refSurplus = max(ZERO, ref.sub(ledger.REFERRAL)); // REFERRAL is higher than it should be

    const move = min(roiShort, refSurplus);
    if (move.lte(0)) continue;

    moves.push({
      user_id: uid,
      name: w.user.full_name,
      email: w.user.email,
      roi_before: roi.toString(),
      ref_before: ref.toString(),
      move: move.toString(),
      roi_after: roi.add(move).toString(),
      ref_after: ref.sub(move).toString(),
      roi_short_before: roiShort.toString(),
      ref_surplus_before: refSurplus.toString(),
    });
  }

  console.log(`\nUsers needing REFERRAL -> ROI send-back: ${moves.length}\n`);
  console.log(
    'name'.padEnd(26),
    'ROI before'.padStart(11),
    'ROI after'.padStart(11),
    'REF before'.padStart(11),
    'REF after'.padStart(11),
    'move'.padStart(10),
  );
  let total = new Decimal(0);
  for (const m of moves) {
    total = total.add(new Decimal(m.move));
    console.log(
      m.name.slice(0, 25).padEnd(26),
      m.roi_before.padStart(11),
      m.roi_after.padStart(11),
      m.ref_before.padStart(11),
      m.ref_after.padStart(11),
      m.move.padStart(10),
    );
  }
  console.log(`\nTotal amount moved REFERRAL -> ROI: ${total.toString()}`);
  console.log('(Total wealth per user is unchanged. No transaction rows created.)');

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to execute.');
    await prisma.$disconnect();
    return;
  }

  await prisma.$transaction(
    async (tx) => {
      for (const m of moves) {
        await tx.wallet.update({
          where: { user_id: m.user_id },
          data: {
            roi_balance: new Decimal(m.roi_after),
            referral_balance: new Decimal(m.ref_after),
          },
        });
      }
    },
    { timeout: 60000 }
  );

  console.log(`\nApplied ${moves.length} send-back corrections.`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
