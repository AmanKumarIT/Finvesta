/*
 * Verify the ₹10,000 minimum top-up, the withdrawal gate's REFUSAL side, the
 * Store account link, and the commerce event inbox — against a REAL Postgres.
 *
 * WHAT THIS FILE IS NOT ABOUT ANY MORE. Store order events no longer activate
 * anybody (owner decision E1, 2026-09-02 — see
 * docs/specs/2026-09-02-manual-bill-activation.md). Activation comes
 * from an admin-approved ShoppingBill and from nothing else, so the whole
 * ACTIVATE / SUSPEND / re-ACTIVATE story, the sponsor's 10% commission and the
 * sponsor-income gate are covered by `diagnostics/verify-bill-activation.js`,
 * not here. What survives here is everything the Store integration still does:
 * it links accounts, it records shopping, and it decides nothing.
 *
 * Run (from backend/):
 *   node diagnostics/_start-test-pg.js          (leave running; UTF8 verifydb)
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb npx prisma db push --skip-generate
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55444/verifydb node diagnostics/verify-shopping-activation.js
 *
 * Covers (spec acceptance cases in brackets):
 *   MIN TOP-UP     — submit <10k rejected [13]; approve 9,999 of a 12,000
 *                    request rejected [17]; exactly 10,000 accepted [14];
 *                    admin wallet add 9,999 rejected [18]; two 5,000 payments
 *                    are two independent rejections [16].
 *   GATE           — pre-cutoff member never gated [E3]; post-cutoff member
 *                    blocked at request and at combined-request, carrying the
 *                    bill-progress payload; admin override opens it;
 *                    enforcement flag off = open.
 *   LINKING        — token exchange links one-to-one; replay rejected [45];
 *                    second Store account for the same member conflicts
 *                    [43-44 analogue]; linking activates nobody [E10].
 *   INBOX          — a delivered snapshot is projected and receipted APPLIED;
 *                    duplicate event id counted once [36]; stale seq ignored
 *                    [37]; a later snapshot overwrites the order row in place;
 *                    orders project independently; an unlinked Store account is
 *                    receipted FAILED:no_link and acked 200.
 *   NO ACTIVATION  — the headline of this change: a fully delivered, fully
 *                    qualifying Store order leaves the member INACTIVE, logs no
 *                    ACTIVATED transition and pays the sponsor nothing [E1].
 *   HMAC           — sign→verify round-trip; tamper and stale-timestamp
 *                    rejection [56-58,60].
 */

const { Decimal } = require('@prisma/client/runtime/library');

const dbUrl = process.env.DATABASE_URL || '';
if (!/localhost|127\.0\.0\.1/.test(dbUrl)) {
  console.error('Refusing to run: DATABASE_URL must point at a localhost test database.');
  process.exit(1);
}

const prisma = require('../src/config/database');
const paymentService = require('../src/services/PaymentService');
const withdrawalService = require('../src/services/WithdrawalService');
const adminService = require('../src/services/AdminService');
const activationService = require('../src/services/ActivationService');
const commerceLinkService = require('../src/services/CommerceLinkService');
const commerceInboxService = require('../src/services/CommerceInboxService');
const hmac = require('../src/utils/commerceHmac');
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
async function expectCode(promise, code) {
  try {
    await promise;
  } catch (e) {
    if (e.code === code) return e;
    throw new Error(`expected code ${code}, got ${e.code || 'none'}: ${e.message}`);
  }
  throw new Error(`expected rejection with code ${code}, but it succeeded`);
}

const PRE = new Date(CAP_CUTOFF_UTC.getTime() - 86400000); // 1 day before cutoff
const POST = new Date(CAP_CUTOFF_UTC.getTime() + 1000);

let seq = 0;
async function mkUser({ createdAt, principal = 0, roi = 0, sponsorId = null }) {
  seq += 1;
  const u = await prisma.user.create({
    data: {
      full_name: `Verify User ${seq}`,
      email: `verify${seq}@activation.test`,
      phone: `+91900000${String(seq).padStart(4, '0')}`,
      password_hash: 'x',
      referral_code: `VRF${String(seq).padStart(5, '0')}`,
      created_at: createdAt,
      sponsor_id: sponsorId,
    },
  });
  await prisma.wallet.create({
    data: {
      user_id: u.id,
      principal_balance: new Decimal(principal),
      roi_balance: new Decimal(roi),
    },
  });
  return u;
}

let evSeq = 0;
function event({ orderId, orderSeq, ecomUserId, netPaise, state = 'DELIVERED', channel = 'WEBSITE' }) {
  evSeq += 1;
  const id = `evt_${Date.now()}_${evSeq}`;
  return {
    id,
    body: {
      event_id: id,
      event_type: 'order.qualification.v1',
      schema_ver: 1,
      producer: 'tfg-ecommerce',
      order_id: orderId,
      order_seq: orderSeq,
      ecom_user_id: ecomUserId,
      net_eligible_paise: netPaise,
      order_state: state,
      channel,
      order_created_at: new Date().toISOString(),
      correlation_id: `corr_${evSeq}`,
    },
  };
}
async function apply(ev) {
  return commerceInboxService.applyEvent(ev.body, { headerEventId: ev.id });
}

/** Everything the Store has told us this member bought, in paise. */
async function projectedPaise(userId) {
  const agg = await prisma.commerceOrderProjection.aggregate({
    where: { user_id: userId },
    _sum: { net_eligible_paise: true },
  });
  return agg._sum.net_eligible_paise || 0;
}

/** Link a member to a Store account the way the Store does it. */
async function link(userId, ecomUserId) {
  const issued = await commerceLinkService.issueToken(userId);
  return commerceLinkService.exchange({
    token: new URL(issued.url).searchParams.get('token'),
    ecom_user_id: ecomUserId,
  });
}

/** The script does not own the database exclusively enough to assume it is empty. */
async function wipe() {
  await prisma.$transaction([
    prisma.shoppingBill.deleteMany({}),
    prisma.activationEvent.deleteMany({}),
    prisma.commerceOrderProjection.deleteMany({}),
    prisma.commerceInboxEvent.deleteMany({}),
    prisma.linkToken.deleteMany({}),
    prisma.ecommerceLink.deleteMany({}),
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
  console.log('── verify-shopping-activation ──');
  delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT; // default ON
  delete process.env.MIN_TOPUP_ENFORCEMENT; // default ON
  process.env.COMMERCE_HMAC_KEYS = 'k1:verify-secret-verify-secret-1234';
  await wipe();

  // ════ MINIMUM TOP-UP ════
  const buyer = await mkUser({ createdAt: POST });

  await t('submission below ₹10,000 is rejected (MIN_TOPUP_10000)', async () => {
    await expectCode(paymentService.submitPayment(buyer.id, 9999.99, 's.png'), 'MIN_TOPUP_10000');
  });

  await t('two ₹5,000 submissions are two independent rejections, never aggregated', async () => {
    await expectCode(paymentService.submitPayment(buyer.id, 5000, 's.png'), 'MIN_TOPUP_10000');
    await expectCode(paymentService.submitPayment(buyer.id, 5000, 's.png'), 'MIN_TOPUP_10000');
  });

  await t('admin approving ₹9,999 of a ₹12,000 request is rejected at approval', async () => {
    const p = await prisma.investmentPayment.create({
      data: { user_id: buyer.id, amount_entered: new Decimal(12000), screenshot_url: 's.png' },
    });
    await expectCode(paymentService.approvePayment(p.id, 9999), 'MIN_TOPUP_10000');
    const still = await prisma.investmentPayment.findUnique({ where: { id: p.id } });
    assert(still.status === 'pending', 'refused approval must leave the payment pending');
  });

  await t('exactly ₹10,000 is accepted, stamped TOPUP_3X_V1 with funds_received_at', async () => {
    const p = await prisma.investmentPayment.create({
      data: { user_id: buyer.id, amount_entered: new Decimal(10000), screenshot_url: 's.png' },
    });
    await paymentService.approvePayment(p.id, 10000);
    const dep = await prisma.deposit.findFirst({ where: { user_id: buyer.id }, orderBy: { created_at: 'desc' } });
    assert(dep.policy_version === 'TOPUP_3X_V1', `expected TOPUP_3X_V1, got ${dep.policy_version}`);
    assert(dep.funds_received_at != null, 'funds_received_at must be stamped');
    assert(new Decimal(dep.max_eligible).eq(30000), '3X ceiling must be 30,000');
    const approved = await prisma.investmentPayment.findUnique({ where: { id: p.id } });
    assert(approved.approved_at != null, 'approved_at must be stamped');
  });

  await t('admin wallet principal raise below ₹10,000 is rejected', async () => {
    const w = await prisma.wallet.findUnique({ where: { user_id: buyer.id } });
    const target = new Decimal(w.principal_balance).add(9999).toString();
    await expectCode(
      adminService.updateUserWallet(buyer.id, { principal_balance: target }),
      'MIN_TOPUP_10000'
    );
  });

  // ════ WITHDRAWAL GATE ════
  const legacyMember = await mkUser({ createdAt: PRE, roi: 50000 });
  const gatedMember = await mkUser({ createdAt: POST, roi: 50000 });

  await t('pre-cutoff member withdraws with no gate (NOT_APPLICABLE)', async () => {
    const state = await activationService.getState(prisma, legacyMember.id);
    assert(state.status === 'NOT_APPLICABLE', `got ${state.status}`);
    const w = await withdrawalService.requestWithdrawal(legacyMember.id, {
      wallet_type: 'ROI', amount: 1000, upi_id: 'legacy@upi',
    });
    assert(w.status === 'PENDING', 'legacy withdrawal must be created');
  });

  await t('post-cutoff member with no approved bill is blocked (SHOPPING_ACTIVATION_REQUIRED)', async () => {
    const state = await activationService.getState(prisma, gatedMember.id);
    assert(state.status === 'PENDING_SHOPPING_BILL', `got ${state.status}`);
    assert(state.active === false, 'a member with no approved bill is never active');
    const err = await expectCode(
      withdrawalService.requestWithdrawal(gatedMember.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'g@upi' }),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
    // The payload the UI renders progress from — bill amounts now, not paise.
    assert(err.details_payload.required_amount === '2000.00', `required_amount=${err.details_payload.required_amount}`);
    assert(err.details_payload.approved_bill_total === '0.00', `approved=${err.details_payload.approved_bill_total}`);
    assert(err.details_payload.remaining_amount === '2000.00', `remaining=${err.details_payload.remaining_amount}`);
  });

  await t('combined withdrawal is blocked the same way', async () => {
    await expectCode(
      withdrawalService.requestCombinedWithdrawal(gatedMember.id, { roi_amount: 1000, referral_amount: 0, upi_id: 'g@upi' }),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
  });

  // ════ LINKING ════
  const ECOM_ID = 'cuid_ecom_gated_member';
  let linkToken;

  await t('link token issues and exchanges into a one-to-one link', async () => {
    const issued = await commerceLinkService.issueToken(gatedMember.id);
    linkToken = new URL(issued.url).searchParams.get('token');
    assert(linkToken, 'token must ride the deep link');
    const res = await commerceLinkService.exchange({ token: linkToken, ecom_user_id: ECOM_ID });
    assert(res.tfg_user_id === gatedMember.id, 'exchange must resolve the member');
    // One member, one Store account, resolvable from either end — the two unique
    // constraints ARE the anti-abuse rule, so assert both directions.
    const row = await prisma.ecommerceLink.findUnique({ where: { user_id: gatedMember.id } });
    assert(row && row.status === 'ACTIVE', `link status=${row && row.status}`);
    assert(row.ecom_user_id === ECOM_ID, `linked to ${row.ecom_user_id}`);
    const back = await prisma.ecommerceLink.findUnique({ where: { ecom_user_id: ECOM_ID } });
    assert(back && back.user_id === gatedMember.id, 'the Store account must resolve back to exactly this member');
    const logged = await prisma.activationEvent.findFirst({
      where: { user_id: gatedMember.id, kind: 'LINK_CREATED' },
    });
    assert(logged, 'LINK_CREATED must be recorded');
    // Decision E10: linking is decorative. It moves the activation needle none.
    const state = await activationService.getState(prisma, gatedMember.id);
    assert(state.active === false, `linking must not activate anybody; status=${state.status}`);
  });

  await t('replayed link token is rejected (LINK_TOKEN_INVALID)', async () => {
    await expectCode(
      commerceLinkService.exchange({ token: linkToken, ecom_user_id: 'cuid_other' }),
      'LINK_TOKEN_INVALID'
    );
  });

  await t('a second Store account cannot link the same member (LINK_CONFLICT)', async () => {
    const other = await mkUser({ createdAt: POST });
    const issued = await commerceLinkService.issueToken(other.id);
    const tok = new URL(issued.url).searchParams.get('token');
    await expectCode(
      commerceLinkService.exchange({ token: tok, ecom_user_id: ECOM_ID }), // already linked to gatedMember
      'LINK_CONFLICT'
    );
  });

  // ════ INBOX — records shopping, decides nothing ════
  // Every case below is about the pipe's mechanics: what lands in the projection
  // and what the receipt says. Nothing here asserts activation any more, because
  // the inbox no longer touches it (CommerceInboxService, owner decision E1).
  await t('a delivered snapshot is projected against the linked member and receipted APPLIED', async () => {
    const ev = event({ orderId: 'ord_A', orderSeq: 1, ecomUserId: ECOM_ID, netPaise: 199999 });
    const res = await apply(ev);
    assert(res.http === 200 && res.body.applied === true, JSON.stringify(res.body));
    const proj = await prisma.commerceOrderProjection.findUnique({ where: { order_id: 'ord_A' } });
    assert(proj, 'projection row must exist');
    assert(proj.net_eligible_paise === 199999, `net=${proj.net_eligible_paise}`);
    assert(proj.order_seq === 1, `seq=${proj.order_seq}`);
    assert(proj.user_id === gatedMember.id, 'the link must resolve the order to its member');
    assert(proj.order_state === 'DELIVERED', `order_state=${proj.order_state}`);
    const receipt = await prisma.commerceInboxEvent.findUnique({ where: { id: ev.id } });
    assert(receipt && receipt.status === 'APPLIED', `receipt=${receipt && receipt.status}`);
  });

  await t('duplicate event id is acknowledged without double counting [36]', async () => {
    const ev = event({ orderId: 'ord_B', orderSeq: 1, ecomUserId: ECOM_ID, netPaise: 1 });
    const first = await apply(ev);
    assert(first.body.applied === true, 'first delivery applies');
    const before = await projectedPaise(gatedMember.id);
    assert(before === 200000, `after two orders expected 200000p, got ${before}`);

    const second = await commerceInboxService.applyEvent(ev.body, { headerEventId: ev.id });
    assert(second.body.duplicate === true, 'second delivery must be a duplicate ack');
    assert(second.http === 200, `duplicate must ack 200, got ${second.http}`);
    assert(await projectedPaise(gatedMember.id) === before, 'a duplicate must not move the projection');
    const receipts = await prisma.commerceInboxEvent.count({ where: { order_id: 'ord_B' } });
    assert(receipts === 1, `exactly one receipt expected for ord_B, got ${receipts}`);
  });

  await t('stale (lower-seq) snapshot is ignored [37]', async () => {
    await apply(event({ orderId: 'ord_A', orderSeq: 3, ecomUserId: ECOM_ID, netPaise: 150000 }));
    const stale = event({ orderId: 'ord_A', orderSeq: 2, ecomUserId: ECOM_ID, netPaise: 999999 });
    const res = await apply(stale);
    assert(res.body.applied === false && res.body.reason === 'stale', 'lower seq must be ignored');
    const proj = await prisma.commerceOrderProjection.findUnique({ where: { order_id: 'ord_A' } });
    assert(proj.net_eligible_paise === 150000, `projection must keep the newer snapshot; net=${proj.net_eligible_paise}`);
    assert(proj.order_seq === 3, `seq must stay at 3, got ${proj.order_seq}`);
    const receipt = await prisma.commerceInboxEvent.findUnique({ where: { id: stale.id } });
    assert(receipt.status === 'IGNORED_STALE', `receipt=${receipt.status}`);
  });

  await t('a later snapshot overwrites the order row in place, never appends', async () => {
    // Events are whole-order snapshots, not deltas: ₹600 of settled refunds on
    // ord_A arrive as the order's new TOTAL at a higher seq, and it goes down.
    const ev = event({ orderId: 'ord_A', orderSeq: 5, ecomUserId: ECOM_ID, netPaise: 139999 });
    const res = await apply(ev);
    assert(res.body.applied === true, JSON.stringify(res.body));
    const rows = await prisma.commerceOrderProjection.findMany({ where: { order_id: 'ord_A' } });
    assert(rows.length === 1, `ord_A must hold exactly one row, got ${rows.length}`);
    assert(rows[0].net_eligible_paise === 139999, `net=${rows[0].net_eligible_paise}`);
    assert(rows[0].order_seq === 5, `seq=${rows[0].order_seq}`);
    const receipt = await prisma.commerceInboxEvent.findUnique({ where: { id: ev.id } });
    assert(receipt.status === 'APPLIED', `receipt=${receipt.status}`);
  });

  await t('each order projects independently; the member\'s orders sum', async () => {
    await apply(event({ orderId: 'ord_C', orderSeq: 1, ecomUserId: ECOM_ID, netPaise: 60000 }));
    const rows = await prisma.commerceOrderProjection.findMany({
      where: { user_id: gatedMember.id },
      orderBy: { order_id: 'asc' },
    });
    assert(rows.length === 3, `expected 3 order rows, got ${rows.length}`);
    assert(rows.map((r) => r.order_id).join(',') === 'ord_A,ord_B,ord_C', rows.map((r) => r.order_id).join(','));
    const total = await projectedPaise(gatedMember.id);
    assert(total === 200000, `139999 + 1 + 60000 = 200000p expected, got ${total}`);
    // And that ₹2,000 — the old bar, to the paise — still buys nothing.
    const state = await activationService.getState(prisma, gatedMember.id);
    assert(state.active === false, `₹2,000 of Store shopping must not activate; status=${state.status}`);
  });

  await t('event for an unlinked Store account is receipted FAILED:no_link, acked 200', async () => {
    const ev = event({ orderId: 'ord_X', orderSeq: 1, ecomUserId: 'cuid_nobody', netPaise: 500000 });
    const res = await apply(ev);
    assert(res.http === 200 && res.body.applied === false && res.body.reason === 'no_link', JSON.stringify(res.body));
    const receipt = await prisma.commerceInboxEvent.findUnique({ where: { id: ev.id } });
    assert(receipt.status === 'FAILED' && receipt.error === 'no_link', `receipt=${receipt.status}:${receipt.error}`);
    const proj = await prisma.commerceOrderProjection.findUnique({ where: { order_id: 'ord_X' } });
    assert(proj === null, 'an unattributable order must not be projected');
  });

  // ════ THE STORE ACTIVATES NOBODY (owner decision E1, 2026-09-02) ════
  // The whole point of the change. A member who linked, shopped, paid and had
  // the order DELIVERED for two and a half times the threshold is still
  // inactive, because only an admin-approved bill activates an ID.
  await t('a fully delivered, fully qualifying Store order activates nobody', async () => {
    const sponsor = await mkUser({ createdAt: PRE, principal: 50000 }); // an ACTIVE sponsor
    const shopper = await mkUser({ createdAt: POST, roi: 5000, sponsorId: sponsor.id });
    const ECOM_BIG = 'cuid_ecom_big_spender';
    await link(shopper.id, ECOM_BIG);

    // ₹5,000 of delivered merchandise — nothing about this order is marginal.
    const ev = event({ orderId: 'ord_BIG', orderSeq: 1, ecomUserId: ECOM_BIG, netPaise: 500000, state: 'DELIVERED' });
    const res = await apply(ev);
    assert(res.body.applied === true, `the event must still be recorded: ${JSON.stringify(res.body)}`);

    // (a) The shopping IS recorded — history is the inbox's whole remaining job.
    const proj = await prisma.commerceOrderProjection.findUnique({ where: { order_id: 'ord_BIG' } });
    assert(proj, 'projection row must exist');
    assert(proj.net_eligible_paise === 500000, `net=${proj.net_eligible_paise}`);
    assert(proj.user_id === shopper.id, 'projected against the linked member');
    assert(proj.order_state === 'DELIVERED', `order_state=${proj.order_state}`);

    // (b) ...and the member is still INACTIVE, by both readers of that question.
    const state = await activationService.getState(prisma, shopper.id);
    assert(state.gated === true, 'a post-cutoff member is gated');
    assert(state.active === false, `expected inactive, got active=${state.active}`);
    assert(state.status === 'PENDING_SHOPPING_BILL', `got ${state.status}`);
    assert(state.approved_bill_total === '0.00', `approved_bill_total=${state.approved_bill_total}`);
    assert(
      (await activationService.isMemberActivated(prisma, shopper.id)) === false,
      'the one-query reader the money paths use must agree: not activated'
    );

    // (c) No transition was logged. The inbox appends no ACTIVATED row at all.
    const activated = await prisma.activationEvent.count({
      where: { user_id: shopper.id, kind: 'ACTIVATED' },
    });
    assert(activated === 0, `expected no ACTIVATED event, got ${activated}`);

    // (d) And the sponsor was paid nothing — the 10% rides bill approval now.
    const bonusRows = await prisma.transaction.count({
      where: { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: shopper.id },
    });
    assert(bonusRows === 0, `expected no SHOPPING_ACTIVATION_BONUS row, got ${bonusRows}`);
    const sw = await prisma.wallet.findUnique({ where: { user_id: sponsor.id } });
    assert(new Decimal(sw.referral_balance).eq(0), `sponsor must be paid nothing; got ${sw.referral_balance}`);

    // ...so the withdrawal door is still shut behind them.
    await expectCode(
      withdrawalService.requestWithdrawal(shopper.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'big@upi' }),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
  });

  await t('admin override opens withdrawals with a mandatory reason', async () => {
    const g2 = await mkUser({ createdAt: POST, roi: 5000 });
    await expectCode(
      withdrawalService.requestWithdrawal(g2.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'o@upi' }),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
    let threw = false;
    try {
      await activationService.setOverride(g2.id, { enable: true, reason: '', actorId: 'admin' });
    } catch { threw = true; }
    assert(threw, 'empty reason must be refused');
    const state = await activationService.setOverride(g2.id, {
      enable: true, reason: 'offline buyer, bill evidence in ticket', actorId: 'admin', correlationId: 'TKT-1',
    });
    assert(state.status === 'ACTIVE_OVERRIDE', `got ${state.status}`);
    const w = await withdrawalService.requestWithdrawal(g2.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'o@upi' });
    assert(w.status === 'PENDING', 'override must open withdrawals');
  });

  await t('kill switch: SHOPPING_ACTIVATION_ENFORCEMENT=off opens the gate, changes nothing else', async () => {
    const g3 = await mkUser({ createdAt: POST, roi: 5000 });
    process.env.SHOPPING_ACTIVATION_ENFORCEMENT = 'off';
    try {
      const w = await withdrawalService.requestWithdrawal(g3.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'k@upi' });
      assert(w.status === 'PENDING', 'flag off must open withdrawals');
    } finally {
      delete process.env.SHOPPING_ACTIVATION_ENFORCEMENT;
    }
    await expectCode(
      withdrawalService.requestWithdrawal(g3.id, { wallet_type: 'ROI', amount: 1000, upi_id: 'k@upi' }),
      'SHOPPING_ACTIVATION_REQUIRED'
    );
  });

  // ════ HMAC ════
  await t('HMAC sign→verify round-trip; tampered body and stale timestamp rejected', async () => {
    const body = Buffer.from(JSON.stringify({ hello: 'world' }));
    const headers = hmac.signRequest('POST', '/api/commerce/events', body);
    const req = (h, b) => ({ method: 'POST', originalUrl: '/api/commerce/events', headers: h, body: b });

    assert(hmac.verifyRequest(req(headers, body), body).ok === true, 'valid signature must verify');

    const tampered = Buffer.from(JSON.stringify({ hello: 'w0rld' }));
    assert(hmac.verifyRequest(req(headers, tampered), tampered).ok === false, 'tampered body must fail');

    const stale = { ...headers, 'x-tfg-timestamp': String(Date.now() - 10 * 60 * 1000) };
    const verdict = hmac.verifyRequest(req(stale, body), body);
    assert(verdict.ok === false && verdict.code === 'SIGNATURE_STALE', 'stale timestamp must fail');

    delete process.env.COMMERCE_HMAC_KEYS;
    const closed = hmac.verifyRequest(req(headers, body), body);
    assert(closed.ok === false && closed.status === 503, 'unconfigured keys must fail CLOSED');
    process.env.COMMERCE_HMAC_KEYS = 'k1:verify-secret-verify-secret-1234';
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  await prisma.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error('HARNESS ERROR:', e);
  await prisma.$disconnect();
  process.exit(1);
});
