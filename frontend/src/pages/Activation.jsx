/**
 * @file "Activate my ID" — the member's whole side of the bill flow on one
 * screen: where they stand, how to fix it, and what they have already sent.
 *
 * Reached from the dashboard card and from the withdrawal block panel. Exempt
 * members (registered before the 1 Sept 2026 IST cutoff) get
 * status.gated === false and are bounced back to the dashboard, so the page
 * cannot show activation UI to somebody who is not gated even if they type the
 * URL in by hand.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  BadgeCheck, Camera, CloudOff, Hourglass, ImagePlus, PauseCircle, ReceiptText, RefreshCw,
  ShoppingBag, TriangleAlert,
} from 'lucide-react';
import { Page, PageHeader, PageLoader } from '@/components/system';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { BlurFade } from '@/components/ui/blur-fade';
import { cn } from '@/lib/utils';
import Rs from '../lib/rupee';
import api from '../lib/api';
import { useAuth } from '../features/auth/AuthProvider';
import useActivationStatus from '../features/activation/useActivationStatus';
import { useMemberBills } from '../features/activation/useBills';
import ActivationProgress from '../features/activation/components/ActivationProgress';
import BillUploadForm from '../features/activation/components/BillUploadForm';
import MemberBillList from '../features/activation/components/MemberBillList';
import { CONSEQUENCE_LINE, fmtAmount, statusCopy } from '../features/activation/model/bills';

// statusCopy() speaks in legacy tone names + Material icon names; map both to
// design-system tokens and lucide icons (display only).
const TONE = {
  amber: { badge: 'warning', tile: 'bg-warning-soft text-warning border-warning/25' },
  emerald: { badge: 'success', tile: 'bg-success-soft text-success border-success/25' },
  rose: { badge: 'danger', tile: 'bg-danger-soft text-danger border-danger/25' },
  sky: { badge: 'info', tile: 'bg-info-soft text-info border-info/25' },
};

const ICONS = {
  verified: BadgeCheck,
  hourglass_top: Hourglass,
  pause_circle: PauseCircle,
  receipt_long: ReceiptText,
};

export default function Activation() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { status, loading, isError: statusFailed, refetch: refetchStatus } = useActivationStatus();
  const {
    bills,
    requiredAmount,
    maxPendingBills,
    pendingCount,
    isLoading: billsLoading,
    isError: billsFailed,
    refetch: refetchBills,
  } = useMemberBills();
  // The member ID printed on the bill is their referral code. The session copy
  // usually has it; fall back to the profile endpoint, and to generic copy if
  // even that fails — an unknown ID must never block the upload form.
  const [memberId, setMemberId] = useState(user?.referral_code || '');
  const [uploadOpen, setUploadOpen] = useState(false);

  useEffect(() => {
    if (memberId) return;
    let active = true;
    api.get('/auth/profile')
      .then(({ data }) => { if (active && data?.referral_code) setMemberId(data.referral_code); })
      .catch(() => {});
    return () => { active = false; };
  }, [memberId]);

  // Not gated → this page has nothing to say. Same rule as the dashboard card.
  useEffect(() => {
    if (!loading && status && !status.gated) navigate('/dashboard', { replace: true });
  }, [loading, status, navigate]);

  if (loading) {
    return <PageLoader />;
  }

  // The status hook fails open with `status: null`, which is right for a card
  // sitting next to other content and wrong here: this route is the member's
  // ONLY way to activate their ID, so a failed fetch must say so and offer a
  // retry rather than render an empty screen. A failed BACKGROUND refetch that
  // still has cached state to show is not this case — keep rendering it.
  if (statusFailed && !status) {
    return (
      <Page width="narrow">
        <div role="alert" className="surface flex flex-col items-center gap-4 px-5 py-12 text-center sm:px-10">
          <span className="flex size-12 items-center justify-center rounded-full border border-danger/25 bg-danger-soft text-danger">
            <CloudOff className="size-5" aria-hidden="true" />
          </span>
          <div className="max-w-md">
            <h1 className="font-display text-xl font-medium tracking-tight text-foreground sm:text-2xl">
              Could not load your activation status
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              Nothing has changed on your account — this is only the page failing to load. Check your connection and
              try again.
            </p>
          </div>
          <Button type="button" size="lg" onClick={() => refetchStatus()} className="min-h-11">
            <RefreshCw aria-hidden="true" />
            Try again
          </Button>
        </div>
      </Page>
    );
  }

  if (!status?.gated) return null;

  const copy = statusCopy(status.status, status);
  const isActive = status.active || status.status === 'ACTIVE' || status.status === 'ACTIVE_OVERRIDE';
  const isHold = status.status === 'HOLD_RECONCILIATION';
  // A member whose bill is already in the queue has done their part. The form
  // stays available — they may still be short of the requirement — but it is
  // folded away behind a tap so the page does not read as "send another one".
  const reviewing = status.status === 'PENDING_BILL_REVIEW';
  const canUpload = !isActive && !isHold;
  const showForm = canUpload && (!reviewing || uploadOpen);
  // Presentation only: with the form folded away there is nothing to sit in a
  // side column, so the history takes the full width under the button.
  const formFolded = reviewing && !uploadOpen;

  const tone = TONE[copy.tone] || TONE.amber;
  const StatusIcon = ICONS[copy.icon] || ReceiptText;

  const steps = [
    {
      Icon: ShoppingBag,
      text: (
        <>
          Shop anywhere for <span className="num font-semibold text-foreground">{Rs}{fmtAmount(status.required_amount)}</span> in total — one bill or several.
        </>
      ),
    },
    { Icon: Camera, text: 'Photograph the bill. Your member ID must be visible on it.' },
    { Icon: BadgeCheck, text: 'Our team reads the bill and approves the amount on it. Your ID activates and withdrawals open.' },
  ];

  const history = (
    <section aria-labelledby="my-bills-heading" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-0.5">
        <h2 id="my-bills-heading" className="text-base font-semibold tracking-tight text-foreground">My bills</h2>
        {requiredAmount && (
          <span className="text-xs text-muted-foreground">
            <span className="num font-semibold text-foreground">{Rs}{fmtAmount(status.approved_bill_total)}</span> approved of{' '}
            <span className="num">{Rs}{fmtAmount(requiredAmount)}</span>
          </span>
        )}
      </div>
      <MemberBillList bills={bills} loading={billsLoading} failed={billsFailed} onRetry={refetchBills} />
    </section>
  );

  return (
    <Page>
      <PageHeader
        eyebrow="Account Activation"
        title="Activate my ID"
        description="Approved shopping bills activate your ID. Track where you stand, upload a bill and follow its review here."
        actions={
          <Badge variant={tone.badge} className="gap-1.5 px-2.5 py-1 text-xs">
            <StatusIcon aria-hidden="true" className="size-3.5" />
            {copy.chip}
          </Badge>
        }
      />

      <div className="space-y-6 lg:space-y-8">
        <BlurFade>
          <section aria-label="Activation status" className="surface-hero min-w-0 overflow-hidden">
            <div className="grid gap-6 p-5 sm:p-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)] lg:gap-10 lg:p-8">
              <div className="flex min-w-0 flex-col items-start gap-4 sm:flex-row">
                <span className={cn('flex size-11 shrink-0 items-center justify-center rounded-xl border sm:size-12', tone.tile)}>
                  <StatusIcon className="size-5 sm:size-[1.375rem]" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <h2 className="font-display text-xl leading-tight font-medium tracking-tight break-words text-foreground sm:text-2xl lg:text-[1.5rem]">
                    {copy.title}
                  </h2>
                  <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">{copy.body}</p>
                </div>
              </div>

              <div className="flex min-w-0 flex-col justify-center gap-4 lg:border-l lg:border-border lg:pl-10">
                {!isHold && (
                  <ActivationProgress
                    approved={status.approved_bill_total}
                    required={status.required_amount}
                    complete={isActive || !!status.shopping_satisfied}
                  />
                )}

                {!isActive && !isHold && (
                  <p className="flex gap-2.5 rounded-lg border border-warning/25 bg-warning-soft p-3 text-xs leading-relaxed text-muted-foreground">
                    <TriangleAlert className="mt-px size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>{CONSEQUENCE_LINE}</span>
                  </p>
                )}

                {isHold && (
                  <p className="flex gap-2.5 rounded-lg border border-danger/25 bg-danger-soft p-3 text-sm leading-relaxed text-muted-foreground">
                    <PauseCircle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
                    <span>
                      Your balance is safe. Support can lift the hold once the review is finished — please contact them with your
                      member ID{memberId ? <> (<span className="font-mono font-semibold text-foreground">{memberId}</span>)</> : ''}.
                    </span>
                  </p>
                )}
              </div>
            </div>
          </section>
        </BlurFade>

        {canUpload ? (
          <div className="grid gap-6 lg:grid-cols-12 lg:gap-8">
            <div className={cn('min-w-0 space-y-6', formFolded ? 'lg:col-span-12' : 'lg:col-span-7')}>
              {/* How it works — three steps, because this is a flow nobody has done before. */}
              {!reviewing && (
                <section aria-labelledby="how-heading" className="surface min-w-0 p-5 sm:p-6">
                  <p id="how-heading" className="eyebrow mb-4">How activation works</p>
                  <ol className="grid gap-5 sm:grid-cols-3 sm:gap-4 lg:grid-cols-1">
                    {steps.map(({ Icon, text }, i) => (
                      <li key={i} className="flex min-w-0 items-start gap-3 sm:flex-col sm:gap-2.5 sm:rounded-lg sm:border sm:border-border sm:bg-elevated/50 sm:p-3.5 lg:flex-row lg:items-center lg:gap-3.5 lg:py-3">
                        <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                          <Icon className="size-4" aria-hidden="true" />
                          <span className="num absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full border border-border bg-surface text-[0.625rem] font-semibold text-foreground">
                            {i + 1}
                          </span>
                        </span>
                        <p className="text-sm leading-relaxed text-muted-foreground">{text}</p>
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              {reviewing && !uploadOpen && (
                <Button
                  type="button"
                  variant="secondary"
                  size="lg"
                  onClick={() => setUploadOpen(true)}
                  className="w-full border-dashed sm:w-auto"
                >
                  <ImagePlus aria-hidden="true" />
                  Upload another bill
                </Button>
              )}

              {showForm && (
                <BillUploadForm
                  requiredAmount={status.required_amount}
                  remainingAmount={status.remaining_amount}
                  memberId={memberId}
                  // The gate status is the authoritative pending count; the bill list
                  // carries the cap the server will enforce against it.
                  pendingCount={status.pending_bill_count ?? pendingCount}
                  maxPendingBills={maxPendingBills}
                  onUploaded={() => setUploadOpen(false)}
                />
              )}
            </div>

            <div className={cn('min-w-0', formFolded ? 'lg:col-span-12' : 'lg:col-span-5')}>{history}</div>
          </div>
        ) : (
          history
        )}
      </div>
    </Page>
  );
}
