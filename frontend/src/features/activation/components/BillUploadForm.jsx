/**
 * @file The bill upload form — the only path to an active ID.
 *
 * Built for a member standing on a phone holding a paper bill: one big photo
 * target, one big amount field, and everything else folded away as optional.
 *
 * THE PHOTO IS COMPRESSED THE MOMENT IT IS PICKED, not at submit time, so the
 * member is told about an oversized image immediately instead of after typing
 * the amount and waiting through a slow mobile upload. A photo of a paper bill
 * is exactly the 4-12 MB case lib/compressImage exists for: above roughly 7 MB
 * Vercel's proxy 502s before the request ever reaches the backend, and the
 * member sees a generic failure we never even get to log.
 */
import { useEffect, useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import {
  CheckCircle2, ChevronDown, CloudUpload, Hourglass, IdCard, ImagePlus, Loader2, ReceiptText,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field, IconTile } from '@/components/system';
import { cn } from '@/lib/utils';
import Rs from '../../../lib/rupee';
import compressImage from '../../../lib/compressImage';
import { useUploadBill } from '../useBills';
import {
  BILL_ID_HINT,
  MAX_UPLOAD_BYTES,
  UPLOAD_FALLBACK,
  billErrorMessage,
  fileSizeLabel,
  fmtAmount,
  pendingLimitCopy,
  validateBillDraft,
} from '../model/bills';

const EMPTY = { amount: '', shopName: '', billNumber: '', billDate: '' };

export default function BillUploadForm({
  requiredAmount,
  remainingAmount,
  memberId,
  pendingCount = 0,
  maxPendingBills = null,
  onUploaded,
}) {
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [compressing, setCompressing] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const previewRef = useRef(null);
  const upload = useUploadBill();
  const uid = useId();
  const ids = {
    photo: `${uid}-photo`,
    amount: `${uid}-amount`,
    shop: `${uid}-shop`,
    number: `${uid}-number`,
    date: `${uid}-date`,
    details: `${uid}-details`,
  };

  // One object URL alive at a time; the last one dies with the component.
  useEffect(() => () => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
  }, []);

  const setPicked = (nextFile) => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = nextFile ? URL.createObjectURL(nextFile) : null;
    setPreview(previewRef.current);
    setFile(nextFile);
  };

  const handlePick = async (e) => {
    const picked = e.target.files?.[0];
    e.target.value = ''; // let the same photo be re-picked after an error
    if (!picked) return;

    setCompressing(true);
    try {
      const compressed = await compressImage(picked);
      if (compressed.size > MAX_UPLOAD_BYTES) {
        setPicked(null);
        toast.error(
          `That photo is ${fileSizeLabel(compressed.size)}, which is too large to upload. ` +
          'Please retake it in lower resolution, or crop it to just the bill.'
        );
        return;
      }
      setPicked(compressed);
    } finally {
      setCompressing(false);
    }
  };

  // The server refuses a bill past the cap with a 400 — but only AFTER the
  // photo has been compressed and pushed up a mobile connection. Say it here,
  // before any of that is spent.
  const pendingLimit = pendingLimitCopy(pendingCount, maxPendingBills);
  const atPendingLimit = pendingLimit.reached;

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (atPendingLimit) return toast.error(pendingLimit.message);
    const problem = validateBillDraft({ file, amount: form.amount, billDate: form.billDate });
    if (problem) return toast.error(problem);

    try {
      const data = await upload.mutateAsync({
        file,
        amount: form.amount,
        shopName: form.shopName,
        billNumber: form.billNumber,
        billDate: form.billDate,
      });
      toast.success(data?.message || 'Bill uploaded — our team will review it shortly.');
      setPicked(null);
      setForm(EMPTY);
      setShowDetails(false);
      onUploaded?.(data?.bill);
    } catch (err) {
      toast.error(billErrorMessage(err, UPLOAD_FALLBACK, { upload: true }));
    }
  };

  const submitting = upload.isPending;
  const disabled = submitting || atPendingLimit;

  return (
    <form onSubmit={handleSubmit} className="surface min-w-0 overflow-hidden" aria-labelledby={`${uid}-title`}>
      <div className="flex items-start gap-3 border-b border-border px-4 py-4 sm:px-5">
        <IconTile icon={ReceiptText} tone="primary" />
        <div className="min-w-0">
          <h3 id={`${uid}-title`} className="text-base font-semibold tracking-tight text-foreground">
            Upload your shopping bill
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">A clear photo and the total printed on it.</p>
        </div>
      </div>

      <div className="space-y-6 p-5 sm:p-6">
        {/* The one thing that gets a bill rejected most often. */}
        <div className="flex items-start gap-3 rounded-lg border border-info/25 bg-info-soft p-3">
          <IdCard className="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
          <div className="min-w-0 text-sm">
            <p className="leading-relaxed text-muted-foreground">{BILL_ID_HINT}</p>
            {memberId && (
              <p className="mt-1.5 text-xs text-muted-foreground">
                Your member ID:{' '}
                <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-xs font-semibold break-all text-foreground">
                  {memberId}
                </span>
              </p>
            )}
          </div>
        </div>

        {/* The cap, stated before a photo is spent on finding out about it. */}
        {atPendingLimit && (
          <div role="alert" className="flex items-start gap-3 rounded-lg border border-danger/25 bg-danger-soft p-3">
            <Hourglass className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
            <p className="text-sm leading-relaxed text-foreground">{pendingLimit.message}</p>
          </div>
        )}

        <div className="grid gap-6 md:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1.5">
            <span id={`${ids.photo}-label`} className="text-sm font-medium text-foreground">Bill photo</span>
            <label
              htmlFor={ids.photo}
              className={cn(
                'flex min-h-36 w-full flex-1 flex-col items-center justify-center overflow-hidden rounded-xl border-2 border-dashed transition-colors focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20',
                file ? 'border-success/35 bg-success-soft' : 'border-border-strong bg-inset',
                disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:border-primary/50 hover:bg-accent',
              )}
            >
              {file ? (
                <div className="flex w-full min-w-0 items-center gap-3 px-4 py-3">
                  {preview && (
                    <img src={preview} alt="Selected bill" className="h-20 w-16 shrink-0 rounded-lg border border-border object-cover" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-foreground">{file.name}</p>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      <span className="num">{fileSizeLabel(file.size)}</span> · tap to change
                    </p>
                  </div>
                  <CheckCircle2 className="size-5 shrink-0 text-success" aria-label="Photo ready" />
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
                  <span className="flex size-11 items-center justify-center rounded-full border border-border bg-surface text-muted-foreground">
                    {compressing
                      ? <Loader2 className="size-5 animate-spin text-primary" aria-hidden="true" />
                      : <ImagePlus className="size-5" aria-hidden="true" />}
                  </span>
                  <p className="text-sm font-medium text-foreground" aria-live="polite">
                    {compressing ? 'Preparing photo…' : 'Take or choose a photo of the bill'}
                  </p>
                  <p className="text-xs text-subtle-foreground">JPEG, PNG or WebP — we shrink it for you</p>
                </div>
              )}
              <input
                id={ids.photo}
                type="file"
                accept="image/*"
                onChange={handlePick}
                className="sr-only"
                disabled={disabled}
                aria-labelledby={`${ids.photo}-label`}
              />
            </label>
          </div>

          <Field
            label="Total on the bill"
            htmlFor={ids.amount}
            hint={
              <>
                Type the total exactly as printed. Our team approves the amount they can read on the bill, which is the
                amount that counts toward your <span className="num font-medium text-foreground">{Rs}{fmtAmount(requiredAmount ?? 2000)}</span>.
              </>
            }
          >
            <div className="relative">
              <span className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-base font-medium text-muted-foreground sm:text-lg">
                {Rs}
              </span>
              <Input
                id={ids.amount}
                type="number"
                inputMode="decimal"
                value={form.amount}
                onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
                className="num h-14 pr-3.5 pl-12 text-xl font-semibold sm:h-16 sm:pl-14 sm:text-2xl md:text-2xl"
                placeholder="0.00"
                min="1"
                step="0.01"
                disabled={disabled}
                aria-describedby={`${ids.amount}-hint`}
              />
            </div>
          </Field>
        </div>

        {/* Optional details, folded away — nothing here blocks an upload. */}
        <div className="rounded-lg border border-border">
          <button
            type="button"
            onClick={() => setShowDetails((v) => !v)}
            aria-expanded={showDetails}
            aria-controls={ids.details}
            className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-3.5 py-2 text-left text-sm font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <span>Shop name, bill number, date (optional)</span>
            <ChevronDown className={cn('size-4 shrink-0 transition-transform', showDetails && 'rotate-180')} aria-hidden="true" />
          </button>

          {showDetails && (
            <div id={ids.details} className="grid gap-5 border-t border-border p-3.5 sm:grid-cols-2">
              <Field label="Shop name" htmlFor={ids.shop} optional>
                <Input
                  id={ids.shop}
                  type="text"
                  value={form.shopName}
                  onChange={(e) => setForm((f) => ({ ...f, shopName: e.target.value }))}
                  placeholder="Shop name"
                  maxLength={200}
                  disabled={disabled}
                />
              </Field>
              <Field label="Bill / invoice number" htmlFor={ids.number} optional>
                <Input
                  id={ids.number}
                  type="text"
                  value={form.billNumber}
                  onChange={(e) => setForm((f) => ({ ...f, billNumber: e.target.value }))}
                  placeholder="Bill / invoice number"
                  maxLength={120}
                  disabled={disabled}
                  className="font-mono placeholder:font-sans"
                />
              </Field>
              <Field label="Bill date" htmlFor={ids.date} optional className="sm:col-span-2 sm:max-w-[calc(50%-0.5rem)]">
                <Input
                  id={ids.date}
                  type="date"
                  value={form.billDate}
                  max={new Date().toISOString().slice(0, 10)}
                  onChange={(e) => setForm((f) => ({ ...f, billDate: e.target.value }))}
                  disabled={disabled}
                  className="num"
                />
              </Field>
            </div>
          )}
        </div>
      </div>

      <div className="space-y-4 border-t border-border bg-elevated/40 px-4 py-4 sm:px-5">
        <Button
          type="submit"
          size="lg"
          disabled={disabled || compressing}
          className="w-full"
        >
          {submitting
            ? <Loader2 className="animate-spin" aria-hidden="true" />
            : atPendingLimit
              ? <Hourglass aria-hidden="true" />
              : <CloudUpload aria-hidden="true" />}
          {atPendingLimit ? 'Waiting on our review' : submitting ? 'Uploading…' : 'Submit bill for approval'}
        </Button>

        {remainingAmount != null && Number(remainingAmount) > 0 && (
          <p className="text-center text-xs text-muted-foreground">
            <span className="num font-semibold text-foreground">{Rs}{fmtAmount(remainingAmount)}</span> of approved shopping still to go. You can send more than one bill.
          </p>
        )}
      </div>
    </form>
  );
}
