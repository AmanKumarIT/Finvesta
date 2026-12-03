/**
 * Member-facing titles for ledger rows. Rows are titled from this map, never
 * from the raw `tx.type`, so an internal type name can never reach the screen.
 *
 * The API already hides every admin adjustment from members and returns an
 * admin top-up as a plain DEPOSIT (and an admin principal cut as a plain
 * WITHDRAWAL_PRINCIPAL); the ADMIN_ fallback below is only a backstop for a
 * type added later and never reads as an admin action.
 */
const LABELS = {
  ROI: 'ROI Distribution',
  ROI_RESET: 'ROI Reset',
  ROI_RESTORED: 'ROI Restored',
  ROI_RESET_REVERSAL: 'ROI Restored',
  DEPOSIT: 'Deposit',
  ADMIN_PRINCIPAL_ADD: 'Deposit',
  ADMIN_PRINCIPAL_WITHDRAWAL: 'Principal Withdrawal',
  DIRECT_BONUS: 'Referral Bonus',
  DIRECT_BONUS_L2: 'Referral Bonus L2',
  DIRECT_BONUS_L3: 'Referral Bonus L3',
  SHOPPING_ACTIVATION_BONUS: 'Activation Bonus',
  WITHDRAWAL_PRINCIPAL: 'Principal Withdrawal',
  WITHDRAWAL_ROI: 'ROI Withdrawal',
  WITHDRAWAL_REFERRAL: 'Referral Withdrawal',
  WITHDRAWAL_FUTURE_STAKE: 'Future Stake Withdrawal',
  FUTURE_STAKE: 'Future Stake',
  FUTURE_STAKE_UNLOCK: 'Future Stake Unlock',
  // The withdrawal fee — member-facing by design, same wording as its badge.
  ADMIN_CHARGE: 'Admin Fee',
};

const humanize = (type) => String(type || '')
  .toLowerCase()
  .split('_')
  .filter(Boolean)
  .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
  .join(' ');

/** Title for one ledger row's type. */
export function txTypeLabel(type) {
  const t = String(type || '');
  if (LABELS[t]) return LABELS[t];
  const level = /^L(\d+)_COMMISSION$/.exec(t);
  if (level) return `Level ${level[1]} Commission`;
  if (t.startsWith('ADMIN_')) return 'Wallet Update';
  return humanize(t) || 'Transaction';
}
