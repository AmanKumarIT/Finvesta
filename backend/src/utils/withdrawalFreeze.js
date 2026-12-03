// Withdrawal approval freeze (operational kill switch)
// Blocks ADMIN APPROVAL of withdrawals — the only step that actually debits a
// wallet. Requests keep being accepted and simply queue as PENDING, so members
// see no error and nothing is lost; the money just stops leaving until the
// freeze is lifted.
//
// It exists for the ROI balance reset: a withdrawal is debited at approval, not
// at request, so between the policy decision and the reset actually running,
// every approved ROI payout removes money the reset was meant to zero. Freezing
// approvals holds the book still while that runs.
//
// CONFIGURED BY ENVIRONMENT, not by a database row or a code change, so it can
// be turned on and off from the Railway dashboard in seconds without a deploy:
//
//   WITHDRAWAL_APPROVAL_FREEZE unset / '' / 'off' / 'none'  -> no freeze (default)
//   WITHDRAWAL_APPROVAL_FREEZE = 'ROI'                      -> freeze ROI approvals only
//   WITHDRAWAL_APPROVAL_FREEZE = 'ALL'                      -> freeze every wallet type
//
// FAIL-OPEN, deliberately. An unset or unrecognised value means NO freeze, so a
// typo or a missing variable can never silently strand every member's payouts.
// The value is read per call rather than cached at boot, so changing it in
// Railway takes effect on the next approval without a restart.
//
// ROI is the default scope worth using: it is the balance the reset zeroes.
// Referral and principal money is untouched by that policy, so freezing those
// too would withhold payouts for no reason. Use ALL only for a genuine full
// stop.

const OFF_VALUES = ['', 'off', 'none', 'false', '0', 'no'];

/**
 * The wallet types currently frozen for approval.
 * @returns {{active: boolean, scope: string, types: string[]}}
 */
function freezeState() {
  const raw = String(process.env.WITHDRAWAL_APPROVAL_FREEZE || '').trim().toLowerCase();

  if (OFF_VALUES.includes(raw)) {
    return { active: false, scope: 'OFF', types: [] };
  }

  if (raw === 'all') {
    return {
      active: true,
      scope: 'ALL',
      types: ['PRINCIPAL', 'ROI', 'REFERRAL'],
    };
  }

  if (raw === 'roi') {
    return { active: true, scope: 'ROI', types: ['ROI'] };
  }

  // Anything else is a misconfiguration. Fail OPEN and say so loudly, rather
  // than freezing everyone's money on the strength of a typo.
  console.warn(
    `[WITHDRAWAL_FREEZE] Unrecognised WITHDRAWAL_APPROVAL_FREEZE="${process.env.WITHDRAWAL_APPROVAL_FREEZE}". ` +
    'Expected ROI, ALL, or off. Treating as OFF — approvals are NOT frozen.'
  );
  return { active: false, scope: 'INVALID', types: [] };
}

/**
 * Throw if approving this wallet type is currently frozen.
 *
 * Called inside the approval transaction, before any balance is read or
 * written, so a frozen approval cannot partially apply.
 *
 * @param {string} walletType the withdrawal's wallet_type
 * @param {object} [meta] withdrawal id / user id, for the audit line only
 */
function assertApprovalAllowed(walletType, meta = {}) {
  const state = freezeState();
  if (!state.active) return state;
  if (!state.types.includes(walletType)) return state;

  console.warn(
    `[WITHDRAWAL_FREEZE] Blocked approval scope=${state.scope} wallet=${walletType} ` +
    `withdrawal=${meta.withdrawalId || '-'} user=${meta.userId || '-'}`
  );

  const err = new Error(
    `${walletType} withdrawal approvals are temporarily paused by an administrator. ` +
    'The request stays PENDING and can be approved once the pause is lifted — ' +
    'nothing has been debited and nothing has been lost.'
  );
  err.status = 423; // Locked
  err.code = 'WITHDRAWAL_APPROVALS_FROZEN';
  err.freeze_scope = state.scope;
  throw err;
}

module.exports = { freezeState, assertApprovalAllowed };
