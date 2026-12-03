import { describe, it, expect } from 'vitest';
import { buildDownlineTree } from './buildDownlineTree';
import { computeNetworkInsights, memberBadge } from './networkInsights';

const NOW = new Date('2026-06-22T00:00:00Z').getTime();
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();

function member(id, sponsor_id, principal, is_active, createdDaysAgo) {
  return {
    id,
    sponsor_id,
    full_name: `User ${id}`,
    email: `${id.toLowerCase()}@x.com`,
    referral_code: `RC${id}`,
    wallet: { principal_balance: principal },
    is_active,
    created_at: daysAgo(createdDaysAgo),
  };
}

// Viewer V (not in the tree) has 3 direct referrals -> unlocked levels = 6.
// A roots a deep chain reaching level 7 (LOCKED), so there is "money on the table".
// Plan from 2 Oct 2026: 21 levels; L1 25%, L2-L16 4%, L17-L21 3%.
const CONFIG = {
  max_level: 21,
  level_percents: [0.25, ...Array(15).fill(0.04), ...Array(5).fill(0.03)],
  directs_for_level: [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10],
  daily_roi_percent: 1,
  active_threshold: 1000,
};

function buildFixture() {
  const levels = {
    1: [member('A', 'V', 2000, true, 60), member('B', 'V', 5000, true, 20), member('C', 'V', 500, false, 10)],
    2: [member('D', 'A', 3000, true, 15)],
    3: [member('P3', 'D', 1000, true, 25)],
    4: [member('P4', 'P3', 1000, true, 25)],
    5: [member('P5', 'P4', 1000, true, 8)],
    6: [member('P6', 'P5', 1000, true, 8)],
    7: [member('P7', 'P6', 10000, true, 5)],
  };
  const { roots, nodeMap } = buildDownlineTree({ levels });
  const data = { direct_referral_count: 3, unlocked_levels: 6, config: CONFIG };
  return computeNetworkInsights({ roots, nodeMap, data, now: NOW });
}

describe('computeNetworkInsights', () => {
  const r = buildFixture();

  it('counts members and activation correctly', () => {
    expect(r.total).toBe(9);
    expect(r.activeCount).toBe(8);
    expect(r.inactiveCount).toBe(1);
    expect(r.activationRate).toBeCloseTo(8 / 9, 5);
    expect(r.deepestLevel).toBe(7);
  });

  it('identifies locked levels and forgone commission', () => {
    expect(r.unlock.lockedLevels).toHaveLength(1);
    expect(r.unlock.lockedLevels[0].level).toBe(7);
    expect(r.unlock.lockedActivePrincipal).toBe(10000);
    // 10000 principal * 1%/day ROI * 4% (L7) * 30 days = 120
    expect(r.unlock.monthlyForgone).toBeCloseTo(120, 5);
  });

  it('computes the exact next unlock step', () => {
    expect(r.unlock.nextStep).toBeTruthy();
    expect(r.unlock.nextStep.directsNeeded).toBe(1); // 3 directs -> need 4 for L7
    expect(r.unlock.nextStep.levelsGained).toEqual([7]);
    expect(r.unlock.nextStep.monthlyGain).toBeCloseTo(120, 5);
  });

  it('ranks legs by principal and flags concentration', () => {
    expect(r.legs).toHaveLength(3);
    expect(r.legs[0].name).toBe('User A');
    expect(r.legs[0].teamSize).toBe(7); // A + D + P3..P7
    expect(r.legs[0].principal).toBe(19000); // 2000+3000+1000*4+10000
    expect(r.maxLegShare).toBeGreaterThan(0.6);
  });

  it('lists inactive members closest-to-reactivation first', () => {
    expect(r.inactive).toHaveLength(1);
    expect(r.inactive[0].name).toBe('User C');
    expect(r.inactive[0].toReactivate).toBe(500); // 1000 - 500
  });

  it('builds a growth timeline and 30-day momentum', () => {
    expect(Array.isArray(r.timeline)).toBe(true);
    expect(r.timeline.at(-1).total).toBe(9);
    expect(r.joinedLast30).toBe(8); // everyone except A (60 days ago)
  });

  it('produces a bounded health score and actionable insight cards', () => {
    expect(r.healthScore).toBeGreaterThanOrEqual(0);
    expect(r.healthScore).toBeLessThanOrEqual(100);
    const ids = r.insights.map((c) => c.id);
    expect(ids).toContain('unlock');
    expect(ids).toContain('inactive');
    expect(ids).toContain('concentration');
  });
});

describe('computeNetworkInsights edge cases', () => {
  it('handles an empty network', () => {
    const r = computeNetworkInsights({ roots: [], nodeMap: {}, data: { config: CONFIG }, now: NOW });
    expect(r.total).toBe(0);
    expect(r.healthScore).toBe(0);
    expect(r.insights.map((c) => c.id)).toContain('empty');
  });

  it('reports nothing forgone when all levels are unlocked', () => {
    const levels = {
      1: [member('A', 'V', 2000, true, 5), member('B', 'V', 2000, true, 5), member('C', 'V', 2000, true, 5), member('E', 'V', 2000, true, 5), member('F', 'V', 2000, true, 5)],
    };
    const { roots, nodeMap } = buildDownlineTree({ levels });
    const r = computeNetworkInsights({ roots, nodeMap, data: { direct_referral_count: 10, unlocked_levels: 21, config: CONFIG }, now: NOW });
    expect(r.unlock.lockedLevels).toHaveLength(0);
    expect(r.unlock.monthlyForgone).toBe(0);
  });
});

describe('memberBadge — the viewer earns from this member, or does not', () => {
  it('an ID-inactive member reads ID Inactive even with healthy principal', () => {
    // The whole point: principal alone used to decide the badge, and since the
    // 2026-09-02 gate that is no longer what the viewer gets paid on.
    const b = memberBadge({ is_active: true, id_gated: true, id_active: false });
    expect(b.label).toBe('ID Inactive');
    expect(b.earning).toBe(false);
    expect(b.hint).toMatch(/earn nothing/i);
  });

  it('an ID-active gated member reads Active', () => {
    const b = memberBadge({ is_active: true, id_gated: true, id_active: true });
    expect(b.label).toBe('Active');
    expect(b.earning).toBe(true);
  });

  it('an exempt (pre-cutoff) member is judged on principal alone', () => {
    expect(memberBadge({ is_active: true, id_gated: false, id_active: true }).label).toBe('Active');
    expect(memberBadge({ is_active: false, id_gated: false, id_active: true }).label).toBe('Locked');
  });

  it('ID-inactive outranks Locked — it is the more specific reason', () => {
    const b = memberBadge({ is_active: false, id_gated: true, id_active: false });
    expect(b.label).toBe('ID Inactive');
  });

  it('a node with no activation fields at all still behaves as before', () => {
    expect(memberBadge({ is_active: true }).label).toBe('Active');
    expect(memberBadge({ is_active: false }).label).toBe('Locked');
    expect(memberBadge(undefined).label).toBe('Locked');
  });
});

describe('computeNetworkInsights without a config (older payload)', () => {
  it('falls back to the 21-level plan', () => {
    const levels = {
      1: [member('A', 'V', 2000, true, 5)],
      2: [member('B', 'A', 2000, true, 5)],
      3: [member('C', 'B', 2000, true, 5)],
    };
    const { roots, nodeMap } = buildDownlineTree({ levels });
    const r = computeNetworkInsights({ roots, nodeMap, data: { direct_referral_count: 1, unlocked_levels: 2 }, now: NOW });
    expect(r.maxLevel).toBe(21);
    expect(r.unlock.lockedLevels.map((l) => l.level)).toEqual([3]);
    expect(r.unlock.lockedLevels[0].percent).toBe(0.04);
    expect(r.unlock.nextStep.targetDirects).toBe(2);
  });
});

describe('memberBadge hint — referral bonus wording follows depth, not join date', () => {
  const gated = { is_active: true, id_gated: true, id_active: false };
  it('reads 3% / 2% / 1% by depth, whatever the join date', () => {
    for (const at of ['2026-09-15T00:00:00Z', '2026-10-05T00:00:00Z']) {
      expect(memberBadge({ ...gated, level: 1, created_at: at }).hint).toMatch(/receive 3% of everything they have invested from 2 Oct 2026 \(5% on anything/);
      expect(memberBadge({ ...gated, level: 2, created_at: at }).hint).toMatch(/receive 2% of everything/);
      expect(memberBadge({ ...gated, level: 3, created_at: at }).hint).toMatch(/receive 1% of everything/);
      expect(memberBadge({ ...gated, level: 4, created_at: at }).hint).toMatch(/level income/);
    }
  });
  it('unknown depth states the whole rule', () => {
    expect(memberBadge(gated).hint).toMatch(/3% to the sponsor.*5% to the sponsor/);
  });
});
