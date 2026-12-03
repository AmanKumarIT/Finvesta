import { describe, it, expect } from 'vitest';
import { formatMonthLabel, resolvePeriod, buildTrendRows, ALL_TIME } from './turnoverPeriods';

/** Minimal month entry in the shape the API returns. */
function month(key, totalTurnover, extra = {}) {
  return {
    month: key,
    startsAt: `${key}-01T00:00:00.000Z`,
    selfDeposit: 0,
    teamDeposit: totalTurnover,
    totalTurnover,
    newMembers: 0,
    levelBreakdown: [{ level: 1, memberCount: 0, totalDeposit: totalTurnover }],
    ...extra,
  };
}

const DATA = {
  selfDeposit: 8000,
  teamDeposit: 1483,
  totalTurnover: 9483,
  memberCount: 4,
  levelBreakdown: [{ level: 1, memberCount: 2, totalDeposit: 1383 }],
  months: [
    month('2026-08', 1602, { selfDeposit: 1000, teamDeposit: 602, newMembers: 2 }),
    month('2026-07', 2081, { selfDeposit: 2000, teamDeposit: 81, newMembers: 1 }),
    month('2026-06', 800, { teamDeposit: 800, newMembers: 1 }),
    month('2026-05', 0),
  ],
};

describe('formatMonthLabel', () => {
  it('renders a YYYY-MM key as a short month and year', () => {
    expect(formatMonthLabel('2026-08')).toBe('Aug 2026');
    expect(formatMonthLabel('2026-01')).toBe('Jan 2026');
    expect(formatMonthLabel('2026-12')).toBe('Dec 2026');
  });

  // Parsing '2026-08' with Date() yields UTC midnight, which formats as the
  // PREVIOUS month for anyone west of UTC. The lookup must be purely textual.
  it('does not shift month with the viewer timezone', () => {
    expect(formatMonthLabel('2026-01')).toBe('Jan 2026');
    expect(formatMonthLabel('2025-12')).toBe('Dec 2025');
  });

  it('returns an empty string for malformed input', () => {
    expect(formatMonthLabel('')).toBe('');
    expect(formatMonthLabel(null)).toBe('');
    expect(formatMonthLabel('2026-13')).toBe('');
    expect(formatMonthLabel('2026-00')).toBe('');
    expect(formatMonthLabel('nonsense')).toBe('');
  });
});

describe('resolvePeriod', () => {
  it('returns the all-time window', () => {
    const w = resolvePeriod(DATA, ALL_TIME);
    expect(w.isAllTime).toBe(true);
    expect(w.totalTurnover).toBe(9483);
    expect(w.selfDeposit).toBe(8000);
    expect(w.memberCount).toBe(4);
    expect(w.memberLabel).toBe('Team Members');
    expect(w.levelBreakdown).toEqual(DATA.levelBreakdown);
  });

  it('resolves the current month', () => {
    const w = resolvePeriod(DATA, '2026-08');
    expect(w.isAllTime).toBe(false);
    expect(w.totalTurnover).toBe(1602);
    expect(w.selfDeposit).toBe(1000);
    expect(w.label).toBe('Aug 2026');
  });

  // Under a month, the members card answers a different question, so it needs
  // a different label — otherwise "2" reads as total team size.
  it('reports new members rather than team size under a month', () => {
    const w = resolvePeriod(DATA, '2026-08');
    expect(w.memberCount).toBe(2);
    expect(w.memberLabel).toBe('New Members');
  });

  it('resolves an older month picked from the trend', () => {
    const w = resolvePeriod(DATA, '2026-06');
    expect(w.totalTurnover).toBe(800);
    expect(w.label).toBe('Jun 2026');
  });

  it('falls back to all-time for a month outside the window', () => {
    const w = resolvePeriod(DATA, '2019-03');
    expect(w.isAllTime).toBe(true);
    expect(w.totalTurnover).toBe(9483);
  });

  it('falls back to all-time when months are missing', () => {
    const w = resolvePeriod({ ...DATA, months: undefined }, '2026-08');
    expect(w.isAllTime).toBe(true);
  });

  it('survives a null payload', () => {
    const w = resolvePeriod(null, ALL_TIME);
    expect(w.totalTurnover).toBe(0);
    expect(w.memberCount).toBe(0);
    expect(w.levelBreakdown).toEqual([]);
  });

  it('reports a zero month as empty without claiming the team is empty', () => {
    const w = resolvePeriod(DATA, '2026-05');
    expect(w.totalTurnover).toBe(0);
    expect(w.isEmpty).toBe(true);
    // all-time team still exists — the UI must not show "no team yet" here
    expect(resolvePeriod(DATA, ALL_TIME).isEmpty).toBe(false);
  });
});

describe('buildTrendRows', () => {
  it('returns one row per month, newest first', () => {
    const rows = buildTrendRows(DATA.months);
    expect(rows.map((r) => r.month)).toEqual(['2026-08', '2026-07', '2026-06', '2026-05']);
    expect(rows[0].label).toBe('Aug 2026');
  });

  // Months arrive newest-first, so the comparison baseline is the NEXT index.
  it('computes month-over-month change against the following entry', () => {
    const rows = buildTrendRows([month('2026-08', 150), month('2026-07', 100)]);
    expect(rows[0].deltaPercent).toBe(50);
  });

  it('reports a decline as a negative change', () => {
    const rows = buildTrendRows([month('2026-08', 75), month('2026-07', 100)]);
    expect(rows[0].deltaPercent).toBe(-25);
  });

  it('reports a drop to zero as -100%', () => {
    const rows = buildTrendRows([month('2026-08', 0), month('2026-07', 100)]);
    expect(rows[0].deltaPercent).toBe(-100);
  });

  it('leaves change undefined when the baseline month is zero', () => {
    const rows = buildTrendRows([month('2026-08', 500), month('2026-07', 0)]);
    expect(rows[0].deltaPercent).toBeNull();
  });

  it('leaves change undefined for the oldest month', () => {
    const rows = buildTrendRows(DATA.months);
    expect(rows[rows.length - 1].deltaPercent).toBeNull();
  });

  it('scales bars against the largest month', () => {
    const rows = buildTrendRows(DATA.months);
    const max = rows.find((r) => r.month === '2026-07');
    expect(max.ratio).toBe(1);
    expect(rows.find((r) => r.month === '2026-06').ratio).toBeCloseTo(800 / 2081, 5);
    expect(rows.find((r) => r.month === '2026-05').ratio).toBe(0);
  });

  it('gives every bar a zero ratio when no month has turnover', () => {
    const rows = buildTrendRows([month('2026-08', 0), month('2026-07', 0)]);
    expect(rows.every((r) => r.ratio === 0)).toBe(true);
  });

  it('returns an empty array for missing input', () => {
    expect(buildTrendRows(undefined)).toEqual([]);
    expect(buildTrendRows([])).toEqual([]);
  });
});
