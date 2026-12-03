/**
 * DRY RUN: For each LEVEL_INCOME_ADJUSTMENT_DEBIT, determine which wallet was
 * actually debited by reconstructing expected balances from the full ledger.
 *
 * For each wallet (REFERRAL, ROI) of each affected user we compute:
 *   ledger_balance = Σ(credits to that wallet) - Σ(debits from that wallet)
 * then compare against current wallet value.
 *
 * If ledger_balance == current balance → wallet is consistent (no extra debit).
 * If ledger_balance - debit_total == current balance → wallet IS where the
 *   debits came from (the debit rows exist as REFERRAL-logged but really hit
 *   this wallet).
 *
 * Emits a plan JSON describing the proposed reversal operations. Does not
 * modify anything.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const fs = require('fs');

// Sign map: +1 = credit, -1 = debit for that wallet_type
const SIGN = {
  PRINCIPAL: {
    DEPOSIT: +1,
    ADMIN_PRINCIPAL_ADD: +1,
    ADMIN_PRINCIPAL_RETROACTIVE: +1,
    ADMIN_ADJUSTMENT: -1,           // (amount is abs magnitude; script logs only)
    WITHDRAWAL_PRINCIPAL: -1,
    ADMIN_PRINCIPAL_WITHDRAWAL: -1, // admin wallet-editor cut (15 Oct 2026)
    FUTURE_STAKE: -1,               // principal was moved to future-stake
  },
  ROI: {
    ROI: +1,
    ROI_RESET: -1,
    ROI_RESTORED: +1,
    ROI_RESET_REVERSAL: +1,
    WITHDRAWAL_ROI: -1,
    ADMIN_CHARGE: -1,
    ADMIN_ADJUSTMENT: -1,
    LEVEL_INCOME_ADJUSTMENT_DEBIT: -1,   // if it hit ROI
    LEVEL_INCOME_ADJUSTMENT_CREDIT: +1,
    LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1,
  },
  REFERRAL: {
    DIRECT_BONUS: +1,
    SHOPPING_ACTIVATION_BONUS: +1,
    L1_COMMISSION: +1,
    L2_COMMISSION: +1,
    L3_COMMISSION: +1,
    L4_COMMISSION: +1,
    L5_COMMISSION: +1,
    L6_COMMISSION: +1,
    L7_COMMISSION: +1,
    L8_COMMISSION: +1,
    L9_COMMISSION: +1,
    L10_COMMISSION: +1,
    L11_COMMISSION: +1,
    WITHDRAWAL_REFERRAL: -1,
    ADMIN_CHARGE: -1,
    ADMIN_ADJUSTMENT: -1,
    LEVEL_INCOME_ADJUSTMENT_DEBIT: -1,
    LEVEL_INCOME_ADJUSTMENT_CREDIT: +1,
    LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1,
  },
  FUTURE_STAKE: {
    FUTURE_STAKE: +1,
    FUTURE_STAKE_UNLOCK: 0,
    WITHDRAWAL_FUTURE_STAKE: -1,
  },
};

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

async function main() {
  // 1. Load every DEBIT row
  const debits = await prisma.transaction.findMany({
    where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT' },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });
  const affectedUserIds = [...new Set(debits.map((d) => d.user_id))];

  // 2. Pull complete ledger + current wallets for affected users
  const wallets = await prisma.wallet.findMany({ where: { user_id: { in: affectedUserIds } } });
  const walletMap = new Map(wallets.map((w) => [w.user_id, w]));
  const txns = await prisma.transaction.findMany({
    where: { user_id: { in: affectedUserIds } },
  });

  // 3. Compute ledger-derived balances per user per wallet
  const ledger = new Map(); // user_id -> { PRINCIPAL, ROI, REFERRAL, FUTURE_STAKE }
  for (const uid of affectedUserIds) {
    ledger.set(uid, { PRINCIPAL: new Decimal(0), ROI: new Decimal(0), REFERRAL: new Decimal(0), FUTURE_STAKE: new Decimal(0) });
  }
  for (const t of txns) {
    const bucket = ledger.get(t.user_id);
    if (!bucket) continue;
    const walletType = t.wallet_type;
    const signMap = SIGN[walletType];
    if (!signMap) continue;
    const sgn = signMap[t.type];
    if (sgn == null) {
      // Unknown tx type for that wallet — skip (no reliable sign)
      continue;
    }
    bucket[walletType] = bucket[walletType].add(new Decimal(t.amount).mul(sgn));
  }

  // 4. Per user, determine the wallet that the LEVEL_INCOME_ADJUSTMENT_DEBITs
  //    actually hit. Because our SIGN map currently treats DEBIT as -1 on BOTH
  //    ROI and REFERRAL, we need to subtract it from whichever wallet it did
  //    NOT hit to find consistency. Approach:
  //      hypA: all debits hit REFERRAL -> ROI_hypA = ROI_ledger + totalDebit;  REFERRAL_hypA = REFERRAL_ledger
  //      hypB: all debits hit ROI      -> REFERRAL_hypB = REFERRAL_ledger + totalDebit; ROI_hypB = ROI_ledger
  //    Compare each hypothesis to the current wallet to decide.
  const plan = [];
  for (const uid of affectedUserIds) {
    const userDebits = debits.filter((d) => d.user_id === uid);
    const totalDebit = userDebits.reduce((s, d) => s.add(new Decimal(d.amount)), new Decimal(0));
    const w = walletMap.get(uid);
    if (!w) continue;
    const refActual = new Decimal(w.referral_balance);
    const roiActual = new Decimal(w.roi_balance);
    const refLedger = ledger.get(uid).REFERRAL;
    const roiLedger = ledger.get(uid).ROI;

    // Under current SIGN map both ROI and REFERRAL were reduced by their DEBIT
    // rows. But in reality only ONE wallet got reduced per debit row. So:
    // If debit hit REFERRAL: refLedger already reflects the reduction, roiLedger over-counted.
    //   => true ROI ledger balance = roiLedger + sum(debits that hit ROI, really 0) .. confusing.
    //
    // Simpler: re-derive ledger WITHOUT the DEBIT rows at all, then compare
    // ledger+nothing (unreduced) to current wallet.
    //   REFERRAL_unreduced - REFERRAL_current =  debit_portion_in_referral
    //   ROI_unreduced      - ROI_current      =  debit_portion_in_roi
    // sum should equal totalDebit.
    const refUnreduced = refLedger.add(totalDebit); // add back all debits (since SIGN subtracted them)
    const roiUnreduced = roiLedger.add(totalDebit);
    const diffRef = refUnreduced.sub(refActual);
    const diffRoi = roiUnreduced.sub(roiActual);

    plan.push({
      user_id: uid,
      name: userDebits[0].user.full_name,
      email: userDebits[0].user.email,
      current_referral_balance: refActual.toString(),
      current_roi_balance: roiActual.toString(),
      ledger_referral_unreduced: refUnreduced.toString(),
      ledger_roi_unreduced: roiUnreduced.toString(),
      diff_referral: diffRef.toString(),
      diff_roi: diffRoi.toString(),
      total_debit: totalDebit.toString(),
      debit_rows: userDebits.map((d) => ({ id: d.id, amount: d.amount.toString(), created_at: d.created_at })),
    });
  }

  // Print
  console.log('user | current_REF | current_ROI | debit_total | diff_REF | diff_ROI  (diff should match where debit actually landed)');
  for (const p of plan) {
    console.log(
      `  ${p.name.padEnd(28)} REF=${p.current_referral_balance.padStart(10)} ROI=${p.current_roi_balance.padStart(10)} debit=${p.total_debit.padStart(10)} ΔREF=${p.diff_referral.padStart(10)} ΔROI=${p.diff_roi.padStart(10)}`
    );
  }

  const outPath = path.join(__dirname, 'reversal-plan.json');
  fs.writeFileSync(outPath, JSON.stringify(plan, null, 2));
  console.log(`\nPlan written to ${outPath}`);

  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
