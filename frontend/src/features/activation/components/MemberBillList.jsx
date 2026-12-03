/**
 * @file The member's own submissions.
 *
 * The admin's note on a REJECTED bill is the ONLY way the member learns what
 * to fix, so it is rendered inline and prominently — never behind a tap.
 * REVOKED gets the same treatment: an approval was taken back and the member
 * has to know why.
 */
import { useRef, useState } from 'react';
import { CloudOff, ImageOff, MessageSquareWarning, ReceiptText, RefreshCw, ZoomIn } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/system';
import Rs from '../../../lib/rupee';
import { getImageUrl } from '../../../lib/api';
import BillStatusChip from './BillStatusChip';
import { fmtAmount, fmtDate } from '../model/bills';

export default function MemberBillList({ bills = [], loading = false, failed = false, onRetry }) {
  const [zoom, setZoom] = useState(null);
  // Keep the last opened bill on screen while the Dialog plays its close
  // animation, so the sheet does not collapse to an empty box (display only).
  const lastZoom = useRef(null);
  if (zoom) lastZoom.current = zoom;
  const shown = zoom || lastZoom.current;

  if (loading) {
    return (
      <div className="surface divide-y divide-border overflow-hidden" aria-busy="true" aria-live="polite">
        <span className="sr-only">Loading your bills</span>
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 p-4">
            <Skeleton className="h-16 w-14 rounded-lg" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-3 w-40" />
            </div>
            <Skeleton className="h-5 w-20 rounded-full" />
          </div>
        ))}
      </div>
    );
  }

  // A failed fetch is NOT "no bills yet". Telling a member their upload is not
  // there when the request simply did not arrive invites a duplicate upload
  // straight into the review queue.
  if (failed && !bills.length) {
    return (
      <div role="alert" className="surface flex flex-col items-center gap-3 px-5 py-10 text-center">
        <span className="flex size-11 items-center justify-center rounded-full border border-danger/25 bg-danger-soft text-danger">
          <CloudOff className="size-5" aria-hidden="true" />
        </span>
        <div className="max-w-sm">
          <p className="text-sm font-semibold text-foreground">Could not load your bills</p>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            This is the list failing to load, not your account — anything you have already uploaded is safe. Please do
            not upload it again.
          </p>
        </div>
        {onRetry && (
          <Button type="button" variant="outline" onClick={() => onRetry()} className="min-h-11">
            <RefreshCw aria-hidden="true" />
            Try again
          </Button>
        )}
      </div>
    );
  }

  if (!bills.length) {
    return (
      <div className="surface">
        <EmptyState
          icon={ReceiptText}
          title="No bills uploaded yet"
          description="Your uploads and their status will appear here."
        />
      </div>
    );
  }

  return (
    <>
      <ul className="surface divide-y divide-border overflow-hidden">
        {bills.map((bill) => {
          const url = getImageUrl(bill.bill_url);
          const needsNote = bill.status === 'REJECTED' || bill.status === 'REVOKED';
          return (
            <li key={bill.id} className="min-w-0">
              <div className="flex items-start gap-3 p-4 sm:gap-4 sm:px-5">
                {url ? (
                  <button
                    type="button"
                    onClick={() => setZoom({ url, bill })}
                    className="group relative h-16 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-inset outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    aria-label="Open the bill photo"
                  >
                    <img src={url} alt="Shopping bill" className="h-full w-full object-cover" />
                    <span className="absolute inset-0 grid place-items-center bg-black/35 text-white opacity-80 transition-opacity group-hover:opacity-100">
                      <ZoomIn className="size-4" aria-hidden="true" />
                    </span>
                  </button>
                ) : (
                  <div className="grid h-16 w-14 shrink-0 place-items-center rounded-lg border border-border bg-inset text-subtle-foreground">
                    <ImageOff className="size-5" aria-hidden="true" />
                    <span className="sr-only">No photo</span>
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
                    <div className="min-w-0">
                      <p className="num text-base font-semibold break-words text-foreground">
                        {Rs}{fmtAmount(bill.verified_amount ?? bill.claimed_amount)}
                      </p>
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">
                        {bill.shop_name || 'Shopping bill'} · <span className="num">{fmtDate(bill.bill_date || bill.created_at)}</span>
                      </p>
                    </div>
                    <BillStatusChip status={bill.status} className="shrink-0" />
                  </div>

                  {bill.status === 'APPROVED' && bill.verified_amount != null && (
                    <p className="mt-2 text-xs text-success">
                      Approved for <span className="num font-semibold">{Rs}{fmtAmount(bill.verified_amount)}</span>
                      {Number(bill.verified_amount) !== Number(bill.claimed_amount) && (
                        <span className="text-muted-foreground"> (you entered <span className="num">{Rs}{fmtAmount(bill.claimed_amount)}</span>)</span>
                      )}
                    </p>
                  )}

                  {bill.status === 'PENDING' && (
                    <p className="mt-2 text-xs text-muted-foreground">
                      With our team — your ID activates once it is approved.
                    </p>
                  )}

                  {bill.bill_number && (
                    <p className="mt-1 truncate font-mono text-2xs text-subtle-foreground">Bill no. {bill.bill_number}</p>
                  )}
                </div>
              </div>

              {/* The reason. Never collapsed — it is the whole feedback loop. */}
              {needsNote && (
                <div className="px-4 pb-4 sm:px-5 sm:pl-[5.75rem]">
                  <div className="rounded-lg border border-danger/25 bg-danger-soft p-3">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-danger">
                      <MessageSquareWarning className="size-3.5 shrink-0" aria-hidden="true" />
                      {bill.status === 'REJECTED' ? 'Why this was rejected' : 'Why this approval was withdrawn'}
                    </p>
                    <p className="mt-1.5 text-sm leading-relaxed break-words text-foreground">
                      {bill.admin_note || 'No reason was recorded. Please contact support.'}
                    </p>
                    <p className="mt-2 text-xs text-muted-foreground">
                      Fix this and upload the bill again — a new upload does not replace this one, it is added to your history.
                    </p>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      <Dialog open={!!zoom} onOpenChange={(open) => { if (!open) setZoom(null); }}>
        <DialogContent className="gap-3 sm:max-w-2xl">
          {shown && (
            <>
              <DialogHeader>
                <DialogTitle className="num truncate font-sans text-base font-semibold">
                  {Rs}{fmtAmount(shown.bill.verified_amount ?? shown.bill.claimed_amount)}
                </DialogTitle>
                <DialogDescription className="num truncate text-xs">{fmtDate(shown.bill.created_at)}</DialogDescription>
              </DialogHeader>
              <div className="max-h-[78vh] overflow-auto rounded-xl border border-border bg-inset p-2 sm:p-3">
                <img src={shown.url} alt="Shopping bill" className="mx-auto max-h-[72vh] w-auto max-w-full rounded-lg object-contain" />
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
