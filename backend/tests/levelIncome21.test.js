/**
 * Level income, 2026-10-01 owner decision: depth 21 for every member.
 *
 *   unlock:  d=0 -> 0 · d=1..4 -> 2d · d=5 -> 11 · d>=5 -> min(21, 11 + 2(d-5))
 *   percent: L1 25% · L2..L16 4% · L17..L21 3%
 *
 * Pure functions on CommissionService — no database. These are the numbers the
 * nightly ROI run pays with, and the numbers /api/referral/tree hands the UI.
 */
require('./helpers/testEnv'); // must precede any src/ import — see that file

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { Decimal } = require('@prisma/client/runtime/library');

const commissionService = require('../src/services/CommissionService');

const C = commissionService.constructor;

describe('MAX_LEVEL', () => {
  test('is 21, on the class and on the exported instance', () => {
    assert.equal(C.MAX_LEVEL, 21);
    assert.equal(commissionService.MAX_LEVEL, 21);
  });

  test('LEVEL_TYPES runs L1..L21_COMMISSION', () => {
    assert.equal(C.LEVEL_TYPES.length, 21);
    assert.equal(C.LEVEL_TYPES[0], 'L1_COMMISSION');
    assert.equal(C.LEVEL_TYPES[20], 'L21_COMMISSION');
  });
});

describe('getUnlockedLevels', () => {
  const expected = {
    0: 0, 1: 2, 2: 4, 3: 6, 4: 8,
    5: 11, 6: 13, 7: 15, 8: 17, 9: 19,
    10: 21, 11: 21, 12: 21,
  };
  for (const [d, levels] of Object.entries(expected)) {
    test(`${d} direct(s) -> ${levels} level(s)`, () => {
      assert.equal(C.getUnlockedLevels(Number(d)), levels);
      assert.equal(commissionService.getUnlockedLevels(Number(d)), levels, 'instance mirror');
    });
  }

  test('never exceeds MAX_LEVEL however many directs', () => {
    assert.equal(C.getUnlockedLevels(500), 21);
  });

  test('defensive inputs unlock nothing', () => {
    assert.equal(C.getUnlockedLevels(-1), 0);
    assert.equal(C.getUnlockedLevels(undefined), 0);
    assert.equal(C.getUnlockedLevels(NaN), 0);
  });

  test('accepts a numeric string (raw COUNT values)', () => {
    assert.equal(C.getUnlockedLevels('7'), 15);
  });
});

describe('getDirectsNeededForLevel — derived, not hard-coded', () => {
  test('matches the unlock rule for every level 1..21', () => {
    for (let L = 1; L <= 21; L += 1) {
      const need = C.getDirectsNeededForLevel(L);
      assert.ok(C.getUnlockedLevels(need) >= L, `L${L}: ${need} directs must unlock it`);
      if (need > 0) {
        assert.ok(C.getUnlockedLevels(need - 1) < L, `L${L}: ${need} must be the minimum`);
      }
    }
  });

  test('spot values: L11 needs 5, L12–13 need 6, L21 needs 10', () => {
    assert.equal(C.getDirectsNeededForLevel(11), 5);
    assert.equal(C.getDirectsNeededForLevel(12), 6);
    assert.equal(C.getDirectsNeededForLevel(13), 6);
    assert.equal(C.getDirectsNeededForLevel(20), 10);
    assert.equal(C.getDirectsNeededForLevel(21), 10);
  });

  test('a level beyond MAX_LEVEL cannot be unlocked', () => {
    assert.equal(C.getDirectsNeededForLevel(22), null);
  });
});

describe('getLevelPercent', () => {
  const expectedFor = (L) => {
    if (L === 1) return '0.25';
    if (L >= 2 && L <= 16) return '0.04';
    if (L >= 17 && L <= 21) return '0.03';
    return '0';
  };
  for (let L = 1; L <= 22; L += 1) {
    test(`L${L} -> ${expectedFor(L)}`, () => {
      const pct = C.getLevelPercent(L);
      assert.ok(pct instanceof Decimal, 'a Decimal, never a float');
      assert.ok(pct.eq(new Decimal(expectedFor(L))), `got ${pct.toString()}`);
    });
  }

  test('out-of-range levels pay 0', () => {
    assert.ok(C.getLevelPercent(0).eq(0));
    assert.ok(C.getLevelPercent(-3).eq(0));
  });

  test('the full ladder sums to exactly 100% of the downline ROI', () => {
    let total = new Decimal(0);
    for (let L = 1; L <= 21; L += 1) total = total.add(C.getLevelPercent(L));
    assert.ok(total.eq(1), `got ${total.toString()}`);
  });

  test('descriptions carry the new percentage', () => {
    assert.equal(C.getCommissionDescription(2), 'L2 commission (4%) on downline ROI');
    assert.equal(C.getCommissionDescription(21), 'L21 commission (3%) on downline ROI');
  });
});

describe('SPONSOR_INCOME_TYPES — the one central list', () => {
  const types = commissionService.getSponsorIncomeTypes();

  test('includes every level type and every direct-bonus hop', () => {
    for (const t of ['L1_COMMISSION', 'L12_COMMISSION', 'L21_COMMISSION',
      'DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3', 'SHOPPING_ACTIVATION_BONUS']) {
      assert.ok(types.includes(t), `${t} missing`);
    }
  });

  test('has no duplicates', () => {
    assert.equal(new Set(types).size, types.length);
  });

  test('getDirectBonusTypes is exactly the three hops', () => {
    assert.deepEqual([...commissionService.getDirectBonusTypes()], ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);
  });
});
