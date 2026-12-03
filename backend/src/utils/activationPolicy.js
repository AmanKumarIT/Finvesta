const { Decimal } = require('@prisma/client/runtime/library');
const { CAP_CUTOFF_UTC, isTopupInvestment } = require('./capPolicy');

// Shopping-activation policy (single source of truth)
// Design: docs/specs/2026-09-01-shopping-activation-and-commerce-integration.md
// Two separate rules live here, and they gate DIFFERENT things:
//
// 1. MINIMUM TOP-UP. Every investment FUNDED at/after the cutoff must be at
//    least ₹10,000. Applies to EVERY member — old or new, and regardless of
//    any admin override on their account — because the floor is about the size
//    of new money entering, not about which engine pays it out. Enforced at
//    submission AND at the authoritative credit, on every principal-creating
//    path. The one exemption is money funded BEFORE the cutoff — i.e.
//    retroactive backfills stamped with a historical instant — which cannot
//    meaningfully meet a 2026 minimum. assertMinTopup therefore tests the
//    funding instant directly and never a policy version; see the note on that
//    function for why it must not become User.legacy_roi_override-aware.
//
// 2. ACTIVATION GATE. An account REGISTERED at/after the cutoff is INACTIVE
//    until it has ₹2,000 of shopping approved by an admin from an uploaded
//    bill. Being inactive now costs two things, not one:
//      (a) the member cannot withdraw from any wallet, and
//      (b) their SPONSOR earns nothing from them — no direct bonus on their
//          deposits (5%, or the 3/2/1 split for deposits funded from
//          2 Oct 2026), no L1–L21 level income on their ROI.
//    (b) REVERSES owner decision D3/D5, which used to let income accrue and
//    gated only the exit. Withheld LEVEL income is forfeited, not accrued.
//    The withheld 5% DIRECT bonus is different (owner rule, 2026-09-03): it is
//    deferred, and the transaction that activates the ID pays the sponsor 5%
//    of every deposit the member made while inactive — see
//    ActivationService._payDirectBonusOnPriorDeposits.
//    Members registered before the cutoff are exempt by construction — the gate
//    derives from User.created_at at check time and stores no account flag, so
//    it cannot leak into deposit classification. That exemption is the owner's
//    explicit choice: the existing book keeps withdrawing and keeps earning.
//
// The registration-date read here is deliberate and owner-chosen (decision
// D4): it decides WHO MUST SHOP, never which engine a deposit uses. Deposit
// classification remains per-deposit in capPolicy.js — do not blur the two.
//
// Both rules are env-switchable, read per call like WITHDRAWAL_APPROVAL_FREEZE
// (a Railway change takes effect without a restart), with OPPOSITE failure
// directions, each the safe one for what the flag does:
//
//   MIN_TOPUP_ENFORCEMENT       default ON;  unrecognised value → ON (warn).
//     Failing ON merely rejects an under-sized top-up — annoying, reversible.
//     Failing OFF would let sub-minimum principal in, which cannot be undone.
//
//   SHOPPING_ACTIVATION_ENFORCEMENT  default ON; unrecognised → OFF (warn).
//     Failing OFF merely lets a gated member withdraw — the pre-feature
//     behaviour. Failing ON on the strength of a typo would lock members'
//     money, which is the one thing a config mistake must never do.

const OFF_VALUES = ['off', 'none', 'false', '0', 'no', 'disabled'];
const ON_VALUES = ['', 'on', 'true', '1', 'yes', 'enabled'];

// ₹10,000 — compared with Decimal, never floats. ₹9,999.99 is rejected.
const MIN_TOPUP_RUPEES = new Decimal('10000');

// ₹2,000 of approved shopping activates an ID.
//
// TWO UNITS, ONE NUMBER. Bills are money like everything else in this codebase
// — Decimal rupees — so RUPEES is what the activation decision and the sponsor's
// 10% are computed in. The paise form survives only for the Store's
// integer-paise order feed, which still records shopping history but no longer
// decides anything. Derived, never re-typed, so the two can not drift apart.
const SHOPPING_REQUIRED_PAISE = 200000;
const SHOPPING_REQUIRED_RUPEES = new Decimal(SHOPPING_REQUIRED_PAISE).div(100);

// Sponsor's instant commission when their direct activates (owner rule,
// 2026-09-01; re-based on the approved bill, 2026-09-02): 10% of the amount an
// ADMIN VERIFIED on the bills, at the moment the account first ACTIVATES. Never
// the amount the member claimed — otherwise a member could type any figure and
// mint their sponsor a commission out of it. Paid exactly once per activated
// member, into the sponsor's REFERRAL wallet, only while the sponsor is an
// active member — the same eligibility rule every other direct bonus uses.
const ACTIVATION_SPONSOR_BONUS_RATE = new Decimal('0.10');

// The LEGACY direct referral bonus: 5% of each deposit a direct makes, into the
// sponsor's REFERRAL wallet. Still the whole rule for money FUNDED before
// REFERRAL_SPLIT_CUTOFF_UTC; see directBonusSplitForDeposit for everything after.
const DIRECT_BONUS_RATE = new Decimal('0.05');

// Registration cutoff for the withdrawal gate — the SAME instant as the
// deposit-policy cutoff, reused so there is exactly one boundary in the system.
const GATE_REGISTRATION_CUTOFF_UTC = CAP_CUTOFF_UTC;

// Direct referral bonus split (owner decision 2026-10-01, re-keyed 2026-10-06)
// WHO PAYS WHAT is decided by the DEPOSIT's funding instant
// (Deposit.funds_received_at, else created_at) — NOT by when the member
// registered. Owner, 6 Oct 2026: "Registered date doesn't matter. From the
// date this update was made every bonus will be in the form of 3-2-1." Until
// then it was keyed to User.created_at, so an old ID's top-up after 2 Oct still
// paid 5% to the sponsor only.
//
//   funded before 2 Oct 2026 00:00 IST (LEGACY)
//     5% to the sponsor only, type DIRECT_BONUS — exactly as before. This
//     covers deferred bonuses on old deposits settled at activation, and the
//     ADMIN_RETROACTIVE backfill (stamped in the year 2000).
//
//   funded at/after it (SPLIT), whatever the member's registration date
//     6% in total, walked up the sponsor chain:
//       hop 1  sponsor            3%  DIRECT_BONUS     (same type, so every
//                                                     idempotency check and
//                                                     export keeps working)
//       hop 2  sponsor's sponsor  2%  DIRECT_BONUS_L2
//       hop 3  third upline       1%  DIRECT_BONUS_L3
//
// Recipients are paid whether or not their own ID is active (owner rule,
// 2026-10-01). Only a recipient with no wallet is SKIPPED — never rolled up
// to anyone else — and the walk still continues to the next hop. A chain shorter than three hops just
// stops. The payer itself lives in services/DirectBonusService.js; every door
// that pays a direct bonus goes through it, so this table is the whole rule.
//
// Unknown funding instant (null / unreadable) => LEGACY. That is the shape the
// system already pays, and it is the conservative direction: the 5% legacy
// bonus goes to one already-known sponsor rather than fanning a split out to
// two further accounts on the strength of a missing field.
//
// A deposit funded after the cutoff that was ALREADY paid 5% under the old
// registration-date rule (old IDs' top-ups, 2-6 Oct) is left as paid: the
// payer reads a hop-1 row above 4% as "settled at the legacy rate" and never
// adds hops 2 and 3 on top (see DirectBonusService.isLegacyRateHop1).
const REFERRAL_SPLIT_CUTOFF_IST = '2026-10-02 00:00:00';
const REFERRAL_SPLIT_CUTOFF_UTC = new Date('2026-10-01T18:30:00.000Z');

const LEGACY_DIRECT_BONUS_SPLIT = Object.freeze([
  Object.freeze({ hop: 1, type: 'DIRECT_BONUS', rate: DIRECT_BONUS_RATE, label: 'Direct referral bonus' }),
]);

const SPLIT_DIRECT_BONUS_SPLIT = Object.freeze([
  Object.freeze({ hop: 1, type: 'DIRECT_BONUS', rate: new Decimal('0.03'), label: 'Direct referral bonus' }),
  Object.freeze({ hop: 2, type: 'DIRECT_BONUS_L2', rate: new Decimal('0.02'), label: 'Level-2 referral bonus' }),
  Object.freeze({ hop: 3, type: 'DIRECT_BONUS_L3', rate: new Decimal('0.01'), label: 'Level-3 referral bonus' }),
]);

// Every transaction type the direct-bonus payer can write. Reports, charts and
// export filters read THIS list (directly or via CommissionService's
// SPONSOR_INCOME_TYPES) — never spell the types out again elsewhere.
const DIRECT_BONUS_TYPES = Object.freeze(['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3']);

/**
 * True when money funded at this instant pays the 3/2/1 split.
 * Null/undefined/unreadable => false (legacy 5%) — see above.
 *
 * (Named for its original use — the member's registration instant. It is now
 * fed the DEPOSIT's funding instant; see directBonusSplitForDeposit.)
 */
function isSplitReferralRegistration(createdAt) {
  if (createdAt === null || createdAt === undefined) return false;
  const d = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (Number.isNaN(d.getTime())) return false;
  return d.getTime() >= REFERRAL_SPLIT_CUTOFF_UTC.getTime();
}

/**
 * The hop table to pay on a deposit by a member registered at `createdAt`.
 * Returns a frozen array of { hop, type, rate (Decimal), label }.
 */
function directBonusSplitFor(createdAt) {
  return isSplitReferralRegistration(createdAt) ? SPLIT_DIRECT_BONUS_SPLIT : LEGACY_DIRECT_BONUS_SPLIT;
}

/** The instant a deposit's money arrived: funds_received_at, else created_at. */
function depositFundedAt(deposit) {
  if (!deposit) return null;
  return deposit.funds_received_at || deposit.created_at || null;
}

/** True when this deposit pays the 3/2/1 split (funded from 2 Oct 2026 IST). */
function isSplitDeposit(deposit) {
  return isSplitReferralRegistration(depositFundedAt(deposit));
}

/**
 * THE rule: the hop table to pay on one deposit, from its funding instant.
 * `deposit` is { funds_received_at?, created_at? }.
 */
function directBonusSplitForDeposit(deposit) {
  return directBonusSplitFor(depositFundedAt(deposit));
}

function minTopupEnforced() {
  const raw = String(process.env.MIN_TOPUP_ENFORCEMENT ?? '').trim().toLowerCase();
  if (ON_VALUES.includes(raw)) return true;
  if (OFF_VALUES.includes(raw)) return false;
  console.warn(
    `[ACTIVATION] Unrecognised MIN_TOPUP_ENFORCEMENT="${process.env.MIN_TOPUP_ENFORCEMENT}". ` +
    'Expected on/off. Treating as ON — the ₹10,000 minimum stays enforced.'
  );
  return true;
}

function activationEnforced() {
  const raw = String(process.env.SHOPPING_ACTIVATION_ENFORCEMENT ?? '').trim().toLowerCase();
  if (ON_VALUES.includes(raw)) return true;
  if (OFF_VALUES.includes(raw)) return false;
  console.warn(
    `[ACTIVATION] Unrecognised SHOPPING_ACTIVATION_ENFORCEMENT="${process.env.SHOPPING_ACTIVATION_ENFORCEMENT}". ` +
    'Expected on/off. Treating as OFF — withdrawals are NOT gated on a typo.'
  );
  return false;
}

/**
 * True when this registration instant puts the account under the shopping
 * gate. Reads the instant it is handed — never a user-level stored flag.
 */
function isGatedRegistration(createdAt) {
  const d = createdAt instanceof Date ? createdAt : new Date(createdAt);
  if (Number.isNaN(d.getTime())) return false; // unreadable → do not lock money
  return d.getTime() >= GATE_REGISTRATION_CUTOFF_UTC.getTime();
}

/**
 * Enforce the ₹10,000 minimum on one principal-creating write.
 *
 * `amount` is the FINAL amount actually being credited (not what the member
 * typed), `fundedAt` the funding instant of the money being credited. Amounts
 * are compared with Decimal; two smaller payments are never aggregated because
 * every call validates one write in isolation.
 *
 * ── The exemption is about the MONEY'S AGE, not about a policy version ──
 * This asks `isTopupInvestment(fundedAt)` — "is this money arriving at/after
 * the cutoff?" — and deliberately does NOT ask which engine the deposit will
 * be stamped with. The two questions used to have the same answer, so this
 * used to be written as `policyVersionFor(fundedAt) !== TOPUP_3X`. Since
 * User.legacy_roi_override exists they can differ, and routing this rule
 * through a policy version would have made the minimum quietly inherit a
 * second, user-level input it was never meant to have.
 *
 * The only thing the exemption is FOR is retroactive backfills — money stamped
 * with a historical funding instant (AdminService's LEGACY_BACKFILL_AT, the
 * year 2000), which cannot meaningfully meet a minimum set in 2026. That is
 * what the header means by "Never applies to LEGACY-classified money
 * (retroactive backfills)".
 *
 * DO NOT make this override-aware. Granting a member the legacy ROI engine
 * says what their deposits EARN; it says nothing about how small a deposit
 * may be. Letting the override waive the floor would combine the two most
 * generous settings in the system — an uncapped payout stream opened by a
 * deposit below the minimum — which is money OUT on the strength of a flag,
 * the exact direction MIN_TOPUP_ENFORCEMENT is documented to fail away from.
 * An override member is still held to the ₹10,000 floor, by design; see
 * CapService.depositCapFields for the engine side of the same decision.
 *
 * @param {Decimal|string|number} amount
 * @param {Date} fundedAt
 * @param {string} [pathLabel] which door, for the error/log line
 */
function assertMinTopup(amount, fundedAt, pathLabel = 'top-up') {
  if (!minTopupEnforced()) return;
  if (!isTopupInvestment(fundedAt)) return;

  const amt = new Decimal(amount || 0);
  if (amt.gte(MIN_TOPUP_RUPEES)) return;

  const err = new Error(
    `Minimum top-up is ₹${MIN_TOPUP_RUPEES.toFixed(0)}. ` +
    `This ${pathLabel} of ₹${amt.toFixed(2)} is below the minimum and was not credited. ` +
    'Smaller payments cannot be combined to reach it.'
  );
  err.status = 400;
  err.code = 'MIN_TOPUP_10000';
  err.isOperational = true;
  throw err;
}

module.exports = {
  MIN_TOPUP_RUPEES,
  SHOPPING_REQUIRED_PAISE,
  SHOPPING_REQUIRED_RUPEES,
  ACTIVATION_SPONSOR_BONUS_RATE,
  DIRECT_BONUS_RATE,
  GATE_REGISTRATION_CUTOFF_UTC,
  REFERRAL_SPLIT_CUTOFF_IST,
  REFERRAL_SPLIT_CUTOFF_UTC,
  LEGACY_DIRECT_BONUS_SPLIT,
  SPLIT_DIRECT_BONUS_SPLIT,
  DIRECT_BONUS_TYPES,
  minTopupEnforced,
  activationEnforced,
  isGatedRegistration,
  isSplitReferralRegistration,
  directBonusSplitFor,
  depositFundedAt,
  isSplitDeposit,
  directBonusSplitForDeposit,
  assertMinTopup,
};
