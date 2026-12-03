require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const EMAIL = process.argv[2] || 'pummy5699@gmail.com';

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

// Sign map: what each (wallet_type, type) does to the wallet
const SIGN = {
  PRINCIPAL: { DEPOSIT: +1, ADMIN_PRINCIPAL_ADD: +1, ADMIN_PRINCIPAL_RETROACTIVE: +1, ADMIN_ADJUSTMENT: -1, WITHDRAWAL_PRINCIPAL: -1, ADMIN_PRINCIPAL_WITHDRAWAL: -1, FUTURE_STAKE: -1 },
  ROI: { ROI: +1, ROI_RESET: -1, ROI_RESTORED: +1, ROI_RESET_REVERSAL: +1, WITHDRAWAL_ROI: -1, ADMIN_CHARGE: -1, ADMIN_ADJUSTMENT: -1, LEVEL_INCOME_ADJUSTMENT_DEBIT: -1, LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1, LEVEL_INCOME_ADJUSTMENT_CREDIT: +1 },
  REFERRAL: { DIRECT_BONUS: +1, SHOPPING_ACTIVATION_BONUS: +1, L1_COMMISSION: +1, L2_COMMISSION: +1, L3_COMMISSION: +1, L4_COMMISSION: +1, L5_COMMISSION: +1, L6_COMMISSION: +1, L7_COMMISSION: +1, L8_COMMISSION: +1, L9_COMMISSION: +1, L10_COMMISSION: +1, L11_COMMISSION: +1, WITHDRAWAL_REFERRAL: -1, ADMIN_CHARGE: -1, ADMIN_ADJUSTMENT: -1, LEVEL_INCOME_ADJUSTMENT_DEBIT: -1, LEVEL_INCOME_ADJUSTMENT_REVERSAL: +1, LEVEL_INCOME_ADJUSTMENT_CREDIT: +1 },
  FUTURE_STAKE: { FUTURE_STAKE: +1, FUTURE_STAKE_UNLOCK: 0, WITHDRAWAL_FUTURE_STAKE: -1 },
};

(async () => {
  const user = await prisma.user.findUnique({
    where: { email: EMAIL },
    include: { wallet: true, sponsor: { select: { full_name: true, referral_code: true } } },
  });
  if (!user) { console.log('User not found'); process.exit(1); }

  console.log(`\n=== ${user.full_name} <${user.email}>  ${user.referral_code} ===`);
  console.log(`Sponsor: ${user.sponsor?.full_name} (${user.sponsor?.referral_code})`);
  console.log(`Created: ${fmt(user.created_at)}`);
  console.log(`\nCurrent wallet:`);
  console.log(`  PRINCIPAL    : ${user.wallet.principal_balance}`);
  console.log(`  ROI          : ${user.wallet.roi_balance}`);
  console.log(`  REFERRAL     : ${user.wallet.referral_balance}`);

  const deposits = await prisma.deposit.findMany({ where: { user_id: user.id }, orderBy: { created_at: 'asc' } });
  console.log(`\nDeposits (${deposits.length}):`);
  for (const d of deposits) {
    console.log(`  [${fmt(d.created_at)}] ${String(d.amount).padStart(10)}  active=${d.is_active}  source=${d.source}  lock_start=${d.lock_start ? fmt(d.lock_start) : '-'}  lock_end=${d.lock_end ? fmt(d.lock_end) : '-'}`);
  }

  const withdrawals = await prisma.withdrawal.findMany({ where: { user_id: user.id }, orderBy: { created_at: 'asc' } });
  console.log(`\nWithdrawals (${withdrawals.length}):`);
  for (const w of withdrawals) {
    console.log(`  [${fmt(w.created_at)}] ${w.status.padEnd(10)} ${w.wallet_type.padEnd(10)} req=${w.requested_amount}  charge=${w.admin_charge}  net=${w.net_amount}`);
  }

  const txns = await prisma.transaction.findMany({
    where: { user_id: user.id },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\nAll transactions (${txns.length}):`);
  for (const t of txns) {
    console.log(`  [${fmt(t.created_at)}] ${t.wallet_type.padEnd(12)} ${t.type.padEnd(30)} ${String(t.amount).padStart(12)}  ${t.description || ''}`);
  }

  // Reconstruct ledger balance
  const ledger = { PRINCIPAL: new Decimal(0), ROI: new Decimal(0), REFERRAL: new Decimal(0), FUTURE_STAKE: new Decimal(0) };
  const unknown = [];
  for (const t of txns) {
    const sgn = SIGN[t.wallet_type]?.[t.type];
    if (sgn == null) { unknown.push(t); continue; }
    ledger[t.wallet_type] = ledger[t.wallet_type].add(new Decimal(t.amount).mul(sgn));
  }

  console.log(`\nLedger-derived balance:`);
  console.log(`  PRINCIPAL    : ${ledger.PRINCIPAL}  (wallet: ${user.wallet.principal_balance})  diff=${new Decimal(user.wallet.principal_balance).sub(ledger.PRINCIPAL)}`);
  console.log(`  ROI          : ${ledger.ROI}  (wallet: ${user.wallet.roi_balance})  diff=${new Decimal(user.wallet.roi_balance).sub(ledger.ROI)}`);
  console.log(`  REFERRAL     : ${ledger.REFERRAL}  (wallet: ${user.wallet.referral_balance})  diff=${new Decimal(user.wallet.referral_balance).sub(ledger.REFERRAL)}`);
  console.log(`  FUTURE_STAKE : ${ledger.FUTURE_STAKE}  (ledger only - retired programme, column no longer read)`);

  if (unknown.length) {
    console.log(`\nUnknown (wallet,type) pairs ${unknown.length}:`);
    for (const t of unknown) console.log(`  ${t.wallet_type} / ${t.type} ${t.amount}`);
  }

  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
