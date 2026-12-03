import Rs from '../lib/rupee';
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import api, { getImageUrl } from '../lib/api';
import toast from 'react-hot-toast';
import compressImage from '../lib/compressImage';
import {
  CheckCircle2, ChevronRight, CloudUpload, Copy, Info, Landmark, Loader2, Lock,
  PiggyBank, QrCode, Send, Target, TrendingUp, Wallet, X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { copyText, COPY_FAILED } from '@/lib/clipboard';
import {
  Page, PageHeader, Section, StatCard, StatusBadge, PageLoader, Field, Meter, DataList,
} from '@/components/system';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { formatDate } from '@/lib/dates';

// Hard ceiling for what we will even attempt to POST. Measured against
// production: 6MB reaches the server, 8MB dies at Vercel's proxy with a 502
// before the request leaves the edge — a failure the member sees as a generic
// error and we never see at all, because it never reaches our logs. The
// server itself accepts 10MB; this lower number is Vercel's limit, not ours.
const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

/**
 * Stat-card figure: smaller on phones so two cards fit side by side, and the
 * only permitted line break is between the symbol and the number — never
 * inside the figure itself (12,345,678.90 used to split as "12,345,6 / 78.90").
 */
function CardFigure({ amount, className }) {
  return (
    <span className={cn('text-lg sm:text-2xl', className)}>
      {Rs}<wbr /><span className="whitespace-nowrap">{amount}</span>
    </span>
  );
}

/** Small numbered step marker for the two-step deposit flow. */
function StepMark({ n }) {
  return (
    <span className="num flex size-6 shrink-0 items-center justify-center rounded-full border border-primary/30 bg-primary-soft text-xs font-semibold text-primary">
      {n}
    </span>
  );
}

export default function Investments() {
  const navigate = useNavigate();
  const [deposits, setDeposits] = useState([]);
  const [wallet, setWallet] = useState(null);
  const [loading, setLoading] = useState(true);
  // 3X cap panel. Stays null for legacy members (registered before the cutoff),
  // in which case this page renders exactly as it did before the feature.
  const [capStatus, setCapStatus] = useState(null);

  // UPI Payment state
  const [paymentSettings, setPaymentSettings] = useState(null);
  const [upiAmount, setUpiAmount] = useState('');
  const [screenshot, setScreenshot] = useState(null);
  const [compressing, setCompressing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [payments, setPayments] = useState([]);
  const [qrPreview, setQrPreview] = useState(false);

  useEffect(() => { loadData(); }, []);

  const loadData = async () => {
    try {
      const [dRes, wRes, sRes, pRes, cRes] = await Promise.all([
        api.get('/investments/deposits'),
        api.get('/wallet'),
        api.get('/investments/payment-settings'),
        api.get('/investments/payments'),
        // Deliberately swallowed: the deposit page — QR, bank details, payment
        // proof — must never go down because the newest endpoint hiccups.
        api.get('/investments/cap-status').catch(() => ({ data: null })),
      ]);
      setDeposits(dRes.data);
      setWallet(wRes.data);
      setPaymentSettings(sRes.data);
      setPayments(pRes.data);
      setCapStatus(cRes.data);
    } catch (err) {
      toast.error('Failed to load');
    } finally {
      setLoading(false);
    }
  };

  // Shrink the screenshot the moment it is picked, not at submit time, so the
  // member sees the real size that will be sent and gets an error immediately
  // rather than after filling in the amount. See lib/compressImage for why the
  // upload has to get smaller on the CLIENT: Vercel's proxy rejects anything
  // over roughly 7 MB before it ever reaches the server.
  const handleScreenshotPick = async (e) => {
    const picked = e.target.files?.[0];
    e.target.value = ''; // let the same file be re-picked after an error
    if (!picked) return;

    setCompressing(true);
    try {
      const file = await compressImage(picked);
      if (file.size > MAX_UPLOAD_BYTES) {
        setScreenshot(null);
        toast.error(
          `That image is ${(file.size / 1024 / 1024).toFixed(1)} MB, which is too large to upload. ` +
          'Please send a screenshot rather than a photo, or crop it first.'
        );
        return;
      }
      setScreenshot(file);
    } finally {
      setCompressing(false);
    }
  };

  const handlePaymentSubmit = async (e) => {
    e.preventDefault();
    // Every new top-up has a ₹10,000 minimum (was ₹100). The server enforces
    // this independently (MIN_TOPUP_10000); this is UX, not the control.
    if (!upiAmount || parseFloat(upiAmount) < 10000) {
      return toast.error(`Minimum top-up is ${Rs}10,000`);
    }
    if (!screenshot) {
      return toast.error('Please upload payment screenshot');
    }
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.append('amount', parseFloat(upiAmount));
      formData.append('screenshot', screenshot);
      await api.post('/investments/submit-payment', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      toast.success('Payment submitted for verification!');
      setUpiAmount('');
      setScreenshot(null);
      loadData();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  // Payment details: never report success unless the copy really happened,
  // or a member could paste an old clipboard value as the payee.
  const copyToClipboard = async (text) => {
    if (await copyText(text)) toast.success('Copied!');
    else toast.error(COPY_FAILED);
  };

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  // Display-only ratio for the progress bars. The API already did the money
  // math in Decimal and handed us 2dp strings; parseFloat here never feeds a
  // balance, only a bar width.
  const pctOf = (part, whole) => {
    const total = parseFloat(whole || 0);
    if (!(total > 0)) return 0;
    return Math.min(100, Math.max(0, (parseFloat(part || 0) / total) * 100));
  };

  if (loading) {
    return <PageLoader />;
  }

  const hasPaymentDetails = !!(paymentSettings && (paymentSettings.upi_id || paymentSettings.qr_image_url || paymentSettings.account_number));
  const capEnabled = !!capStatus?.enabled;
  const cycleCount = capStatus?.investments?.length || 0;

  const screenshotSize = (s) => (s.size >= 1024 * 1024
    ? `${(s.size / 1024 / 1024).toFixed(1)} MB`
    : `${(s.size / 1024).toFixed(0)} KB`);

  return (
    <Page>
      <BlurFade>
        <PageHeader
          eyebrow="Portfolio"
          title="Investments"
          description="Add funds by UPI or bank transfer, then upload your payment proof for verification."
        />

        {/* Frozen accounts see this before anything else on the page. */}
        {capEnabled && capStatus.renewal?.frozen && (
          <button
            type="button"
            onClick={() => navigate('/roi-cycles')}
            className="mb-4 flex w-full items-start gap-3 rounded-xl border border-danger/30 bg-danger-soft p-4 text-left transition-colors hover:border-danger/50 focus-visible:ring-[3px] focus-visible:ring-danger/30 focus-visible:outline-none sm:items-center"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-danger/15 text-danger">
              <Lock className="size-[1.125rem]" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">Withdrawals are paused</p>
              <p className="mt-0.5 text-sm text-muted-foreground">
                Top up at least <span className="num font-semibold text-foreground">{Rs}{fmt(capStatus.renewal.next_required)}</span> below to reactivate them. Your ROI keeps accruing.
              </p>
            </div>
            <ChevronRight className="mt-1 size-4 shrink-0 text-danger sm:mt-0" aria-hidden="true" />
          </button>
        )}

        {/* ── Balances + 3X cycle summary ── */}
        <div className={cn('grid gap-5', capEnabled && 'lg:grid-cols-5')}>
          <div className={cn('grid min-w-0 grid-cols-2 gap-3 sm:gap-5', capEnabled && 'lg:col-span-2 lg:grid-cols-1')}>
            <StatCard
              label="Principal"
              icon={PiggyBank}
              tone="primary"
              value={<CardFigure className="text-foreground" amount={fmt(wallet?.principal_balance)} />}
            />
            <StatCard
              label="Total ROI"
              icon={Wallet}
              tone="positive"
              value={<CardFigure amount={fmt(wallet?.roi_balance)} />}
            />
          </div>

          {/* ── 3X cycle summary ──
              Deliberately a SUMMARY, not the full breakdown: this is the deposit
              page, and a member who lands here wants to add money. The detail —
              per-top-up dates, ROI paid and finish dates — lives on /roi-cycles,
              one tap away, where it gets a full screen instead of competing with
              the payment form on a phone.

              capStatus is null when the endpoint failed and { enabled: false } for
              legacy members; both cases fall through to the page as it always was. */}
          {capEnabled && (
            <section className="surface-hero flex min-w-0 flex-col gap-4 p-5 sm:p-6 lg:col-span-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                    <Target className="size-4" aria-hidden="true" />
                  </span>
                  <h2 className="truncate text-base font-semibold tracking-tight text-foreground">
                    {capStatus.multiplier}X ROI Cycle
                  </h2>
                </div>
                {capStatus.is_fully_capped ? (
                  <StatusBadge status="completed" variant="warning" label="Cycle complete" />
                ) : (
                  <StatusBadge status="active" label="Earning" icon={TrendingUp} />
                )}
              </div>

              {/* One bar for the whole portfolio; the per-top-up bars are on the
                  cycles page where each has room for its own dates. */}
              <div>
                <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                  <span className="num text-lg font-semibold text-success sm:text-xl">
                    {Rs}{fmt(capStatus.total_roi_received)} <span className="text-sm font-medium text-muted-foreground">paid</span>
                  </span>
                  <span className="num text-xs text-muted-foreground">of {Rs}{fmt(capStatus.max_3x_amount)}</span>
                </div>
                <Meter
                  value={pctOf(capStatus.amount_unlocked, capStatus.max_3x_amount)}
                  tone={capStatus.is_fully_capped ? 'warning' : 'primary'}
                  label={`${capStatus.multiplier}X cycle progress`}
                  className="h-2"
                />
              </div>

              <dl className="grid grid-cols-1 divide-y divide-border rounded-xl border border-border bg-inset sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                {[
                  { label: 'Invested', value: capStatus.total_invested, tone: 'text-foreground' },
                  { label: 'Remaining', value: capStatus.remaining_amount, tone: 'text-warning' },
                  { label: 'Per day', value: capStatus.daily_roi_total, tone: 'text-info' },
                ].map((f) => (
                  <div key={f.label} className="flex min-w-0 items-baseline justify-between gap-3 px-3.5 py-2.5 sm:block sm:py-3">
                    <dt className="truncate text-2xs font-semibold tracking-wide text-muted-foreground uppercase">{f.label}</dt>
                    <dd className={cn('num min-w-0 text-right text-sm font-semibold [overflow-wrap:anywhere] sm:mt-1 sm:text-left sm:text-base', f.tone)}>{Rs}{fmt(f.value)}</dd>
                  </div>
                ))}
              </dl>

              <Button
                type="button"
                variant="secondary"
                className="mt-auto h-11 w-full justify-between"
                onClick={() => navigate('/roi-cycles')}
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <TrendingUp className="text-primary" aria-hidden="true" />
                  <span className="truncate">
                    View all {cycleCount} top-up cycle{cycleCount === 1 ? '' : 's'}
                  </span>
                </span>
                <ChevronRight className="text-muted-foreground" aria-hidden="true" />
              </Button>
            </section>
          )}
        </div>
      </BlurFade>

      {/* ── Deposit flow: 1. pay, 2. submit proof ── */}
      <div className={cn('mt-6 grid gap-5 sm:mt-8', hasPaymentDetails && 'lg:grid-cols-2 lg:items-start')}>
        {hasPaymentDetails && (
          <section className="surface min-w-0 p-5 sm:p-6">
            <div className="mb-4 flex items-center gap-2.5">
              <StepMark n={1} />
              <div className="min-w-0">
                <h2 className="text-base font-semibold tracking-tight text-foreground">Payment Details</h2>
                <p className="text-xs text-muted-foreground">Pay using any of the options below.</p>
              </div>
            </div>

            <div className="flex flex-col gap-4">
              {/* QR Code — kept on pure white so every UPI app can scan it. */}
              {paymentSettings.qr_image_url && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={() => setQrPreview(true)}
                    aria-label="Expand QR code"
                    className="group rounded-2xl border border-border bg-white p-2.5 transition-shadow hover:shadow-overlay focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none sm:p-3"
                  >
                    <img
                      src={paymentSettings.qr_image_url}
                      alt="QR Code"
                      className="size-40 rounded-lg object-contain sm:size-48"
                    />
                    <span className="mt-1.5 flex items-center justify-center gap-1 text-2xs font-medium text-black/55">
                      <QrCode className="size-3" aria-hidden="true" />
                      Tap to expand
                    </span>
                  </button>
                </div>
              )}

              {paymentSettings.upi_id && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-inset py-2.5 pr-2 pl-3.5">
                  <div className="min-w-0">
                    <p className="eyebrow">UPI ID</p>
                    <p className="mt-0.5 font-mono text-sm font-semibold break-all text-foreground">{paymentSettings.upi_id}</p>
                  </div>
                  <Button
                    type="button"
                    variant="soft"
                    size="icon-lg"
                    aria-label="Copy UPI ID"
                    onClick={() => copyToClipboard(paymentSettings.upi_id)}
                  >
                    <Copy />
                  </Button>
                </div>
              )}

              {paymentSettings.account_number && (
                <div className="rounded-xl border border-border bg-inset px-3.5 pt-3 pb-1">
                  <p className="eyebrow flex items-center gap-1.5">
                    <Landmark className="size-3.5" aria-hidden="true" />
                    Bank Details
                  </p>
                  <DataList
                    className="mt-1"
                    items={[
                      paymentSettings.account_holder && { key: 'holder', label: 'Account Holder', value: paymentSettings.account_holder },
                      paymentSettings.bank_name && { key: 'bank', label: 'Bank Name', value: paymentSettings.bank_name },
                      paymentSettings.bank_branch && { key: 'branch', label: 'Branch', value: paymentSettings.bank_branch },
                      paymentSettings.ifsc_code && { key: 'ifsc', label: 'IFSC Code', value: paymentSettings.ifsc_code, mono: true },
                      paymentSettings.account_number && {
                        key: 'acct',
                        label: 'Account Number',
                        value: (
                          <span className="inline-flex max-w-full items-center justify-end gap-1.5">
                            <span className="font-mono text-xs break-all">{paymentSettings.account_number}</span>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label="Copy account number"
                              onClick={() => copyToClipboard(paymentSettings.account_number)}
                            >
                              <Copy />
                            </Button>
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              )}
            </div>
          </section>
        )}

        <form onSubmit={handlePaymentSubmit} className="min-w-0">
          <section className="surface flex flex-col gap-4 p-5 sm:p-6">
            <div className="flex items-center gap-2.5">
              {hasPaymentDetails && <StepMark n={2} />}
              <div className="min-w-0">
                <h2 className="text-base font-semibold tracking-tight text-foreground">Submit Payment Proof</h2>
                <p className="text-xs text-muted-foreground">Enter the amount you paid and attach the screenshot.</p>
              </div>
            </div>

            <Field label="Amount paid" htmlFor="topup-amount">
              <div className="relative">
                <span className="num pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-base font-medium text-muted-foreground sm:text-lg" aria-hidden="true">
                  {Rs}
                </span>
                <Input
                  id="topup-amount"
                  type="number"
                  inputMode="decimal"
                  value={upiAmount}
                  onChange={(e) => setUpiAmount(e.target.value)}
                  className="num h-14 pr-3.5 pl-12 text-xl font-semibold sm:h-16 sm:pl-14 sm:text-2xl md:text-2xl"
                  placeholder="0.00"
                  min="10000"
                  step="0.01"
                  aria-describedby="topup-amount-hint"
                />
              </div>
            </Field>

            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground" id="topup-proof-label">Payment screenshot</span>
              <label
                className={cn(
                  'flex min-h-28 w-full cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-4 transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20 sm:min-h-32',
                  screenshot ? 'border-success/40 bg-success-soft' : 'border-border-strong bg-inset hover:border-primary/40 hover:bg-accent',
                )}
              >
                {screenshot ? (
                  <div className="flex w-full min-w-0 items-center gap-3">
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-success/15 text-success">
                      <CheckCircle2 className="size-5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">{screenshot.name}</p>
                      <p className="num text-xs text-muted-foreground">{screenshotSize(screenshot)}</p>
                    </div>
                    <span className="shrink-0 text-xs font-semibold text-primary">Change</span>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-1.5 text-center">
                    {compressing ? (
                      <Loader2 className="size-6 animate-spin text-primary" aria-hidden="true" />
                    ) : (
                      <CloudUpload className="size-6 text-muted-foreground" aria-hidden="true" />
                    )}
                    <p className="text-sm font-medium text-foreground">
                      {compressing ? 'Preparing image…' : 'Upload payment screenshot'}
                    </p>
                    <p className="text-xs text-subtle-foreground">JPEG, PNG, WebP up to 5MB</p>
                  </div>
                )}
                <input
                  type="file"
                  accept="image/*"
                  onChange={handleScreenshotPick}
                  aria-labelledby="topup-proof-label"
                  className="sr-only"
                />
              </label>
            </div>

            <p id="topup-amount-hint" className="flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2 text-xs font-medium text-muted-foreground">
              <Info className="mt-px size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <span>Minimum top-up is <span className="num font-semibold text-foreground">{Rs}10,000</span> • Admin will verify &amp; credit</span>
            </p>

            <Button type="submit" size="lg" disabled={submitting} className="w-full">
              {submitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Send aria-hidden="true" />}
              <span>{submitting ? 'Submitting...' : 'Submit Payment'}</span>
            </Button>
          </section>
        </form>
      </div>

      {payments.length > 0 && (
        <Section
          className="mt-6 sm:mt-8"
          title="Payment History"
          description="Every payment proof you have submitted and its verification status."
          contentClassName="p-0 sm:p-0 pt-4 sm:pt-4"
        >
          {/* Mobile: record cards */}
          <ul className="divide-y divide-border border-t border-border md:hidden">
            {payments.map((p) => (
              <li key={p.id} className="px-4 py-3.5">
                <div className="flex items-start gap-3">
                  <div className="size-11 shrink-0 overflow-hidden rounded-lg border border-border bg-inset">
                    <img src={getImageUrl(p.screenshot_url)} alt="Payment screenshot" className="size-full object-cover" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <p className="num min-w-0 text-base font-semibold break-words text-foreground">{Rs}{fmt(p.amount_entered)}</p>
                      <StatusBadge status={p.status} />
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
                      <p className="num text-xs text-muted-foreground">{formatDate(p.created_at)}</p>
                      {p.amount_credited && p.status === 'approved' && (
                        <p className="num text-xs font-medium text-success">Credited: {Rs}{fmt(p.amount_credited)}</p>
                      )}
                    </div>
                  </div>
                </div>
                {p.admin_note && (
                  <p className="mt-2.5 rounded-lg bg-inset px-3 py-2 text-xs break-words text-muted-foreground italic">Note: {p.admin_note}</p>
                )}
              </li>
            ))}
          </ul>

          {/* md+: table */}
          <div className="hidden overflow-x-auto border-t border-border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16 pl-5">Proof</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Submitted</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Credited</TableHead>
                  <TableHead className="pr-5">Note</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="pl-5">
                      <div className="size-10 overflow-hidden rounded-lg border border-border bg-inset">
                        <img src={getImageUrl(p.screenshot_url)} alt="Payment screenshot" className="size-full object-cover" />
                      </div>
                    </TableCell>
                    <TableCell className="num font-semibold text-foreground">{Rs}{fmt(p.amount_entered)}</TableCell>
                    <TableCell className="num text-muted-foreground">{formatDate(p.created_at)}</TableCell>
                    <TableCell><StatusBadge status={p.status} /></TableCell>
                    <TableCell className="num text-right font-medium text-success">
                      {p.amount_credited && p.status === 'approved' ? (
                        <>Credited: {Rs}{fmt(p.amount_credited)}</>
                      ) : (
                        <span className="text-subtle-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="max-w-[18rem] pr-5 text-xs whitespace-normal text-muted-foreground italic">
                      {p.admin_note ? <>Note: {p.admin_note}</> : <span className="not-italic text-subtle-foreground">—</span>}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </Section>
      )}

      <Dialog
        open={qrPreview && !!paymentSettings?.qr_image_url}
        onOpenChange={(open) => { if (!open) setQrPreview(false); }}
      >
        <DialogContent showCloseButton={false} className="sm:max-w-md">
          <DialogHeader className="pr-0">
            <DialogTitle>Scan to pay</DialogTitle>
            <DialogDescription>Scan this QR code with any UPI app.</DialogDescription>
          </DialogHeader>
          {paymentSettings?.qr_image_url && (
            <div className="rounded-2xl bg-white p-3">
              <img src={paymentSettings.qr_image_url} alt="QR Code" className="w-full rounded-xl" />
            </div>
          )}
          <Button type="button" variant="secondary" className="h-11 w-full" onClick={() => setQrPreview(false)}>
            <X aria-hidden="true" />
            Close
          </Button>
        </DialogContent>
      </Dialog>
    </Page>
  );
}
