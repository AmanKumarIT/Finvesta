import Rs, { BV } from '../lib/rupee';
import { useState, useEffect } from 'react';
import api, { getImageUrl } from '../lib/api';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import ActivationBlockPanel from '../features/activation/components/ActivationBlockPanel';
import IdStatusBadge from '../features/activation/components/IdStatusBadge';
import useActivationStatus from '../features/activation/useActivationStatus';
import {
  ArrowUpRight, ArrowLeft, BadgeCheck, CheckCircle2, ChevronRight, Clock3, Info, Loader2, Lock,
  Mail, MailCheck, MailWarning, QrCode, Repeat, ShieldAlert, Trash2, Upload, WalletMinimal, XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Page, PageHeader, Section, StatusBadge, Notice, EmptyState, PageLoader, RecordRow, IconTile,
} from '@/components/system';
import { formatDateTime } from '@/lib/dates';
import { payoutIdProblem } from '@/lib/payoutId';

const WITHDRAWAL_OTP_DRAFT_KEY = 'Finevestaa.withdrawalOtpDraft.v1';

/** Under a history row on phones: fee, what arrives, where it goes, and why it was rejected. */
function WithdrawalDetail({ w, fmt }) {
  const rejected = w.status === 'REJECTED';
  return (
    <div className="mt-1.5 space-y-1 text-xs text-muted-foreground">
      <p className="font-medium">{w.wallet_type}</p>
      {!rejected && (
        <p className="num">
          Fee {Rs}{fmt(w.admin_charge)} · You receive <span className="font-semibold text-success">{Rs}{fmt(w.net_amount)}</span>
        </p>
      )}
      {w.upi_id ? <p className="font-mono break-all">To {w.upi_id}</p> : null}
      {rejected && w.reject_reason ? <p className="break-words text-danger">Reason: {w.reject_reason}</p> : null}
    </div>
  );
}

// Admin charge on ROI / referral withdrawals (none on principal). Preview
// only — the server sets the real charge: backend/src/utils/withdrawalFee.js.
// Change the two together.
const ADMIN_FEE_PERCENT = 3;
const ADMIN_FEE_RATE = ADMIN_FEE_PERCENT / 100;

const createDefaultWithdrawForm = (upiId = '') => ({
  wallet_type: 'COMBINED',
  roi_amount: '',
  referral_amount: '',
  amount: '',
  upi_id: upiId,
});

const readStoredOtpDraft = () => {
  try {
    const raw = localStorage.getItem(WITHDRAWAL_OTP_DRAFT_KEY);
    if (!raw) return null;

    const draft = JSON.parse(raw);
    if (!draft?.otpExpiresAt || draft.otpExpiresAt <= Date.now()) {
      localStorage.removeItem(WITHDRAWAL_OTP_DRAFT_KEY);
      return null;
    }

    return draft;
  } catch {
    localStorage.removeItem(WITHDRAWAL_OTP_DRAFT_KEY);
    return null;
  }
};

const removeStoredOtpDraft = () => {
  try {
    localStorage.removeItem(WITHDRAWAL_OTP_DRAFT_KEY);
  } catch {}
};

// Shown before the status call returns; the server sends the same text.
const FUTURE_NOVA_NOTICE = 'Finevestaa is merging with Future Nova. Under the new guidelines, every member must make an investment or deposit of ₹10,000 to restart their income withdrawals.';

export default function Wallet() {
  const navigate = useNavigate();
  // Renewal gate. null when the call failed and { enabled: false } for legacy
  // members — both fall through to the page exactly as it always was, so a
  // hiccup on the newest endpoint can never wrongly block a withdrawal.
  const [capStatus, setCapStatus] = useState(null);
  const [reactivationStatus, setReactivationStatus] = useState(null);
  const [showReactivationNotice, setShowReactivationNotice] = useState(false);
  const [wallet, setWallet] = useState(null);
  const [withdrawals, setWithdrawals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [savedUpiId, setSavedUpiId] = useState('');
  const [savedQrUrl, setSavedQrUrl] = useState('');
  const [qrPreview, setQrPreview] = useState(null);
  const [uploadingQr, setUploadingQr] = useState(false);
  const [withdrawForm, setWithdrawForm] = useState(createDefaultWithdrawForm());
  const [submitting, setSubmitting] = useState(false);
  // Set when the server refuses a withdrawal with the shopping-activation 403.
  // Rendered as a structured panel (progress + link button) inside the modal
  // instead of a bare toast. { code, message, details } from the response.
  const [activationBlock, setActivationBlock] = useState(null);
  // Shared cache with the dashboard card — no extra request.
  const { status: activation } = useActivationStatus();

  // OTP verification flow state
  const [otpStep, setOtpStep] = useState('form'); // 'form' | 'otp'
  const [otpCode, setOtpCode] = useState('');
  const [otpSentTo, setOtpSentTo] = useState('');
  const [otpExpiresAt, setOtpExpiresAt] = useState(null);
  const [otpResendAvailableAt, setOtpResendAvailableAt] = useState(null);
  const [otpResendAfter, setOtpResendAfter] = useState(0);
  const [otpCountdown, setOtpCountdown] = useState(0);
  const [resending, setResending] = useState(false);

  useEffect(() => {
    loadData();

    const draft = readStoredOtpDraft();
    if (!draft) return;

    const expiresIn = Math.max(0, Math.ceil((draft.otpExpiresAt - Date.now()) / 1000));
    const resendIn = draft.otpResendAvailableAt
      ? Math.max(0, Math.ceil((draft.otpResendAvailableAt - Date.now()) / 1000))
      : 0;

    setWithdrawForm({ ...createDefaultWithdrawForm(), ...(draft.withdrawForm || {}) });
    setOtpSentTo(draft.otpSentTo || '');
    setOtpExpiresAt(draft.otpExpiresAt);
    setOtpResendAvailableAt(draft.otpResendAvailableAt || null);
    setOtpCountdown(expiresIn);
    setOtpResendAfter(resendIn);
    setOtpStep('otp');
    setOtpCode('');
    setShowModal(true);
  }, []);

  useEffect(() => {
    if (otpStep !== 'otp' || !otpExpiresAt) return;

    try {
      localStorage.setItem(
        WITHDRAWAL_OTP_DRAFT_KEY,
        JSON.stringify({
          withdrawForm,
          otpSentTo,
          otpExpiresAt,
          otpResendAvailableAt,
        })
      );
    } catch {}
  }, [otpStep, withdrawForm, otpSentTo, otpExpiresAt, otpResendAvailableAt]);

  const loadData = async () => {
    try {
      const [wRes, wrRes, upiRes, capRes, reactivationRes] = await Promise.allSettled([
        api.get('/wallet'),
        api.get('/withdrawals'),
        api.get('/wallet/upi'),
        api.get('/investments/cap-status'),
        api.get('/withdrawals/reactivation-status'),
      ]);
      if (capRes.status === 'fulfilled') setCapStatus(capRes.value.data);
      if (reactivationRes.status === 'fulfilled') setReactivationStatus(reactivationRes.value.data);
      if (wRes.status === 'fulfilled') {
        setWallet(wRes.value.data);
      } else {
        console.error('Wallet load error:', wRes.reason?.response?.data || wRes.reason?.message);
        toast.error(wRes.reason?.response?.data?.error || 'Failed to load wallet balance');
      }
      if (wrRes.status === 'fulfilled') {
        setWithdrawals(wrRes.value.data);
      } else {
        console.error('Withdrawals load error:', wrRes.reason?.response?.data || wrRes.reason?.message);
      }
      if (upiRes.status === 'fulfilled') {
        setSavedUpiId(upiRes.value.data.upi_id || '');
        setSavedQrUrl(upiRes.value.data.upi_qr_url || '');
      } else {
        console.error('UPI load error:', upiRes.reason?.response?.data || upiRes.reason?.message);
      }
    } catch (err) {
      console.error('Wallet page error:', err);
      toast.error('Failed to load wallet');
    } finally {
      setLoading(false);
    }
  };

  const frozen = !!capStatus?.enabled && !!capStatus?.renewal?.frozen;
  // Future Nova merger pause: INCOME (ROI, referral, combined) is gated until a
  // ₹10,000 top-up; principal stays withdrawable for members who have one.
  const needsReactivation = reactivationStatus?.allowed === false;
  const principalOnly = needsReactivation && !capStatus?.enabled;
  const withdrawBlocked = frozen || (needsReactivation && !principalOnly);

  useEffect(() => {
    if (needsReactivation && showModal && withdrawForm.wallet_type !== 'PRINCIPAL') {
      setShowModal(false);
      setShowReactivationNotice(true);
    }
  }, [needsReactivation, showModal, withdrawForm.wallet_type]);

  const openWithdrawModal = () => {
    setShowReactivationNotice(true);
  };

  const continueWithdrawFlow = () => {
    setShowReactivationNotice(false);
    if (needsReactivation && !principalOnly) {
      return;
    }
    // Fail fast and explain, rather than letting the member fill the form and
    // be refused by the server after an OTP round-trip. The server enforces
    // this independently — this is UX, not the control.
    if (frozen) {
      toast.error(`Top up at least ${Rs}${fmt(capStatus.renewal.next_required)} to reactivate withdrawals`);
      navigate('/roi-cycles');
      return;
    }

    if (otpStep === 'otp' && otpExpiresAt && otpExpiresAt > Date.now()
      && (!principalOnly || withdrawForm.wallet_type === 'PRINCIPAL')) {
      setShowModal(true);
      return;
    }

    removeStoredOtpDraft();
    setActivationBlock(null);
    setWithdrawForm(principalOnly
      ? { ...createDefaultWithdrawForm(savedUpiId), wallet_type: 'PRINCIPAL' }
      : createDefaultWithdrawForm(savedUpiId));
    setQrPreview(null);
    setShowModal(true);
    setOtpStep('form');
    setOtpCode('');
    setOtpSentTo('');
    setOtpExpiresAt(null);
    setOtpResendAvailableAt(null);
    setOtpResendAfter(0);
    setOtpCountdown(0);
  };

  // Tick down the resend cooldown / OTP expiry countdown every second.
  useEffect(() => {
    if (otpStep !== 'otp') return undefined;
    const id = setInterval(() => {
      if (otpResendAvailableAt) {
        setOtpResendAfter(Math.max(0, Math.ceil((otpResendAvailableAt - Date.now()) / 1000)));
      }
      if (otpExpiresAt) {
        const remain = Math.max(0, Math.ceil((otpExpiresAt - Date.now()) / 1000));
        setOtpCountdown(remain);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [otpStep, otpExpiresAt, otpResendAvailableAt]);

  const handleQrUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.error('File size must be less than 5MB'); return; }
    if (!file.type.startsWith('image/')) { toast.error('Please upload an image file'); return; }
    try {
      setUploadingQr(true);
      const formData = new FormData();
      formData.append('upi_qr', file);
      if (withdrawForm.upi_id.trim()) formData.append('upi_id', withdrawForm.upi_id.trim());
      const res = await api.post('/wallet/upi-qr', formData, { headers: { 'Content-Type': 'multipart/form-data' } });
      const reader = new FileReader();
      reader.onload = (e) => setQrPreview(e.target?.result);
      reader.readAsDataURL(file);
      setSavedQrUrl(res.data.upi_qr_url);
      if (res.data.upi_id) setSavedUpiId(res.data.upi_id);
      toast.success('UPI QR uploaded!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to upload QR');
    } finally {
      setUploadingQr(false);
    }
  };

  const handleRemoveQr = async () => {
    try {
      setUploadingQr(true);
      await api.delete('/wallet/upi-qr');
      setSavedQrUrl('');
      setQrPreview(null);
      toast.success('QR code removed');
    } catch { toast.error('Failed to remove QR'); }
    finally { setUploadingQr(false); }
  };

  // A failed send used to leave the resend button immediately clickable, so a
  // provider outage turned into a retry storm (production logs showed one user
  // retrying 11 times, another looping every ~20 s). The API now returns
  // `retry_after_seconds` on 429/503; honour it so the button stays disabled
  // for as long as the server says it is pointless to try again.
  // 403 { code: 'SHOPPING_ACTIVATION_REQUIRED' | 'ACTIVATION_HOLD', details }
  // → render the friendly panel instead of a toast. Returns true when the
  // error was the activation gate so callers can stop there. Any pending OTP
  // is abandoned: verifying it would only be refused by the same gate.
  const captureActivationBlock = (err) => {
    const data = err?.response?.data;
    if (data?.code !== 'SHOPPING_ACTIVATION_REQUIRED' && data?.code !== 'ACTIVATION_HOLD') return false;
    setActivationBlock({ code: data.code, message: data.error, details: data.details || {} });
    removeStoredOtpDraft();
    setOtpStep('form');
    setOtpCode('');
    setOtpExpiresAt(null);
    setOtpResendAvailableAt(null);
    setOtpResendAfter(0);
    setOtpCountdown(0);
    return true;
  };

  const applyRetryAfter = (err) => {
    const wait = Number(err?.response?.data?.retry_after_seconds);
    if (!Number.isFinite(wait) || wait <= 0) return;
    setOtpResendAvailableAt(Date.now() + wait * 1000);
    setOtpResendAfter(wait);
  };

  // Step 1: user clicks "Submit Withdrawal" — request OTP via email.
  const handleRequestOtp = async (e) => {
    e.preventDefault();
    const problem = payoutIdProblem(withdrawForm.upi_id);
    if (problem) {
      toast.error(problem);
      return;
    }
    setSubmitting(true);
    try {
      const body = withdrawForm.wallet_type === 'COMBINED'
        ? {
            mode: 'COMBINED',
            roi_amount: parseFloat(withdrawForm.roi_amount) || 0,
            referral_amount: parseFloat(withdrawForm.referral_amount) || 0,
            upi_id: withdrawForm.upi_id,
          }
        : {
            wallet_type: withdrawForm.wallet_type,
            amount: parseFloat(withdrawForm.amount),
            upi_id: withdrawForm.upi_id,
          };
      const res = await api.post('/withdrawals/send-otp', body);
      const now = Date.now();
      const expiresIn = res.data.expires_in_seconds || 300;
      const resendAfter = res.data.resend_after_seconds || 60;
      setOtpSentTo(res.data.masked_email || '');
      setOtpExpiresAt(now + expiresIn * 1000);
      setOtpResendAvailableAt(now + resendAfter * 1000);
      setOtpResendAfter(resendAfter);
      setOtpCountdown(expiresIn);
      setOtpStep('otp');
      setOtpCode('');
      toast.success('OTP sent to your email');
    } catch (err) {
      if (captureActivationBlock(err)) return;
      applyRetryAfter(err);
      toast.error(err.response?.data?.error || 'Failed to send OTP');
    } finally {
      setSubmitting(false);
    }
  };

  // Step 2: user submits OTP — verify, then auto-create the withdrawal.
  const handleVerifyAndSubmit = async (e) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(otpCode)) {
      toast.error('Enter the 6-digit code');
      return;
    }
    setSubmitting(true);
    try {
      const verifyRes = await api.post('/withdrawals/verify-otp', { otp: otpCode });
      const token = verifyRes.data.withdrawal_token;
      if (!token) throw new Error('Verification did not return a token');

      await api.post('/withdrawals', { withdrawal_token: token });

      toast.success('Withdrawal request submitted!');
      setSavedUpiId(withdrawForm.upi_id);
      removeStoredOtpDraft();
      setShowModal(false);
      setOtpStep('form');
      setOtpCode('');
      setOtpSentTo('');
      setOtpExpiresAt(null);
      setOtpResendAvailableAt(null);
      setOtpResendAfter(0);
      setOtpCountdown(0);
      setWithdrawForm(createDefaultWithdrawForm());
      loadData();
    } catch (err) {
      if (captureActivationBlock(err)) return;
      toast.error(err.response?.data?.error || 'Verification failed');
    } finally {
      setSubmitting(false);
    }
  };

  // Resend OTP (re-runs send-otp using the same form payload).
  const handleResendOtp = async () => {
    if (otpResendAfter > 0 || resending) return;
    setResending(true);
    try {
      const body = withdrawForm.wallet_type === 'COMBINED'
        ? {
            mode: 'COMBINED',
            roi_amount: parseFloat(withdrawForm.roi_amount) || 0,
            referral_amount: parseFloat(withdrawForm.referral_amount) || 0,
            upi_id: withdrawForm.upi_id,
          }
        : {
            wallet_type: withdrawForm.wallet_type,
            amount: parseFloat(withdrawForm.amount),
            upi_id: withdrawForm.upi_id,
          };
      const res = await api.post('/withdrawals/send-otp', body);
      const now = Date.now();
      const expiresIn = res.data.expires_in_seconds || 300;
      const resendAfter = res.data.resend_after_seconds || 60;
      setOtpSentTo(res.data.masked_email || otpSentTo);
      setOtpExpiresAt(now + expiresIn * 1000);
      setOtpResendAvailableAt(now + resendAfter * 1000);
      setOtpResendAfter(resendAfter);
      setOtpCountdown(expiresIn);
      setOtpCode('');
      toast.success('A new OTP has been sent');
    } catch (err) {
      if (captureActivationBlock(err)) return;
      applyRetryAfter(err);
      toast.error(err.response?.data?.error || 'Failed to resend OTP');
    } finally {
      setResending(false);
    }
  };

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const totalBalance = wallet
    ? parseFloat(wallet.principal_balance || 0) + parseFloat(wallet.roi_balance || 0) + parseFloat(wallet.referral_balance || 0)
    : 0;

  // A member under the 3X cap has no separate principal to take out: their
  // capital is returned inside the daily payout (3X total = 1X capital + 2X
  // profit), so offering a PRINCIPAL withdrawal would be offering a 4th X.
  // The server refuses it either way; this stops us asking for it at all.
  const capped = !!capStatus?.enabled;
  const walletTypes = principalOnly
    ? ['PRINCIPAL']
    : capped
      ? ['COMBINED', 'ROI', 'REFERRAL']
      : ['COMBINED', 'PRINCIPAL', 'ROI', 'REFERRAL'];

  const getMaxBalance = () => {
    if (!wallet) return 0;
    if (withdrawForm.wallet_type === 'COMBINED') return 0;
    // Defence in depth: never quote a principal MAX to a capped member even if
    // the selector is somehow bypassed.
    if (withdrawForm.wallet_type === 'PRINCIPAL' && capped) return 0;
    const map = { PRINCIPAL: 'principal_balance', ROI: 'roi_balance', REFERRAL: 'referral_balance' };
    return parseFloat(wallet[map[withdrawForm.wallet_type]] || 0);
  };

  const roiMax = wallet ? parseFloat(wallet.roi_balance || 0) : 0;
  const refMax = wallet ? parseFloat(wallet.referral_balance || 0) : 0;

  const isCombined = withdrawForm.wallet_type === 'COMBINED';
  const combinedRoiAmt = parseFloat(withdrawForm.roi_amount || 0);
  const combinedRefAmt = parseFloat(withdrawForm.referral_amount || 0);
  const combinedTotal = combinedRoiAmt + combinedRefAmt;
  const combinedAdminCharge = combinedTotal * ADMIN_FEE_RATE;
  const combinedNetAmount = combinedTotal - combinedAdminCharge;

  const adminCharge = withdrawForm.wallet_type !== 'PRINCIPAL' ? parseFloat(withdrawForm.amount || 0) * ADMIN_FEE_RATE : 0;
  const netAmount = parseFloat(withdrawForm.amount || 0) - adminCharge;
  const hasPendingOtp = otpStep === 'otp' && otpExpiresAt && otpExpiresAt > Date.now();
  // Shown under the field once something is typed; an empty field is left to "required".
  const upiProblem = withdrawForm.upi_id.trim() ? payoutIdProblem(withdrawForm.upi_id) : null;

  if (loading) {
    return <PageLoader />;
  }

  const balanceBuckets = [
    { label: 'Principal', value: wallet?.principal_balance, dot: 'bg-brand-blue' },
    { label: 'ROI', value: wallet?.roi_balance, dot: 'bg-success' },
    { label: 'Referral', value: wallet?.referral_balance, dot: 'bg-brand-sun' },
  ];

  const resetOtpToForm = () => {
    removeStoredOtpDraft();
    setOtpStep('form');
    setOtpCode('');
    setOtpSentTo('');
    setOtpExpiresAt(null);
    setOtpResendAvailableAt(null);
    setOtpResendAfter(0);
    setOtpCountdown(0);
  };

  return (
    <Page>
      <PageHeader
        eyebrow="Wallet"
        title="Your balances"
        description="Everything you hold with Finevestaa, and every withdrawal you have requested."
      />

      <BlurFade>
        <div className="grid gap-5 lg:grid-cols-12 lg:gap-6">
          {/* Balance hero — total plus each bucket that makes it up. */}
          <section className="surface-hero flex min-w-0 flex-col overflow-hidden rounded-2xl lg:col-span-7" aria-labelledby="wallet-total-label">
            <div className="flex flex-1 flex-col p-5 sm:p-7">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <p id="wallet-total-label" className="eyebrow">Total Balance</p>
                {/* This is the page where an inactive ID actually bites — the balance
                    is real but none of it can leave. Say so next to the number,
                    before the member tries and gets refused. */}
                <IdStatusBadge status={activation} size="md" showDot={false} />
              </div>
              <div className="flex min-w-0 items-baseline gap-2 pt-4 lg:my-auto">
                <span className="num text-lg font-medium text-muted-foreground sm:text-2xl">{BV}</span>
                <h2 className="num min-w-0 font-display text-[1.875rem] leading-none font-medium tracking-[-0.025em] text-foreground [overflow-wrap:anywhere] sm:text-[2.25rem] lg:text-[2.625rem]">
                  {fmt(totalBalance)}
                </h2>
              </div>
            </div>

            <dl className="grid grid-cols-1 divide-y divide-border border-t border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              {balanceBuckets.map((b) => (
                <div key={b.label} className="flex min-w-0 items-center justify-between gap-3 px-5 py-3.5 sm:flex-col sm:items-start sm:justify-start sm:gap-1.5 sm:px-6 sm:py-4">
                  <dt className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                    <span className={cn('size-2 shrink-0 rounded-full', b.dot)} aria-hidden="true" />
                    {b.label}
                  </dt>
                  <dd className="num min-w-0 text-right text-sm font-semibold text-foreground [overflow-wrap:anywhere] sm:text-left sm:text-base">
                    {BV}{fmt(b.value)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          {/* Withdrawal action — reasons it is blocked sit above the button. */}
          <Section
            className="lg:col-span-5"
            title="Withdraw funds"
            description="Each request is confirmed with a one-time code sent to your email."
            contentClassName="flex flex-col gap-3"
          >
            {/* Renewal freeze — shown above the action so the member reads WHY the
                button is disabled before they try to press it. */}
            {frozen && (
              <Notice
                tone="danger"
                icon={Lock}
                title="Withdrawals are paused"
                action={(
                  <Button type="button" variant="destructive" size="sm" onClick={() => navigate('/roi-cycles')}>
                    See details <ChevronRight aria-hidden="true" />
                  </Button>
                )}
              >
                {capStatus.renewal.slots.length === 1
                  ? 'One investment has finished its 3X cycle.'
                  : `${capStatus.renewal.slots.length} investments have finished their 3X cycles.`}
                {' '}Top up at least <span className="num font-semibold text-foreground">{Rs}{fmt(capStatus.renewal.next_required)}</span> to reactivate them.
                Your balance is safe and your ROI keeps accruing.
              </Notice>
            )}

            {needsReactivation && (
              <Notice
                tone="danger"
                icon={ShieldAlert}
                title="Income withdrawals are paused"
                action={(
                  <Button type="button" variant="destructive" size="sm" className="h-auto min-h-8 py-1.5 text-left whitespace-normal" onClick={() => navigate('/investments')}>
                    Make a top-up or investment <ChevronRight aria-hidden="true" />
                  </Button>
                )}
              >
                {reactivationStatus.message}
              </Notice>
            )}

            <Button
              type="button"
              size="lg"
              variant={withdrawBlocked ? 'secondary' : 'default'}
              onClick={openWithdrawModal}
              aria-disabled={withdrawBlocked}
              className={cn('w-full', withdrawBlocked && 'text-muted-foreground')}
            >
              {withdrawBlocked ? <Lock aria-hidden="true" /> : <ArrowUpRight aria-hidden="true" />}
              {withdrawBlocked ? 'Withdrawals paused' : 'Withdraw'}
            </Button>

            {hasPendingOtp && !showModal && (
              <button
                type="button"
                onClick={openWithdrawModal}
                className="flex w-full min-w-0 items-center justify-between gap-3 rounded-xl border border-info/25 bg-info-soft p-3 text-left transition-colors hover:border-info/40"
              >
                <span className="flex min-w-0 items-center gap-3">
                  <IconTile icon={MailWarning} tone="info" className="size-9" />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-foreground">Verification pending</span>
                    <span className="block truncate text-xs text-muted-foreground">Code sent to {otpSentTo || 'your email'}</span>
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-info">
                  Continue <ChevronRight className="size-3.5" aria-hidden="true" />
                </span>
              </button>
            )}
          </Section>
        </div>
      </BlurFade>

      <Section
        className="mt-4 lg:mt-5"
        title="Withdrawal History"
        actions={withdrawals.length > 0 ? (
          <span className="num text-xs leading-6 font-medium text-muted-foreground">
            {withdrawals.length} {withdrawals.length === 1 ? 'request' : 'requests'}
          </span>
        ) : null}
        contentClassName="p-0 pt-3 sm:p-0 sm:pt-4"
      >
        {withdrawals.length === 0 ? (
          <EmptyState compact icon={WalletMinimal} title="No withdrawals yet" className="border-t border-border" />
        ) : (
          <>
            {/* Mobile: record rows */}
            <ul className="divide-y divide-border border-t border-border md:hidden">
              {withdrawals.map((w) => {
                const [variant, StatusIcon, tile] = withdrawalStatusStyle(w.status);
                return (
                  <li key={w.id}>
                    <RecordRow
                      leading={<IconTile icon={StatusIcon} tone={tile} />}
                      title={<span className="num font-semibold">{Rs}{fmt(w.requested_amount)}</span>}
                      subtitle={formatDateTime(w.created_at)}
                      trailing={<StatusBadge status={w.status} variant={variant} icon={StatusIcon} />}
                    >
                      <WithdrawalDetail w={w} fmt={fmt} />
                    </RecordRow>
                  </li>
                );
              })}
            </ul>

            {/* md+: table */}
            <div className="hidden border-t border-border md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Date</TableHead>
                    <TableHead>Wallet</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead className="text-right">Fee</TableHead>
                    <TableHead className="text-right">You receive</TableHead>
                    <TableHead>Paid to</TableHead>
                    <TableHead className="pr-5 text-right">Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {withdrawals.map((w) => {
                    const [variant, StatusIcon] = withdrawalStatusStyle(w.status);
                    return (
                      <TableRow key={w.id}>
                        <TableCell className="num pl-5 text-muted-foreground">{formatDateTime(w.created_at)}</TableCell>
                        <TableCell className="font-medium">{w.wallet_type}</TableCell>
                        <TableCell className="num text-right font-semibold">{Rs}{fmt(w.requested_amount)}</TableCell>
                        <TableCell className="num text-right text-muted-foreground">
                          {w.status === 'REJECTED' ? <span className="text-subtle-foreground">—</span> : <>{Rs}{fmt(w.admin_charge)}</>}
                        </TableCell>
                        <TableCell className="num text-right font-semibold text-success">
                          {w.status === 'REJECTED' ? <span className="font-normal text-subtle-foreground">—</span> : <>{Rs}{fmt(w.net_amount)}</>}
                        </TableCell>
                        <TableCell className="max-w-[14rem] whitespace-normal">
                          {w.upi_id
                            ? <span className="font-mono text-xs break-all text-muted-foreground">{w.upi_id}</span>
                            : <span className="text-subtle-foreground">—</span>}
                        </TableCell>
                        <TableCell className="pr-5 text-right whitespace-normal">
                          <StatusBadge status={w.status} variant={variant} icon={StatusIcon} className="ml-auto" />
                          {w.status === 'REJECTED' && w.reject_reason ? (
                            <p className="mt-1 ml-auto max-w-[14rem] text-xs break-words text-muted-foreground">{w.reject_reason}</p>
                          ) : null}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </Section>

      {/* Future Nova policy notice — the gate in front of every withdrawal. */}
      <Dialog open={showReactivationNotice} onOpenChange={(open) => { if (!open) setShowReactivationNotice(false); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <IconTile icon={Lock} tone="danger" className="mb-2" />
            <DialogTitle>Withdrawal policy update</DialogTitle>
            <DialogDescription>
              {reactivationStatus?.message || FUTURE_NOVA_NOTICE}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            {needsReactivation ? (
              <>
                <Button type="button" size="lg" className="h-auto min-h-12 w-full py-2.5 whitespace-normal" onClick={() => navigate('/investments')}>Make a ₹10,000 investment or deposit</Button>
                {principalOnly && (
                  <Button type="button" size="lg" variant="outline" className="w-full" onClick={continueWithdrawFlow}>Withdraw principal</Button>
                )}
              </>
            ) : (
              <Button type="button" size="lg" className="w-full" onClick={continueWithdrawFlow}>Continue to withdrawal</Button>
            )}
            <Button type="button" variant="ghost" className="w-full" onClick={() => setShowReactivationNotice(false)}>Close</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Withdrawal dialog — cannot be dismissed from outside while an OTP is pending. */}
      <Dialog
        open={showModal}
        onOpenChange={(open) => { if (!open && otpStep !== 'otp') setShowModal(false); }}
      >
        <DialogContent
          className="sm:max-w-lg"
          showCloseButton={otpStep !== 'otp'}
          onEscapeKeyDown={(e) => { if (otpStep === 'otp') e.preventDefault(); }}
        >
          <DialogHeader>
            <IconTile icon={otpStep === 'otp' ? MailCheck : WalletMinimal} tone="primary" className="mb-2" />
            <DialogTitle>{otpStep === 'otp' ? 'Verify Withdrawal' : 'Withdraw Funds'}</DialogTitle>
            <DialogDescription>
              {otpStep === 'otp'
                ? <>We sent a 6-digit code to <span className="font-mono break-all text-foreground">{otpSentTo}</span></>
                : principalOnly
                  ? 'Withdraw from your principal balance.'
                  : 'Withdraw ROI + Referral together or separately'}
            </DialogDescription>
          </DialogHeader>

          {otpStep === 'otp' ? (
            <form onSubmit={handleVerifyAndSubmit} className="flex min-w-0 flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="withdraw-otp" className="text-sm font-medium text-foreground">Verification Code</label>
                <Input
                  id="withdraw-otp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="num h-14 text-center font-mono text-2xl font-semibold tracking-[0.5em] md:text-2xl"
                  placeholder="••••••"
                  aria-describedby="withdraw-otp-timer"
                  required
                />
              </div>

              <div id="withdraw-otp-timer" className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">
                  {otpCountdown > 0
                    ? <>Code expires in <span className="num font-mono font-semibold text-warning">{Math.floor(otpCountdown / 60)}:{String(otpCountdown % 60).padStart(2, '0')}</span></>
                    : <span className="font-medium text-danger">Code expired — request a new one</span>}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleResendOtp}
                  disabled={otpResendAfter > 0 || resending}
                  className="text-primary hover:text-primary"
                >
                  {resending ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Repeat aria-hidden="true" />}
                  <span className="num">{resending ? 'Resending...' : otpResendAfter > 0 ? `Resend in ${otpResendAfter}s` : 'Resend OTP'}</span>
                </Button>
              </div>

              <Notice tone="warning" icon={Info}>
                You can check Gmail and return here. Never share this code with anyone, including support staff.
              </Notice>

              <div className="flex flex-col gap-2 pt-1">
                <Button
                  type="submit"
                  size="lg"
                  className="w-full"
                  disabled={submitting || otpCode.length !== 6}
                  aria-busy={submitting}
                >
                  {submitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : <BadgeCheck aria-hidden="true" />}
                  {submitting ? 'Verifying...' : 'Verify & Submit'}
                </Button>
                <Button type="button" variant="ghost" className="w-full" onClick={resetOtpToForm}>
                  <ArrowLeft aria-hidden="true" /> Back to form
                </Button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleRequestOtp} className="flex min-w-0 flex-col gap-5">
              {/* Shopping-activation gate: the server's 403 details rendered
                  as progress + next step instead of a bare error toast. The
                  next step lives on /activation, so the panel navigates there
                  rather than trying to upload a bill inside this modal. */}
              <ActivationBlockPanel block={activationBlock} />

              {/* Wallet Type */}
              <fieldset className="flex min-w-0 flex-col gap-1.5">
                <legend className="mb-1.5 text-sm font-medium text-foreground">Wallet</legend>
                <div
                  className={cn(
                    'grid gap-1.5 rounded-xl border border-border bg-inset p-1',
                    walletTypes.length === 1 && 'grid-cols-1',
                    walletTypes.length === 3 && 'grid-cols-3',
                    walletTypes.length === 4 && 'grid-cols-2 sm:grid-cols-4',
                  )}
                >
                  {walletTypes.map((type) => {
                    const active = withdrawForm.wallet_type === type;
                    return (
                      <button
                        key={type}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setWithdrawForm({ ...withdrawForm, wallet_type: type, amount: '', roi_amount: '', referral_amount: '' })}
                        className={cn(
                          'h-11 min-w-0 rounded-lg px-2 text-xs font-semibold tracking-wide transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none sm:h-10',
                          active
                            ? 'border border-border-strong bg-elevated text-foreground shadow-[0_1px_0_rgb(255_255_255/0.9)_inset]'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {type}
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* Payout destination */}
              <div className="grid gap-5">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="withdraw-upi-id" className="text-sm font-medium text-foreground">UPI ID or wallet address</label>
                  <Input
                    id="withdraw-upi-id"
                    type="text"
                    value={withdrawForm.upi_id}
                    onChange={(e) => setWithdrawForm({ ...withdrawForm, upi_id: e.target.value })}
                    className="font-mono"
                    placeholder="name@upi or 0x… BEP20 address"
                    required
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck="false"
                    aria-invalid={upiProblem ? true : undefined}
                    aria-describedby="withdraw-upi-id-help"
                  />
                  {upiProblem ? (
                    <p id="withdraw-upi-id-help" className="text-xs font-medium text-danger" role="alert">{upiProblem}</p>
                  ) : (
                    <p id="withdraw-upi-id-help" className="text-xs text-muted-foreground">
                      Your payment is sent exactly here. Paste it rather than typing, and check it before you submit.
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <span id="withdraw-upi-qr-label" className="text-sm font-medium text-foreground">UPI QR Code</span>
                  {(qrPreview || savedQrUrl) ? (
                    <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-inset p-3">
                      <div className="shrink-0 rounded-lg bg-white p-1.5">
                        <img src={qrPreview || getImageUrl(savedQrUrl)} alt="UPI QR" className="size-20 rounded object-contain" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="flex items-center gap-1.5 text-sm font-semibold text-success">
                          <CheckCircle2 className="size-4" aria-hidden="true" />QR Uploaded
                        </p>
                        <p className="mt-0.5 text-xs text-muted-foreground">Admin will use this to send payment</p>
                        <div className="mt-2.5 flex flex-wrap gap-2">
                          <label
                            className={cn(
                              buttonVariants({ variant: 'outline', size: 'sm' }),
                              'cursor-pointer has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50',
                              uploadingQr && 'pointer-events-none opacity-50',
                            )}
                          >
                            {uploadingQr ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Repeat aria-hidden="true" />}
                            Replace
                            <input type="file" accept="image/*" onChange={handleQrUpload} disabled={uploadingQr} className="sr-only" />
                          </label>
                          <Button type="button" variant="destructive" size="sm" onClick={handleRemoveQr} disabled={uploadingQr}>
                            <Trash2 aria-hidden="true" />Remove
                          </Button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <label className="group block cursor-pointer rounded-xl has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/50">
                      <div className="flex items-center gap-3 rounded-xl border border-dashed border-border-strong bg-inset p-3 transition-colors group-hover:border-primary/40">
                        <IconTile icon={uploadingQr ? Loader2 : QrCode} tone="primary" className={cn('size-12', uploadingQr && '[&_svg]:animate-spin')} />
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground">{uploadingQr ? 'Uploading...' : 'Upload UPI QR Code'}</p>
                          <p className="text-xs text-muted-foreground">So admin can scan & pay you directly</p>
                        </div>
                        <Upload className="ml-auto size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      </div>
                      <input type="file" accept="image/*" onChange={handleQrUpload} disabled={uploadingQr} className="sr-only" />
                    </label>
                  )}
                </div>
              </div>

              {/* Combined Mode: Two amount fields */}
              {isCombined ? (
                <div className="grid gap-5">
                  <AmountInput
                    id="withdraw-roi-amount"
                    label="ROI Amount"
                    dot="bg-success"
                    max={<>{Rs}{fmt(roiMax)}</>}
                    value={withdrawForm.roi_amount}
                    onChange={(e) => setWithdrawForm({ ...withdrawForm, roi_amount: e.target.value })}
                    min="0"
                  />
                  <AmountInput
                    id="withdraw-referral-amount"
                    label="Referral Amount"
                    dot="bg-brand-sun"
                    max={<>{Rs}{fmt(refMax)}</>}
                    value={withdrawForm.referral_amount}
                    onChange={(e) => setWithdrawForm({ ...withdrawForm, referral_amount: e.target.value })}
                    min="0"
                  />
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Info className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>Minimum Combined Withdrawal: <span className="num">{Rs}1,000</span></span>
                  </p>
                </div>
              ) : (
                /* Single wallet mode: Original amount field */
                <div className="flex flex-col gap-1.5">
                  <AmountInput
                    id="withdraw-amount"
                    label="Amount"
                    max={<>{Rs}{fmt(getMaxBalance())}</>}
                    value={withdrawForm.amount}
                    onChange={(e) => setWithdrawForm({ ...withdrawForm, amount: e.target.value })}
                    min="1000"
                    large
                    required
                  />
                  <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Info className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                    <span>Minimum Withdrawal: <span className="num">{Rs}1,000</span></span>
                  </p>
                </div>
              )}

              {/* Fee breakdown - Combined mode */}
              {isCombined && combinedTotal > 0 && (
                <FeeSummary
                  rows={[
                    combinedRoiAmt > 0 && { label: 'ROI', value: <>{Rs}{fmt(combinedRoiAmt)}</> },
                    combinedRefAmt > 0 && { label: 'Referral', value: <>{Rs}{fmt(combinedRefAmt)}</> },
                    { label: 'Total', value: <>{Rs}{fmt(combinedTotal)}</> },
                    { label: `Admin Fee (${ADMIN_FEE_PERCENT}%)`, value: <>-{Rs}{fmt(combinedAdminCharge)}</> },
                  ]}
                  receive={<>{Rs}{fmt(combinedNetAmount)}</>}
                />
              )}

              {/* Fee breakdown - Single wallet mode */}
              {!isCombined && parseFloat(withdrawForm.amount || 0) > 0 && (
                <FeeSummary
                  rows={[
                    { label: 'Amount', value: <>{Rs}{fmt(withdrawForm.amount)}</> },
                    { label: `Admin Fee (${ADMIN_FEE_PERCENT}%)`, value: withdrawForm.wallet_type === 'PRINCIPAL' ? `${Rs}0.00` : `-${Rs}${fmt(adminCharge)}` },
                  ]}
                  receive={<>{Rs}{fmt(withdrawForm.wallet_type === 'PRINCIPAL' ? withdrawForm.amount : netAmount)}</>}
                />
              )}

              <div className="flex flex-col gap-2 pt-1">
                <Button type="submit" size="lg" className="w-full" disabled={submitting} aria-busy={submitting}>
                  {submitting ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Mail aria-hidden="true" />}
                  {submitting ? 'Sending OTP...' : 'Send Verification Code'}
                </Button>
                <Button type="button" variant="ghost" className="w-full" onClick={() => setShowModal(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </Page>
  );
}

/* ── Local presentation helpers ─────────────────────────────────────────── */

// Same three-way split the history always used: APPROVED, REJECTED, and
// everything else shown as in-progress.
function withdrawalStatusStyle(status) {
  if (status === 'APPROVED') return ['success', CheckCircle2, 'success'];
  if (status === 'REJECTED') return ['danger', XCircle, 'danger'];
  return ['warning', Clock3, 'warning'];
}

function AmountInput({ id, label, dot, max, value, onChange, min, large = false, required = false }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <label htmlFor={id} className="flex items-center gap-2 text-sm font-medium text-foreground">
          {dot ? <span className={cn('size-2 shrink-0 rounded-full', dot)} aria-hidden="true" /> : null}
          {label}
        </label>
        <span className="num text-xs font-medium text-muted-foreground">MAX: {max}</span>
      </div>
      <div className="relative">
        <span className="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-base text-muted-foreground" aria-hidden="true">{Rs}</span>
        <Input
          id={id}
          type="number"
          value={value}
          onChange={onChange}
          className={cn('num pl-10 font-semibold', large ? 'h-14 text-2xl md:text-2xl' : 'h-12 text-lg md:text-lg')}
          placeholder="0.00"
          min={min}
          step="0.01"
          required={required}
        />
      </div>
    </div>
  );
}

function FeeSummary({ rows, receive }) {
  return (
    <div className="rounded-xl border border-border bg-inset px-4 py-1">
      <dl>
        {rows.filter(Boolean).map((row) => (
          <div key={row.label} className="flex items-baseline justify-between gap-4 border-b border-border py-2.5 text-sm">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="num min-w-0 text-right font-semibold text-foreground [overflow-wrap:anywhere]">{row.value}</dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-4 py-3">
          <dt className="text-sm font-semibold text-foreground">You Receive</dt>
          <dd className="num min-w-0 text-right text-lg font-semibold text-success [overflow-wrap:anywhere]">{receive}</dd>
        </div>
      </dl>
    </div>
  );
}
