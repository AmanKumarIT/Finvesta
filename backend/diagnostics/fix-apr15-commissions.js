/**
 * Fix the over-credit caused by the Apr-16 manual commission delivery
 * for Pummy kumari's and Sana parveen's Apr-15 ROI events.
 *
 * Their upline chain ends at L6 (Platform Admin), so any L7/L9/L10/L11 row
 * is invalid and the L5 row was paid to Pm instead of king.
 *
 * Actions (one transaction):
 *   - Delete 9 wrong commission rows and decrement the recipients' REFERRAL wallet
 *   - Create 2 missing L5_COMMISSION rows for "king" and credit his REFERRAL wallet
 *
 * Usage:
 *   node diagnostics/fix-apr15-commissions.js          # dry run
 *   node diagnostics/fix-apr15-commissions.js --apply  # execute
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const APPLY = process.argv.includes('--apply');

const PUMMY_ROI_TX = '4e38c022-f65c-49d7-9dfa-8f4326f8ce65'; // ₹100
const SANA_ROI_TX  = '23fc23f2-b850-4f7e-8258-baf7a85c2498'; // ₹500

const PM_EMAIL    = 'pooam668@gmail.com';
const CRYPTO_KING = 'zoombox28@gmail.com';
const ADMIN       = 'admin@mlmplatform.com';
const KING        = 'chandansingh9718881101@gmail.com';

(async () => {
  const [pm, ck, admin, king] = await Promise.all([
    prisma.user.findUnique({ where: { email: PM_EMAIL }, select: { id: true, full_name: true } }),
    prisma.user.findUnique({ where: { email: CRYPTO_KING }, select: { id: true, full_name: true } }),
    prisma.user.findUnique({ where: { email: ADMIN }, select: { id: true, full_name: true } }),
    prisma.user.findUnique({ where: { email: KING }, select: { id: true, full_name: true } }),
  ]);
  if (!pm || !ck || !admin || !king) {
    console.error('User lookup failed', { pm: !!pm, ck: !!ck, admin: !!admin, king: !!king });
    process.exit(1);
  }

  // Wrong rows: identify by reference_id + recipient + type
  const wrongRowSpecs = [
    { user_id: pm.id,    type: 'L5_COMMISSION'  },
    { user_id: ck.id,    type: 'L7_COMMISSION'  },
    { user_id: ck.id,    type: 'L9_COMMISSION'  },
    { user_id: ck.id,    type: 'L10_COMMISSION' },
    { user_id: admin.id, type: 'L11_COMMISSION' },
  ];

  const refIds = [PUMMY_ROI_TX, SANA_ROI_TX];
  const wrongRows = await prisma.transaction.findMany({
    where: {
      reference_id: { in: refIds },
      OR: wrongRowSpecs.map((s) => ({ user_id: s.user_id, type: s.type })),
    },
  });

  console.log(`Wrong commission rows to delete: ${wrongRows.length}`);
  const debitTotals = new Map(); // user_id -> Decimal
  for (const r of wrongRows) {
    const owner =
      r.user_id === pm.id ? 'Pm'
      : r.user_id === ck.id ? 'Crypto king'
      : r.user_id === admin.id ? 'Admin'
      : r.user_id;
    console.log(`  [${r.created_at.toISOString().slice(0,19)}] ${r.type.padEnd(15)} -${r.amount}  ${owner}  ref=${r.reference_id}`);
    debitTotals.set(r.user_id, (debitTotals.get(r.user_id) || new Decimal(0)).add(new Decimal(r.amount)));
  }

  // Missing king L5 rows: derive amount = 2% of ROI
  const missing = [
    { ref_id: PUMMY_ROI_TX, amount: new Decimal('2'),  description: 'L5 commission (2%) on downline ROI' },
    { ref_id: SANA_ROI_TX,  amount: new Decimal('10'), description: 'L5 commission (2%) on downline ROI' },
  ];

  // Avoid double-create if already there
  const existingKingL5 = await prisma.transaction.findMany({
    where: { user_id: king.id, type: 'L5_COMMISSION', reference_id: { in: refIds } },
  });
  const haveRefs = new Set(existingKingL5.map((t) => t.reference_id));
  const toCreate = missing.filter((m) => !haveRefs.has(m.ref_id));
  console.log(`\nMissing king L5 rows to create: ${toCreate.length}`);
  for (const m of toCreate) console.log(`  +${m.amount}  ref=${m.ref_id}`);

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to execute.');
    await prisma.$disconnect();
    return;
  }

  await prisma.$transaction(async (tx) => {
    // 1. Delete wrong rows
    if (wrongRows.length) {
      await tx.transaction.deleteMany({ where: { id: { in: wrongRows.map((r) => r.id) } } });
    }
    // 2. Decrement wallets
    for (const [uid, amount] of debitTotals.entries()) {
      await tx.wallet.update({
        where: { user_id: uid },
        data: { referral_balance: { decrement: amount } },
      });
    }
    // 3. Create missing king L5 rows + credit wallet
    let kingCredit = new Decimal(0);
    for (const m of toCreate) {
      // Use the original ROI tx timestamp so the row appears in the correct spot
      const refTx = await tx.transaction.findUnique({ where: { id: m.ref_id }, select: { created_at: true } });
      await tx.transaction.create({
        data: {
          user_id: king.id,
          wallet_type: 'REFERRAL',
          type: 'L5_COMMISSION',
          reference_id: m.ref_id,
          amount: m.amount,
          description: m.description,
          created_at: refTx?.created_at || new Date(),
        },
      });
      kingCredit = kingCredit.add(m.amount);
    }
    if (kingCredit.gt(0)) {
      await tx.wallet.update({
        where: { user_id: king.id },
        data: { referral_balance: { increment: kingCredit } },
      });
    }
    console.log(`\nDeleted ${wrongRows.length} wrong rows, created ${toCreate.length} missing rows, credited king ${kingCredit.toString()}.`);
  }, { timeout: 60000 });

  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
