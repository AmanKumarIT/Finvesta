import { useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import {
  Banknote, CheckCircle2, Download, FileSpreadsheet, FileText, Info, Landmark,
  Loader2, PiggyBank, ReceiptText, TrendingUp, Users,
} from 'lucide-react';
import api from '../../lib/api';
import { cn } from '@/lib/utils';
import { Page, PageHeader, Section, Field, DataList } from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const REPORT_TYPES = [
  {
    value: 'withdrawals',
    label: 'Withdrawals',
    desc: 'All withdrawal requests — amounts, charges, UPI, status',
    icon: Landmark,
    hasStatus: true,
  },
  {
    value: 'investments',
    label: 'Investment Requests',
    desc: 'Deposit payment requests submitted for verification',
    icon: Banknote,
    hasStatus: true,
  },
  {
    value: 'deposits',
    label: 'Principal Deposits',
    desc: 'Credited capital earning ROI, with lock periods',
    icon: PiggyBank,
  },
  {
    value: 'transactions',
    label: 'All Transactions',
    desc: 'Complete ledger — ROI, deposits, commissions, charges',
    icon: ReceiptText,
  },
  {
    value: 'roi',
    label: 'ROI Payouts',
    desc: 'Daily ROI credits paid to users',
    icon: TrendingUp,
  },
  {
    value: 'referrals',
    label: 'Referral Income',
    desc: 'Direct / L2 / L3 referral bonuses and L1–L21 level commissions',
    icon: Users,
  },
];

const DATE_PRESETS = [
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '15d', label: 'Last 15 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: 'all', label: 'All Time' },
  { value: 'custom', label: 'Custom Range' },
];

const STATUS_OPTIONS = ['all', 'pending', 'approved', 'rejected'];

const PRESET_DAYS = { '7d': 6, '15d': 14, '30d': 29 };

function buildDateParams(range, customFrom, customTo) {
  if (range === 'all') return {};

  if (range === 'custom') {
    const from = new Date(`${customFrom}T00:00:00`);
    const to = new Date(`${customTo}T23:59:59.999`);
    return { dateFrom: from.toISOString(), dateTo: to.toISOString() };
  }

  const now = new Date();
  const from = new Date(now);
  if (range !== 'today') from.setDate(from.getDate() - PRESET_DAYS[range]);
  from.setHours(0, 0, 0, 0);

  return { dateFrom: from.toISOString(), dateTo: now.toISOString() };
}

function filenameFromDisposition(header) {
  const match = /filename="?([^";]+)"?/i.exec(header || '');
  return match ? match[1] : null;
}

async function readBlobError(err) {
  try {
    const text = await err.response.data.text();
    return JSON.parse(text).error;
  } catch {
    return null;
  }
}

/* Presentational helpers (local to this page). */

function StepHeading({ step, children }) {
  return (
    <h2 className="mb-3 flex items-center gap-2.5 text-base font-semibold tracking-tight text-foreground">
      {step ? (
        <span className="num flex size-6 shrink-0 items-center justify-center rounded-full border border-border-strong bg-elevated text-2xs font-semibold text-muted-foreground">
          {step}
        </span>
      ) : null}
      {children}
    </h2>
  );
}

function Chip({ active, onClick, children, className }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'h-9 shrink-0 rounded-full border px-3.5 text-xs font-semibold whitespace-nowrap transition-colors',
        active
          ? 'border-primary/40 bg-primary-soft text-primary'
          : 'border-border bg-inset text-muted-foreground hover:border-border-strong hover:text-foreground',
        className,
      )}
    >
      {children}
    </button>
  );
}

// Below 420px the cards sit one per row, so they switch to a compact
// horizontal layout (icon · text · check) instead of a tall stacked tile.
function OptionCard({ active, onClick, icon: Icon, title, desc, badge }) {
  const check = active ? <CheckCircle2 className="size-[1.125rem] text-primary" aria-hidden="true" /> : null;
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex min-w-0 items-center gap-3 rounded-xl border p-3.5 text-left transition-colors min-[420px]:flex-col min-[420px]:items-stretch min-[420px]:p-4',
        active
          ? 'border-primary/50 bg-primary-soft'
          : 'border-border bg-surface hover:border-border-strong hover:bg-elevated',
      )}
    >
      <span className="flex shrink-0 items-center justify-between gap-2">
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-lg',
            active ? 'bg-primary text-primary-foreground' : 'bg-elevated text-muted-foreground',
          )}
        >
          <Icon className="size-[1.125rem]" aria-hidden="true" />
        </span>
        <span className="hidden items-center gap-1.5 min-[420px]:flex">
          {badge}
          {check}
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn('text-sm font-semibold', active ? 'text-foreground' : 'text-foreground/90')}>{title}</span>
          {badge ? <span className="min-[420px]:hidden">{badge}</span> : null}
        </span>
        <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">{desc}</span>
      </span>
      {check ? <span className="shrink-0 min-[420px]:hidden">{check}</span> : null}
    </button>
  );
}

export default function AdminExports() {
  const [reportType, setReportType] = useState('withdrawals');
  const [status, setStatus] = useState('all');
  const [dateRange, setDateRange] = useState('15d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [format, setFormat] = useState('xlsx');
  const [downloading, setDownloading] = useState(false);

  const selectedType = REPORT_TYPES.find((t) => t.value === reportType);

  const customError = useMemo(() => {
    if (dateRange !== 'custom') return '';
    if (!customFrom || !customTo) return 'Select both From and To dates';
    if (customFrom > customTo) return 'From date must be before To date';
    return '';
  }, [dateRange, customFrom, customTo]);

  const handleDownload = async () => {
    if (customError) {
      toast.error(customError);
      return;
    }
    setDownloading(true);
    try {
      const params = {
        format,
        ...buildDateParams(dateRange, customFrom, customTo),
        ...(selectedType.hasStatus && status !== 'all' ? { status } : {}),
      };
      const response = await api.get(`/admin/export/${reportType}`, {
        params,
        responseType: 'blob',
        timeout: 180000,
      });

      const fallbackName = `TFG_${reportType}_${dateRange === 'all' ? 'all_time' : dateRange}.${format}`;
      const filename = filenameFromDisposition(response.headers['content-disposition']) || fallbackName;

      const url = URL.createObjectURL(new Blob([response.data]));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      toast.success('Report downloaded');
    } catch (err) {
      toast.error((await readBlobError(err)) || 'Failed to download report');
    } finally {
      setDownloading(false);
    }
  };

  const rangeLabel = DATE_PRESETS.find((p) => p.value === dateRange)?.label;

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Reports"
          title="Download Reports"
          description="Export any history as an Excel or CSV file — opens directly in WPS Office, MS Excel and Google Sheets."
        />
      </BlurFade>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
        {/* Configuration */}
        <div className="min-w-0 space-y-6">
          {/* Report type */}
          <section>
            <StepHeading step={1}>Report Type</StepHeading>
            <div className="grid grid-cols-1 gap-4 min-[420px]:grid-cols-2 xl:grid-cols-3">
              {REPORT_TYPES.map((type) => (
                <OptionCard
                  key={type.value}
                  active={reportType === type.value}
                  onClick={() => {
                    setReportType(type.value);
                    if (!type.hasStatus) setStatus('all');
                  }}
                  icon={type.icon}
                  title={type.label}
                  desc={type.desc}
                />
              ))}
            </div>
          </section>

          {/* Status filter (withdrawals / investments only) */}
          {selectedType?.hasStatus && (
            <section>
              <StepHeading>Status</StepHeading>
              <div role="group" aria-label="Status" className="flex flex-wrap gap-2">
                {STATUS_OPTIONS.map((option) => (
                  <Chip
                    key={option}
                    active={status === option}
                    onClick={() => setStatus(option)}
                    className="capitalize"
                  >
                    {option === 'all' ? 'All Statuses' : option}
                  </Chip>
                ))}
              </div>
            </section>
          )}

          {/* Date range */}
          <section>
            <StepHeading step={2}>Date Range</StepHeading>
            <div role="group" aria-label="Date range" className="flex flex-wrap gap-2">
              {DATE_PRESETS.map((preset) => (
                <Chip
                  key={preset.value}
                  active={dateRange === preset.value}
                  onClick={() => setDateRange(preset.value)}
                >
                  {preset.label}
                </Chip>
              ))}
            </div>

            {dateRange === 'custom' && (
              <div className="surface mt-4 p-4">
                <div className="grid grid-cols-1 gap-4 min-[420px]:grid-cols-2 sm:max-w-md">
                  <Field label="From" htmlFor="export-from">
                    <Input
                      id="export-from"
                      type="date"
                      value={customFrom}
                      max={customTo || undefined}
                      onChange={(e) => setCustomFrom(e.target.value)}
                      className="num px-3"
                    />
                  </Field>
                  <Field label="To" htmlFor="export-to">
                    <Input
                      id="export-to"
                      type="date"
                      value={customTo}
                      min={customFrom || undefined}
                      onChange={(e) => setCustomTo(e.target.value)}
                      className="num px-3"
                    />
                  </Field>
                </div>
                {customError && (
                  <p className="mt-3 flex items-center gap-1.5 text-xs font-medium text-warning" role="status">
                    <Info className="size-4 shrink-0" aria-hidden="true" />
                    {customError}
                  </p>
                )}
              </div>
            )}
          </section>

          {/* File format */}
          <section>
            <StepHeading step={3}>File Format</StepHeading>
            <div className="grid grid-cols-1 gap-4 min-[420px]:grid-cols-2 xl:max-w-2xl">
              <OptionCard
                active={format === 'xlsx'}
                onClick={() => setFormat('xlsx')}
                icon={FileSpreadsheet}
                title="Excel (.xlsx)"
                desc="Formatted sheet with totals — WPS Office & Excel"
                badge={<Badge variant="success">Recommended</Badge>}
              />
              <OptionCard
                active={format === 'csv'}
                onClick={() => setFormat('csv')}
                icon={FileText}
                title="CSV (.csv)"
                desc="Universal plain format — opens anywhere"
              />
            </div>
          </section>
        </div>

        {/* Summary + download */}
        <aside className="min-w-0 lg:sticky lg:top-6 lg:self-start">
          <Section title="Your report" description="Review the selection, then download.">
            <DataList
              items={[
                { label: 'Report', value: selectedType?.label },
                selectedType?.hasStatus && status !== 'all'
                  ? { label: 'Status', value: status.toUpperCase() }
                  : null,
                { label: 'Range', value: rangeLabel },
                { label: 'Format', value: format.toUpperCase(), mono: true },
              ]}
            />
            <Button
              size="lg"
              onClick={handleDownload}
              disabled={downloading || Boolean(customError)}
              aria-busy={downloading}
              className="mt-4 w-full"
            >
              {downloading ? (
                <>
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  Preparing file…
                </>
              ) : (
                <>
                  <Download aria-hidden="true" />
                  Download Report
                </>
              )}
            </Button>
          </Section>
        </aside>
      </div>
    </Page>
  );
}
