/**
 * @file Shared display formatters for the referral / team-chart surface.
 * One implementation each, so the tree, modal, canvas and turnover table all
 * render names and money identically (kills the en-US vs en-IN drift).
 */

/**
 * Initials for an avatar. Safe against empty / whitespace-only names.
 * @param {string} name
 * @returns {string}
 */
export function getInitials(name) {
  if (!name || !name.trim()) return 'U';
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return (parts[0][0] || 'U').toUpperCase();
  return ((parts[0][0] || '') + (parts[parts.length - 1][0] || '')).toUpperCase() || 'U';
}

/**
 * Single money formatter for the whole referral surface.
 * @param {number|string} value
 * @param {{ decimals?: number }} [opts]
 * @returns {string}
 */
export function formatMoney(value, { decimals = 2 } = {}) {
  return Number(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}
