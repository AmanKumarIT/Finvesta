/**
 * CapService.depositCapFields — the single choke point that stamps immutable
 * payout policy onto every Deposit row.
 *
 * Every principal-creating path in the app funnels through this one function
 * (InvestmentService, PaymentService, AdminService x2, DemoService), and what
 * it returns is spread straight into `deposit.create({ data })`. The stamp is
 * written once and never rewritten, so a mistake here is not a bug that can be
 * corrected later — it is money paid out under the wrong engine, permanently.
 *
 * No database: `depositCapFields(tx, ...)` takes its client as an argument, so
 * every case passes a stub whose only job is to answer the override lookup.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const capService = require('../src/services/CapService');
const { POLICY_VERSION, CAP_CUTOFF_UTC } = require('../src/utils/capPolicy');
const demoClock = require('../src/utils/demoClock');
const { readSource, codeOnly, extractBlock } = require('./helpers/source');

/**
 * A stand-in for the caller's transaction client. Records every query it is
 * asked to run so the tests can assert on WHAT was read, not just the result.
 */
function stubTx(user) {
  const calls = [];
  return {
    calls,
    user: {
      findUnique: async (args) => {
        calls.push(args);
        return user;
      },
    },
  };
}

const POST_CUTOFF = new Date(CAP_CUTOFF_UTC.getTime() + 86_400_000); // a day after
const PRE_CUTOFF = new Date(CAP_CUTOFF_UTC.getTime() - 86_400_000); // a day before
const AMOUNT = 100000;

describe('depositCapFields — override OFF (the default for every member)', () => {
  test('post-cutoff funding is stamped TOPUP_3X_V1 with a 3X ceiling', async () => {
    const tx = stubTx({ legacy_roi_override: false });
    const fields = await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.equal(fields.policy_version, POLICY_VERSION.TOPUP_3X);
    assert.equal(fields.cap_multiplier.toString(), '3');
    assert.equal(fields.max_eligible.toString(), '300000');
  });

  test('pre-cutoff funding is stamped LEGACY with no ceiling', async () => {
    const tx = stubTx({ legacy_roi_override: false });
    const fields = await capService.depositCapFields(tx, 'u1', AMOUNT, PRE_CUTOFF);

    assert.equal(fields.policy_version, POLICY_VERSION.LEGACY);
    assert.equal(fields.max_eligible, undefined);
  });
});

describe('depositCapFields — override ON', () => {
  test('post-cutoff funding is stamped LEGACY instead of 3X', async () => {
    const tx = stubTx({ legacy_roi_override: true });
    const fields = await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.equal(fields.policy_version, POLICY_VERSION.LEGACY);
  });

  test('carries NO max_eligible — the ceiling must be absent, not zero', async () => {
    // A zero ceiling would mean "already exhausted" to the ROI engine, which is
    // the opposite of uncapped. Absent is the only correct shape.
    const tx = stubTx({ legacy_roi_override: true });
    const fields = await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.equal('max_eligible' in fields, false);
    assert.equal('cap_multiplier' in fields, false);
  });

  test('pre-cutoff funding is still LEGACY (the grant changes nothing there)', async () => {
    const tx = stubTx({ legacy_roi_override: true });
    const fields = await capService.depositCapFields(tx, 'u1', AMOUNT, PRE_CUTOFF);

    assert.equal(fields.policy_version, POLICY_VERSION.LEGACY);
  });
});

describe('an override deposit is INDISTINGUISHABLE from a genuine legacy one', () => {
  // ...in the fields THIS function stamps. If those ever diverge, an
  // override-granted deposit becomes a third kind of row that no downstream
  // consumer (ROI accrual, withdrawal gating, reporting) was written to handle.
  //
  // The two rows are still told apart downstream, by the one thing that
  // genuinely differs: WHEN the money arrived. The withdrawal guards read
  // funds_received_at, because post-cutoff money does not inherit pre-cutoff
  // withdrawal rights however it is stamped — see
  // capServiceWithdrawablePrincipal.test.js. That is a fact about the deposit,
  // not a fourth field to stamp, which is why it belongs there and not here.
  test('identical field sets and identical values', async () => {
    const viaOverride = await capService.depositCapFields(
      stubTx({ legacy_roi_override: true }), 'u1', AMOUNT, POST_CUTOFF
    );
    const viaDate = await capService.depositCapFields(
      stubTx({ legacy_roi_override: false }), 'u1', AMOUNT, PRE_CUTOFF
    );

    assert.deepEqual(Object.keys(viaOverride).sort(), Object.keys(viaDate).sort());
    assert.deepEqual(viaOverride, viaDate);
  });
});

describe('the override is read per-user, through the caller\'s transaction', () => {
  test('the flag is looked up for the userId it was given', async () => {
    const tx = stubTx({ legacy_roi_override: false });
    await capService.depositCapFields(tx, 'the-right-user', AMOUNT, POST_CUTOFF);

    assert.equal(tx.calls.length, 1);
    assert.deepEqual(tx.calls[0].where, { id: 'the-right-user' });
  });

  test('two members are decided independently — the flag is not global', async () => {
    const granted = await capService.depositCapFields(
      stubTx({ legacy_roi_override: true }), 'member-a', AMOUNT, POST_CUTOFF
    );
    const notGranted = await capService.depositCapFields(
      stubTx({ legacy_roi_override: false }), 'member-b', AMOUNT, POST_CUTOFF
    );

    assert.equal(granted.policy_version, POLICY_VERSION.LEGACY);
    assert.equal(notGranted.policy_version, POLICY_VERSION.TOPUP_3X);
  });

  test('the read joins the transaction it was handed, opening no second one', async () => {
    // Every live call site is already inside an interactive transaction. If
    // this read escaped to the module client it could observe state outside
    // the caller's snapshot, and could deadlock against the caller's own locks.
    const tx = stubTx({ legacy_roi_override: false });
    await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.equal(tx.calls.length, 1, 'the passed client must be the one queried');
  });

  test('a member with no row is treated as NOT overridden', async () => {
    // Fail closed: an absent user must never yield uncapped money.
    const fields = await capService.depositCapFields(stubTx(null), 'ghost', AMOUNT, POST_CUTOFF);
    assert.equal(fields.policy_version, POLICY_VERSION.TOPUP_3X);
  });
});

describe('REGRESSION — no account attribute may reach the decision', () => {
  // The documented incident inferred a legacy cohort from registration date.
  // The engine is allowed exactly one user-level input — the explicit,
  // admin-granted override flag — and nothing else.
  test('the user lookup selects ONLY the override flag', async () => {
    const tx = stubTx({ legacy_roi_override: false });
    await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.deepEqual(tx.calls[0].select, { legacy_roi_override: true });
  });

  test('created_at is never requested', async () => {
    const tx = stubTx({ legacy_roi_override: false });
    await capService.depositCapFields(tx, 'u1', AMOUNT, POST_CUTOFF);

    assert.equal('created_at' in (tx.calls[0].select || {}), false);
  });

  test('a long-standing member\'s new top-up is 3X unless explicitly overridden', async () => {
    // The precise case an earlier draft of the admin panel called a "no-op":
    // registered long before the cutoff, depositing today. Granting the
    // override demonstrably changes the stamp, so it is not a no-op.
    const veteran = { legacy_roi_override: false };
    const before = await capService.depositCapFields(stubTx(veteran), 'veteran', AMOUNT, POST_CUTOFF);
    const after = await capService.depositCapFields(
      stubTx({ legacy_roi_override: true }), 'veteran', AMOUNT, POST_CUTOFF
    );

    assert.equal(before.policy_version, POLICY_VERSION.TOPUP_3X);
    assert.equal(after.policy_version, POLICY_VERSION.LEGACY);
    assert.notEqual(before.policy_version, after.policy_version);
  });
});

describe('getLegacyRoiStatus — reports the flag and nothing derived from age', () => {
  test('exposes no registration-derived field', () => {
    // An earlier draft returned `registered_pre_cutoff` and the admin panel
    // used it to claim the grant was a no-op for older accounts. That claim
    // was false; the field must not come back.
    //
    // extractBlock THROWS if the method is renamed, rather than yielding an
    // empty string that every negative assertion below would pass against.
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async getLegacyRoiStatus', { skipParams: true });

    // Positive anchors first — proof the extraction found the real method.
    assert.match(fnBody, /legacy_roi_override:\s*true/);
    assert.ok(fnBody.length > 100, 'extracted body suspiciously short');

    assert.equal(/registered_pre_cutoff/.test(fnBody), false);
    assert.equal(/created_at/.test(fnBody), false);
    assert.equal(/CAP_CUTOFF/.test(fnBody), false);
  });

  test('the field name is absent from the whole service, not just this method', () => {
    // Guards against it reappearing under another method, or the method being
    // renamed and the field moving with it.
    const code = codeOnly(readSource('src/services/CapService'));
    assert.equal(/registered_pre_cutoff/.test(code), false);
  });
});

describe('the two 3X markers are written together or not at all', () => {
  // policy_version and max_eligible are read by DIFFERENT queries as the
  // marker for "this is a capped 3X tranche": isTopupDeposit keys on
  // policy_version, while legacyWithdrawablePrincipal, linkRenewal,
  // getRenewalState and getHeadroom all key on `max_eligible IS NOT NULL`.
  // depositCapFields is the sole writer keeping them in step, so if it ever
  // stamped one without the other those queries would disagree about the same
  // row — uncapped to one, capped to the other.
  const cases = [
    ['override ON, post-cutoff', true, POST_CUTOFF],
    ['override OFF, post-cutoff', false, POST_CUTOFF],
    ['override ON, pre-cutoff', true, PRE_CUTOFF],
    ['override OFF, pre-cutoff', false, PRE_CUTOFF],
  ];

  for (const [label, flag, when] of cases) {
    test(`${label}: TOPUP_3X_V1 <=> max_eligible present`, async () => {
      const fields = await capService.depositCapFields(
        stubTx({ legacy_roi_override: flag }), 'u1', AMOUNT, when
      );
      const isTopup = fields.policy_version === POLICY_VERSION.TOPUP_3X;
      const hasCeiling = fields.max_eligible !== undefined && fields.max_eligible !== null;

      assert.equal(
        isTopup, hasCeiling,
        `policy_version=${fields.policy_version} disagrees with max_eligible=${fields.max_eligible}`
      );
    });
  }
});

describe('REGRESSION — every deposit-creation path feeds the choke point', () => {
  // depositCapFields falls back to the module client when tx is falsy
  // (`const db = tx || prisma`), so a call site that forgot its transaction
  // would still work — reading outside the caller's snapshot, silently. And a
  // sixth creation path that skipped the choke point entirely would stamp
  // nothing at all. Neither is visible from behaviour, so pin it structurally.
  const CALL_SITES = [
    ['src/services/InvestmentService', 'InvestmentService'],
    ['src/services/PaymentService', 'PaymentService'],
    ['src/services/AdminService', 'AdminService'],
    ['src/services/DemoService', 'DemoService'],
  ];

  for (const [specifier, name] of CALL_SITES) {
    test(`${name} passes a transaction client and a user id`, () => {
      const code = codeOnly(readSource(specifier));
      const calls = [...code.matchAll(/depositCapFields\(([^)]*)\)/g)];

      assert.ok(calls.length > 0, `${name} no longer calls depositCapFields`);

      for (const [whole, args] of calls) {
        const [client, userId] = args.split(',').map((s) => s.trim());
        assert.match(client, /^tx$/, `${name}: first arg must be the caller's tx — got "${client}" in ${whole}`);
        assert.ok(userId && userId.length > 0, `${name}: missing userId in ${whole}`);
        assert.equal(/^(null|undefined|_)/.test(userId), false, `${name}: placeholder userId in ${whole}`);
      }
    });
  }

  test('no service creates a Deposit without going through depositCapFields', () => {
    // Every deposit.create must be accompanied by the stamp. Counting them per
    // file catches a new creation path that skipped it.
    for (const [specifier, name] of CALL_SITES) {
      const code = codeOnly(readSource(specifier));
      const creates = (code.match(/deposit\.create\(/g) || []).length;
      const stamps = (code.match(/depositCapFields\(/g) || []).length;

      assert.ok(
        stamps >= creates,
        `${name}: ${creates} deposit.create call(s) but only ${stamps} depositCapFields call(s) — a creation path may be unstamped`
      );
    }
  });
});

describe('policyVersionForNextDeposit — the admin panel\'s preview', () => {
  // The panel tells an admin what their click will do before they make it, so
  // the preview has to BE the decision rather than a description of it. A
  // second implementation that drifted would confidently show the opposite of
  // what the stamp then writes — on a money policy, at the moment of the
  // decision, which is the worst possible place to be wrong.
  //
  // These assert agreement against depositCapFields itself, for every
  // combination, so the two cannot separate without this failing.
  const CASES = [
    ['override ON, post-cutoff', true, POST_CUTOFF],
    ['override OFF, post-cutoff', false, POST_CUTOFF],
    ['override ON, pre-cutoff', true, PRE_CUTOFF],
    ['override OFF, pre-cutoff', false, PRE_CUTOFF],
  ];

  for (const [label, flag, when] of CASES) {
    test(`${label}: the preview equals the stamp`, async () => {
      const stamped = await capService.depositCapFields(
        stubTx({ legacy_roi_override: flag }), 'u1', AMOUNT, when
      );
      const previewed = capService.policyVersionForNextDeposit(flag, when);

      assert.equal(previewed, stamped.policy_version);
    });
  }

  test('the override wins over the date, exactly as the stamp does', async () => {
    assert.equal(capService.policyVersionForNextDeposit(true, POST_CUTOFF), POLICY_VERSION.LEGACY);
    assert.equal(capService.policyVersionForNextDeposit(false, POST_CUTOFF), POLICY_VERSION.TOPUP_3X);
  });

  test('a missing flag is treated as NOT overridden', () => {
    // depositCapFields reads `user?.legacy_roi_override`, which is undefined for
    // an absent user row. The preview is handed the same value and must fail
    // closed the same way.
    for (const absent of [undefined, null, false]) {
      assert.equal(
        capService.policyVersionForNextDeposit(absent, POST_CUTOFF),
        POLICY_VERSION.TOPUP_3X,
        `flag=${JSON.stringify(absent)} must not read as granted`
      );
    }
  });

  test('with no funding instant it answers for RIGHT NOW', () => {
    // The panel calls it with one argument: "what would a deposit made this
    // second be stamped?".
    assert.equal(capService.policyVersionForNextDeposit(false), POLICY_VERSION.TOPUP_3X);
    assert.equal(capService.policyVersionForNextDeposit(true), POLICY_VERSION.LEGACY);
  });

  test('"now" is the DEMO clock, the same one the stamp uses', async () => {
    // The assertion above looks like it covers the `|| demoClock.now()`
    // fallback and does not: capPolicy's own isTopupInvestment already
    // defaults a missing instant to new Date(), so dropping the fallback
    // entirely leaves that test green. What the fallback actually buys is the
    // VIRTUAL clock — in the demo deployment one tick is a day, and a preview
    // reading real time would describe a different engine from the one the
    // stamp writes on the very next click.
    //
    // So drive the clock somewhere real time cannot be and check both follow.
    const realNow = demoClock.now;
    demoClock.now = () => PRE_CUTOFF;
    try {
      assert.equal(
        capService.policyVersionForNextDeposit(false), POLICY_VERSION.LEGACY,
        'the preview ignored the demo clock and read real time'
      );

      const stamped = await capService.depositCapFields(
        stubTx({ legacy_roi_override: false }), 'u1', AMOUNT, undefined
      );
      assert.equal(stamped.policy_version, POLICY_VERSION.LEGACY);
      assert.equal(capService.policyVersionForNextDeposit(false), stamped.policy_version);
    } finally {
      demoClock.now = realNow;
    }

    // ...and restored, so no later test inherits a fake clock.
    assert.equal(capService.policyVersionForNextDeposit(false), POLICY_VERSION.TOPUP_3X);
  });

  test('it consults no account attribute — it cannot, it takes none', () => {
    // The incident's shape was an account-level inference. This function's
    // whole signature is (flag, instant); there is no user object to read a
    // registration date from. Pin the arity so one cannot be added quietly.
    assert.equal(capService.policyVersionForNextDeposit.length, 2);
  });
});

describe('setLegacyRoiOverride — the only writer of the engine\'s user-level input', () => {
  // The justification for depositCapFields reading a user-level flag at all is
  // that the flag can only be set by an audited admin action with a stated
  // reason. These assertions run before any database call, so they need no
  // stub — the reason check throws first.
  test('an empty reason is refused with a 400', async () => {
    await assert.rejects(
      () => capService.setLegacyRoiOverride('u1', { enable: true, reason: '', actorId: 'admin' }),
      (err) => {
        assert.equal(err.status, 400);
        assert.match(err.message, /reason is required/i);
        return true;
      }
    );
  });

  test('a whitespace-only reason is refused — trim, not truthiness', async () => {
    for (const reason of ['   ', '\t', '\n  ', undefined, null]) {
      await assert.rejects(
        () => capService.setLegacyRoiOverride('u1', { enable: true, reason, actorId: 'admin' }),
        (err) => err.status === 400,
        `reason=${JSON.stringify(reason)} was accepted`
      );
    }
  });

  test('the flag flip and its audit row share one transaction', () => {
    // A grant that existed without its LEGACY_ROI_ON row would be an unaudited
    // change to payout policy. Both writes must sit inside the same
    // $transaction callback.
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async setLegacyRoiOverride', { skipParams: true });

    const txBody = extractBlock(fnBody, '$transaction');
    assert.match(txBody, /user\.update/);
    assert.match(txBody, /activationEvent\.create/);
    assert.match(fnBody, /LEGACY_ROI_ON/);
    assert.match(fnBody, /LEGACY_ROI_OFF/);
    assert.match(fnBody, /actor_id/);
  });
});

describe('quickGrantLegacyRoi — the no-reason "Old RoI" quick action', () => {
  // A genuinely SEPARATE function from setLegacyRoiOverride, not a
  // reason-optional branch inside it: setLegacyRoiOverride's reason guard
  // must keep refusing every admin who goes through the reasoned panel (the
  // describe block above), and a shared code path would be one edit away
  // from quietly weakening that guard too.
  test('takes no reason and refuses none — there is no reason-required guard in its body', () => {
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async quickGrantLegacyRoi', { skipParams: true });

    assert.ok(fnBody.length > 100, 'extracted body suspiciously short');
    assert.equal(/reason is required/i.test(fnBody), false);
  });

  test('always grants — the flag it writes is a literal true, not a caller-supplied enable', () => {
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async quickGrantLegacyRoi', { skipParams: true });

    assert.match(fnBody, /legacy_roi_override:\s*true/);
  });

  test('the flag flip and its audit row still share one transaction, same as the reasoned path', () => {
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async quickGrantLegacyRoi', { skipParams: true });

    const txBody = extractBlock(fnBody, '$transaction');
    assert.match(txBody, /user\.update/);
    assert.match(txBody, /activationEvent\.create/);
    assert.match(fnBody, /LEGACY_ROI_ON/);
    assert.match(fnBody, /actor_id/);
  });

  test('never revokes — LEGACY_ROI_OFF does not appear in this function', () => {
    // Undoing a quick grant is a revoke, and a revoke SHOULD cost an admin a
    // typed reason — that path stays in setLegacyRoiOverride only.
    const code = codeOnly(readSource('src/services/CapService'));
    const fnBody = extractBlock(code, 'async quickGrantLegacyRoi', { skipParams: true });

    assert.equal(/LEGACY_ROI_OFF/.test(fnBody), false);
  });
});
