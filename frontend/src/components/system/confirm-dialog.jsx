import {
  AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle,
  AlertDialogDescription, AlertDialogFooter, AlertDialogCancel,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Loader2 } from 'lucide-react';

/**
 * Confirmation dialog with a pending state. While `pending` the confirm button
 * is disabled (no double submit) and the dialog cannot be dismissed. The
 * caller owns `open` and closes it once its handler settles.
 */
export default function ConfirmDialog({
  open, onOpenChange, title, description, children,
  confirmLabel = 'Confirm', cancelLabel = 'Cancel',
  tone = 'default', pending = false, onConfirm, confirmDisabled = false,
}) {
  return (
    <AlertDialog open={open} onOpenChange={(v) => { if (!pending) onOpenChange?.(v); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="font-display text-xl font-medium tracking-tight">{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <Button
            variant={tone === 'danger' ? 'destructive-solid' : 'default'}
            disabled={pending || confirmDisabled}
            aria-busy={pending}
            onClick={onConfirm}
          >
            {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
