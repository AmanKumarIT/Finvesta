import { describe, it, expect } from 'vitest';
import {
  MAX_LEVEL,
  unlockedLevelsFor,
  directsForLevel,
  DEFAULT_DIRECTS_FOR_LEVEL,
  DEFAULT_LEVEL_PERCENTS,
  isSplitDeposit,
  referralBonusShare,
  DIRECT_BONUS_TYPES,
} from './referralPlan';

describe('referral plan (2 Oct 2026)', () => {
  it('unlocks 2 levels per direct up to 4, 11 at 5, then +2 per direct capped at 21', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 25].map(unlockedLevelsFor))
      .toEqual([0, 2, 4, 6, 8, 11, 13, 15, 17, 19, 21, 21, 21]);
  });

  it('inverts to the directs-per-level table the API sends', () => {
    expect(MAX_LEVEL).toBe(21);
    expect(DEFAULT_DIRECTS_FOR_LEVEL).toEqual([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10]);
    expect(directsForLevel(22)).toBe(Infinity);
  });

  it('pays L1 25%, L2-L16 4%, L17-L21 3%', () => {
    expect(DEFAULT_LEVEL_PERCENTS).toHaveLength(21);
    expect(DEFAULT_LEVEL_PERCENTS[0]).toBe(0.25);
    expect(DEFAULT_LEVEL_PERCENTS.slice(1, 16).every((p) => p === 0.04)).toBe(true);
    expect(DEFAULT_LEVEL_PERCENTS.slice(16).every((p) => p === 0.03)).toBe(true);
  });

  it('splits the referral bonus on deposits funded from 2 Oct 2026 00:00 IST', () => {
    expect(isSplitDeposit('2026-10-01T18:29:59.999Z')).toBe(false);
    expect(isSplitDeposit('2026-10-01T18:30:00.000Z')).toBe(true);
    expect(isSplitDeposit(null)).toBe(null);
    expect(isSplitDeposit('not a date')).toBe(null);
  });

  it('gives each upline its share on a new deposit, whatever the join date, and nothing past the third', () => {
    expect([1, 2, 3, 4].map((l) => referralBonusShare(l))).toEqual([0.03, 0.02, 0.01, 0]);
    // A second argument (the old join-date parameter) changes nothing.
    expect(referralBonusShare(1, '2026-05-16T00:00:00Z')).toBe(0.03);
    expect(referralBonusShare(undefined)).toBe(null);
  });

  it('lists every referral-bonus transaction type', () => {
    expect(DIRECT_BONUS_TYPES).toEqual(['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);
  });
});
