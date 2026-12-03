/**
 * Silent wallet rebalance.
 *
 * After the earlier reversal + purge, some users ended up with balances split
 * across the wrong wallets (e.g. the debit hit ROI but the reversal credited
 * REFERRAL). Total wealth per user is preserved, but the ROI/REFERRAL split
 * doesn't match the ledger.
 *
 * This script rebuilds each affected user's ROI and REFERRAL balance from
 * their remaining transaction ledger (all LEVEL_INCOME_ADJUSTMENT_* rows are
 * already deleted) and silently writes the correct values to the Wallet table.
 * No new transaction rows are created, so the user-facing history stays clean.
 *
 * Usage:
 *   node diagnostics/silent-rebalance.js          # dry run
 *   node diagnostics/silent-rebalance.js --apply  # execute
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

(async () => {
  // Pull the list of users that were touched by the bug from the earlier plan.
  const planPath = path.join(__dirname, 'reversal-plan-v2.json');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const userIds = [...new Set(plan.operations.map((o) => o.user_id))];
  console.log(`Affected users: ${userIds.length}`);

  const wallets = await prisma.wallet.findMany({ where: { user_id: { in: userIds } }, include: { user: { select: { full_name: true, email: true } } } });
  const walletMap = new Map(wallets.map((w) => [w.user_id, w]));

  const txns = await prisma.transaction.findMany({
    where: { user_id: { in: userIds } },
    orderBy: { created_at: 'asc' },
  });
  const byUser = new Map();
  for (const uid of userIds) byUser.set(uid, []);
  for (const t of txns) byUser.get(t.user_id)?.push(t);

  const corrections = [];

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

    const actualRoi = new Decimal(w.roi_balance);
    const actualRef = new Decimal(w.referral_balance);
    const deltaRoi = ledger.ROI.sub(actualRoi);
    const deltaRef = ledger.REFERRAL.sub(actualRef);

    if (deltaRoi.eq(0) && deltaRef.eq(0)) continue;

    corrections.push({
      user_id: uid,
      name: w.user.full_name,
      email: w.user.email,
      current_roi: actualRoi.toString(),
      ledger_roi: ledger.ROI.toString(),
      delta_roi: deltaRoi.toString(),
      current_ref: actualRef.toString(),
      ledger_ref: ledger.REFERRAL.toString(),
      delta_ref: deltaRef.toString(),
      net_delta: deltaRoi.add(deltaRef).toString(),
    });
  }

  console.log(`\nUsers needing correction: ${corrections.length}\n`);
  console.log('name'.padEnd(28), 'ROI now'.padStart(10), 'ROI want'.padStart(10), 'ΔROI'.padStart(10), 'REF now'.padStart(10), 'REF want'.padStart(10), 'ΔREF'.padStart(10), 'NET'.padStart(10));
  for (const c of corrections) {
    console.log(
      c.name.slice(0, 27).padEnd(28),
      c.current_roi.padStart(10),
      c.ledger_roi.padStart(10),
      c.delta_roi.padStart(10),
      c.current_ref.padStart(10),
      c.ledger_ref.padStart(10),
      c.delta_ref.padStart(10),
      c.net_delta.padStart(10),
    );
  }

  const nonZeroNet = corrections.filter((c) => !new Decimal(c.net_delta).eq(0));
  console.log(`\nUsers where total wealth would change (net delta ≠ 0): ${nonZeroNet.length}`);
  if (nonZeroNet.length > 0) {
    console.log('⚠️  These users have drift that is NOT just a split-wallet issue. Review before applying.');
    for (const c of nonZeroNet) console.log(`  ${c.name} — net delta ${c.net_delta}`);
  }

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to execute.');
    await prisma.$disconnect();
    return;
  }

  // Only apply where net delta is 0 (safe: total unchanged, just shifting between wallets).
  const safe = corrections.filter((c) => new Decimal(c.net_delta).eq(0));
  const unsafe = corrections.filter((c) => !new Decimal(c.net_delta).eq(0));
  console.log(`\nApplying ${safe.length} safe corrections (net delta = 0).`);
  if (unsafe.length > 0) console.log(`Skipping ${unsafe.length} with non-zero net delta — require manual review.`);

  await prisma.$transaction(
    async (tx) => {
      for (const c of safe) {
        await tx.wallet.update({
          where: { user_id: c.user_id },
          data: {
            roi_balance: new Decimal(c.ledger_roi),
            referral_balance: new Decimal(c.ledger_ref),
          },
        });
      }
    },
    { timeout: 60000 }
  );

  console.log(`✅ Applied ${safe.length} corrections.`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
