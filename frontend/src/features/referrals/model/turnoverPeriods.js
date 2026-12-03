/**
 * @file Period selection and trend maths for the Team Turnover view.
 *
 * Kept out of the component so it can be unit-tested: the backend has no test
 * runner, so this module carries the automated coverage for the monthly
 * turnover feature. The API hands back all-time figures plus a `months` array
 * (12 IST calendar months, newest first, zero-filled); everything here turns
 * that into exactly what the UI renders.
 */

/** Sentinel for the unfiltered window. Not a valid 'YYYY-MM' key. */
export const ALL_TIME = 'all';

const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const EMPTY_WINDOW = {
  key: ALL_TIME,
  label: 'All time',
  isAllTime: true,
  isEmpty: true,
  selfDeposit: 0,
  teamDeposit: 0,
  totalTurnover: 0,
  memberCount: 0,
  memberLabel: 'Team Members',
  levelBreakdown: [],
};

/**
 * '2026-08' → 'Aug 2026'.
 *
 * Deliberately textual: `new Date('2026-08')` parses as UTC midnight, so a
 * viewer west of UTC would see the previous month. Returns '' for anything
 * that isn't a well-formed key.
 *
 * @param {string} key
 * @returns {string}
 */
export function formatMonthLabel(key) {
  if (typeof key !== 'string') return '';
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match) return '';
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) return '';
  return `${MONTH_NAMES[monthIndex]} ${match[1]}`;
}

/**
 * Collapse a selection — ALL_TIME or a 'YYYY-MM' key — into the single window
 * object the UI renders. Unknown keys and missing data fall back to all-time
 * rather than rendering blanks, so a stale URL or an empty payload degrades to
 * the view the page had before this feature existed.
 *
 * @param {object|null} data  the team-turnover API payload
 * @param {string} selection  ALL_TIME or a 'YYYY-MM' key
 */
export function resolvePeriod(data, selection) {
  if (!data) return EMPTY_WINDOW;

  const allTime = {
    key: ALL_TIME,
    label: 'All time',
    isAllTime: true,
    // "Empty" all-time keys off team size, not money: a user with no downline
    // has nothing to show even if they deposited themselves.
    isEmpty: Number(data.memberCount || 0) === 0,
    selfDeposit: Number(data.selfDeposit || 0),
    teamDeposit: Number(data.teamDeposit || 0),
    totalTurnover: Number(data.totalTurnover || 0),
    memberCount: Number(data.memberCount || 0),
    memberLabel: 'Team Members',
    levelBreakdown: data.levelBreakdown || [],
  };

  if (!selection || selection === ALL_TIME) return allTime;

  const entry = (data.months || []).find((m) => m.month === selection);
  if (!entry) return allTime;

  return {
    key: entry.month,
    label: formatMonthLabel(entry.month),
    isAllTime: false,
    // Within a month, "empty" means no money moved — the team may well exist.
    isEmpty: Number(entry.totalTurnover || 0) === 0,
    selfDeposit: Number(entry.selfDeposit || 0),
    teamDeposit: Number(entry.teamDeposit || 0),
    totalTurnover: Number(entry.totalTurnover || 0),
    memberCount: Number(entry.newMembers || 0),
    memberLabel: 'New Members',
    levelBreakdown: entry.levelBreakdown || [],
  };
}

/**
 * Rows for the trend list: label, amount, a bar ratio scaled to the biggest
 * month, and the change against the preceding month.
 *
 * `deltaPercent` is null where no honest percentage exists — the oldest month
 * in the window has no baseline, and a jump from zero has no meaningful
 * denominator. The UI renders those as '—' rather than inventing +100%.
 *
 * @param {Array<object>} months  newest-first, as returned by the API
 */
export function buildTrendRows(months) {
  if (!Array.isArray(months) || months.length === 0) return [];

  const amounts = months.map((m) => Number(m.totalTurnover || 0));
  const max = Math.max(...amounts);

  return months.map((m, i) => {
    const total = amounts[i];
    // Newest-first, so the preceding calendar month sits at the NEXT index.
    const previous = i + 1 < amounts.length ? amounts[i + 1] : null;
    const deltaPercent =
      previous === null || previous === 0 ? null : ((total - previous) / previous) * 100;

    return {
      month: m.month,
      label: formatMonthLabel(m.month),
      totalTurnover: total,
      ratio: max > 0 ? total / max : 0,
      deltaPercent,
    };
  });
}
