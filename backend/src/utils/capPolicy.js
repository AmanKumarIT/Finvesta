const { Decimal } = require('@prisma/client/runtime/library');

// 3X TOTAL-PAYOUT policy (single source of truth)
// Every investment funded on or after 2026-09-01 00:00:00 IST earns under the
// "3X system": that individual investment carries its own independent TOTAL
// PAYOUT budget of 3 x its amount. The 3X is INCLUSIVE OF THE PRINCIPAL — 1X is
// the invested capital coming back, 2X is profit — and the whole of it is
// delivered as daily ROI:
//
//   invest 1,000  ->  max_eligible 3,000   (TOTAL payout, principal INCLUDED)
//                     total_received 0     (grows by ROI only)
//                     daily ROI 5          (0.5% of ITS OWN amount)
//                     window 600 days      (3,000 / 5)
//                     lifetime payout 3,000 = 1,000 capital back + 2,000 profit
//
// Because the capital is returned INSIDE that stream, a 3X investment's
// principal is NEVER separately withdrawable — paying it out again would make
// the lifetime total 4X. The 200-day principal unlock is a LEGACY-only rule.
// See CapService.legacyWithdrawablePrincipal.
//
// THE POLICY IS SELECTED PER INVESTMENT, NEVER PER USER
// This is the load-bearing rule of the whole engine, and it replaced an earlier
// design that classified by User.created_at (registration date). Under that
// design an existing member's brand-new top-up inherited "legacy" forever and
// was created with no ceiling at all, which is the exact leak this file exists
// to close.
//
//   if deposit was funded BEFORE the cutoff -> LEGACY
//   else                                    -> TOPUP_3X_V1
//
// Registration date, account age, joining date, first-investment date and any
// user-level flag are IRRELEVANT. A member who registered in March 2026 keeps
// every pre-cutoff deposit permanently legacy AND puts every new top-up under
// the 3X engine. The two coexist in one account and never interact: legacy ROI
// is computed only from legacy principal, 3X ROI only from each 3X tranche.
//
// The decision is persisted on the Deposit row (`policy_version`, plus the
// `max_eligible` ceiling) at creation time. `policy_version` is immutable
// thereafter, so the ENGINE choice cannot change later because some other
// piece of user metadata changed.
//
// The SIZE of a 3X cycle is not frozen the same way (8 Oct 2026 owner call):
// an admin may recalculate a running cycle from the wallet editor
// ("Recalculate 3X cycle", AdminService.updateUserWallet RECALCULATE). That
// rewrites `cycle_amount` (the principal the cycle earns on) and
// `max_eligible` (= 3 x cycle_amount) together and keeps `total_received`, so
// ROI already paid still counts toward the new ceiling. `amount` is never
// rewritten: it stays the money actually received. Everything that asks
// "what does this cycle earn on?" reads cycleBaseOf() below; everything that
// asks "how much money came in?" (turnover, bonus, renewal requirement)
// keeps reading `amount`.
//
// `User.cap_multiplier` is a DEAD COLUMN. It is retained so historical rows
// stay readable, but nothing reads it to make a decision any more. Do not
// reintroduce a user-level cohort flag: it is precisely the bug this replaced.
//
// `User.legacy_roi_override` is NOT that bug. This file's own logic never
// reads it and remains a pure function of the deposit's funding time. The
// override is read one layer up, in CapService.depositCapFields, as an
// explicit admin-granted exception (audited, forward-only, non-inheriting —
// see the field's comment in schema.prisma). Do not fold it into this file:
// keeping it out is what lets this file go on stating, truthfully, that the
// policy is selected per investment.
//
// Timezone. The cutoff is stated in the application's official timezone, IST
// (UTC+05:30). India observes no DST, so the offset is fixed year-round and
// the boundary is a single unambiguous instant:
//
//   2026-09-01 00:00:00 IST  ==  2026-08-31 18:30:00.000 UTC
//
// The comparison is `funded_at >= CAP_CUTOFF_UTC`, precise to the millisecond,
// and the cutoff instant itself belongs to the NEW engine: an investment at
// exactly midnight IST is a 3X top-up, one 1ms earlier is legacy.

// TOTAL lifetime payout as a multiple of the invested amount, principal INCLUDED.
const CAP_MULTIPLIER = new Decimal('3');

// Human-readable form of the boundary, for logs and API responses.
const CAP_CUTOFF_IST = '2026-09-01 00:00:00';

// The same instant in UTC — this is the value actually compared against.
const CAP_CUTOFF_UTC = new Date('2026-08-31T18:30:00.000Z');

// Fallback daily ROI rate (as a PERCENT, matching SystemSetting.daily_roi_percentage)
// used only for projections when the settings row cannot be read. The real rate
// always comes from the database so an admin rate change moves every projected
// completion date with it.
const DEFAULT_DAILY_ROI_PERCENT = new Decimal('0.5');

/**
 * The immutable engine tag written to `Deposit.policy_version`.
 *
 * LEGACY      — funded before the cutoff. Uncapped, 200-day principal lock,
 *               principal separately withdrawable, unchanged forever.
 * TOPUP_3X_V1 — funded at/after the cutoff. Own 3X budget, own 600-day clock (at 0.5%),
 *               principal returned inside the payout stream and never
 *               separately withdrawable.
 */
const POLICY_VERSION = Object.freeze({
  LEGACY: 'LEGACY',
  TOPUP_3X: 'TOPUP_3X_V1',
});

/**
 * True when an investment was funded at or after the 3X cutoff.
 *
 * Takes the INVESTMENT's own timestamp — never a user's created_at. Defaults to
 * "now" when called with nothing, which is what every live creation path wants.
 *
 * Null/unparseable input resolves to the CURRENT instant rather than silently
 * falling back to legacy. After the cutoff that means an unknown timestamp is
 * treated as a 3X top-up, which is the safe direction: the alternative would
 * let a bad timestamp mint uncapped principal, which is the leak this whole
 * file exists to close.
 */
function isTopupInvestment(fundedAt) {
  let d;
  if (fundedAt === null || fundedAt === undefined) {
    d = new Date();
  } else {
    d = fundedAt instanceof Date ? fundedAt : new Date(fundedAt);
    if (Number.isNaN(d.getTime())) d = new Date();
  }
  return d.getTime() >= CAP_CUTOFF_UTC.getTime();
}

/**
 * The immutable policy version for an investment funded at `fundedAt`.
 * @returns {'LEGACY'|'TOPUP_3X_V1'}
 */
function policyVersionFor(fundedAt) {
  return isTopupInvestment(fundedAt) ? POLICY_VERSION.TOPUP_3X : POLICY_VERSION.LEGACY;
}

/** True for a Deposit row that carries its own 3X budget. */
function isTopupDeposit(deposit) {
  if (!deposit) return false;
  if (deposit.policy_version) return deposit.policy_version === POLICY_VERSION.TOPUP_3X;
  // Rows written before `policy_version` existed: the ceiling IS the marker.
  return deposit.max_eligible !== null && deposit.max_eligible !== undefined;
}

/**
 * The principal a deposit EARNS on.
 *
 * For a 3X row that is `cycle_amount`, the cycle principal, which an admin
 * recalculation may have moved away from `amount`. It falls back to `amount`
 * for a row written before the column existed (the migration backfills it, so
 * the fallback only covers a missed row). For a LEGACY row it is always
 * `amount`: legacy deposits have no cycle.
 *
 * Returns a Decimal. Pure: reads only the fields it is given.
 */
function cycleBaseOf(deposit) {
  if (!deposit) return new Decimal(0);
  const amount = new Decimal(deposit.amount ?? 0);
  if (!isTopupDeposit(deposit)) return amount;
  const cyc = deposit.cycle_amount;
  return cyc === null || cyc === undefined ? amount : new Decimal(cyc);
}

/** Total lifetime payout for an investment of `amount` — principal included. */
function maxEligibleFor(amount, multiplier = CAP_MULTIPLIER) {
  return new Decimal(amount).mul(multiplier);
}

/**
 * How many days an investment takes to pay out its full budget at a given
 * daily rate — 600 at the default 3X / 0.5%.
 *
 * Independent of the invested amount: the budget and the daily payment both
 * scale with it, so the window is purely multiplier / rate. Returns null for a
 * non-positive rate rather than dividing by zero, and callers render that as
 * "—" instead of an impossible date.
 *
 * @param {Decimal|string|number} dailyPercent e.g. 0.5 for 0.5%/day
 */
function windowDaysFor(dailyPercent, multiplier = CAP_MULTIPLIER) {
  const pct = new Decimal(dailyPercent || 0);
  if (pct.lte(0)) return null;
  return new Decimal(multiplier).div(pct.div(100));
}

module.exports = {
  CAP_MULTIPLIER,
  CAP_CUTOFF_IST,
  CAP_CUTOFF_UTC,
  DEFAULT_DAILY_ROI_PERCENT,
  POLICY_VERSION,
  isTopupInvestment,
  policyVersionFor,
  isTopupDeposit,
  cycleBaseOf,
  maxEligibleFor,
  windowDaysFor,
};
