require('./helpers/testEnv');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const service = require('../src/services/WithdrawalReactivationService');

const cutover = new Date('2026-09-29T10:00:00.000Z');
const before = new Date(cutover.getTime() - 1);
const after = new Date(cutover.getTime() + 1);

// Evaluates the exact `where` the service sends, so a changed filter (gt vs
// gte, approved_at vs created_at, a dropped source filter) fails here.
function matches(row, where) {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && 'gte' in cond) {
      if (row[key] == null) return false;
      return row[key] instanceof Date
        ? row[key] >= cond.gte
        : Number(row[key]) >= Number(cond.gte);
    }
    return row[key] === cond;
  });
}

function dbWith({ payments = [], deposits = [], exempt = false } = {}) {
  return {
    systemSetting: { findUnique: async () => ({ withdrawal_reactivation_at: cutover }) },
    user: { findUnique: async () => ({ income_withdrawal_exempt: exempt }) },
    investmentPayment: { findFirst: async ({ where }) => payments.find((p) => matches(p, where)) || null },
    deposit: { findFirst: async ({ where }) => deposits.find((d) => matches(d, where)) || null },
  };
}

const allowed = async (db, userId = 'm') => (await service.getStatus(db, userId)).allowed;

test('an approved ₹10,000 payment submitted at/after the cutover qualifies', async () => {
  const pay = { user_id: 'm', status: 'approved', created_at: cutover, amount_credited: 10000 };
  assert.equal(await allowed(dbWith({ payments: [pay] })), true);
  assert.equal(await allowed(dbWith({ payments: [{ ...pay, created_at: after }] })), true);
});

test('a payment submitted before the cutover does not qualify even if approved after it', async () => {
  const pay = { user_id: 'm', status: 'approved', created_at: before, approved_at: after, amount_credited: 50000 };
  assert.equal(await allowed(dbWith({ payments: [pay] })), false);
});

test('pending, rejected and under-₹10,000 payments do not qualify', async () => {
  const base = { user_id: 'm', created_at: after };
  const db = dbWith({ payments: [
    { ...base, status: 'pending', amount_credited: null },
    { ...base, status: 'rejected', amount_credited: 20000 },
    { ...base, status: 'approved', amount_credited: '9999.99' },
  ] });
  assert.equal(await allowed(db), false);
  await assert.rejects(service.assertAllowed(db, 'm', 'ROI'), { status: 403, code: 'WITHDRAWAL_REACTIVATION_REQUIRED' });
});

test('amount_credited is what counts, not amount_entered', async () => {
  const pay = { user_id: 'm', status: 'approved', created_at: after, amount_entered: 10000, amount_credited: 5000 };
  assert.equal(await allowed(dbWith({ payments: [pay] })), false);
});

test('admin-added principal after the cutover qualifies; older or other-source deposits do not', async () => {
  assert.equal(await allowed(dbWith({ deposits: [
    { user_id: 'm', source: 'ADMIN', amount: 10000, funds_received_at: after },
  ] })), true);
  assert.equal(await allowed(dbWith({ deposits: [
    { user_id: 'm', source: 'ADMIN', amount: 10000, funds_received_at: before },
    { user_id: 'm', source: 'ADMIN_RETROACTIVE', amount: 10000, funds_received_at: after },
    { user_id: 'm', source: null, amount: 10000, funds_received_at: after },
  ] })), false);
});

test('another member\'s payment never unlocks this member', async () => {
  const pay = { user_id: 'other', status: 'approved', created_at: after, amount_credited: 10000 };
  assert.equal(await allowed(dbWith({ payments: [pay] })), false);
});

test('an admin-exempted member is allowed with no top-up at all', async () => {
  const db = dbWith({ exempt: true });
  const status = await service.getStatus(db, 'm');
  assert.equal(status.allowed, true);
  assert.equal(status.exempt, true);
  assert.equal(status.pending_topup, false);
  await service.assertAllowed(db, 'ROI');
  await service.assertApprovalAllowed(db, { user_id: 'm', wallet_type: 'COMBINED', created_at: after });
});

test('a non-exempt member with no top-up is still blocked, and reports exempt=false', async () => {
  const status = await service.getStatus(dbWith(), 'm');
  assert.equal(status.allowed, false);
  assert.equal(status.exempt, false);
});

test('a missing user row (deleted mid-request) falls through to the top-up check', async () => {
  const db = dbWith();
  db.user.findUnique = async () => null;
  assert.equal(await allowed(db), false);
});

test('setExemption writes the flag and one audit row, and is idempotent', async () => {
  const writes = [];
  let flag = false;
  const db = {
    user: {
      findUnique: async () => ({ id: 'm', role: 'user', income_withdrawal_exempt: flag }),
      update: (args) => ({ op: 'update', args }),
    },
    activationEvent: { create: (args) => ({ op: 'event', args }) },
    $transaction: async (ops) => { writes.push(...ops); ops.forEach((o) => { if (o.op === 'update') flag = o.args.data.income_withdrawal_exempt; }); },
  };
  let r = await service.setExemption(db, 'm', { enable: true, actorId: 'admin1', reason: '  vip ' });
  assert.equal(r.income_withdrawal_exempt, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[0].args.data.income_withdrawal_exempt, true);
  assert.equal(writes[1].args.data.kind, 'INCOME_EXEMPT_ON');
  assert.equal(writes[1].args.data.actor_id, 'admin1');
  assert.equal(writes[1].args.data.reason, 'vip');
  // same value again: no write
  r = await service.setExemption(db, 'm', { enable: true, actorId: 'admin1' });
  assert.equal(writes.length, 2);
  // revoke
  r = await service.setExemption(db, 'm', { enable: false, actorId: 'admin1' });
  assert.equal(r.income_withdrawal_exempt, false);
  assert.equal(writes.length, 4);
  assert.equal(writes[3].args.data.kind, 'INCOME_EXEMPT_OFF');
  assert.equal(writes[3].args.data.reason, null);
});

test('setExemption refuses unknown users and admins', async () => {
  const none = { user: { findUnique: async () => null } };
  await assert.rejects(service.setExemption(none, 'x', { enable: true }), { status: 404 });
  const adm = { user: { findUnique: async () => ({ id: 'a', role: 'admin', income_withdrawal_exempt: false }) } };
  await assert.rejects(service.setExemption(adm, 'a', { enable: true }), { status: 400 });
});

test('a missing settings row refuses with 503 rather than allowing', async () => {
  const db = dbWith();
  db.systemSetting.findUnique = async () => null;
  await assert.rejects(service.getStatus(db, 'm'), { status: 503 });
});

// Both gates must stay wired on every money-out path: the ₹10,000 gate AND
// the 3X renewal freeze (owner decision, 29 Sept: keep both).
test('every withdrawal path calls both the reactivation gate and the renewal freeze', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8');
  const count = (src, needle) => src.split(needle).length - 1;
  const svc = read('services/WithdrawalService.js');
  const route = read('routes/withdrawal.js');
  // request + combined request; admin approval uses the cutover-aware check
  assert.equal(count(svc, 'withdrawalReactivationService.assertAllowed('), 2);
  assert.equal(count(svc, 'withdrawalReactivationService.assertApprovalAllowed('), 1);
  assert.equal(count(svc, 'capService.assertWithdrawalsUnfrozen('), 3);
  // send-otp pre-check
  assert.equal(count(route, 'withdrawalReactivationService.assertAllowed('), 1);
  assert.equal(count(route, 'capService.assertWithdrawalsUnfrozen('), 1);
});

test('a pending post-cutover ₹10,000 top-up is reported but does not unlock', async () => {
  const pending = { user_id: 'm', status: 'pending', created_at: after, amount_entered: 10000, amount_credited: null };
  const status = await service.getStatus(dbWith({ payments: [pending] }), 'm');
  assert.equal(status.allowed, false);
  assert.equal(status.pending_topup, true);

  const old = await service.getStatus(dbWith({ payments: [{ ...pending, created_at: before }] }), 'm');
  assert.equal(old.pending_topup, false);
});

test('once the top-up is approved, income withdrawals reopen with no other step', async () => {
  const payments = [{ user_id: 'm', status: 'pending', created_at: after, amount_entered: 10000, amount_credited: null }];
  const db = dbWith({ payments });
  await assert.rejects(service.assertAllowed(db, 'm', 'ROI'), { code: 'WITHDRAWAL_REACTIVATION_REQUIRED' });
  Object.assign(payments[0], { status: 'approved', amount_credited: 10000 });
  await service.assertAllowed(db, 'm', 'ROI');
  await service.assertAllowed(db, 'm', 'COMBINED');
});

test('admin can approve income requests filed before the cutover without a top-up', async () => {
  const db = dbWith();
  for (const type of ['ROI', 'REFERRAL', 'COMBINED']) {
    await service.assertApprovalAllowed(db, { user_id: 'm', wallet_type: type, created_at: before });
  }
});

test('income requests filed at/after the cutover still need the top-up to approve', async () => {
  await assert.rejects(
    service.assertApprovalAllowed(dbWith(), { user_id: 'm', wallet_type: 'ROI', created_at: cutover }),
    { code: 'WITHDRAWAL_REACTIVATION_REQUIRED' });
  const topped = dbWith({ payments: [{ user_id: 'm', status: 'approved', created_at: after, amount_credited: 10000 }] });
  await service.assertApprovalAllowed(topped, { user_id: 'm', wallet_type: 'ROI', created_at: after });
  await service.assertApprovalAllowed(dbWith(), { user_id: 'm', wallet_type: 'PRINCIPAL', created_at: after });
});

test('only income withdrawals are gated; principal passes without a top-up', async () => {
  const db = dbWith();
  for (const type of ['ROI', 'REFERRAL', 'COMBINED']) {
    await assert.rejects(service.assertAllowed(db, 'm', type), { code: 'WITHDRAWAL_REACTIVATION_REQUIRED' });
  }
  await service.assertAllowed(db, 'm', 'PRINCIPAL');
});

test('the refusal carries the Future Nova merger message', async () => {
  await assert.rejects(service.assertAllowed(dbWith(), 'm', 'ROI'), (err) =>
    /Future Nova/.test(err.message) && /₹10,000/.test(err.message));
});
