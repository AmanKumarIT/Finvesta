require('dotenv').config();
const p = require('../src/config/database');
(async () => {
  // Check each affected user: does the sum of DEBIT + REVERSAL pairs net to zero?
  const debits = await p.transaction.findMany({ where: { type: 'LEVEL_INCOME_ADJUSTMENT_DEBIT' } });
  const reversals = await p.transaction.findMany({ where: { type: 'LEVEL_INCOME_ADJUSTMENT_REVERSAL' } });
  console.log(`Debits: ${debits.length}, Reversals: ${reversals.length}`);
  const revByRef = new Map(reversals.map((r) => [r.reference_id, r]));
  let unpaired = 0;
  let mismatch = 0;
  for (const d of debits) {
    const r = revByRef.get(d.id);
    if (!r) {
      unpaired++;
      console.log(`  UNPAIRED debit id=${d.id} amt=${d.amount}`);
      continue;
    }
    if (String(d.amount) !== String(r.amount)) {
      mismatch++;
      console.log(`  AMOUNT MISMATCH ${d.id} ${d.amount} vs ${r.amount}`);
    }
    if (new Date(r.created_at).getTime() !== new Date(d.created_at).getTime()) {
      console.log(`  TS MISMATCH ${d.id} d=${d.created_at} r=${r.created_at}`);
    }
  }
  console.log(`Unpaired: ${unpaired}  Mismatched amounts: ${mismatch}`);

  // Show wallets of a few affected users
  const checkUsers = ['shahzadalam81631@gmail.com', 'monu2026@gmail.com', 'sudhit@gmail.com', 'sugandhasinghdng@gmail.com'];
  const users = await p.user.findMany({ where: { email: { in: checkUsers } }, include: { wallet: true } });
  for (const u of users) {
    console.log(`${u.full_name.padEnd(30)} REF=${u.wallet.referral_balance}  ROI=${u.wallet.roi_balance}`);
  }
  await p.$disconnect();
})();
