/**
 * capPolicy — the per-investment engine selector.
 *
 * This file is the single decision that separates uncapped LEGACY money from
 * 3X-capped TOPUP_3X_V1 money, and a previous bug in exactly this area
 * over-paid members (see the header of src/utils/capPolicy.js). The tests that
 * matter most here are the boundary and the NEGATIVE ones: that the decision is
 * a pure function of the investment's own funding instant, and that no account
 * attribute can reach it.
 *
 * Pure module — no database, no network, no clock dependence beyond what each
 * case passes in explicitly.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const {
  CAP_CUTOFF_UTC,
  CAP_MULTIPLIER,
  POLICY_VERSION,
  isTopupInvestment,
  policyVersionFor,
  isTopupDeposit,
  maxEligibleFor,
  windowDaysFor,
} = require('../src/utils/capPolicy');
const { readSource, codeOnly } = require('./helpers/source');

// 2026-09-01 00:00 IST == 2026-08-31 18:30 UTC. India observes no DST, so this
// is a single unambiguous instant year-round.
const CUTOFF_MS = CAP_CUTOFF_UTC.getTime();
const justBefore = new Date(CUTOFF_MS - 1);
const exactly = new Date(CUTOFF_MS);
const justAfter = new Date(CUTOFF_MS + 1);

describe('CAP_CUTOFF_UTC', () => {
  test('is midnight IST on 1 Sept 2026, expressed in UTC', () => {
    assert.equal(CAP_CUTOFF_UTC.toISOString(), '2026-08-31T18:30:00.000Z');
  });
});

describe('policyVersionFor / isTopupInvestment — the boundary', () => {
  test('1ms before the cutoff is LEGACY', () => {
    assert.equal(policyVersionFor(justBefore), POLICY_VERSION.LEGACY);
    assert.equal(isTopupInvestment(justBefore), false);
  });

  test('the cutoff instant itself is already TOPUP_3X (boundary is >=, not >)', () => {
    assert.equal(policyVersionFor(exactly), POLICY_VERSION.TOPUP_3X);
    assert.equal(isTopupInvestment(exactly), true);
  });

  test('1ms after the cutoff is TOPUP_3X', () => {
    assert.equal(policyVersionFor(justAfter), POLICY_VERSION.TOPUP_3X);
    assert.equal(isTopupInvestment(justAfter), true);
  });

  test('accepts a parseable string as well as a Date', () => {
    assert.equal(policyVersionFor('2026-07-01T00:00:00.000Z'), POLICY_VERSION.LEGACY);
    assert.equal(policyVersionFor('2026-10-01T00:00:00.000Z'), POLICY_VERSION.TOPUP_3X);
  });
});

describe('policyVersionFor — unusable input fails in the SAFE direction', () => {
  // An unknown timestamp must never mint uncapped principal. Post-cutoff, the
  // safe reading of "I do not know when this was funded" is "it is new money".
  for (const [label, input] of [
    ['null', null],
    ['undefined', undefined],
    ['unparseable string', 'not-a-date'],
    ['Invalid Date', new Date('nope')],
  ]) {
    test(`${label} resolves to now (TOPUP_3X today), never to LEGACY`, () => {
      assert.equal(policyVersionFor(input), POLICY_VERSION.TOPUP_3X);
    });
  }
});

describe('maxEligibleFor — the 3X budget', () => {
  test('is exactly three times the amount', () => {
    assert.equal(maxEligibleFor(new Decimal('10000')).toString(), '30000');
    assert.equal(maxEligibleFor(new Decimal('123456.78')).toString(), '370370.34');
  });

  test('CAP_MULTIPLIER is 3', () => {
    assert.equal(CAP_MULTIPLIER.toString(), '3');
  });

  test('is exact on values a float would round', () => {
    // 0.1 + 0.2 style drift must not exist anywhere on the money path.
    assert.equal(maxEligibleFor(new Decimal('0.1')).toString(), '0.3');
  });
});

describe('isTopupDeposit — reads the row\'s own stamp', () => {
  test('true only for a TOPUP_3X_V1 row', () => {
    assert.equal(isTopupDeposit({ policy_version: POLICY_VERSION.TOPUP_3X }), true);
    assert.equal(isTopupDeposit({ policy_version: POLICY_VERSION.LEGACY }), false);
  });

  test('a missing deposit is not a top-up', () => {
    assert.equal(isTopupDeposit(null), false);
    assert.equal(isTopupDeposit(undefined), false);
  });

  test('the stamp wins over the ceiling when both are present', () => {
    assert.equal(
      isTopupDeposit({ policy_version: POLICY_VERSION.LEGACY, max_eligible: '30000' }),
      false
    );
  });

  // Rows predating the policy_version column fall back to "the ceiling IS the
  // marker". This branch feeds CapService.loadContext, where a false negative
  // routes a capped 3X tranche into the uncapped legacy notional.
  describe('legacy rows with no policy_version — the ceiling is the marker', () => {
    test('a ceiling means 3X', () => {
      assert.equal(isTopupDeposit({ max_eligible: '30000' }), true);
      assert.equal(isTopupDeposit({ max_eligible: 0 }), true);
    });

    test('no ceiling means legacy', () => {
      assert.equal(isTopupDeposit({ max_eligible: null }), false);
      assert.equal(isTopupDeposit({ max_eligible: undefined }), false);
      assert.equal(isTopupDeposit({}), false);
    });
  });
});

describe('windowDaysFor — how long a budget takes to pay out', () => {
  test('300 days at the default 3X / 1% per day', () => {
    assert.equal(windowDaysFor(new Decimal('1')).toString(), '300');
  });

  test('halving the rate doubles the window', () => {
    assert.equal(windowDaysFor(new Decimal('0.5')).toString(), '600');
  });

  test('independent of the invested amount — purely multiplier over rate', () => {
    assert.equal(
      windowDaysFor(new Decimal('1')).toString(),
      windowDaysFor(new Decimal('1'), CAP_MULTIPLIER).toString()
    );
  });

  test('a non-positive rate returns null, never zero or Infinity', () => {
    // Callers render null as "—". A zero would be displayed as a real
    // completion date of today, which is a lie about when money arrives.
    assert.equal(windowDaysFor(0), null);
    assert.equal(windowDaysFor(new Decimal('-1')), null);
    assert.equal(windowDaysFor(null), null);
  });
});

describe('REGRESSION — the documented over-payment incident', () => {
  // The original bug inferred a "legacy cohort" from each member's registration
  // date and applied it to every deposit they went on to make. The correction
  // was to make the engine a pure function of the investment's own funding
  // time. These assertions are the ones that fail if that is ever undone.

  test('no second argument can steer the decision', () => {
    // An arity assertion alone does not hold this line: a defaulted parameter
    // (`policyVersionFor(fundedAt, user = null)`) keeps length === 1 while
    // reintroducing the cohort inference. Passing the account attributes the
    // incident used — registration date, an explicit cohort marker — is what
    // actually detects it.
    const postCutoff = new Date(CUTOFF_MS + 86_400_000);
    const veteran = { created_at: new Date('2026-03-01T00:00:00.000Z'), is_legacy: true };

    for (const [label, extra] of [
      ['a user object', veteran],
      ['a registration date', new Date('2026-03-01T00:00:00.000Z')],
      ['an options bag', { user: veteran }],
    ]) {
      assert.equal(
        policyVersionFor(postCutoff, extra), POLICY_VERSION.TOPUP_3X,
        `${label} passed as a second argument changed the engine`
      );
      assert.equal(isTopupInvestment(postCutoff, extra), true);
    }
  });

  test('the module never reads an account\'s registration date', () => {
    // capPolicy documents the incident in its comments, so scan CODE only.
    const code = codeOnly(readSource('src/utils/capPolicy'));
    assert.equal(
      /created_at/.test(code), false,
      'capPolicy must not consult User.created_at — that is the incident'
    );
    assert.equal(/cap_multiplier\s*:/.test(code), false);
  });

  test('a long-standing member\'s NEW top-up is 3X, not legacy', () => {
    // Registered March 2026 (pre-cutoff) is irrelevant — only this deposit's
    // funding instant is consulted, and it is post-cutoff.
    const newTopUp = new Date('2026-09-20T10:00:00.000Z');
    assert.equal(policyVersionFor(newTopUp), POLICY_VERSION.TOPUP_3X);
  });

  test('the same member\'s PRE-cutoff deposit stays legacy forever', () => {
    assert.equal(policyVersionFor(new Date('2026-03-01T10:00:00.000Z')), POLICY_VERSION.LEGACY);
  });
});
