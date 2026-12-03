/**
 * @file Per-level series colours for the stacked commission charts.
 *
 * Was copy-pasted as an 11-entry array into three charts; the ladder is 21
 * levels since 2 Oct 2026, so the palette lives here once. L1-L11 keep their
 * old colours (members and admins are used to them); L12-L21 are lighter /
 * neighbouring tints of the same family. Blue (#3b82f6, the referral-bonus
 * series) and emerald (#10b981, ROI) are deliberately absent.
 */
import { COMMISSION_MAX_LEVEL } from '../../features/referrals/model/levelStyles';

export const LEVEL_COLORS = [
  // L1-L11 (unchanged)
  '#f59e0b', '#8b5cf6', '#ec4899', '#0ea5e9', '#a855f7', '#14b8a6',
  '#fb7185', '#84cc16', '#e879f9', '#06b6d4', '#d97706',
  // L12-L21
  '#f97316', '#6366f1', '#eab308', '#f472b6', '#2dd4bf',
  '#c084fc', '#ef4444', '#a3e635', '#fdba74', '#67e8f9',
];

/** Colour of the series that carries every referral (direct) bonus type. */
export const DIRECT_BONUS_COLOR = '#3b82f6';

/** [{ key: 'l1', color }, …, { key: 'lN', color }] for N = maxLevel. */
export function levelSeries(maxLevel = COMMISSION_MAX_LEVEL) {
  return Array.from({ length: maxLevel }, (_, idx) => ({
    key: `l${idx + 1}`,
    color: LEVEL_COLORS[idx % LEVEL_COLORS.length],
  }));
}
