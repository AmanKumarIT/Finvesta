import { useState } from 'react';
import { ArrowRight, X } from 'lucide-react';
import api from '../lib/api';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';

export default function PromotionModal({ promotion, onClose }) {
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);

  // Escape, a click outside and the close button all route through
  // handleDismiss, exactly like the hand-rolled overlay did.
  const finishClose = () => {
    setTimeout(() => onClose && onClose(), 220);
    setClosing(true);
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    try { await api.post(`/promotions/${promotion.id}/dismiss`); } catch (e) { /* ignore */ }
    finishClose();
  };

  const handleHideForever = async () => {
    if (busy) return;
    setBusy(true);
    try { await api.post(`/promotions/${promotion.id}/hide-forever`); } catch (e) { /* ignore */ }
    finishClose();
  };

  const handleCta = async () => {
    if (!promotion.link_url) return;
    try { await api.post(`/promotions/${promotion.id}/dismiss`); } catch (e) { /* ignore */ }
    if (/^https?:\/\//i.test(promotion.link_url)) {
      window.open(promotion.link_url, '_blank', 'noopener,noreferrer');
    } else {
      window.location.href = promotion.link_url;
    }
    finishClose();
  };

  if (!promotion) return null;

  return (
    <Dialog
      open={!closing}
      onOpenChange={(next) => { if (!next) handleDismiss(); }}
    >
      <DialogContent
        showCloseButton={false}
        className="grid-cols-[minmax(0,1fr)] gap-0 overflow-x-hidden p-0 sm:max-w-md sm:p-0"
      >
        <div className="relative w-full min-w-0 border-b border-border bg-inset">
          <img
            src={promotion.image_url}
            alt={promotion.title}
            className="mx-auto block max-h-[55vh] w-full object-contain sm:max-h-[420px]"
            loading="eager"
          />
          <button
            type="button"
            onClick={handleDismiss}
            aria-label="Close"
            className="absolute top-3 right-3 z-10 inline-flex size-11 items-center sm:size-9 justify-center rounded-full border border-border-strong bg-overlay/85 text-foreground backdrop-blur transition-colors hover:bg-overlay focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>

        <div className="min-w-0 space-y-5 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-6">
          <div className="min-w-0 space-y-2">
            <DialogTitle className="text-xl break-words sm:text-2xl">{promotion.title}</DialogTitle>
            {promotion.description ? (
              <DialogDescription className="leading-relaxed break-words whitespace-pre-line">
                {promotion.description}
              </DialogDescription>
            ) : (
              <DialogDescription className="sr-only">{promotion.title}</DialogDescription>
            )}
          </div>

          {promotion.link_url && (
            <Button
              type="button"
              size="lg"
              onClick={handleCta}
              disabled={busy}
              className="h-auto min-h-12 w-full min-w-0 py-3 whitespace-normal"
            >
              <span className="min-w-0 text-center leading-snug break-words">{promotion.cta_text || 'Learn More'}</span>
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </Button>
          )}

          <div className="flex items-center justify-between gap-3 border-t border-border pt-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={handleHideForever}
              disabled={busy}
              className="h-11 px-0 text-xs text-muted-foreground hover:text-foreground sm:h-9"
            >
              Don't show again
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleDismiss}
              disabled={busy}
              className="h-11 text-muted-foreground sm:h-9"
            >
              Maybe later
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
