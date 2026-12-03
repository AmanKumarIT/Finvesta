/**
 * activationPolicy.assertMinTopup — the ₹10,000 floor on new principal.
 *
 * Guards money going IN. It runs on every principal-creating path, twice on the
 * payment path (at submission and again at the authoritative credit), and its
 * failure direction is deliberately "reject" — an under-sized top-up refused is
 * annoying and reversible, whereas sub-minimum principal admitted is not.
 *
 * The cases that earn their keep here are the exemption's SCOPE. The exemption
 * exists for retroactive backfills (money stamped with a historical funding
 * instant) and nothing else — in particular it must never widen to cover a
 * member holding the legacy-ROI override.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const {
  assertMinTopup,
  MIN_TOPUP_RUPEES,
} = require('../src/utils/activationPolicy');
const { CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');
const { readSource, codeOnly, extractBlock } = require('./helpers/source');

const POST_CUTOFF = new Date(CAP_CUTOFF_UTC.getTime() + 86_400_000);
const BACKFILL_AT = new Date('2000-01-01T00:00:00.000Z'); // AdminService.LEGACY_BACKFILL_AT

// The rule is env-switchable and read per call, so each test sets it explicitly.
let savedEnv;
beforeEach(() => { savedEnv = process.env.MIN_TOPUP_ENFORCEMENT; });
afterEach(() => {
  if (savedEnv === undefined) delete process.env.MIN_TOPUP_ENFORCEMENT;
  else process.env.MIN_TOPUP_ENFORCEMENT = savedEnv;
});

const enforce = () => { process.env.MIN_TOPUP_ENFORCEMENT = 'on'; };

describe('the floor itself', () => {
  test('MIN_TOPUP_RUPEES is ₹10,000', () => {
    assert.equal(MIN_TOPUP_RUPEES.toString(), '10000');
  });

  test('exactly ₹10,000 passes', () => {
    enforce();
    assert.doesNotThrow(() => assertMinTopup(new Decimal('10000'), POST_CUTOFF));
  });

  test('₹9,999.99 is rejected — compared as Decimal, not rounded', () => {
    enforce();
    assert.throws(() => assertMinTopup(new Decimal('9999.99'), POST_CUTOFF), (err) => {
      assert.equal(err.code, 'MIN_TOPUP_10000');
      assert.equal(err.status, 400);
      assert.equal(err.isOperational, true);
      return true;
    });
  });

  test('the error names the amount and says it was not credited', () => {
    enforce();
    assert.throws(() => assertMinTopup(5000, POST_CUTOFF, 'payment request'), (err) => {
      assert.match(err.message, /payment request/);
      assert.match(err.message, /5000\.00/);
      assert.match(err.message, /not credited/);
      return true;
    });
  });

  test('two smaller payments are never aggregated — each write stands alone', () => {
    enforce();
    assert.throws(() => assertMinTopup(6000, POST_CUTOFF), /Minimum top-up/);
    assert.throws(() => assertMinTopup(6000, POST_CUTOFF), /Minimum top-up/);
  });

  test('a missing or zero amount is rejected', () => {
    enforce();
    assert.throws(() => assertMinTopup(0, POST_CUTOFF), /Minimum top-up/);
    assert.throws(() => assertMinTopup(null, POST_CUTOFF), /Minimum top-up/);
  });
});

describe('the exemption is scoped to retroactive backfills', () => {
  test('money funded before the cutoff passes at any size', () => {
    enforce();
    assert.doesNotThrow(() => assertMinTopup(new Decimal('1'), BACKFILL_AT));
  });

  test('1ms before the cutoff is exempt; the cutoff instant itself is not', () => {
    enforce();
    assert.doesNotThrow(() => assertMinTopup(1, new Date(CAP_CUTOFF_UTC.getTime() - 1)));
    assert.throws(() => assertMinTopup(1, new Date(CAP_CUTOFF_UTC.getTime())), /Minimum top-up/);
  });

  test('an UNKNOWN funding instant is NOT exempt — it fails closed', () => {
    enforce();
    // isTopupInvestment resolves null/undefined/Invalid Date to "now" rather
    // than to LEGACY, precisely so a missing timestamp cannot mint exempt
    // principal. A well-meaning `if (!fundedAt) return;` added here would open
    // a below-minimum hole, so each input class is pinned.
    for (const bad of [null, undefined, 'not-a-date', new Date('nope')]) {
      assert.throws(
        () => assertMinTopup(1, bad), /Minimum top-up/,
        `a deposit with fundedAt=${String(bad)} escaped the floor`
      );
    }
  });

  test('the backfill constant it relies on really is pre-cutoff', () => {
    // The retroactive backfill in AdminService is exempt ONLY because
    // LEGACY_BACKFILL_AT precedes the cutoff. That constant is not exported,
    // so pin it at the source rather than copying the date and hoping.
    const code = codeOnly(readSource('src/services/AdminService'));
    const decl = code.match(/LEGACY_BACKFILL_AT\s*=\s*new Date\('([^']+)'\)/);

    assert.ok(decl, 'LEGACY_BACKFILL_AT declaration not found in AdminService');
    assert.ok(
      new Date(decl[1]).getTime() < CAP_CUTOFF_UTC.getTime(),
      `LEGACY_BACKFILL_AT (${decl[1]}) must precede the cutoff or the backfill loses both its LEGACY stamp and its exemption from the floor`
    );
  });
});

describe('REGRESSION — the floor must not become override-aware', () => {
  // CapService.depositCapFields consults User.legacy_roi_override when choosing
  // the payout engine. This rule deliberately does NOT: granting the legacy
  // engine says what a deposit EARNS, never how small it may be. Waiving the
  // floor for override members would open an uncapped payout stream with a
  // below-minimum deposit — money OUT on the strength of a flag.

  test('no extra argument can exempt a member from the floor', () => {
    enforce();
    // The guard that matters. An arity check alone is useless here:
    // Function.length stops counting at the first defaulted parameter, so
    // appending `member` after `pathLabel = 'top-up'` leaves length === 2 and
    // an arity assertion green. Passing an override-shaped member in every
    // position a future signature might put it is what actually detects the
    // regression — under an override-aware implementation these calls return
    // silently instead of throwing.
    const overrideMember = { id: 'u1', legacy_roi_override: true };
    const belowFloor = 5000;

    for (const [label, args] of [
      ['4th positional', [belowFloor, POST_CUTOFF, 'top-up', overrideMember]],
      ['3rd positional', [belowFloor, POST_CUTOFF, overrideMember]],
      ['options object as 3rd', [belowFloor, POST_CUTOFF, { user: overrideMember }]],
      ['5th positional', [belowFloor, POST_CUTOFF, 'top-up', null, overrideMember]],
    ]) {
      assert.throws(
        () => assertMinTopup(...args),
        (err) => err.code === 'MIN_TOPUP_10000',
        `an override member slipped past the floor via the ${label} argument`
      );
    }
  });

  test('the module never reads the override flag anywhere', () => {
    // Scans the WHOLE module, not just assertMinTopup's body: moving the flag
    // read one line up into a helper (`_isExemptMember(u)`) would defeat a
    // body-scoped scan while reintroducing exactly the coupling this forbids.
    const code = codeOnly(readSource('src/utils/activationPolicy'));
    assert.equal(
      /legacy_roi_override/.test(code), false,
      'activationPolicy must not consult the legacy-ROI override flag'
    );
  });

  test('the rule reads the funding instant, not a policy version', () => {
    // Routing this through policyVersionFor would make the floor inherit the
    // override flag the moment anyone made that helper user-aware.
    const fnBody = extractBlock(
      codeOnly(readSource('src/utils/activationPolicy')),
      'function assertMinTopup',
      { skipParams: true }
    );

    // Positive anchor first — proves the extraction found real code, so the
    // negative assertions below cannot pass vacuously.
    assert.match(fnBody, /isTopupInvestment\(fundedAt\)/);
    assert.ok(fnBody.length > 80, 'extracted body suspiciously short');

    assert.equal(/policyVersionFor/.test(fnBody), false);
  });
});

describe('enforcement switch', () => {
  test('explicitly off lets a sub-minimum amount through', () => {
    process.env.MIN_TOPUP_ENFORCEMENT = 'off';
    assert.doesNotThrow(() => assertMinTopup(1, POST_CUTOFF));
  });

  test('unset defaults to ON — the safe direction for money coming in', () => {
    delete process.env.MIN_TOPUP_ENFORCEMENT;
    assert.throws(() => assertMinTopup(1, POST_CUTOFF), /Minimum top-up/);
  });

  test('an unrecognised value falls back to ON rather than off', () => {
    process.env.MIN_TOPUP_ENFORCEMENT = 'obviously-a-typo';
    assert.throws(() => assertMinTopup(1, POST_CUTOFF), /Minimum top-up/);
  });
});
