/**
 * @file The PENDING / APPROVED / REJECTED / REVOKED chip, shared by the
 * member's history list and both admin surfaces so one bill never looks like
 * two different things in two places.
 *
 * Label comes from the model (billStatusMeta); icon + tone are mapped here to
 * the design-system Badge so status is never carried by colour alone.
 */
import { CheckCircle2, Hourglass, Undo2, XCircle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { billStatusMeta } from '../model/bills';

const VISUALS = {
  PENDING: { variant: 'warning', Icon: Hourglass },
  APPROVED: { variant: 'success', Icon: CheckCircle2 },
  REJECTED: { variant: 'danger', Icon: XCircle },
  REVOKED: { variant: 'neutral', Icon: Undo2 },
};

export default function BillStatusChip({ status, compact = false, className = '' }) {
  const meta = billStatusMeta(status);
  // billStatusMeta falls back to PENDING for an unknown status — mirror that.
  const { variant, Icon } = VISUALS[status] || VISUALS.PENDING;
  return (
    <Badge
      variant={variant}
      className={cn(
        'gap-1 font-semibold',
        compact ? 'px-1.5 py-px text-[0.625rem] [&>svg]:size-2.5' : 'px-2 py-0.5',
        className,
      )}
    >
      <Icon aria-hidden="true" />
      {meta.label}
    </Badge>
  );
}
