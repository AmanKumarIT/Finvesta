/**
 * @file "ID Active" / "ID Inactive" badge.
 *
 * The activation card explains what to DO. This says, in one glance and in
 * plain words, what the member's ID currently IS — because "Action needed" is
 * not the same sentence as "your ID is inactive", and an inactive ID is the
 * thing that stops their withdrawals and stops their sponsor earning.
 *
 * It is deliberately small and repeatable so the same answer appears wherever
 * the member looks: the dashboard header, their profile, and the wallet page
 * they land on when a withdrawal is refused.
 *
 * Renders NOTHING for a member the gate does not apply to (`gated === false`,
 * i.e. registered before the cutoff, or an admin) and nothing while the status
 * is still unknown — same fail-open contract every other consumer of
 * useActivationStatus follows. An exempt member has no "ID status" to show;
 * inventing an "Active" badge for them would imply a gate they are not under.
 */
import { BadgeCheck, Hourglass, PauseCircle, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const TONES = {
  active: {
    variant: 'success',
    dot: 'bg-success',
    Icon: BadgeCheck,
    label: 'ID Active',
  },
  inactive: {
    variant: 'danger',
    dot: 'bg-danger',
    Icon: ShieldAlert,
    label: 'ID Inactive',
  },
  hold: {
    variant: 'danger',
    dot: 'bg-danger',
    Icon: PauseCircle,
    label: 'ID On Hold',
  },
  review: {
    variant: 'info',
    dot: 'bg-info',
    Icon: Hourglass,
    label: 'ID Inactive · in review',
  },
};

/** Which of the four faces this status wears. */
export function idStatusTone(status) {
  if (!status || status.gated === false) return null;
  if (status.active) return 'active';
  if (status.hold_active || status.status === 'HOLD_RECONCILIATION') return 'hold';
  if (status.status === 'PENDING_BILL_REVIEW') return 'review';
  return 'inactive';
}

/**
 * @param {object|null} status  the payload from useActivationStatus
 * @param {'sm'|'md'} size
 * @param {boolean} showDot     a status dot in place of the icon (the text label always carries the meaning)
 */
export default function IdStatusBadge({ status, size = 'sm', showDot = true }) {
  const tone = idStatusTone(status);
  if (!tone) return null;

  const t = TONES[tone];
  const { Icon } = t;

  return (
    <Badge
      variant={t.variant}
      className={cn(
        'max-w-full gap-1.5 font-semibold',
        size === 'md' ? 'px-2.5 py-1 text-xs [&>svg]:size-3.5' : 'px-2 py-0.5',
      )}
      title={
        tone === 'active'
          ? 'Your ID is active — withdrawals are open.'
          : 'Your ID is not active yet. You cannot withdraw, and your sponsor earns nothing from your account until it activates.'
      }
    >
      {showDot ? (
        <span aria-hidden="true" className="relative flex size-1.5 shrink-0">
          {tone !== 'active' ? <span className={cn('absolute -inset-0.5 rounded-full opacity-30', t.dot)} /> : null}
          <span className={cn('relative size-1.5 rounded-full', t.dot)} />
        </span>
      ) : (
        <Icon aria-hidden="true" />
      )}
      <span className="truncate">{t.label}</span>
    </Badge>
  );
}
