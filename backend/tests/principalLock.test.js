require('./helpers/testEnv');

// The legacy 200-day principal lock. On 30 Sept production had 1,899 legacy
// deposits and not one with lock_end set, while the old check only read
// deposits with a non-null lock_end — so it never fired. These pin the fix.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const investmentService = require('../src/services/InvestmentService');

const DAY = 86400000;
const daysAgo = (n) => new Date(Date.now() - n * DAY);

// Mirrors findFirst({ where: { user_id, is_active: true }, orderBy: { lock_start: 'asc' } }).
function dbWith(deposits) {
  return {
    deposit: {
      findFirst: async ({ where }) => deposits
        .filter((d) => d.user_id === where.user_id && d.is_active === where.is_active)
        .sort((a, b) => a.lock_start - b.lock_start)[0] || null,
    },
  };
}

test('lock_end NULL and deposited 50 days ago: principal is locked', async () => {
  const db = dbWith([{ user_id: 'm', is_active: true, lock_start: daysAgo(50), lock_end: null }]);
  await assert.rejects(investmentService.assertPrincipalUnlocked(db, 'm'),
    (err) => err.code === 'PRINCIPAL_LOCKED' && err.status === 400 && /150 more days/.test(err.message));
});

test('lock_end NULL and deposited 201 days ago: principal is free', async () => {
  const db = dbWith([{ user_id: 'm', is_active: true, lock_start: daysAgo(201), lock_end: null }]);
  await investmentService.assertPrincipalUnlocked(db, 'm');
});

test('unified lock: a recent top-up does not relock an account whose first deposit is past 200 days', async () => {
  const db = dbWith([
    { user_id: 'm', is_active: true, lock_start: daysAgo(250), lock_end: null },
    { user_id: 'm', is_active: true, lock_start: daysAgo(5), lock_end: null },
  ]);
  await investmentService.assertPrincipalUnlocked(db, 'm');
});

test('a stamped future lock_end is honoured', async () => {
  const db = dbWith([{ user_id: 'm', is_active: true, lock_start: daysAgo(300), lock_end: new Date(Date.now() + 10 * DAY) }]);
  await assert.rejects(investmentService.assertPrincipalUnlocked(db, 'm'), { code: 'PRINCIPAL_LOCKED' });
});

test('no active deposit: nothing to lock', async () => {
  await investmentService.assertPrincipalUnlocked(dbWith([]), 'm');
});

test('lock is enforced before OTP, at request and at approval — principal only', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8');
  const count = (s, n) => s.split(n).length - 1;
  const svc = read('services/WithdrawalService.js');
  const route = read('routes/withdrawal.js');
  assert.equal(count(svc, 'investmentService.assertPrincipalUnlocked('), 2);
  assert.equal(count(route, 'investmentService.assertPrincipalUnlocked('), 1);
  // The old check that only saw stamped lock_end rows is gone.
  assert.doesNotMatch(svc, /lock_end: \{ not: null \}/);
  // Both service calls sit inside a PRINCIPAL-only branch.
  for (const m of svc.matchAll(/investmentService\.assertPrincipalUnlocked\(/g)) {
    const before = svc.slice(Math.max(0, m.index - 1500), m.index);
    assert.match(before, /wallet_type === 'PRINCIPAL'/);
  }
});
