require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const EMAIL = process.argv[2];
const APPLY = process.argv.includes('--apply');

if (!EMAIL) {
  console.error('Usage: node diagnostics/fix-user-wallet-to-ledger.js <email> [--apply]');
  process.exit(1);
}

const SIGN = {
  PRINCIPAL: {
    DEPOSIT: +1,
    ADMIN_PRINCIPAL_ADD: +1,
    ADMIN_PRINCIPAL_RETROACTIVE: +1,
    ADMIN_ADJUSTMENT: -1,
    WITHDRAWAL_PRINCIPAL: -1,
    ADMIN_PRINCIPAL_WITHDRAWAL: -1, // admin wallet-editor cut (15 Oct 2026)
    FUTURE_STAKE: -1,
  },
  ROI: {
    ROI: +1,
    ROI_RESET: -1,
    ROI_RESTORED: +1,
    ROI_RESET_REVERSAL: +1,
    WITHDRAWAL_ROI: -1,
    ADMIN_CHARGE: -1,
    ADMIN_ADJUSTMENT: -1,
    LEVEL_INCOME_ADJUSTMENT_DEBIT: -1,
    LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1,
    LEVEL_INCOME_ADJUSTMENT_CREDIT: +1,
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
    LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1,
    LEVEL_INCOME_ADJUSTMENT_CREDIT: +1,
  },
  FUTURE_STAKE: {
    FUTURE_STAKE: +1,
    FUTURE_STAKE_UNLOCK: 0,
    WITHDRAWAL_FUTURE_STAKE: -1,
  },
};

function diff(current, expected) {
  return new Decimal(current).sub(expected);
}

(async () => {
  const user = await prisma.user.findUnique({
    where: { email: EMAIL },
    include: { wallet: true },
  });

  if (!user) {
    console.error(`User not found: ${EMAIL}`);
    process.exit(1);
  }

  const txns = await prisma.transaction.findMany({
    where: { user_id: user.id },
    orderBy: { created_at: 'asc' },
  });

  const ledger = {
    PRINCIPAL: new Decimal(0),
    ROI: new Decimal(0),
    REFERRAL: new Decimal(0),
    FUTURE_STAKE: new Decimal(0),
  };
  const unknown = [];

  for (const txn of txns) {
    const sign = SIGN[txn.wallet_type]?.[txn.type];
    if (sign == null) {
      unknown.push(txn);
      continue;
    }

    ledger[txn.wallet_type] = ledger[txn.wallet_type].add(new Decimal(txn.amount).mul(sign));
  }

  const current = {
    PRINCIPAL: new Decimal(user.wallet.principal_balance),
    ROI: new Decimal(user.wallet.roi_balance),
    REFERRAL: new Decimal(user.wallet.referral_balance),
    // Retired programme: the column is still in the database but no longer
    // in the Prisma schema, so it cannot be read here. Historical FUTURE_STAKE
    // ledger rows still replay into this bucket for reporting; the balance is
    // simply never written back.
    FUTURE_STAKE: new Decimal(0),
  };

  console.log(`\n=== ${user.full_name} <${user.email}> ===`);
  console.log(`PRINCIPAL    current=${current.PRINCIPAL}  ledger=${ledger.PRINCIPAL}  diff=${diff(current.PRINCIPAL, ledger.PRINCIPAL)}`);
  console.log(`ROI          current=${current.ROI}  ledger=${ledger.ROI}  diff=${diff(current.ROI, ledger.ROI)}`);
  console.log(`REFERRAL     current=${current.REFERRAL}  ledger=${ledger.REFERRAL}  diff=${diff(current.REFERRAL, ledger.REFERRAL)}`);
  console.log(`FUTURE_STAKE current=${current.FUTURE_STAKE}  ledger=${ledger.FUTURE_STAKE}  diff=${diff(current.FUTURE_STAKE, ledger.FUTURE_STAKE)}`);

  if (unknown.length > 0) {
    console.error(`\nFound ${unknown.length} unknown transaction type pairs. Aborting.`);
    for (const txn of unknown) {
      console.error(`  ${txn.wallet_type} / ${txn.type} / ${txn.amount}`);
    }
    process.exit(2);
  }

  const alreadyAligned =
    current.PRINCIPAL.eq(ledger.PRINCIPAL) &&
    current.ROI.eq(ledger.ROI) &&
    current.REFERRAL.eq(ledger.REFERRAL) &&
    current.FUTURE_STAKE.eq(ledger.FUTURE_STAKE);

  if (alreadyAligned) {
    console.log('\nWallet already matches ledger. Nothing to do.');
    await prisma.$disconnect();
    return;
  }

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to sync wallet balances to the ledger.');
    await prisma.$disconnect();
    return;
  }

  await prisma.wallet.update({
    where: { user_id: user.id },
    data: {
      principal_balance: ledger.PRINCIPAL,
      roi_balance: ledger.ROI,
      referral_balance: ledger.REFERRAL,
    },
  });

  console.log('\nWallet synced to ledger successfully.');
  await prisma.$disconnect();
})().catch(async (error) => {
  console.error(error);
  await prisma.$disconnect();
  process.exit(1);
});