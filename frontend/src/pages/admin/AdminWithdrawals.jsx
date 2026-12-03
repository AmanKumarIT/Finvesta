import Rs from '../../lib/rupee';
import { useCallback, useEffect, useRef, useState } from 'react';
import api, { getImageUrl } from '../../lib/api';
import toast from 'react-hot-toast';
import {
  ArrowDownUp, Check, Clock3, History, ImageOff, Loader2, QrCode, Search, X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { CopyButton, EmptyState, StatusBadge } from '@/components/system';
import ConfirmDialog from '@/components/system/confirm-dialog';
import RequestHistoryModal from './RequestHistoryModal';
import { formatDate } from '@/lib/dates';
import { hasPayoutDestination, isAdminDeduction } from '@/lib/adminPrincipal';

const VISIBLE_LIMIT = 10;
const REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'ALL'];
const isCancelled = (err) => err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError';

const QR_UNAVAILABLE = 'QR image unavailable — user needs to re-upload';

/**
 * A principal withdrawal booked by an admin principal cut: already APPROVED,
 * no UPI and nothing to pay, so its row shows no UPI copy or QR.
 */
function AdminDeductionBadge({ className }) {
  return <Badge variant="neutral" className={className}>Admin deduction</Badge>;
}

/* ── Local presentation helpers ───────────────────────────────────────── */

function Initials({ children, className }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-10 shrink-0 items-center justify-center rounded-full border border-primary/20 bg-primary-soft text-xs font-semibold text-primary',
        className,
      )}
    >
      {children}
    </span>
  );
}

/** QR thumbnail on a white tile (QR codes must scan). Opens the full-size viewer. */
function QrThumb({ src, broken, onBroken, onOpen, size = 'md', name }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Open UPI QR code${name ? ` for ${name}` : ''}`}
      className={cn(
        'group relative block shrink-0 overflow-hidden rounded-xl bg-white p-1.5 ring-1 ring-border transition-shadow hover:ring-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        size === 'lg' ? 'size-36' : 'size-16',
      )}
    >
      {broken ? (
        <span className="flex h-full w-full flex-col items-center justify-center gap-1 rounded-lg bg-elevated p-1.5 text-center text-2xs leading-tight text-muted-foreground">
          <ImageOff className="size-4" aria-hidden="true" />
          {size === 'lg' ? QR_UNAVAILABLE : 'Unavailable'}
        </span>
      ) : (
        <img
          src={src}
          alt="UPI QR"
          className="h-full w-full rounded-lg object-contain"
          onError={(e) => { e.currentTarget.onerror = null; onBroken(); }}
        />
      )}
    </button>
  );
}

/**
 * Four-way status filter that always fits: an equal-width grid, with the
 * count stacked under the label on phones (360px) and inline from sm up.
 */
function StatusFilter({ options, value, onChange, ariaLabel }) {
  const onKeyDown = (e) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const idx = options.findIndex((o) => o.value === value);
    const next = (idx + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length;
    onChange(options[next].value);
    e.currentTarget.querySelectorAll('[role="tab"]')[next]?.focus();
  };
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className="grid grid-cols-4 gap-1 rounded-xl border border-border bg-inset p-1"
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(opt.value)}
            className={cn(
              'flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg border px-1 text-xs font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-row sm:gap-1.5 sm:text-sm',
              active
                ? 'border-border-strong bg-elevated text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <span className="truncate">{opt.label}</span>
            {opt.count != null ? (
              <span className={cn('num rounded-full px-1.5 text-2xs', active ? 'bg-primary-soft text-primary' : 'bg-neutral-soft')}>
                {opt.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function RowSkeleton() {
  return (
    <div className="divide-y divide-border">
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-4 sm:px-5">
          <Skeleton className="size-10 rounded-full" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3.5 w-2/5" />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-5 w-20" />
        </div>
      ))}
    </div>
  );
}

export default function AdminWithdrawals() {
  const [withdrawals, setWithdrawals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('PENDING');
  // 'newest' | 'oldest' — order of the queue and of the history window.
  const [sort, setSort] = useState('newest');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [stats, setStats] = useState({ pending_volume: 0, pending_count: 0 });
  const [pagination, setPagination] = useState({ total: 0, page: 1, limit: VISIBLE_LIMIT, pages: 0 });
  const [statusCounts, setStatusCounts] = useState({ PENDING: 0, APPROVED: 0, REJECTED: 0 });
  const [historyStatus, setHistoryStatus] = useState(null);
  const [fullscreenQr, setFullscreenQr] = useState(null);
  // Presentation-only: which row's approve/reject is in flight, and which QR
  // images failed to load (replaces the old innerHTML fallback).
  const [acting, setActing] = useState(null);
  const [brokenQr, setBrokenQr] = useState({});
  // Approve/reject confirmation: { w, action } for the row awaiting confirmation.
  const [confirm, setConfirm] = useState(null);
  // Optional note for a rejection; the member sees it in their history.
  const [rejectReason, setRejectReason] = useState('');
  // Bumped after an approve / reject so the open history window reloads.
  const [historyRefresh, setHistoryRefresh] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const loadData = useCallback(async (signal) => {
    setLoading(true);
    try {
      const params = {
        page: 1,
        limit: VISIBLE_LIMIT,
        summary: true,
        counts: true,
        search: debouncedSearch || undefined,
        sort,
        ...(tab === 'ALL' ? {} : { status: tab }),
      };
      const { data } = await api.get('/admin/withdrawals', { params, signal });
      setWithdrawals(data.withdrawals || []);
      setPagination(data.pagination || { total: data.withdrawals?.length || 0, page: 1, limit: VISIBLE_LIMIT, pages: 1 });
      if (data.summary) {
        setStats(data.summary);
      }
      if (data.status_counts) {
        setStatusCounts(data.status_counts);
      }
    } catch (err) {
      if (!isCancelled(err)) toast.error('Failed to load');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [debouncedSearch, tab, sort]);

  useEffect(() => {
    const controller = new AbortController();
    loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const handleAction = async (id, action, reason) => {
    try {
      await api.post(`/admin/withdrawals/${id}/${action}`, action === 'reject' && reason ? { reason } : undefined);
      toast.success(`Withdrawal ${action}d`);
      loadData();
      setHistoryRefresh((n) => n + 1);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Action failed');
    }
  };

  // Disables the row's buttons while its request runs; handleAction is unchanged.
  const runAction = async (id, action, reason) => {
    if (acting) return;
    setActing({ id, action });
    try {
      await handleAction(id, action, reason);
    } finally {
      setActing(null);
    }
  };

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const getInitials = (name) => {
    if (!name) return '??';
    return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
  };

  const timeAgo = (date) => {
    const diff = Date.now() - new Date(date).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  const filtered = withdrawals.filter(w => {
    if (!search) return true;
    const q = search.toLowerCase();
    return w.user?.full_name?.toLowerCase().includes(q) ||
           w.user?.email?.toLowerCase().includes(q) ||
           w.id?.toString().toLowerCase().includes(q) ||
           w.upi_id?.toLowerCase().includes(q);
  });

  const statusOptions = REQUEST_STATUSES.map((t) => {
    const count = t === 'ALL'
      ? Object.values(statusCounts).reduce((sum, value) => sum + value, 0)
      : statusCounts[t];
    return {
      value: t,
      label: t.charAt(0) + t.slice(1).toLowerCase(),
      count: t !== 'ALL' ? (count || 0) : undefined,
    };
  });

  // Keep the last QR on screen while the viewer animates closed.
  const lastQr = useRef(null);
  if (fullscreenQr) lastQr.current = fullscreenQr;
  const qrView = fullscreenQr || lastQr.current;

  // Keep the last confirmation on screen while the dialog animates closed.
  const lastConfirm = useRef(null);
  if (confirm) lastConfirm.current = confirm;
  const confirmView = confirm || lastConfirm.current;
  const confirmIsReject = confirmView?.action === 'reject';

  const onConfirmAction = async () => {
    if (!confirm) return;
    await runAction(confirm.w.id, confirm.action, rejectReason.trim());
    setConfirm(null);
  };

  const tabLabel = tab.charAt(0) + tab.slice(1).toLowerCase();
  const markBroken = (id) => setBrokenQr((prev) => ({ ...prev, [id]: true }));
  const qrSrc = (w) => getImageUrl(w.user.upi_qr_url);

  /** Approve / reject for a pending row, or the settled status otherwise. */
  const renderActions = (w, layout) => {
    if (w.status === 'PENDING') {
      const busy = acting?.id === w.id;
      return (
        <div className={cn('flex gap-2', layout === 'card' ? 'w-full sm:justify-end' : 'justify-end')}>
          <Button
            type="button"
            size={layout === 'card' ? 'lg' : 'sm'}
            className={cn(layout === 'card' && 'h-11 flex-1 sm:min-w-36 sm:flex-none')}
            onClick={() => setConfirm({ w, action: 'approve' })}
            disabled={Boolean(acting)}
            aria-busy={busy && acting.action === 'approve'}
          >
            {busy && acting.action === 'approve'
              ? <Loader2 className="animate-spin" aria-hidden="true" />
              : <Check aria-hidden="true" />}
            Approve
          </Button>
          <Button
            type="button"
            variant="destructive"
            size={layout === 'card' ? 'lg' : 'sm'}
            className={cn(layout === 'card' && 'h-11 flex-1 sm:min-w-36 sm:flex-none')}
            onClick={() => { setRejectReason(''); setConfirm({ w, action: 'reject' }); }}
            disabled={Boolean(acting)}
            aria-busy={busy && acting.action === 'reject'}
          >
            {busy && acting.action === 'reject'
              ? <Loader2 className="animate-spin" aria-hidden="true" />
              : <X aria-hidden="true" />}
            Reject
          </Button>
        </div>
      );
    }
    return (
      <div className={cn('flex gap-2', layout === 'card' ? 'w-full flex-wrap items-center justify-between' : 'flex-col items-end gap-1')}>
        <StatusBadge
          status={w.status === 'APPROVED' ? 'approved' : 'rejected'}
          label={w.status === 'APPROVED' ? 'Approved' : 'Rejected'}
        />
        {w.processed_at && (
          <span className="num text-xs text-muted-foreground">
            {formatDate(w.processed_at)}
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Summary + filters */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <section className="surface-hero flex min-w-0 flex-col justify-between gap-5 p-5 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <p className="eyebrow">Total pending volume</p>
            <Badge variant="warning" className="gap-1">
              <Clock3 aria-hidden="true" />
              <span className="num">{stats.pending_count}</span> Active
            </Badge>
          </div>
          <p className="num min-w-0 font-display text-[1.625rem] leading-none font-medium tracking-[-0.025em] break-words text-foreground sm:text-[2rem] xl:text-[2.25rem]">
            {Rs}{fmt(stats.pending_volume)}
          </p>
        </section>

        <section className="surface flex min-w-0 flex-col justify-center gap-3 p-5 sm:p-6">
          <div className="relative">
            <label htmlFor="admin-withdrawal-search" className="sr-only">Search withdrawals</label>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              id="admin-withdrawal-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name, email, ID or UPI"
              className="pl-10"
            />
          </div>
          <StatusFilter
            ariaLabel="Withdrawal status"
            value={tab}
            onChange={setTab}
            options={statusOptions}
          />
        </section>
      </div>

      {/* Queue */}
      <section className="surface min-w-0 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {tab === 'ALL' ? 'All withdrawals' : `${tabLabel} withdrawals`}
          </h2>
          <div className="flex shrink-0 items-center gap-3">
            {!loading && (
              <span className="num text-xs text-muted-foreground">
                {(pagination?.total || 0).toLocaleString('en-IN')} total
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-10 sm:h-8"
              onClick={() => setSort((s) => (s === 'newest' ? 'oldest' : 'newest'))}
              aria-label={`Sorted ${sort} first. Show ${sort === 'newest' ? 'oldest' : 'newest'} first`}
            >
              <ArrowDownUp aria-hidden="true" />
              {sort === 'newest' ? 'Newest first' : 'Oldest first'}
            </Button>
          </div>
        </div>

        {loading ? (
          <RowSkeleton />
        ) : filtered.length === 0 ? (
          <EmptyState
            title={tab === 'ALL' ? 'No withdrawals yet' : `No ${tab.toLowerCase()} withdrawals`}
          />
        ) : (
          <>
            {/* Below xl: record cards (the six-column table needs ~1000px). */}
            <ul className="divide-y divide-border xl:hidden">
              {filtered.map((w) => (
                <li key={w.id} className="space-y-4.5 px-4 py-4">
                  <div className="flex items-start gap-3">
                    <Initials>{getInitials(w.user?.full_name)}</Initials>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">{w.user?.full_name}</p>
                      <p className="mt-0.5 truncate font-mono text-xs text-subtle-foreground" title={String(w.id)}>#{w.id}</p>
                      <p className="mt-0.5 flex min-w-0 items-center gap-x-1.5 text-xs text-muted-foreground">
                        <span className="truncate font-medium">{w.wallet_type}</span>
                        <span aria-hidden="true">·</span>
                        <span className="shrink-0">{timeAgo(w.created_at)}</span>
                      </p>
                      {isAdminDeduction(w) && <AdminDeductionBadge className="mt-1.5" />}
                    </div>
                  </div>

                  <div className="flex items-end justify-between gap-3 rounded-xl bg-elevated px-3.5 py-3">
                    <div className="min-w-0">
                      <p className="eyebrow">Requested</p>
                      <p className="num mt-1 text-xl font-semibold break-words text-foreground">{Rs}{fmt(w.requested_amount)}</p>
                    </div>
                    <p className="num shrink-0 text-xs text-muted-foreground">Fee: {Rs}{fmt(w.admin_charge)}</p>
                  </div>

                  {hasPayoutDestination(w) && (w.upi_id || w.user?.upi_qr_url) && (
                    <div className="flex items-start gap-3">
                      {w.user?.upi_qr_url && (
                        <QrThumb
                          size="lg"
                          src={qrSrc(w)}
                          name={w.user?.full_name}
                          broken={brokenQr[w.id]}
                          onBroken={() => markBroken(w.id)}
                          onOpen={() => setFullscreenQr(qrSrc(w))}
                        />
                      )}
                      {w.upi_id && (
                        <div className="min-w-0 flex-1">
                          <p className="eyebrow">UPI ID</p>
                          <div className="mt-1 flex items-start gap-1.5">
                            <p className="min-w-0 flex-1 font-mono text-sm break-all text-success">{w.upi_id}</p>
                            <CopyButton value={w.upi_id} label="Copy UPI ID" className="-mt-1.5 size-10" />
                          </div>
                        </div>
                      )}
                      {!w.upi_id && w.user?.upi_qr_url && (
                        <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                          <span className="eyebrow block">UPI QR Code</span>
                          <span className="mt-1 block">Tap to enlarge</span>
                        </p>
                      )}
                    </div>
                  )}

                  {renderActions(w, 'card')}
                </li>
              ))}
            </ul>

            {/* xl+: table */}
            <div className="hidden xl:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Member</TableHead>
                    <TableHead>Wallet</TableHead>
                    <TableHead className="text-right">Requested</TableHead>
                    <TableHead>UPI ID</TableHead>
                    <TableHead>UPI QR</TableHead>
                    <TableHead className="pr-5 text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((w) => (
                    <TableRow key={w.id} className="hover:bg-transparent">
                      <TableCell className="pl-5">
                        <div className="flex min-w-0 items-center gap-3">
                          <Initials className="size-9">{getInitials(w.user?.full_name)}</Initials>
                          <div className="min-w-0">
                            <p className="max-w-[10rem] truncate font-semibold text-foreground min-[1400px]:max-w-[18rem]" title={w.user?.full_name}>{w.user?.full_name}</p>
                            <p className="max-w-[10rem] truncate font-mono text-xs text-subtle-foreground min-[1400px]:max-w-[18rem]" title={String(w.id)}>#{w.id}</p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <p className="text-sm text-foreground">{w.wallet_type}</p>
                        <p className="text-xs text-muted-foreground">{timeAgo(w.created_at)}</p>
                        {isAdminDeduction(w) && <AdminDeductionBadge className="mt-1" />}
                      </TableCell>
                      <TableCell className="text-right">
                        <p className="num text-base font-semibold text-foreground">{Rs}{fmt(w.requested_amount)}</p>
                        <p className="num text-xs text-muted-foreground">Fee: {Rs}{fmt(w.admin_charge)}</p>
                      </TableCell>
                      <TableCell className="max-w-[16rem] min-w-[11rem] whitespace-normal">
                        {hasPayoutDestination(w) ? (
                          <div className="flex items-center gap-1">
                            <span className="min-w-0 font-mono text-xs break-all text-success">{w.upi_id}</span>
                            <CopyButton value={w.upi_id} label="Copy UPI ID" />
                          </div>
                        ) : <span className="text-subtle-foreground">—</span>}
                      </TableCell>
                      <TableCell>
                        {hasPayoutDestination(w) && w.user?.upi_qr_url ? (
                          <QrThumb
                            src={qrSrc(w)}
                            name={w.user?.full_name}
                            broken={brokenQr[w.id]}
                            onBroken={() => markBroken(w.id)}
                            onOpen={() => setFullscreenQr(qrSrc(w))}
                          />
                        ) : (
                          <span className="text-subtle-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell className="pr-5">{renderActions(w, 'table')}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            {pagination.total > withdrawals.length && (
              <div className="border-t border-border p-3 sm:p-4">
                <Button
                  type="button"
                  variant="secondary"
                  className="h-11 w-full"
                  onClick={() => setHistoryStatus(tab)}
                >
                  <History aria-hidden="true" />
                  {tab === 'ALL' ? 'View Full History' : `View All ${tabLabel} History`}
                  <span className="num rounded-full bg-primary-soft px-2 text-xs text-primary">
                    {pagination.total.toLocaleString('en-IN')}
                  </span>
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {/* Fullscreen QR viewer */}
      <Dialog open={Boolean(fullscreenQr)} onOpenChange={(open) => { if (!open) setFullscreenQr(null); }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="size-5 text-muted-foreground" aria-hidden="true" />
              UPI QR Code
            </DialogTitle>
            <DialogDescription className="sr-only">Full-size UPI QR code for this withdrawal.</DialogDescription>
          </DialogHeader>
          {qrView && (
            <div className="mx-auto w-fit max-w-full rounded-2xl bg-white p-4">
              <img
                src={qrView}
                alt="UPI QR Code"
                className="mx-auto max-h-[65dvh] max-w-full rounded-xl object-contain"
              />
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Approve / reject confirmation */}
      <ConfirmDialog
        open={Boolean(confirm)}
        onOpenChange={(open) => { if (!open) setConfirm(null); }}
        title={confirmIsReject ? 'Reject withdrawal' : 'Approve withdrawal'}
        description={confirmIsReject
          ? 'Reject this withdrawal request?'
          : 'Approve this withdrawal request?'}
        confirmLabel={confirmIsReject ? 'Reject withdrawal' : 'Approve withdrawal'}
        tone={confirmIsReject ? 'danger' : 'default'}
        pending={Boolean(acting)}
        onConfirm={onConfirmAction}
      >
        {confirmView && (
          <dl className="space-y-2 rounded-xl border border-border bg-elevated px-3.5 py-3 text-sm">
            <div className="flex items-start justify-between gap-3">
              <dt className="eyebrow">Member</dt>
              <dd className="min-w-0 truncate text-right font-semibold text-foreground">{confirmView.w.user?.full_name || '—'}</dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="eyebrow">Amount</dt>
              <dd className="num text-right font-semibold text-foreground">{Rs}{fmt(confirmView.w.requested_amount)}</dd>
            </div>
            <div className="flex items-start justify-between gap-3">
              <dt className="eyebrow">Fee</dt>
              <dd className="num text-right text-muted-foreground">{Rs}{fmt(confirmView.w.admin_charge)}</dd>
            </div>
            {confirmView.w.wallet_type && (
              <div className="flex items-start justify-between gap-3">
                <dt className="eyebrow">Wallet</dt>
                <dd className="text-right text-foreground">{confirmView.w.wallet_type}</dd>
              </div>
            )}
            {confirmView.w.upi_id && (
              <div className="flex items-start justify-between gap-3">
                <dt className="eyebrow shrink-0">UPI ID</dt>
                <dd className="flex min-w-0 items-start gap-1">
                  <span className="min-w-0 font-mono text-xs break-all text-right text-foreground">{confirmView.w.upi_id}</span>
                  <CopyButton value={confirmView.w.upi_id} label="Copy UPI ID" className="-mt-2 -mr-1.5" />
                </dd>
              </div>
            )}
          </dl>
        )}
        {confirmIsReject && (
          <div className="flex flex-col gap-2">
            <label htmlFor="withdrawal-reject-reason" className="text-xs font-medium text-muted-foreground">
              Reason <span className="font-normal text-subtle-foreground">— optional, shown to the member</span>
            </label>
            <Textarea
              id="withdrawal-reject-reason"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              maxLength={300}
              rows={2}
              placeholder="e.g. UPI ID is not valid — please update it and request again"
            />
          </div>
        )}
      </ConfirmDialog>

      <RequestHistoryModal
        open={Boolean(historyStatus)}
        onClose={() => setHistoryStatus(null)}
        kind="withdrawals"
        status={historyStatus}
        sort={sort}
        refreshKey={historyRefresh}
        renderActions={(row, layout) => (row.status === 'PENDING' ? renderActions(row, layout) : null)}
        initialSearch={search}
        onSearchChange={setSearch}
      />
    </div>
  );
}
