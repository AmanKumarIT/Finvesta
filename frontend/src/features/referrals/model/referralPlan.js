/**
 * @file Display-side copy of the referral plan (owner-approved 1 Oct 2026).
 *
 * The SERVER pays; nothing here computes money. These numbers exist so the UI
 * can (a) fall back sensibly when an older /referral/tree payload lacks
 * `config`, and (b) word the referral bonus correctly. The backend source of
 * truth is backend/src/utils/activationPolicy.js + the commission config.
 *
 *   Level income: max level 21. L1 25%, L2-L16 4% each, L17-L21 3% each of the
 *   downline member's ROI.
 *   Unlock: 0 directs -> 0 levels; 1-4 -> 2 x directs; 5 -> 11; each further
 *   direct +2 levels, capped at 21 (10 directs).
 *   Referral bonus on a deposit (owner, 6 Oct 2026 — the join date does not
 *   matter): every deposit from 2 Oct 2026 IST pays 3% to the sponsor, 2% to
 *   the sponsor's sponsor and 1% to the third upline. Money deposited before
 *   2 Oct 2026 paid 5% to the sponsor only.
 */
import { COMMISSION_MAX_LEVEL } from './levelStyles';

export const MAX_LEVEL = COMMISSION_MAX_LEVEL;

/** Levels unlocked by `directs` direct referrals. */
export function unlockedLevelsFor(directs) {
  const d = Math.max(0, Math.floor(Number(directs) || 0));
  if (d === 0) return 0;
  if (d <= 4) return 2 * d;
  return Math.min(MAX_LEVEL, 11 + 2 * (d - 5));
}

/** Fewest directs that unlock `level` — the inverse of unlockedLevelsFor. */
export function directsForLevel(level) {
  for (let d = 1; d <= MAX_LEVEL; d += 1) {
    if (unlockedLevelsFor(d) >= level) return d;
  }
  return Infinity;
}

/** Fallback for `config.directs_for_level` (index 0 = L1). */
export const DEFAULT_DIRECTS_FOR_LEVEL = Array.from({ length: MAX_LEVEL }, (_, i) => directsForLevel(i + 1));

/** Fallback for `config.level_percents` (fractions, index 0 = L1). */
export const DEFAULT_LEVEL_PERCENTS = Array.from({ length: MAX_LEVEL }, (_, i) => {
  const level = i + 1;
  if (level === 1) return 0.25;
  if (level <= 16) return 0.04;
  return 0.03;
});

/** 2 Oct 2026 00:00 IST. Deposits funded at/after this pay the 3/2/1 split. */
export const REFERRAL_SPLIT_CUTOFF_UTC = '2026-10-01T18:30:00.000Z';
const CUTOFF_MS = Date.parse(REFERRAL_SPLIT_CUTOFF_UTC);

/**
 * true = a deposit funded at this instant pays the split, false = legacy 5%,
 * null = date unknown. Keyed to the DEPOSIT, never the member's join date.
 */
export function isSplitDeposit(fundedAt) {
  if (!fundedAt) return null;
  const t = new Date(fundedAt).getTime();
  if (Number.isNaN(t)) return null;
  return t >= CUTOFF_MS;
}

/**
 * What the viewer receives as referral bonus on a NEW deposit by a downline
 * member `level` steps below them — the same for every member, whatever their
 * join date. 0 = no referral bonus at that depth (level income only).
 * null = level unknown.
 */
export function referralBonusShare(level) {
  const L = Number(level);
  if (!Number.isFinite(L) || L < 1) return null;
  return [0.03, 0.02, 0.01][L - 1] ?? 0;
}

/** Every transaction type that is a referral (direct) bonus. */
export const DIRECT_BONUS_TYPES = Object.freeze(['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);

/** One-line plan summary for help text. */
export const REFERRAL_BONUS_SUMMARY =
  'on every deposit from 2 Oct 2026, 3% to the sponsor plus 2% and 1% to the next two members above them; deposits before 2 Oct 2026 paid 5% to the sponsor';
