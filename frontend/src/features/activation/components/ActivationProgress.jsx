/**
 * @file Approved-shopping progress bar — "₱VX of ₱V2,000" — shared by the
 * dashboard card, the activation page, the wallet block panel and the admin
 * activation section so all four always quote the same number the same way.
 *
 * Only APPROVED bills move this bar. A pending upload deliberately does not:
 * the member has claimed an amount, not proved one.
 */
import { Meter } from '@/components/system';
import { cn } from '@/lib/utils';
import { progressLabel, progressPercent } from '../model/bills';

export default function ActivationProgress({ approved, required, complete = false, label = 'Approved shopping' }) {
  const pct = progressPercent(approved, required);
  const text = progressLabel(approved, required);
  return (
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="eyebrow truncate">{label}</span>
        <span className={cn('num text-sm font-semibold break-words', complete ? 'text-success' : 'text-warning')}>
          {text}
        </span>
      </div>
      <Meter
        value={complete ? 100 : pct}
        max={100}
        tone={complete ? 'success' : 'warning'}
        label={`${label}: ${text}`}
        className="h-2"
      />
    </div>
  );
}
