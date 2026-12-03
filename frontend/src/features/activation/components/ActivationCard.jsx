/**
 * @file "Account Activation" dashboard card.
 *
 * Rendered ONLY for gated members (registered on/after 1 Sept 2026 IST) —
 * `status.gated === false` means exempt and this renders nothing at all, the
 * same pattern the card has always used.
 *
 * The tone is deliberately urgent for anything that needs an upload: an
 * inactive ID cannot withdraw AND earns the member's sponsor nothing, so the
 * cost of ignoring this card is real. The one status that does NOT nag is
 * PENDING_BILL_REVIEW — the member has done their part and re-uploading would
 * only add to the queue.
 *
 * Layout follows the width of whatever slot the dashboard gives it (container
 * queries), so it reads as a stacked card in a narrow column and as a
 * two-panel banner when it spans the page.
 */
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight, BadgeCheck, Camera, Hourglass, PauseCircle, ReceiptText, TriangleAlert,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { IconTile } from '@/components/system';
import { cn } from '@/lib/utils';
import ActivationProgress from './ActivationProgress';
import { CONSEQUENCE_LINE, statusCopy } from '../model/bills';

// statusCopy() speaks in the legacy tone + Material icon names; translate both
// to design-system tokens and lucide icons here (display only).
const TONE = {
  amber: { badge: 'warning', tile: 'warning', rail: 'bg-warning' },
  emerald: { badge: 'success', tile: 'success', rail: 'bg-success' },
  rose: { badge: 'danger', tile: 'danger', rail: 'bg-danger' },
  sky: { badge: 'info', tile: 'info', rail: 'bg-info' },
};

const ICONS = {
  verified: BadgeCheck,
  hourglass_top: Hourglass,
  pause_circle: PauseCircle,
  receipt_long: ReceiptText,
};

export default function ActivationCard({ status }) {
  const navigate = useNavigate();

  if (!status?.gated) return null;

  const copy = statusCopy(status.status, status);
  const tone = copy.tone;
  const t = TONE[tone] || TONE.amber;
  const StatusIcon = ICONS[copy.icon] || ReceiptText;
  const isActive = status.active || status.status === 'ACTIVE' || status.status === 'ACTIVE_OVERRIDE';
  const isHold = status.status === 'HOLD_RECONCILIATION';

  return (
    <section
      aria-label="Account activation"
      className="@container surface relative min-w-0 overflow-hidden"
    >
      {/* Tone rail — the status is also spelled out in the badge beside the title. */}
      <span aria-hidden="true" className={cn('absolute inset-y-0 left-0 w-1', t.rail)} />

      <div className="grid gap-6 p-4 pl-5 sm:p-5 sm:pl-6 @2xl:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] @2xl:gap-8">
        {/* Identity + explanation */}
        <div className="min-w-0 space-y-4">
          <div className="flex items-start gap-3">
            <IconTile icon={StatusIcon} tone={t.tile} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <p className="eyebrow">Account Activation</p>
                <Badge variant={t.badge} className="gap-1">
                  <StatusIcon aria-hidden="true" />
                  {copy.chip}
                </Badge>
              </div>
              <p className="mt-1 text-base leading-snug font-semibold tracking-tight break-words text-foreground">
                {copy.title}
              </p>
            </div>
          </div>

          <p className="text-sm leading-relaxed text-muted-foreground">{copy.body}</p>

          {/* What being inactive actually costs — the reason this card is urgent. */}
          {!isActive && !isHold && (
            <p className="flex gap-2 rounded-lg border border-warning/25 bg-warning-soft p-3 text-xs leading-relaxed text-muted-foreground">
              <TriangleAlert className="mt-px size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span>{CONSEQUENCE_LINE}</span>
            </p>
          )}
        </div>

        {/* Progress + next step */}
        {(!isHold || copy.cta || isActive) && (
          <div className="flex min-w-0 flex-col justify-end gap-4 @2xl:border-l @2xl:border-border @2xl:pl-8">
            {!isHold && (
              <ActivationProgress
                approved={status.approved_bill_total}
                required={status.required_amount}
                complete={isActive || !!status.shopping_satisfied}
              />
            )}

            {copy.cta && (
              <Button
                type="button"
                size="lg"
                variant={tone === 'sky' ? 'secondary' : 'default'}
                onClick={() => navigate('/activation')}
                className="w-full"
              >
                {tone === 'sky' ? <ReceiptText aria-hidden="true" /> : <Camera aria-hidden="true" />}
                {copy.cta}
              </Button>
            )}

            {isActive && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => navigate('/activation')}
                className="w-full justify-between"
              >
                View my bills
                <ArrowRight aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
