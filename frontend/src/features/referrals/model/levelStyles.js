/**
 * @file Single source of truth for per-level node styling.
 * Previously duplicated in Referrals.jsx and TeamTurnover.jsx (and a third
 * inline 3-colour scheme in the canvas).
 *
 * Depth is encoded as a coherent brand-family ramp (emerald / teal / cyan /
 * sky — the logo's green-to-blue) that darkens with depth. Every step starts
 * at shade 700 or darker so white "L{n}" text keeps AA contrast. The exact
 * level is always legible from the numeric "L{n}" badge, so colour only needs
 * to convey "deeper = darker", not 21 distinct identities.
 */
export const LEVEL_STYLES = {
  1: { bg: 'bg-emerald-700', ring: 'ring-emerald-300', border: 'border-emerald-400/50', badge: 'bg-emerald-700' },
  2: { bg: 'bg-teal-700', ring: 'ring-teal-300', border: 'border-teal-400/50', badge: 'bg-teal-700' },
  3: { bg: 'bg-cyan-700', ring: 'ring-cyan-300', border: 'border-cyan-400/50', badge: 'bg-cyan-700' },
  4: { bg: 'bg-emerald-800', ring: 'ring-emerald-300', border: 'border-emerald-400/50', badge: 'bg-emerald-800' },
  5: { bg: 'bg-teal-800', ring: 'ring-teal-300', border: 'border-teal-400/50', badge: 'bg-teal-800' },
  6: { bg: 'bg-cyan-800', ring: 'ring-cyan-300', border: 'border-cyan-400/50', badge: 'bg-cyan-800' },
  7: { bg: 'bg-sky-800', ring: 'ring-sky-300', border: 'border-sky-400/50', badge: 'bg-sky-800' },
  8: { bg: 'bg-emerald-900', ring: 'ring-emerald-300', border: 'border-emerald-400/50', badge: 'bg-emerald-900' },
  9: { bg: 'bg-teal-900', ring: 'ring-teal-300', border: 'border-teal-400/50', badge: 'bg-teal-900' },
  10: { bg: 'bg-cyan-900', ring: 'ring-cyan-300', border: 'border-cyan-400/50', badge: 'bg-cyan-900' },
  11: { bg: 'bg-sky-900', ring: 'ring-sky-300', border: 'border-sky-400/50', badge: 'bg-sky-900' },
  12: { bg: 'bg-blue-900', ring: 'ring-blue-300', border: 'border-blue-400/50', badge: 'bg-blue-900' },
  13: { bg: 'bg-emerald-950', ring: 'ring-emerald-300', border: 'border-emerald-400/50', badge: 'bg-emerald-950' },
  14: { bg: 'bg-teal-950', ring: 'ring-teal-300', border: 'border-teal-400/50', badge: 'bg-teal-950' },
  15: { bg: 'bg-cyan-950', ring: 'ring-cyan-300', border: 'border-cyan-400/50', badge: 'bg-cyan-950' },
  16: { bg: 'bg-sky-950', ring: 'ring-sky-300', border: 'border-sky-400/50', badge: 'bg-sky-950' },
  17: { bg: 'bg-blue-950', ring: 'ring-blue-300', border: 'border-blue-400/50', badge: 'bg-blue-950' },
  18: { bg: 'bg-emerald-950', ring: 'ring-emerald-300', border: 'border-emerald-400/50', badge: 'bg-emerald-950' },
  19: { bg: 'bg-teal-950', ring: 'ring-teal-300', border: 'border-teal-400/50', badge: 'bg-teal-950' },
  20: { bg: 'bg-cyan-950', ring: 'ring-cyan-300', border: 'border-cyan-400/50', badge: 'bg-cyan-950' },
  21: { bg: 'bg-sky-950', ring: 'ring-sky-300', border: 'border-sky-400/50', badge: 'bg-sky-950' },
};

/**
 * Levels past the commission ladder still carry real turnover, so they are
 * shown — but in neutral slate rather than the brand ramp. The ramp reads as
 * "this is where you earn"; extending it downward would imply commission that
 * isn't paid. Deliberately flat: beyond the ladder, depth carries no meaning
 * worth encoding in colour.
 */
export const BEYOND_COMMISSION_STYLE = {
  bg: 'bg-slate-600',
  ring: 'ring-slate-400',
  border: 'border-slate-500/50',
  badge: 'bg-slate-600',
};

/**
 * Deepest level that pays commission (11 until 2 Oct 2026, 21 since). The API
 * echoes this as `commissionMaxLevel` (team turnover) and `config.max_level`
 * (referral tree); prefer those — this is the fallback for an older payload.
 */
export const COMMISSION_MAX_LEVEL = 21;

/**
 * Safe lookup. Levels past the commission ladder get the neutral style.
 * A caller holding the API's ladder depth passes it as `commissionMax`.
 */
export function levelStyle(level, commissionMax = COMMISSION_MAX_LEVEL) {
  const max = Number(commissionMax) || COMMISSION_MAX_LEVEL;
  if (Number(level) > max) return BEYOND_COMMISSION_STYLE;
  return LEVEL_STYLES[level] || LEVEL_STYLES[3];
}

export default LEVEL_STYLES;
