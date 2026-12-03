/**
 * Admin principal edits (owner decision, 15 Oct 2026):
 *   - a principal RAISE is always an investment — a Top-up: new deposit plus
 *     the 3/2/1 referral bonus, exactly like a member's own top-up. Correction
 *     and Recalculate only ever LOWER principal (or, Recalculate with the
 *     amount unchanged, re-sync the 3X cycle); the server answers 400 to a
 *     raise in either.
 *   - a principal CUT, in any mode, is booked as an approved principal
 *     withdrawal (Withdrawal.source 'ADMIN', no UPI) and never touches the
 *     uplines' direct income.
 *
 * Pure helpers so the wording and the rules can be unit-tested.
 */
import Rupee from './rupee';

/** True when the editor would raise principal in a mode that is not Top-up. */
export function raiseOutsideTopup(mode, loadedPrincipal, nextPrincipal) {
  const before = Number(loadedPrincipal ?? 0);
  const after = Number(nextPrincipal);
  if (!Number.isFinite(after) || !Number.isFinite(before)) return false;
  return (mode || 'TOPUP') !== 'TOPUP' && after > before;
}

export const RAISE_NEEDS_TOPUP = 'An increase in principal is always an investment (deposit + referral bonus) — choose Top-up. '
  + 'Correction and Recalculate only lower principal.';

/**
 * Mode the editor pre-selects for the principal the admin just typed, used
 * until the admin picks a mode by hand. A raise (or no change) is a Top-up.
 * A cut on a member with a running 3X cycle defaults to Recalculate 3X
 * cycle: the server refuses a Top-up-mode cut on a 3X member (capital paid
 * out past the cap, 400) and Recalculate is the mode that rebases the running
 * cycle and books the cut as a principal withdrawal — what the editor did for
 * such members until 16 Oct 2026, when Top-up became the default for raises.
 * A cut on anyone else stays a Top-up-mode cut. `threeX` is
 * GET /admin/users/:id → three_x_cycle.
 */
export function defaultPrincipalMode(loadedPrincipal, nextPrincipal, threeX) {
  if (!isCut(loadedPrincipal, nextPrincipal)) return 'TOPUP';
  return Number(threeX?.open_cycles) > 0 ? 'RECALCULATE' : 'TOPUP';
}

// A typed amount below the loaded principal. An empty field (the admin is
// still typing) is not a cut: Number('') would read as 0.
const isCut = (loadedPrincipal, nextPrincipal) => {
  if (String(nextPrincipal ?? '').trim() === '') return false;
  const before = Number(loadedPrincipal ?? 0);
  const after = Number(nextPrincipal);
  return Number.isFinite(after) && Number.isFinite(before) && after < before;
};

/** A member the 3X payout cap applies to: any 3X cycle, running or finished. */
export const underThreeXCap = (threeX) => Number(threeX?.open_cycles) > 0 || Number(threeX?.finished_cycle_principal) > 0;

/**
 * Note for a Top-up-mode cut on a member under the 3X cap; null otherwise.
 * Since 19 Oct 2026 the server no longer refuses such a cut: it saves it as
 * Recalculate 3X cycle (running cycle) or a Correction (every cycle
 * finished), so the member is never paid past 3X. Mirrors the server so the
 * admin reads what will happen before Save.
 */
export function topupCutBlockedHint(mode, loadedPrincipal, nextPrincipal, threeX, overrideCap) {
  if ((mode || 'TOPUP') !== 'TOPUP' || overrideCap) return null;
  if (!isCut(loadedPrincipal, nextPrincipal) || !underThreeXCap(threeX)) return null;
  const running = Number(threeX?.open_cycles) > 0;
  return 'This member is under the 3X payout cap, so this cut will be saved as '
    + (running
      ? 'Recalculate 3X cycle (the running cycle is rebased to the new principal). '
      : 'a Correction (nothing is paid out). ')
    + 'The amount taken out is recorded as a principal withdrawal and uplines keep their referral bonus. '
    + 'To pay it out past the cap instead, tick "Override the 3X payout cap" and enter a reason.';
}

/**
 * Amount of a principal cut the server booked as a withdrawal, from the
 * PUT /admin/users/:id/wallet `principal_change` summary. Reads the explicit
 * field only (`withdrawn`, or a nested `withdrawal`) so an older server that
 * books no withdrawal is never reported as having done so.
 */
export function principalWithdrawn(pc) {
  if (!pc) return 0;
  const raw = pc.withdrawn
    ?? pc.withdrawal_amount
    ?? pc.withdrawal?.net_amount
    ?? pc.withdrawal?.requested_amount
    ?? pc.withdrawal?.amount;
  const n = Math.abs(Number(raw));
  return Number.isFinite(n) ? n : 0;
}

const defaultFmt = (v) => Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Toast fragments describing a saved principal change, joined with '; ' by
 * the caller. `Rs` is the rupee sign, `fmt` the amount formatter.
 */
export function describePrincipalChange(pc, { Rs = Rupee, fmt = defaultFmt } = {}) {
  const parts = [];
  if (!pc) return parts;
  if (Number(pc.invested) > 0) {
    parts.push(`${Rs}${pc.invested} added as a top-up` + (
      pc.bonus_deferred ? ' (referral bonus waits for ID activation)'
        : Number(pc.bonus_paid) > 0 ? ` — ${Rs}${pc.bonus_paid} referral bonus paid` : ''
    ));
  }
  // Older servers only: a raise after an earlier cut used to put the removed
  // principal back without a deposit. The current server never does.
  if (Number(pc.restored) > 0) parts.push(`${Rs}${pc.restored} put back (earlier removal, no bonus)`);
  const withdrawn = principalWithdrawn(pc);
  // A cut recorded as a withdrawal is described once, below — not again as a
  // negative "correction".
  if (Number(pc.corrected) !== 0 && !Number.isNaN(Number(pc.corrected)) && !(withdrawn > 0 && Number(pc.corrected) < 0)) {
    parts.push(`principal corrected by ${Rs}${pc.corrected} (no bonus)`);
  }
  if (withdrawn > 0) {
    parts.push(`${Rs}${fmt(withdrawn)} taken out of principal and recorded as a principal withdrawal (uplines keep their referral bonus)`);
  }
  if (pc.mode === 'RECALCULATE') {
    const cycles = pc.cycles || [];
    const ceiling = cycles.reduce((s, c) => s + Number(c.new_max_eligible || 0), 0);
    const left = cycles.reduce((s, c) => s + Number(c.remaining || 0), 0);
    const closed = cycles.filter((c) => c.closed).length;
    parts.push(
      cycles.length
        ? `3X cycle recalculated: ceiling ${Rs}${fmt(ceiling)}, ${Rs}${fmt(left)} left`
          + (closed ? ` (${closed} cycle${closed === 1 ? '' : 's'} closed: already paid in full)` : '')
        : '3X cycle unchanged'
    );
  }
  return parts;
}

/** A withdrawal row the admin created by deducting principal (no payout to make). */
export const isAdminDeduction = (w) => w?.source === 'ADMIN';

/**
 * Whether a withdrawal row has somewhere to pay — UPI ID copy and the
 * member's QR are shown only then. Admin deductions have no UPI and nothing
 * to pay, so the member's QR must not invite a payment.
 */
export const hasPayoutDestination = (w) => Boolean(w?.upi_id) && !isAdminDeduction(w);
