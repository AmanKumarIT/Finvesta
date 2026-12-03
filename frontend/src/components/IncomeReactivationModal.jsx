import { useNavigate } from 'react-router-dom';
import { ArrowRight, Clock, Lock } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { IconTile, Notice } from '@/components/system';

// Future Nova merger notice, shown once per login to members whose income
// withdrawals are paused. The server sends the message; this is only the
// fallback while the text is missing.
const FALLBACK_MESSAGE = 'The Future Growth is merging with Future Nova. Under the new guidelines, every member must make an investment or deposit of ₹10,000 to restart their income withdrawals.';

export default function IncomeReactivationModal({ status, onClose }) {
  const navigate = useNavigate();

  const goTopUp = () => {
    onClose();
    navigate('/investments');
  };

  // Escape, a click outside and the close button all call onClose, exactly
  // like the hand-rolled overlay did.
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-md">
        <DialogHeader className="gap-4">
          <IconTile icon={Lock} tone="danger" className="size-12 rounded-2xl" />
          <div className="space-y-2">
            <p className="eyebrow">Future Nova</p>
            <DialogTitle className="text-xl sm:text-2xl">Income withdrawals are paused</DialogTitle>
          </div>
        </DialogHeader>

        <div className="space-y-4">
          <DialogDescription className="leading-relaxed text-foreground/90 break-words">
            {status?.message || FALLBACK_MESSAGE}
          </DialogDescription>
          <p className="rounded-xl border border-border bg-elevated p-3.5 text-xs leading-relaxed text-muted-foreground">
            Your income withdrawals restart automatically as soon as your <span className="num">₹10,000</span> top-up is approved.
            Principal withdrawals are not affected.
          </p>
        </div>

        <div className="space-y-2">
          {status?.pending_topup ? (
            <Notice tone="warning" icon={Clock}>
              Your <span className="num">₹10,000</span> top-up has been received and is awaiting approval. Withdrawals will reopen once it is approved.
            </Notice>
          ) : (
            <Button type="button" size="lg" onClick={goTopUp} className="w-full">
              <span>Top up <span className="num">₹10,000</span></span>
              <ArrowRight className="size-4" aria-hidden="true" />
            </Button>
          )}

          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            className="w-full text-muted-foreground"
          >
            {status?.pending_topup ? 'OK' : 'Maybe later'}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
