import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarRange, ExternalLink, ImageOff, Loader2, Search, ZoomIn } from 'lucide-react';
import api, { getImageUrl } from '../../lib/api';
import Rs from '../../lib/rupee';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { CopyButton, EmptyState, ErrorState, NativeSelect, StatusBadge } from '@/components/system';
import { formatDateTime } from '@/lib/dates';
import { hasPayoutDestination, isAdminDeduction } from '@/lib/adminPrincipal';

const HISTORY_LIMIT = 25;
const DATE_FILTERS = [
  { value: 'all', label: 'All time' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
];

const isCancelled = (err) => err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError';

function formatMoney(value) {
  return parseFloat(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function titleCase(value) {
  const text = String(value || 'all').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function buildDateParams(range) {
  if (range === 'all') return {};

  const now = new Date();
  const from = new Date(now);

  if (range === 'today') {
    from.setHours(0, 0, 0, 0);
  } else if (range === '7d') {
    from.setDate(from.getDate() - 6);
    from.setHours(0, 0, 0, 0);
  } else if (range === '30d') {
    from.setDate(from.getDate() - 29);
    from.setHours(0, 0, 0, 0);
  }

  return {
    dateFrom: from.toISOString(),
    dateTo: now.toISOString(),
  };
}

function statusBadge(status) {
  const normalized = String(status || '').toLowerCase();
  const known = ['pending', 'approved', 'rejected'].includes(normalized);
  return <StatusBadge status={known ? normalized : 'pending'} label={normalized || 'pending'} />;
}

function SkeletonRows() {
  return (
    <div className="divide-y divide-border rounded-xl border border-border" aria-busy="true">
      <span className="sr-only">Loading</span>
      {Array.from({ length: 5 }).map((_, index) => (
        <div key={index} className="space-y-2.5 p-4">
          <Skeleton className="h-3.5 w-2/5" />
          <Skeleton className="h-3 w-3/5" />
          <Skeleton className="h-3 w-1/4" />
        </div>
      ))}
    </div>
  );
}

export default function RequestHistoryModal({
  open,
  onClose,
  kind,
  status,
  initialSearch = '',
  onSearchChange,
  // (row, 'card' | 'table') => node | null — the page's own approve / reject
  // buttons for a pending row, so every pending request can be actioned here,
  // not only the few the main list shows.
  renderActions,
  // Change this to reload the list (after an approve / reject).
  refreshKey = 0,
  // 'newest' | 'oldest' — withdrawals only; the list follows the page's order.
  sort,
}) {
  const [rows, setRows] = useState([]);
  const [query, setQuery] = useState(initialSearch);
  const [debouncedQuery, setDebouncedQuery] = useState(initialSearch);
  const [dateRange, setDateRange] = useState('all');
  const [pagination, setPagination] = useState({ page: 1, limit: HISTORY_LIMIT, total: 0, pages: 0, hasMore: false });
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [activeKey, setActiveKey] = useState('');
  // Full-size image viewer, opened from a row's QR / receipt thumbnail:
  // { url, qr, title, subtitle, upiId, amount }
  const [viewer, setViewer] = useState(null);
  // Keep the last image on screen while the viewer animates closed.
  const lastViewer = useRef(null);
  if (viewer) lastViewer.current = viewer;
  const viewerView = viewer || lastViewer.current;

  const endpoint = kind === 'withdrawals' ? '/admin/withdrawals' : '/admin/investments';
  const itemKey = kind === 'withdrawals' ? 'withdrawals' : 'payments';
  const kindLabel = kind === 'withdrawals' ? 'Withdrawal' : 'Investment';
  const statusLabel = titleCase(status);
  const total = pagination?.total || 0;
  const hasMore = Boolean(pagination?.hasMore || rows.length < total);

  useEffect(() => {
    if (!open) {
      setActiveKey('');
      setViewer(null);
      return;
    }
    setRows([]);
    setQuery(initialSearch || '');
    setDebouncedQuery(initialSearch || '');
    setPagination({ page: 1, limit: HISTORY_LIMIT, total: 0, pages: 0, hasMore: false });
    setError('');
    setActiveKey(`${kind}:${status || 'all'}`);
  }, [open, kind, status]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const fetchPage = useCallback(async ({ page = 1, append = false, signal, cursor } = {}) => {
    if (!open || !activeKey) return;

    append ? setLoadingMore(true) : setLoading(true);
    setError('');

    try {
      const params = {
        limit: HISTORY_LIMIT,
        search: debouncedQuery || undefined,
        sort: sort || undefined,
        ...buildDateParams(dateRange),
      };

      if (status && String(status).toLowerCase() !== 'all') params.status = status;
      if (append && cursor) {
        params.cursor = cursor;
        params.page = page;
      } else {
        params.page = page;
      }

      const { data } = await api.get(endpoint, { params, signal });
      const nextRows = data[itemKey] || [];
      const nextPagination = data.pagination || {
        page: data.page || page,
        limit: HISTORY_LIMIT,
        total: data.total || nextRows.length,
        pages: data.totalPages || 1,
        hasMore: nextRows.length === HISTORY_LIMIT,
      };

      setRows((prev) => (append ? [...prev, ...nextRows] : nextRows));
      setPagination(nextPagination);
    } catch (err) {
      if (!isCancelled(err)) {
        setError(err.response?.data?.error || 'Failed to load history');
      }
    } finally {
      append ? setLoadingMore(false) : setLoading(false);
    }
  }, [activeKey, dateRange, debouncedQuery, endpoint, itemKey, open, sort, status]);

  useEffect(() => {
    if (!open || !activeKey) return undefined;
    const controller = new AbortController();
    fetchPage({ page: 1, append: false, signal: controller.signal });
    return () => controller.abort();
  }, [activeKey, fetchPage, open, refreshKey]);

  const tableRows = useMemo(() => rows, [rows]);

  const searchId = `request-history-search-${kind}`;
  const rangeId = `request-history-range-${kind}`;

  return (
    <Dialog open={Boolean(open)} onOpenChange={(next) => { if (!next) onClose?.(); }}>
      <DialogContent className="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl sm:p-0">
        <DialogHeader className="border-b border-border px-5 pt-5 pb-4 pr-14 sm:px-6">
          <p className="eyebrow">{kindLabel} Requests</p>
          <DialogTitle className="text-xl sm:text-2xl">Complete {statusLabel} History</DialogTitle>
          <DialogDescription>
            Showing <span className="num font-medium text-foreground">{tableRows.length.toLocaleString('en-IN')}</span> of{' '}
            <span className="num font-medium text-foreground">{total.toLocaleString('en-IN')}</span> records
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-4 border-b border-border bg-surface/40 px-5 py-4 sm:grid-cols-[minmax(0,1fr)_12rem] sm:px-6">
          <div className="relative min-w-0">
            <label htmlFor={searchId} className="sr-only">Search history</label>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              id={searchId}
              type="text"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                onSearchChange?.(event.target.value);
              }}
              placeholder="Search name, email, ID, note or UPI"
              className="pl-10"
            />
          </div>
          <div className="relative min-w-0">
            <label htmlFor={rangeId} className="sr-only">Date range</label>
            <CalendarRange className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <NativeSelect
              id={rangeId}
              value={dateRange}
              onChange={(event) => setDateRange(event.target.value)}
              className="pl-10"
            >
              {DATE_FILTERS.map((filter) => (
                <option key={filter.value} value={filter.value}>
                  {filter.label}
                </option>
              ))}
            </NativeSelect>
          </div>
        </div>

        {/* Results */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4 sm:px-6">
          {loading ? (
            <SkeletonRows />
          ) : error ? (
            <ErrorState
              compact
              title={error}
              onRetry={() => fetchPage({ page: 1, append: false })}
            />
          ) : tableRows.length === 0 ? (
            <EmptyState
              compact
              title="No records found"
              description="Try changing the search or date filter."
            />
          ) : kind === 'withdrawals' ? (
            <WithdrawalHistory rows={tableRows} onView={setViewer} renderActions={renderActions} />
          ) : (
            <InvestmentHistory rows={tableRows} onView={setViewer} renderActions={renderActions} />
          )}
        </div>

        <div className="flex flex-col items-stretch justify-between gap-3 border-t border-border px-5 pt-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:px-6 sm:pb-3.5">
          <p className="text-center text-xs text-muted-foreground sm:text-left">
            {hasMore ? 'More records are available.' : 'End of history.'}
          </p>
          <Button
            type="button"
            variant={hasMore ? 'default' : 'secondary'}
            onClick={() => fetchPage({ page: (pagination?.page || 1) + 1, append: true, cursor: pagination?.nextCursor })}
            disabled={!hasMore || loadingMore || loading}
            aria-busy={loadingMore}
            className="h-11 w-full sm:h-10 sm:w-auto"
          >
            {loadingMore ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            {loadingMore ? 'Loading…' : hasMore ? 'Load More' : 'All Records Loaded'}
          </Button>
        </div>

        {/* Full-size QR / receipt viewer, on top of the history list */}
        <Dialog open={Boolean(viewer)} onOpenChange={(next) => { if (!next) setViewer(null); }}>
          <DialogContent className="gap-0 p-0 sm:max-w-3xl sm:p-0">
            <DialogHeader className="border-b border-border px-5 py-4 pr-14">
              <DialogTitle className="truncate text-lg">{viewerView?.title}</DialogTitle>
              <DialogDescription className="truncate text-xs">{viewerView?.subtitle}</DialogDescription>
            </DialogHeader>
            {viewerView && (
              <div className="max-h-[70dvh] overflow-auto bg-inset p-3">
                <div className={cn('mx-auto w-fit max-w-full', viewerView.qr && 'rounded-2xl bg-white p-4')}>
                  <img
                    src={viewerView.url}
                    alt={viewerView.qr ? 'UPI QR Code' : 'Payment receipt'}
                    className="mx-auto max-h-[62dvh] w-auto max-w-full rounded-xl object-contain"
                  />
                </div>
              </div>
            )}
            <div className="flex flex-col gap-2 border-t border-border px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:pb-3.5">
              <div className="min-w-0 text-sm text-muted-foreground">
                <p>
                  {viewerView?.qr ? 'Net payable' : 'Amount'}:{' '}
                  <span className="num font-semibold text-foreground">{Rs}{formatMoney(viewerView?.amount)}</span>
                </p>
                {viewerView?.upiId ? (
                  <p className="flex min-w-0 items-center gap-1">
                    <span className="min-w-0 font-mono text-xs break-all text-success">{viewerView.upiId}</span>
                    <CopyButton value={viewerView.upiId} label="Copy UPI ID" />
                  </p>
                ) : null}
              </div>
              {viewerView && (
                <Button asChild variant="outline" size="sm" className="h-10 shrink-0 sm:h-8">
                  <a href={viewerView.url} target="_blank" rel="noreferrer">
                    <ExternalLink aria-hidden="true" />
                    Open Original
                  </a>
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Thumbnail that opens the full-size viewer. `qr` keeps a white tile so the
 * code stays scannable; receipts get the zoom hint the main list uses.
 */
function ViewThumb({ src, alt, label, qr = false, onOpen, className }) {
  const [broken, setBroken] = useState(false);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      className={cn(
        'group relative block size-12 shrink-0 overflow-hidden rounded-lg border border-border transition-colors hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        qr ? 'bg-white p-1' : 'bg-elevated',
        className,
      )}
    >
      {broken ? (
        <span className="grid h-full w-full place-items-center rounded bg-elevated text-muted-foreground">
          <ImageOff className="size-4" aria-hidden="true" />
        </span>
      ) : (
        <img
          src={src}
          alt={alt}
          className={cn('h-full w-full', qr ? 'rounded object-contain' : 'object-cover')}
          onError={() => setBroken(true)}
        />
      )}
      {!qr && !broken ? (
        <span className="absolute inset-0 grid place-items-center bg-black/35 text-white opacity-70 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 md:opacity-0">
          <ZoomIn className="size-4" aria-hidden="true" />
        </span>
      ) : null}
    </button>
  );
}

/* ── Withdrawals ───────────────────────────────────────────────────────── */

/** Principal withdrawal booked by an admin principal cut — no UPI, nothing to pay. */
function AdminDeductionBadge({ className }) {
  return <Badge variant="neutral" className={className}>Admin deduction</Badge>;
}

function WithdrawalHistory({ rows, onView, renderActions }) {
  const showActions = Boolean(renderActions) && rows.some((row) => renderActions(row, 'table'));
  const qrThumb = (row) => {
    if (!row.user?.upi_qr_url || !hasPayoutDestination(row)) return null;
    const url = getImageUrl(row.user.upi_qr_url);
    return (
      <ViewThumb
        qr
        src={url}
        alt="UPI QR"
        label={`Open UPI QR code for ${row.user?.full_name || row.user?.email || 'this request'}`}
        onOpen={() => onView({
          url,
          qr: true,
          title: row.user?.full_name || 'UPI QR Code',
          subtitle: `UPI QR · ${row.wallet_type} · ${formatDateTime(row.created_at)}`,
          upiId: row.upi_id,
          amount: row.net_amount,
        })}
      />
    );
  };

  return (
    <>
      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border md:hidden">
        {rows.map((row) => (
          <li key={row.id} className="space-y-4 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">{row.user?.full_name || 'Unknown'}</p>
                <p className="truncate text-xs text-muted-foreground">{row.user?.email || row.id}</p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1">
                {statusBadge(row.status)}
                {isAdminDeduction(row) && <AdminDeductionBadge />}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="min-w-0">
                <p className="eyebrow">Requested</p>
                <p className="num mt-0.5 text-sm font-semibold break-words text-foreground">{Rs}{formatMoney(row.requested_amount)}</p>
              </div>
              <div className="min-w-0 text-right">
                <p className="eyebrow">Net</p>
                <p className="num mt-0.5 text-sm font-semibold break-words text-success">{Rs}{formatMoney(row.net_amount)}</p>
              </div>
            </div>
            <div className="flex min-w-0 items-center gap-3">
              {qrThumb(row)}
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-xs">
                <span className="num text-muted-foreground">{formatDateTime(row.created_at)}</span>
                <span className="flex min-w-0 items-center gap-1">
                  <span className="truncate font-mono text-subtle-foreground" title={row.upi_id || undefined}>{row.upi_id || row.wallet_type}</span>
                  {hasPayoutDestination(row) ? <CopyButton value={row.upi_id} label="Copy UPI ID" className="size-10" /> : null}
                </span>
              </div>
            </div>
            {row.reject_reason ? <p className="text-xs break-words text-muted-foreground">Reason: {row.reject_reason}</p> : null}
            {renderActions?.(row, 'card')}
          </li>
        ))}
      </ul>

      {/* md+: table */}
      <div className="hidden overflow-hidden rounded-xl border border-border md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">User</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Requested</TableHead>
              <TableHead className="text-right">Net</TableHead>
              <TableHead>Date / UPI</TableHead>
              <TableHead className={showActions ? undefined : 'pr-4'}>UPI QR</TableHead>
              {showActions ? <TableHead className="pr-4 text-right">Action</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="pl-4">
                  <p className="max-w-[16rem] truncate font-semibold text-foreground">{row.user?.full_name || 'Unknown'}</p>
                  <p className="max-w-[16rem] truncate text-xs text-muted-foreground">{row.user?.email || row.id}</p>
                </TableCell>
                <TableCell className="whitespace-normal">
                  {statusBadge(row.status)}
                  {isAdminDeduction(row) && <AdminDeductionBadge className="mt-1" />}
                  {row.reject_reason ? <p className="mt-1 max-w-[12rem] text-xs break-words text-muted-foreground">{row.reject_reason}</p> : null}
                </TableCell>
                <TableCell className="text-right">
                  <span className="num font-semibold text-foreground">{Rs}{formatMoney(row.requested_amount)}</span>
                </TableCell>
                <TableCell className="text-right">
                  <span className="num font-semibold text-success">{Rs}{formatMoney(row.net_amount)}</span>
                </TableCell>
                <TableCell>
                  <p className="num text-xs text-muted-foreground">{formatDateTime(row.created_at)}</p>
                  <div className="flex items-center gap-1">
                    <p className="max-w-[14rem] truncate font-mono text-xs text-subtle-foreground" title={row.upi_id || undefined}>{row.upi_id || row.wallet_type}</p>
                    {hasPayoutDestination(row) ? <CopyButton value={row.upi_id} label="Copy UPI ID" /> : null}
                  </div>
                </TableCell>
                <TableCell className={showActions ? undefined : 'pr-4'}>
                  {qrThumb(row) || <span className="text-subtle-foreground">—</span>}
                </TableCell>
                {showActions ? <TableCell className="pr-4">{renderActions(row, 'table')}</TableCell> : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}

/* ── Investments ───────────────────────────────────────────────────────── */

function ReceiptThumb({ row, onView }) {
  if (!row.screenshot_url) return null;
  const url = getImageUrl(row.screenshot_url);
  return (
    <ViewThumb
      src={url}
      alt="Payment receipt"
      label={`Open payment receipt for ${row.user?.full_name || row.user?.email || 'this request'}`}
      onOpen={() => onView({
        url,
        qr: false,
        title: row.user?.full_name || 'Payment Receipt',
        subtitle: `Payment receipt · ${formatDateTime(row.created_at)}`,
        amount: row.amount_entered,
      })}
    />
  );
}

function InvestmentHistory({ rows, onView, renderActions }) {
  const showActions = Boolean(renderActions) && rows.some((row) => renderActions(row, 'table'));
  return (
    <>
      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border md:hidden">
        {rows.map((row) => (
          <li key={row.id} className="space-y-4 p-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">{row.user?.full_name || 'Unknown'}</p>
                <p className="truncate text-xs text-muted-foreground">{row.user?.email || row.id}</p>
              </div>
              {statusBadge(row.status)}
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="min-w-0">
                <p className="eyebrow">Entered</p>
                <p className="num mt-0.5 text-sm font-semibold break-words text-foreground">{Rs}{formatMoney(row.amount_entered)}</p>
              </div>
              <div className="min-w-0 text-right">
                <p className="eyebrow">Credited</p>
                <p className="num mt-0.5 text-sm font-semibold break-words text-success">{row.amount_credited ? `${Rs}${formatMoney(row.amount_credited)}` : '—'}</p>
              </div>
            </div>
            <div className="flex min-w-0 items-center gap-3">
              <ReceiptThumb row={row} onView={onView} />
              <div className="min-w-0 text-xs">
                <p className="num text-muted-foreground">{formatDateTime(row.created_at)}</p>
                <p className="truncate text-subtle-foreground">{row.admin_note || 'No admin note'}</p>
              </div>
            </div>
            {renderActions?.(row, 'card')}
          </li>
        ))}
      </ul>

      {/* md+: table */}
      <div className="hidden overflow-hidden rounded-xl border border-border md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">User</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Entered</TableHead>
              <TableHead className="text-right">Credited</TableHead>
              <TableHead className={showActions ? undefined : 'pr-4'}>Date / Receipt</TableHead>
              {showActions ? <TableHead className="pr-4 text-right">Action</TableHead> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="pl-4">
                  <p className="max-w-[16rem] truncate font-semibold text-foreground">{row.user?.full_name || 'Unknown'}</p>
                  <p className="max-w-[16rem] truncate text-xs text-muted-foreground">{row.user?.email || row.id}</p>
                </TableCell>
                <TableCell>{statusBadge(row.status)}</TableCell>
                <TableCell className="text-right">
                  <span className="num font-semibold text-foreground">{Rs}{formatMoney(row.amount_entered)}</span>
                </TableCell>
                <TableCell className="text-right">
                  {row.amount_credited
                    ? <span className="num font-semibold text-success">{`${Rs}${formatMoney(row.amount_credited)}`}</span>
                    : <span className="text-subtle-foreground">—</span>}
                </TableCell>
                <TableCell className={showActions ? undefined : 'pr-4'}>
                  <div className="flex min-w-0 items-center gap-3">
                    <ReceiptThumb row={row} onView={onView} />
                    <div className="min-w-0">
                      <p className="num text-xs text-muted-foreground">{formatDateTime(row.created_at)}</p>
                      <p className="max-w-[14rem] truncate text-xs text-subtle-foreground">{row.admin_note || 'No admin note'}</p>
                    </div>
                  </div>
                </TableCell>
                {showActions ? <TableCell className="pr-4">{renderActions(row, 'table')}</TableCell> : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </>
  );
}
