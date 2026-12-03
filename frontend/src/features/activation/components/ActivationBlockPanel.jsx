/**
 * @file Inline panel shown when a withdrawal is refused with
 * SHOPPING_ACTIVATION_REQUIRED / ACTIVATION_HOLD.
 *
 * Renders the 403's structured `details` — approved total, requirement,
 * remaining, pending count — as progress plus a single next step, instead of a
 * bare error toast. The next step is always the same one: upload a bill.
 */
import { useNavigate } from 'react-router-dom';
import { BadgeCheck, Camera, Hourglass, PauseCircle, ReceiptText } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import ActivationProgress from './ActivationProgress';
import { statusCopy } from '../model/bills';

const ICONS = {
  verified: BadgeCheck,
  hourglass_top: Hourglass,
  pause_circle: PauseCircle,
  receipt_long: ReceiptText,
};

export default function ActivationBlockPanel({ block }) {
  const navigate = useNavigate();

  if (!block) return null;

  const isHold = block.code === 'ACTIVATION_HOLD';
  const details = block.details || {};
  // The 403 carries the same `status` the /status endpoint reports, so the
  // panel and the dashboard card cannot disagree about what to tell the member.
  const copy = statusCopy(isHold ? 'HOLD_RECONCILIATION' : details.status, details);
  const Icon = ICONS[copy.icon] || ReceiptText;
  const hasPending = Number(details.pending_bill_count) > 0;

  return (
    <div
      role={isHold ? 'alert' : 'status'}
      className={cn(
        'min-w-0 overflow-hidden rounded-xl border',
        isHold ? 'border-danger/25 bg-danger-soft' : 'border-warning/25 bg-warning-soft',
      )}
    >
      <div className="flex items-start gap-3 p-4">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface',
            isHold ? 'text-danger' : 'text-warning',
          )}
        >
          <Icon className="size-[1.125rem]" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">
            {isHold ? 'Withdrawals on hold — contact support' : 'Activate your ID to withdraw'}
          </p>
          {block.message && (
            <p className="mt-1 text-xs leading-relaxed break-words text-muted-foreground">
              {block.message}
            </p>
          )}
        </div>
      </div>

      {!isHold && (
        <div className="space-y-4 border-t border-warning/20 bg-surface/60 p-4">
          <ActivationProgress approved={details.approved_bill_total} required={details.required_amount} />

          {hasPending ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Your bill is already with our team — nothing more to send. Withdrawals open the moment it is approved.
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Shop anywhere, photograph the bill (it must show your member ID) and upload it. An admin approves the amount
              on it and your ID activates.
            </p>
          )}

          <Button
            type="button"
            size="lg"
            variant={hasPending ? 'secondary' : 'default'}
            onClick={() => navigate('/activation')}
            className="w-full"
          >
            {hasPending ? <ReceiptText aria-hidden="true" /> : <Camera aria-hidden="true" />}
            {hasPending ? 'View my bills' : 'Upload my bill'}
          </Button>
        </div>
      )}
    </div>
  );
}
