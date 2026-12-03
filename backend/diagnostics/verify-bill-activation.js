/*
 * Verify bill-approval activation, the sponsor-income gate, and the Future
 * Stake retirement — against a REAL Postgres.
 *
 * Design: docs/specs/2026-09-02-manual-bill-activation.md
 *
 * Run (from backend/):
 *   node diagnostics/_start-test-pg.js          (leave running; UTF8 verifydb)
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb npx prisma db push --skip-generate
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb node diagnostics/verify-bill-activation.js
 *
 * Covers:
 *   SCOPE       — only post-cutoff registrations are gated; pre-cutoff members
 *                 and admins are never gated (owner decision E3).
 *   BILLS       — upload activates nothing; the ADMIN's verified amount is what
 *                 counts, never the member's claim; bills sum to the threshold;
 *                 double approval refused; reject/revoke need a reason; a
 *                 revoked bill stops counting and suspends the ID.
 *   BONUS       — the sponsor's 10% is paid once, on verified_amount, only to
 *                 an active sponsor, and never again on re-activation (E7).
 *   INCOME GATE — the headline rule (E4/E5): while a member's ID is inactive
 *                 their sponsor earns NO level income and NO direct bonus.
 *                 Withheld LEVEL income is forfeited, not paid later. The
 *                 withheld 5% DIRECT bonus is DEFERRED (owner rule,
 *                 2026-09-03): the activation transaction pays it on every
 *                 deposit the member made while inactive, exactly once per
 *                 deposit, only to an active sponsor.
 *   WITHDRAWAL  — an inactive gated member cannot withdraw; an active one can.
 *   RETIREMENT  — FUTURE_STAKE is no longer a withdrawable wallet type, and a
 *                 legacy PENDING row is refused BY NAME at approval instead of
 *                 silently debiting the referral wallet.
 */

const { Decimal } = require('@prisma/client/runtime/library');

const dbUrl = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a localhost test database.');
  process.exit(1);
}

const prisma = require('../src/config/database');
const activationService = require('../src/services/ActivationService');
const billService = require('../src/services/ShoppingBillService');
const commissionService = require('../src/services/CommissionService');
const paymentService = require('../src/services/PaymentService');
const withdrawalService = require('../src/services/WithdrawalService');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    console.error(`  FAIL  ${name}\n        ${e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, msg) {
  if (String(actual) !== String(expected)) {
    throw new Error(`${msg}: expected ${expected}, got ${actual}`);
  }
}
async function expectReject(promise, matcher) {
  try {
    await promise;
  } catch (e) {
    if (typeof matcher === 'string' && e.code === matcher) return e;
    if (matcher instanceof RegExp && matcher.test(e.message)) return e;
    throw new Error(`rejected, but not as expected (${matcher}): ${e.code || ''} ${e.message}`);
  }
  throw new Error(`expected a rejection (${matcher}), but it succeeded`);
}

const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 86400000); // a day before the cutoff
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 1000); // just after it

let seq = 0;
async function mkUser({ createdAt = POST, principal = 0, sponsorId = null, role = 'user' } = {}) {
  seq += 1;
  const u = await prisma.user.create({
    data: {
      full_name: `Bill User ${seq}`,
      email: `bill${seq}@activation.test`,
      phone: `+91910000${String(seq).padStart(4, '0')}`,
      password_hash: 'x',
      referral_code: `BIL${String(seq).padStart(5, '0')}`,
      created_at: createdAt,
      sponsor_id: sponsorId,
      role,
    },
  });
  await prisma.wallet.create({
    data: { user_id: u.id, principal_balance: new Decimal(principal) },
  });
  return u;
}

/** An active, still-locked deposit — required before level income can flow. */
async function mkActiveDeposit(userId, amount = 10000) {
  const now = new Date();
  return prisma.deposit.create({
    data: {
      user_id: userId,
      amount: new Decimal(amount),
      is_active: true,
      lock_start: now,
      lock_end: new Date(now.getTime() + 200 * 86400000),
    },
  });
}

async function submitAndApprove(userId, { claimed, verified, actorId = 'admin-test' }) {
  const bill = await billService.submitBill(userId, {
    billUrl: `https://cdn.test/bill-${userId}-${claimed}.jpg`,
    claimedAmount: claimed,
  });
  return billService.approveBill(bill.id, { verifiedAmount: verified, actorId });
}

async function referralBalance(userId) {
  const w = await prisma.wallet.findUnique({ where: { user_id: userId } });
  return new Decimal(w.referral_balance);
}

async function wipe() {
  await prisma.$transaction([
    prisma.shoppingBill.deleteMany({}),
    prisma.activationEvent.deleteMany({}),
    prisma.transaction.deleteMany({}),
    prisma.withdrawal.deleteMany({}),
    prisma.capCredit.deleteMany({}),
    prisma.deposit.deleteMany({}),
    prisma.investmentPayment.deleteMany({}),
    prisma.wallet.deleteMany({}),
  ]);
  await prisma.user.deleteMany({});
}

async function main() {
  console.log('── verify-bill-activation ──\n');
  delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT; // default ON
  delete process.env.MIN_TOPUP_ENFORCEMENT; // default ON
  await wipe();

  // ════════════ A. WHO IS GATED ════════════
  console.log('A. Gating scope (owner decision E3 — new members only)');

  const preMember = await mkUser({ createdAt: PRE });
  await t('a member registered BEFORE the cutoff is never gated', async () => {
    const s = await activationService.getState(prisma, preMember.id);
    eq(s.gated, false, 'gated');
    eq(s.active, true, 'active');
    eq(s.status, 'NOT_APPLICABLE', 'status');
  });

  await t('...and isMemberActivated agrees, so their sponsor keeps earning', async () => {
    eq(await activationService.isMemberActivated(prisma, preMember.id), true, 'activated');
  });

  const adminUser = await mkUser({ createdAt: POST, role: 'admin' });
  await t('an admin is never gated', async () => {
    const s = await activationService.getState(prisma, adminUser.id);
    eq(s.gated, false, 'gated');
    eq(await activationService.isMemberActivated(prisma, adminUser.id), true, 'activated');
  });

  const newMember = await mkUser({ createdAt: POST });
  await t('a member registered AFTER the cutoff starts inactive, awaiting a bill', async () => {
    const s = await activationService.getState(prisma, newMember.id);
    eq(s.gated, true, 'gated');
    eq(s.active, false, 'active');
    eq(s.status, 'PENDING_SHOPPING_BILL', 'status');
    eq(s.approved_bill_total, '0.00', 'approved total');
    eq(s.remaining_amount, '2000.00', 'remaining');
  });

  await t('an unknown user id never withholds income (fails open, by design)', async () => {
    eq(await activationService.isMemberActivated(prisma, 'no-such-user-id'), true, 'activated');
  });

  // ════════════ B. THE BILL LIFECYCLE ════════════
  console.log('\nB. Bill lifecycle');

  await t('uploading a bill activates nothing — it is a claim, not an achievement', async () => {
    const bill = await billService.submitBill(newMember.id, {
      billUrl: 'https://cdn.test/b1.jpg',
      claimedAmount: 5000,
    });
    eq(bill.status, 'PENDING', 'status');
    eq(bill.verified_amount, null, 'verified_amount');
    const s = await activationService.getState(prisma, newMember.id);
    eq(s.active, false, 'still inactive');
    eq(s.status, 'PENDING_BILL_REVIEW', 'status reflects the pending bill');
  });

  await t('the member\'s claimed amount is NOT trusted — the admin\'s figure counts', async () => {
    const pending = await prisma.shoppingBill.findFirst({
      where: { user_id: newMember.id, status: 'PENDING' },
    });
    // Claimed ₹5,000; the admin can only see ₹1,500 on the document.
    const res = await billService.approveBill(pending.id, {
      verifiedAmount: 1500,
      actorId: adminUser.id,
    });
    eq(res.activated, false, 'not activated on 1500');
    eq(res.state.approved_bill_total, '1500.00', 'total is the VERIFIED figure, not the claim');
    eq(res.state.active, false, 'still under the threshold');
  });

  await t('a second approved bill sums to the threshold and activates the ID', async () => {
    const res = await submitAndApprove(newMember.id, {
      claimed: 500,
      verified: 500,
      actorId: adminUser.id,
    });
    eq(res.activated, true, 'activated');
    eq(res.state.approved_bill_total, '2000.00', 'total');
    eq(res.state.status, 'ACTIVE', 'status');
    eq(await activationService.isMemberActivated(prisma, newMember.id), true, 'activated');
  });

  await t('an ACTIVATED event was appended exactly once', async () => {
    const n = await prisma.activationEvent.count({
      where: { user_id: newMember.id, kind: 'ACTIVATED' },
    });
    eq(n, 1, 'ACTIVATED events');
  });

  await t('approving the same bill twice is refused', async () => {
    const approved = await prisma.shoppingBill.findFirst({
      where: { user_id: newMember.id, status: 'APPROVED' },
    });
    await expectReject(
      billService.approveBill(approved.id, { verifiedAmount: 999, actorId: adminUser.id }),
      /already been approved/i
    );
  });

  await t('rejecting without a reason is refused — the member is owed one', async () => {
    const b = await billService.submitBill(newMember.id, {
      billUrl: 'https://cdn.test/b3.jpg',
      claimedAmount: 100,
    });
    await expectReject(billService.rejectBill(b.id, { actorId: adminUser.id }), /reason is required/i);
    const done = await billService.rejectBill(b.id, {
      adminNote: 'Bill does not show your member ID.',
      actorId: adminUser.id,
    });
    eq(done.status, 'REJECTED', 'status');
  });

  await t('a rejected bill contributes nothing to the total', async () => {
    const s = await activationService.getState(prisma, newMember.id);
    eq(s.approved_bill_total, '2000.00', 'total unchanged by the rejection');
  });

  await t('a bill dated in the future is refused', async () => {
    await expectReject(
      billService.submitBill(newMember.id, {
        billUrl: 'https://cdn.test/b4.jpg',
        claimedAmount: 100,
        billDate: new Date(Date.now() + 10 * 86400000).toISOString(),
      }),
      /cannot be in the future/i
    );
  });

  await t('a zero or negative amount is refused', async () => {
    await expectReject(
      billService.submitBill(newMember.id, { billUrl: 'x', claimedAmount: 0 }),
      /greater than zero/i
    );
    await expectReject(
      billService.submitBill(newMember.id, { billUrl: 'x', claimedAmount: -500 }),
      /greater than zero/i
    );
  });

  await t('a member cannot flood the review queue with pending bills', async () => {
    const flood = await mkUser({ createdAt: POST });
    for (let i = 0; i < billService.MAX_PENDING_BILLS; i += 1) {
      await billService.submitBill(flood.id, { billUrl: `https://cdn.test/f${i}.jpg`, claimedAmount: 100 });
    }
    await expectReject(
      billService.submitBill(flood.id, { billUrl: 'https://cdn.test/f6.jpg', claimedAmount: 100 }),
      /waiting for approval/i
    );
  });

  // ════════════ C. THE SPONSOR'S 10% ACTIVATION COMMISSION ════════════
  console.log('\nC. Sponsor activation commission (E7)');

  const sponsor = await mkUser({ createdAt: PRE, principal: 50000 });
  const direct = await mkUser({ createdAt: POST, sponsorId: sponsor.id });

  await t('10% is paid on the VERIFIED amount, once, at first activation', async () => {
    const before = await referralBalance(sponsor.id);
    // Member claims ₹9,999; the admin reads ₹2,500 on the bill.
    const res = await submitAndApprove(direct.id, {
      claimed: 9999,
      verified: 2500,
      actorId: adminUser.id,
    });
    eq(res.activated, true, 'activated');
    const after = await referralBalance(sponsor.id);
    eq(after.sub(before).toFixed(2), '250.00', '10% of the VERIFIED 2500, not the claimed 9999');
    const rows = await prisma.transaction.count({
      where: { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: direct.id },
    });
    eq(rows, 1, 'exactly one bonus row');
  });

  await t('revoking and re-approving does NOT pay the bonus a second time', async () => {
    const approved = await prisma.shoppingBill.findFirst({
      where: { user_id: direct.id, status: 'APPROVED' },
    });
    const rev = await billService.revokeBill(approved.id, {
      adminNote: 'Duplicate of another bill.',
      actorId: adminUser.id,
    });
    eq(rev.suspended, true, 'suspended');
    eq(rev.state.active, false, 'inactive after revoke');

    const before = await referralBalance(sponsor.id);
    await submitAndApprove(direct.id, { claimed: 3000, verified: 3000, actorId: adminUser.id });
    const after = await referralBalance(sponsor.id);
    eq(after.sub(before).toFixed(2), '0.00', 'no second bonus');
    eq(
      await prisma.transaction.count({
        where: { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: direct.id },
      }),
      1,
      'still exactly one bonus row'
    );
  });

  await t('an INACTIVE sponsor (principal < ₹1,000) earns no activation bonus', async () => {
    const poorSponsor = await mkUser({ createdAt: PRE, principal: 999 });
    const theirDirect = await mkUser({ createdAt: POST, sponsorId: poorSponsor.id });
    const before = await referralBalance(poorSponsor.id);
    await submitAndApprove(theirDirect.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq((await referralBalance(poorSponsor.id)).sub(before).toFixed(2), '0.00', 'nothing paid');
  });

  // ════════════ D. THE SPONSOR-INCOME GATE (the headline rule) ════════════
  console.log('\nD. Sponsor income gate (E4/E5 — reverses D3/D5)');

  const upline = await mkUser({ createdAt: PRE, principal: 50000 });
  const inactiveDownline = await mkUser({ createdAt: POST, sponsorId: upline.id });
  await mkActiveDeposit(inactiveDownline.id);

  await t('LEVEL INCOME: an inactive member earns their upline nothing', async () => {
    const before = await referralBalance(upline.id);
    await prisma.$transaction(async (tx) => {
      await commissionService.distributeCommission(tx, inactiveDownline.id, new Decimal(1000), 'ref-1');
    });
    eq((await referralBalance(upline.id)).sub(before).toFixed(2), '0.00', 'no commission');
    eq(
      await prisma.transaction.count({ where: { user_id: upline.id, type: 'L1_COMMISSION' } }),
      0,
      'no L1 row written'
    );
  });

  await t('LEVEL INCOME: the same member, once activated, pays the upline normally', async () => {
    await submitAndApprove(inactiveDownline.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq(await activationService.isMemberActivated(prisma, inactiveDownline.id), true, 'activated');

    const before = await referralBalance(upline.id);
    await prisma.$transaction(async (tx) => {
      await commissionService.distributeCommission(tx, inactiveDownline.id, new Decimal(1000), 'ref-2');
    });
    // L1 is 25%. The 10% activation bonus landed separately and is excluded by
    // comparing balances either side of THIS call only.
    eq((await referralBalance(upline.id)).sub(before).toFixed(2), '250.00', 'L1 = 25% of 1000');
  });

  await t('withheld LEVEL income is FORFEITED — activation pays no level income retrospectively', async () => {
    // Exactly one L1 row exists: the one from AFTER activation. The ROI credited
    // while the member was inactive is never revisited.
    eq(
      await prisma.transaction.count({ where: { user_id: upline.id, type: 'L1_COMMISSION' } }),
      1,
      'only the post-activation commission exists'
    );
  });

  await t('LEVEL INCOME: a PRE-cutoff downline pays their upline as always', async () => {
    const oldUpline = await mkUser({ createdAt: PRE, principal: 50000 });
    const oldDownline = await mkUser({ createdAt: PRE, sponsorId: oldUpline.id });
    await mkActiveDeposit(oldDownline.id);
    const before = await referralBalance(oldUpline.id);
    await prisma.$transaction(async (tx) => {
      await commissionService.distributeCommission(tx, oldDownline.id, new Decimal(400), 'ref-3');
    });
    eq((await referralBalance(oldUpline.id)).sub(before).toFixed(2), '100.00', 'L1 = 25% of 400');
  });

  await t('DIRECT BONUS: a deposit approved while the member is inactive pays nothing AT APPROVAL', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    const before = await referralBalance(sp.id);
    const pay = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(pay.id, 10000, null);
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '0.00', 'no direct bonus');
    eq(
      await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }),
      0,
      'no DIRECT_BONUS row'
    );
  });

  // The deferred 5% (owner rule, 2026-09-03)
  await t('DEFERRED 5%: activating the ID pays the sponsor 5% of every earlier deposit, instantly', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    const p1 = await paymentService.submitPayment(dn.id, 10000, 'proof1.png');
    await paymentService.approvePayment(p1.id, 10000, null);
    const p2 = await paymentService.submitPayment(dn.id, 25000, 'proof2.png');
    await paymentService.approvePayment(p2.id, 20000, null); // admin credits LESS than typed
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 0, 'nothing yet');

    const before = await referralBalance(sp.id);
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq(await activationService.isMemberActivated(prisma, dn.id), true, 'activated');

    // 10% of the ₹2,000 bill + 5% of ₹10,000 + 5% of ₹20,000 (the CREDITED figure, not the typed ₹25,000)
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '1700.00', '200 + 500 + 1000');

    const rows = await prisma.transaction.findMany({
      where: { user_id: sp.id, type: 'DIRECT_BONUS' },
      orderBy: { amount: 'asc' },
    });
    eq(rows.length, 2, 'one DIRECT_BONUS row per deposit');
    eq(new Decimal(rows[0].amount).toFixed(2), '500.00', 'first deposit 5%');
    eq(new Decimal(rows[1].amount).toFixed(2), '1000.00', 'second deposit 5%');
    const deposits = await prisma.deposit.findMany({ where: { user_id: dn.id }, select: { id: true } });
    const depIds = new Set(deposits.map((d) => d.id));
    assert(rows.every((r) => depIds.has(r.reference_id)), 'each row references its deposit');
    assert(rows.every((r) => r.wallet_type === 'REFERRAL'), 'paid into the REFERRAL wallet');
    assert(rows.every((r) => /paid on activation/i.test(r.description || '')), 'row says it was paid on activation');
    eq(
      await prisma.transaction.count({ where: { user_id: sp.id, type: 'SHOPPING_ACTIVATION_BONUS' } }),
      1,
      'the 10% still lands alongside it'
    );
  });

  await t('DEFERRED 5%: a deposit is never paid twice — revoke/re-approve mints nothing', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    const p1 = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(p1.id, 10000, null);
    const { bill } = await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 1, 'paid once');

    // A deposit made AFTER activation pays at approval, as always.
    const p2 = await paymentService.submitPayment(dn.id, 10000, 'proof2.png');
    await paymentService.approvePayment(p2.id, 10000, null);
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 2, 'second deposit paid at approval');

    const before = await referralBalance(sp.id);
    await billService.revokeBill(bill.id, { adminNote: 'test revoke', actorId: adminUser.id });
    eq(await activationService.isMemberActivated(prisma, dn.id), false, 'suspended');
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq(await activationService.isMemberActivated(prisma, dn.id), true, 're-activated');
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '0.00', 'no money moved on re-activation');
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 2, 'still exactly two rows');
  });

  await t('DEFERRED 5%: a deposit made while SUSPENDED is settled at the next activation', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    const { bill } = await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    await billService.revokeBill(bill.id, { adminNote: 'test revoke', actorId: adminUser.id });
    const p1 = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(p1.id, 10000, null);
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 0, 'withheld while suspended');

    const before = await referralBalance(sp.id);
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '500.00', '5% of 10000, and no second 10%');
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'SHOPPING_ACTIVATION_BONUS' } }), 1, '10% paid once ever');
  });

  await t('DEFERRED 5%: an INACTIVE sponsor gets nothing at activation (same rule as at approval)', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 0 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    const p1 = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(p1.id, 10000, null);
    const before = await referralBalance(sp.id);
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '0.00', 'inactive sponsor earns nothing');
    eq(await prisma.transaction.count({ where: { user_id: sp.id, type: 'DIRECT_BONUS' } }), 0, 'no row');
  });

  await t('DEFERRED 5%: a member with no sponsor activates cleanly', async () => {
    const dn = await mkUser({ createdAt: POST });
    const p1 = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(p1.id, 10000, null);
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    eq(await activationService.isMemberActivated(prisma, dn.id), true, 'activated');
    eq(await prisma.transaction.count({ where: { type: 'DIRECT_BONUS', reference_id: { in: (await prisma.deposit.findMany({ where: { user_id: dn.id }, select: { id: true } })).map((d) => d.id) } } }), 0, 'nobody paid');
  });

  await t('DIRECT BONUS: the same deposit, member active, pays the sponsor 5%', async () => {
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const dn = await mkUser({ createdAt: POST, sponsorId: sp.id });
    await submitAndApprove(dn.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    const before = await referralBalance(sp.id);
    const pay = await paymentService.submitPayment(dn.id, 10000, 'proof.png');
    await paymentService.approvePayment(pay.id, 10000, null);
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '500.00', '5% of 10000');
  });

  // ════════════ D2. THE GUARDS ADDED AFTER ADVERSARIAL REVIEW ════════════
  console.log('\nD2. Review hardening');

  await t('an EXEMPT member cannot submit a bill at all', async () => {
    const legacy = await mkUser({ createdAt: PRE });
    await expectReject(
      billService.submitBill(legacy.id, { billUrl: 'https://cdn.test/x.jpg', claimedAmount: 5000 }),
      'BILL_NOT_REQUIRED'
    );
  });

  await t('an exempt member NEVER mints their sponsor a 10% activation bonus', async () => {
    // Belt and braces: even if a bill somehow exists for an exempt member (an
    // older row, a direct DB insert), approving it must pay nobody.
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const legacy = await mkUser({ createdAt: PRE, sponsorId: sp.id });
    const smuggled = await prisma.shoppingBill.create({
      data: {
        user_id: legacy.id,
        bill_url: 'https://cdn.test/smuggled.jpg',
        claimed_amount: new Decimal(500000),
        status: 'PENDING',
      },
    });
    const before = await referralBalance(sp.id);
    await billService.approveBill(smuggled.id, { verifiedAmount: 500000, actorId: adminUser.id });
    eq((await referralBalance(sp.id)).sub(before).toFixed(2), '0.00', 'no bonus for an exempt member');
    eq(
      await prisma.activationEvent.count({ where: { user_id: legacy.id, kind: 'ACTIVATED' } }),
      0,
      'no ACTIVATED event either'
    );
  });

  await t('a bill cannot be approved while the member is under a hold', async () => {
    const m = await mkUser({ createdAt: POST });
    const bill = await billService.submitBill(m.id, { billUrl: 'https://cdn.test/h.jpg', claimedAmount: 2000 });
    await activationService.setHold(m.id, { enable: true, reason: 'suspected forgery', actorId: adminUser.id });
    await expectReject(
      billService.approveBill(bill.id, { verifiedAmount: 2000, actorId: adminUser.id }),
      'ACTIVATION_HOLD'
    );
    // The once-per-member bonus must still be available after the hold lifts.
    await activationService.setHold(m.id, { enable: false, reason: 'cleared', actorId: adminUser.id });
    const res = await billService.approveBill(bill.id, { verifiedAmount: 2000, actorId: adminUser.id });
    eq(res.activated, true, 'activates once the hold is lifted');
  });

  await t('rejecting a bill that was just approved is refused, not silently applied', async () => {
    const m = await mkUser({ createdAt: POST });
    const bill = await billService.submitBill(m.id, { billUrl: 'https://cdn.test/r.jpg', claimedAmount: 2000 });
    await billService.approveBill(bill.id, { verifiedAmount: 2000, actorId: adminUser.id });
    await expectReject(
      billService.rejectBill(bill.id, { adminNote: 'changed my mind', actorId: adminUser.id }),
      /already been approved/i
    );
    eq((await activationService.getState(prisma, m.id)).active, true, 'member stays active');
  });

  await t('the pending-bill cap holds under concurrent uploads', async () => {
    const m = await mkUser({ createdAt: POST });
    const attempts = Array.from({ length: 9 }, (_, i) =>
      billService
        .submitBill(m.id, { billUrl: `https://cdn.test/c${i}.jpg`, claimedAmount: 100 })
        .then(() => 'ok')
        .catch(() => 'refused')
    );
    const outcomes = await Promise.all(attempts);
    const created = outcomes.filter((o) => o === 'ok').length;
    const pending = await prisma.shoppingBill.count({ where: { user_id: m.id, status: 'PENDING' } });
    eq(created, billService.MAX_PENDING_BILLS, 'exactly the cap was created');
    eq(pending, billService.MAX_PENDING_BILLS, 'and the database agrees');
  });

  await t('a member never sees the reviewing admin id or the internal ticket', async () => {
    const m = await mkUser({ createdAt: POST });
    const bill = await billService.submitBill(m.id, { billUrl: 'https://cdn.test/p.jpg', claimedAmount: 2000 });
    await billService.approveBill(bill.id, {
      verifiedAmount: 2000,
      actorId: adminUser.id,
      correlationId: 'TFG-SUP-8842',
    });
    const [row] = await billService.getMemberBills(m.id);
    assert(!('reviewed_by' in row), 'reviewed_by must not be returned');
    assert(!('correlation_id' in row), 'correlation_id must not be returned');
    assert('admin_note' in row && 'status' in row, 'the useful fields are still there');
  });

  await t('an over-large verified amount is refused before it becomes a commission', async () => {
    const m = await mkUser({ createdAt: POST });
    const bill = await billService.submitBill(m.id, { billUrl: 'https://cdn.test/big.jpg', claimedAmount: 2000 });
    await expectReject(
      billService.approveBill(bill.id, { verifiedAmount: 600000, actorId: adminUser.id }),
      /looks wrong/i
    );
  });

  await t('listBills rejects a prototype-chain status instead of returning a wrong page', async () => {
    const res = await billService.listBills({ status: 'constructor' });
    // 'constructor' must be ignored, not written into the query — so this
    // returns the unfiltered list, never an empty page under full badges.
    eq(res.total > 0, true, 'unfiltered rather than silently empty');
  });

  await t('listBills survives a fractional limit instead of 500-ing', async () => {
    const res = await billService.listBills({ limit: '50.5', offset: '1.5' });
    eq(Number.isInteger(res.limit), true, 'limit is an integer');
    eq(Number.isInteger(res.offset), true, 'offset is an integer');
  });

  await t("the downline tree reports each member's ID activation to their sponsor", async () => {
    // The sponsor's tree used to badge purely on principal. Since the gate, a
    // member with healthy principal can still pay their upline NOTHING, and the
    // tree has to say so or it shows a confident "Active" next to someone the
    // sponsor earns zero from.
    const sp = await mkUser({ createdAt: PRE, principal: 50000 });
    const legacy = await mkUser({ createdAt: PRE, sponsorId: sp.id, principal: 50000 });
    const noBill = await mkUser({ createdAt: POST, sponsorId: sp.id, principal: 50000 });
    const activated = await mkUser({ createdAt: POST, sponsorId: sp.id, principal: 50000 });
    const held = await mkUser({ createdAt: POST, sponsorId: sp.id, principal: 50000 });

    await submitAndApprove(activated.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    await submitAndApprove(held.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    await activationService.setHold(held.id, { enable: true, reason: 'review', actorId: adminUser.id });

    const referralService = require('../src/services/ReferralService');
    referralService.invalidateCache();
    const tree = await referralService.getDownlineTree(sp.id);
    const byId = new Map();
    for (const lvl of Object.values(tree.levels)) for (const m of lvl) byId.set(m.id, m);

    // Every one of them has principal well over the active minimum...
    for (const id of [legacy.id, noBill.id, activated.id, held.id]) {
      eq(byId.get(id).is_active, true, 'principal-based is_active');
    }
    // ...but only two of them actually earn their sponsor anything.
    eq(byId.get(legacy.id).id_gated, false, 'pre-cutoff member is not gated');
    eq(byId.get(legacy.id).id_active, true, 'pre-cutoff member counts as ID-active');
    eq(byId.get(noBill.id).id_active, false, 'no approved bill -> ID inactive');
    eq(byId.get(activated.id).id_active, true, 'approved bill -> ID active');
    eq(byId.get(held.id).id_active, false, 'hold -> ID inactive');
  });

  // ════════════ E. WITHDRAWALS ════════════
  console.log('\nE. Withdrawal gate');

  await t('an inactive gated member cannot withdraw', async () => {
    const m = await mkUser({ createdAt: POST, principal: 50000 });
    const err = await expectReject(
      activationService.assertWithdrawalAllowed(prisma, m.id),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
    assert(/upload the bill/i.test(err.message), `message should point at bill upload: ${err.message}`);
  });

  await t('an activated member may withdraw', async () => {
    const m = await mkUser({ createdAt: POST, principal: 50000 });
    await submitAndApprove(m.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    await activationService.assertWithdrawalAllowed(prisma, m.id); // must not throw
  });

  await t('a pre-cutoff member may always withdraw', async () => {
    const m = await mkUser({ createdAt: PRE, principal: 50000 });
    await activationService.assertWithdrawalAllowed(prisma, m.id);
  });

  await t('the enforcement kill switch reopens withdrawals AND sponsor income', async () => {
    const m = await mkUser({ createdAt: POST, principal: 50000 });
    process.env.SHOPPING_ACTIVATION_ENFORCEMENT = 'off';
    try {
      await activationService.assertWithdrawalAllowed(prisma, m.id);
      eq(await activationService.isMemberActivated(prisma, m.id), true, 'income flows again');
    } finally {
      delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT;
    }
  });

  await t('an admin override activates without any bill', async () => {
    const m = await mkUser({ createdAt: POST, principal: 50000 });
    await activationService.setOverride(m.id, {
      enable: true,
      reason: 'Verified offline by support',
      actorId: adminUser.id,
    });
    const s = await activationService.getState(prisma, m.id);
    eq(s.status, 'ACTIVE_OVERRIDE', 'status');
    eq(await activationService.isMemberActivated(prisma, m.id), true, 'income flows');
  });

  await t('a reconciliation hold blocks an otherwise-activated member', async () => {
    const m = await mkUser({ createdAt: POST, principal: 50000 });
    await submitAndApprove(m.id, { claimed: 2000, verified: 2000, actorId: adminUser.id });
    await activationService.setHold(m.id, {
      enable: true,
      reason: 'Bill under review',
      actorId: adminUser.id,
    });
    eq(await activationService.isMemberActivated(prisma, m.id), false, 'held');
    await expectReject(activationService.assertWithdrawalAllowed(prisma, m.id), 'ACTIVATION_HOLD');
  });

  // ════════════ F. FUTURE STAKE RETIREMENT ════════════
  console.log('\nF. Future Stake retirement (E9)');

  await t('FUTURE_STAKE is no longer an accepted withdrawal wallet type', async () => {
    const m = await mkUser({ createdAt: PRE, principal: 50000 });
    await expectReject(
      prisma.$transaction((tx) =>
        withdrawalService.requestWithdrawalTx(tx, m.id, {
          wallet_type: 'FUTURE_STAKE',
          amount: 1000,
          upi_id: 'x@upi',
        })
      ),
      /Invalid wallet type/i
    );
  });

  await t('a legacy PENDING Future Stake withdrawal is refused BY NAME, not mis-debited', async () => {
    const m = await mkUser({ createdAt: PRE, principal: 50000 });
    await prisma.wallet.update({
      where: { user_id: m.id },
      data: { referral_balance: new Decimal(9999) },
    });
    // A row of the shape that exists in production from before the retirement.
    const legacy = await prisma.withdrawal.create({
      data: {
        user_id: m.id,
        wallet_type: 'FUTURE_STAKE',
        requested_amount: new Decimal(500),
        admin_charge: new Decimal(25),
        net_amount: new Decimal(475),
        status: 'PENDING',
      },
    });
    await expectReject(
      withdrawalService.approveWithdrawal(legacy.id, adminUser.id),
      /retired Future Stake/i
    );
    // The critical assertion: the referral wallet was NOT debited.
    eq((await referralBalance(m.id)).toFixed(2), '9999.00', 'referral wallet untouched');
  });

  await t('the Prisma client no longer exposes Future Stake at all', async () => {
    assert(prisma.futureStake === undefined, 'prisma.futureStake should not exist');
    assert(prisma.futureStakeRun === undefined, 'prisma.futureStakeRun should not exist');
    const w = await prisma.wallet.findFirst();
    assert(
      w && !Object.prototype.hasOwnProperty.call(w, 'future_stake_balance'),
      'Wallet should not expose future_stake_balance'
    );
  });

  console.log(`\n── ${passed} passed, ${failed} failed ──`);
  await prisma.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error('HARNESS ERROR:', e);
  await prisma.$disconnect();
  process.exit(1);
});
