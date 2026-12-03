import Rs from '../../lib/rupee';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import { getImageUrl } from '../../lib/api';
import {
  Check, ChevronDown, Clock3, ExternalLink, History, Image as ImageIcon, ImageOff, Loader2,
  Search, StickyNote, X, ZoomIn,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { EmptyState, Field, StatusBadge } from '@/components/system';
import RequestHistoryModal from './RequestHistoryModal';

const VISIBLE_LIMIT = 10;
const REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'all'];
const isCancelled = (err) => err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError';

const capitalize = (t) => t.charAt(0).toUpperCase() + t.slice(1);

export default function AdminInvestments() {
  const [tab, setTab] = useState('pending'); // pending | approved | rejected | all
  const [payments, setPayments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [stats, setStats] = useState({ pending_volume: 0, pending_count: 0 });
  const [pagination, setPagination] = useState({ total: 0, page: 1, limit: VISIBLE_LIMIT, pages: 0 });
  const [statusCounts, setStatusCounts] = useState({ pending: 0, approved: 0, rejected: 0 });
  const [historyStatus, setHistoryStatus] = useState(null);
  // Bumped after an approve / reject so the open history window reloads.
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const [modal, setModal] = useState(null); // { type: 'approve'|'reject', payment }
  const [expandedPaymentId, setExpandedPaymentId] = useState(null);
  const [screenshotPreview, setScreenshotPreview] = useState(null);
  const [creditAmount, setCreditAmount] = useState('');
  const [adminNote, setAdminNote] = useState('');
  const [processing, setProcessing] = useState(false);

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
        ...(tab === 'all' ? {} : { status: tab }),
      };
      const { data } = await api.get('/admin/investments', { params, signal });
      setPayments(data.payments || []);
      setPagination(data.pagination || { total: data.payments?.length || 0, page: 1, limit: VISIBLE_LIMIT, pages: 1 });
      if (data.summary) {
        setStats(data.summary);
      }
      if (data.status_counts) {
        setStatusCounts(data.status_counts);
      }
    } catch (err) {
      if (!isCancelled(err)) toast.error('Failed to load payments');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [debouncedSearch, tab]);

  useEffect(() => {
    const controller = new AbortController();
    loadData(controller.signal);
    return () => controller.abort();
  }, [loadData]);

  const openModal = (type, payment) => {
    setModal({ type, payment });
    setCreditAmount(type === 'approve' ? String(payment.amount_entered ?? '') : '');
    setAdminNote('');
  };

  const togglePayment = (paymentId) => {
    setExpandedPaymentId((current) => (current === paymentId ? null : paymentId));
  };

  const handleApprove = async () => {
    if (!creditAmount || parseFloat(creditAmount) <= 0) {
      return toast.error('Enter a valid credit amount');
    }
    setProcessing(true);
    try {
      await api.post(`/admin/investments/${modal.payment.id}/approve`, {
        amount_to_credit: parseFloat(creditAmount),
        admin_note: adminNote || undefined,
      });
      toast.success('Payment approved & wallet credited!');
      setModal(null);
      loadData();
      setHistoryRefresh((n) => n + 1);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Approval failed');
    } finally {
      setProcessing(false);
    }
  };

  const handleReject = async () => {
    setProcessing(true);
    try {
      await api.post(`/admin/investments/${modal.payment.id}/reject`, {
        admin_note: adminNote || undefined,
      });
      toast.success('Payment rejected');
      setModal(null);
      loadData();
      setHistoryRefresh((n) => n + 1);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Rejection failed');
    } finally {
      setProcessing(false);
    }
  };

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const fmtDate = (value) => {
    if (!value) return '-';
    return new Date(value).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const statusBadge = (status) => {
    const known = ['pending', 'approved', 'rejected'].includes(status);
    return <StatusBadge status={known ? status : 'pending'} label={status || 'pending'} />;
  };

  const filteredPayments = payments.filter((p) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return (
      p.user?.full_name?.toLowerCase().includes(q) ||
      p.user?.email?.toLowerCase().includes(q) ||
      p.id?.toLowerCase().includes(q) ||
      p.admin_note?.toLowerCase().includes(q)
    );
  });

  const statusOptions = REQUEST_STATUSES.map((t) => {
    const count = t === 'all'
      ? Object.values(statusCounts).reduce((sum, value) => sum + value, 0)
      : statusCounts[t];
    return { value: t, label: capitalize(t), count: t !== 'all' ? (count || 0) : undefined };
  });

  const openPreview = (e, url, p) => {
    e.stopPropagation();
    setScreenshotPreview({ url, payment: p });
  };

  /** Screenshot thumbnail (opens the viewer) or a placeholder when none was uploaded. */
  const renderThumb = (p, screenshotUrl, className) => (
    screenshotUrl ? (
      <button
        type="button"
        onClick={(e) => openPreview(e, screenshotUrl, p)}
        className={cn(
          'group relative shrink-0 overflow-hidden rounded-xl border border-border bg-elevated focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          className,
        )}
        aria-label={`Open payment screenshot for ${p.user?.full_name || p.user?.email || 'transaction'}`}
      >
        <img src={screenshotUrl} alt="Payment screenshot" className="h-full w-full object-cover" />
        <span className="absolute inset-0 grid place-items-center bg-black/35 text-white opacity-70 transition-opacity md:opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
          <ZoomIn className="size-4" aria-hidden="true" />
        </span>
      </button>
    ) : (
      <div
        className={cn('grid shrink-0 place-items-center rounded-xl border border-dashed border-border bg-inset text-subtle-foreground', className)}
        aria-hidden="true"
      >
        <ImageOff className="size-4" />
      </div>
    )
  );

  const renderActions = (p, layout) => (
    <div className={cn('flex gap-2', layout === 'card' ? 'w-full sm:justify-end' : 'justify-end')}>
      <Button
        type="button"
        size={layout === 'card' ? 'lg' : 'sm'}
        className={cn(layout === 'card' && 'h-11 flex-1 sm:min-w-36 sm:flex-none')}
        onClick={(e) => {
          e.stopPropagation();
          openModal('approve', p);
        }}
      >
        <Check aria-hidden="true" />
        Approve
      </Button>
      <Button
        type="button"
        variant="destructive"
        size={layout === 'card' ? 'lg' : 'sm'}
        className={cn(layout === 'card' && 'h-11 flex-1 sm:min-w-36 sm:flex-none')}
        onClick={(e) => {
          e.stopPropagation();
          openModal('reject', p);
        }}
      >
        <X aria-hidden="true" />
        Reject
      </Button>
    </div>
  );

  /** The expanded detail panel, shared by the mobile card and the table row. */
  const renderDetails = (p, screenshotUrl) => (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-2 lg:grid-cols-3">
        <Detail label="Request ID" value={p.id} mono className="col-span-2 sm:col-span-1" />
        <Detail label="User ID" value={p.user?.id || '-'} mono className="col-span-2 sm:col-span-1" />
        <Detail label="Submitted" value={fmtDate(p.created_at)} />
        <Detail label="Last Updated" value={fmtDate(p.updated_at)} />
        <Detail label="Entered Amount" value={`${Rs}${fmt(p.amount_entered)}`} amount />
        <Detail label="Credited Amount" value={p.amount_credited != null ? `${Rs}${fmt(p.amount_credited)}` : '-'} amount accent={p.amount_credited != null} />
      </dl>

      {(screenshotUrl || p.admin_note) && (
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
          {p.admin_note && (
            <div className="min-w-0 flex-1 rounded-xl border border-border bg-elevated p-3">
              <p className="eyebrow flex items-center gap-1.5">
                <StickyNote className="size-3.5" aria-hidden="true" />
                Admin Note
              </p>
              <p className="mt-1 text-sm break-words text-foreground">{p.admin_note}</p>
            </div>
          )}
          {screenshotUrl && (
            <Button
              type="button"
              variant="secondary"
              className="h-11 w-full lg:w-auto"
              onClick={(e) => openPreview(e, screenshotUrl, p)}
            >
              <ImageIcon aria-hidden="true" />
              Open Screenshot
            </Button>
          )}
        </div>
      )}
    </div>
  );

  // Keep the last shown request on screen while a dialog animates closed.
  const lastModal = useRef(null);
  if (modal) lastModal.current = modal;
  const modalView = modal || lastModal.current;
  const lastPreview = useRef(null);
  if (screenshotPreview) lastPreview.current = screenshotPreview;
  const previewView = screenshotPreview || lastPreview.current;
  const isApprove = modalView?.type === 'approve';

  return (
    <div className="space-y-6">
      {/* Summary + filters */}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <section className="surface-hero flex min-w-0 flex-col justify-between gap-5 p-5 sm:p-6">
          <div className="flex items-start justify-between gap-3">
            <p className="eyebrow">Pending Volume</p>
            <Badge variant="warning" className="gap-1">
              <Clock3 aria-hidden="true" />
              <span className="num">{stats.pending_count}</span> pending
            </Badge>
          </div>
          <p className="num min-w-0 font-display text-[1.625rem] leading-none font-medium tracking-[-0.025em] break-words text-foreground sm:text-[2rem] xl:text-[2.25rem]">
            {Rs}{fmt(stats.pending_volume)}
          </p>
        </section>

        <section className="surface flex min-w-0 flex-col justify-center gap-3 p-5 sm:p-6">
          <div className="relative">
            <label htmlFor="admin-investment-search" className="sr-only">Search investment payments</label>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              id="admin-investment-search"
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by name, email, ID or note"
              className="pl-10"
            />
          </div>
          <StatusFilter
            ariaLabel="Payment status"
            value={tab}
            onChange={setTab}
            options={statusOptions}
          />
        </section>
      </div>

      {/* Payments */}
      <section className="surface min-w-0 overflow-hidden">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            {tab === 'all' ? 'All payments' : `${capitalize(tab)} payments`}
          </h2>
          {!loading && (
            <span className="num text-xs text-muted-foreground">
              {(pagination?.total || 0).toLocaleString('en-IN')} total
            </span>
          )}
        </div>

        {loading ? (
          <div className="divide-y divide-border">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-4 sm:px-5">
                <Skeleton className="size-12 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-2/5" />
                  <Skeleton className="h-3 w-1/4" />
                </div>
                <Skeleton className="h-5 w-20" />
              </div>
            ))}
          </div>
        ) : filteredPayments.length === 0 ? (
          <EmptyState title={`No ${tab !== 'all' ? tab : ''} payments found`} />
        ) : (
          <>
            {/* Below xl: expandable record cards (the table needs ~950px). */}
            <ul className="divide-y divide-border xl:hidden">
              {filteredPayments.map((p) => {
                const isExpanded = expandedPaymentId === p.id;
                const screenshotUrl = getImageUrl(p.screenshot_url);
                return (
                  <li key={p.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onClick={() => togglePayment(p.id)}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          togglePayment(p.id);
                        }
                      }}
                      className={cn(
                        'cursor-pointer space-y-4.5 px-4 py-4 transition-colors outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                        isExpanded && 'bg-accent/50',
                      )}
                    >
                      <div className="flex items-start gap-3">
                        {renderThumb(p, screenshotUrl, 'size-12')}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-foreground">{p.user?.full_name || 'Unknown'}</p>
                          <p className="truncate text-xs text-muted-foreground">{p.user?.email}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {statusBadge(p.status)}
                          <ChevronDown
                            className={cn('size-4 text-muted-foreground transition-transform', isExpanded && 'rotate-180')}
                            aria-hidden="true"
                          />
                        </div>
                      </div>

                      <div className="flex items-end justify-between gap-4 rounded-xl bg-elevated px-3.5 py-3">
                        <div className="min-w-0">
                          <p className="eyebrow">Amount</p>
                          <p className="num mt-1 text-xl font-semibold break-words text-foreground">{Rs}{fmt(p.amount_entered)}</p>
                        </div>
                        {p.amount_credited != null && (
                          <div className="min-w-0 text-right">
                            <p className="eyebrow">Credited</p>
                            <p className="num mt-1 text-sm font-semibold break-words text-success">{Rs}{fmt(p.amount_credited)}</p>
                          </div>
                        )}
                      </div>

                      {isExpanded && (
                        <div className="border-t border-border pt-3.5">
                          {renderDetails(p, screenshotUrl)}
                        </div>
                      )}

                      {p.status === 'pending' && renderActions(p, 'card')}
                    </div>
                  </li>
                );
              })}
            </ul>

            {/* xl+: table with expandable detail rows */}
            <div className="hidden xl:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-16 pl-5">Proof</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead className="text-right">Credited</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                    <TableHead className="w-12 pr-5"><span className="sr-only">Details</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredPayments.map((p) => {
                    const isExpanded = expandedPaymentId === p.id;
                    const screenshotUrl = getImageUrl(p.screenshot_url);
                    return (
                      <Fragment key={p.id}>
                        <TableRow
                          onClick={() => togglePayment(p.id)}
                          className={cn('cursor-pointer', isExpanded && 'border-b-0 bg-accent/50')}
                        >
                          <TableCell className="pl-5">{renderThumb(p, screenshotUrl, 'size-11')}</TableCell>
                          <TableCell>
                            <p className="max-w-[16rem] truncate font-semibold text-foreground xl:max-w-[22rem]">{p.user?.full_name || 'Unknown'}</p>
                            <p className="max-w-[16rem] truncate text-xs text-muted-foreground xl:max-w-[22rem]">{p.user?.email}</p>
                          </TableCell>
                          <TableCell>{statusBadge(p.status)}</TableCell>
                          <TableCell className="text-right">
                            <span className="num text-base font-semibold text-foreground">{Rs}{fmt(p.amount_entered)}</span>
                          </TableCell>
                          <TableCell className="text-right">
                            {p.amount_credited != null
                              ? <span className="num font-semibold text-success">{Rs}{fmt(p.amount_credited)}</span>
                              : <span className="text-subtle-foreground">—</span>}
                          </TableCell>
                          <TableCell className="text-right">
                            {p.status === 'pending' ? renderActions(p, 'table') : <span className="text-subtle-foreground">—</span>}
                          </TableCell>
                          <TableCell className="pr-5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? 'Hide payment details' : 'Show payment details'}
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePayment(p.id);
                              }}
                            >
                              <ChevronDown className={cn('transition-transform', isExpanded && 'rotate-180')} aria-hidden="true" />
                            </Button>
                          </TableCell>
                        </TableRow>
                        {isExpanded && (
                          <TableRow className="bg-accent/50 hover:bg-accent/50">
                            <TableCell colSpan={7} className="px-5 pt-1 pb-5 whitespace-normal">
                              {renderDetails(p, screenshotUrl)}
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {pagination.total > payments.length && (
              <div className="border-t border-border p-3 sm:p-4">
                <Button
                  type="button"
                  variant="secondary"
                  className="h-11 w-full"
                  onClick={() => setHistoryStatus(tab)}
                >
                  <History aria-hidden="true" />
                  {tab === 'all' ? 'View Full History' : `View All ${capitalize(tab)} History`}
                  <span className="num rounded-full bg-primary-soft px-2 text-xs text-primary">
                    {pagination.total.toLocaleString('en-IN')}
                  </span>
                </Button>
              </div>
            )}
          </>
        )}
      </section>

      {/* UPI Approve/Reject dialog */}
      <Dialog
        open={Boolean(modal)}
        onOpenChange={(open) => { if (!open && !processing) setModal(null); }}
      >
        <DialogContent className="sm:max-w-md" showCloseButton={!processing}>
          <DialogHeader>
            <DialogTitle>{isApprove ? 'Approve Payment' : 'Reject Payment'}</DialogTitle>
            <DialogDescription className="truncate">
              {modalView?.payment?.user?.full_name || modalView?.payment?.user?.email || 'Unknown'}
            </DialogDescription>
          </DialogHeader>

          {modalView && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-elevated px-3.5 py-3">
              <span className="eyebrow">Amount</span>
              <span className="num text-lg font-semibold text-foreground">{Rs}{fmt(modalView.payment.amount_entered)}</span>
            </div>
          )}

          {isApprove && (
            <Field label="Amount to Credit" htmlFor="investment-credit-amount">
              <Input
                id="investment-credit-amount"
                type="number"
                inputMode="decimal"
                value={creditAmount}
                onChange={(e) => setCreditAmount(e.target.value)}
                className="num text-base"
                placeholder="0.00"
              />
            </Field>
          )}
          <Field label="Admin Note" htmlFor="investment-admin-note" optional>
            <Textarea
              id="investment-admin-note"
              value={adminNote}
              onChange={(e) => setAdminNote(e.target.value)}
              rows={2}
              placeholder="Reason or note..."
            />
          </Field>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="h-11 sm:h-10"
              disabled={processing}
              onClick={() => setModal(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant={isApprove ? 'default' : 'destructive-solid'}
              className="h-11 sm:h-10"
              onClick={isApprove ? handleApprove : handleReject}
              disabled={processing}
              aria-busy={processing}
            >
              {processing ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              {processing ? 'Processing...' : isApprove ? 'Confirm Approve' : 'Confirm Reject'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Screenshot viewer */}
      <Dialog open={Boolean(screenshotPreview)} onOpenChange={(open) => { if (!open) setScreenshotPreview(null); }}>
        <DialogContent className="gap-0 p-0 sm:max-w-4xl sm:p-0">
          <DialogHeader className="border-b border-border px-5 py-4 pr-14">
            <DialogTitle className="truncate text-lg">
              {previewView?.payment?.user?.full_name || 'Payment Screenshot'}
            </DialogTitle>
            <DialogDescription className="truncate font-mono text-xs">
              {previewView?.payment?.id}
            </DialogDescription>
          </DialogHeader>
          {previewView && (
            <div className="max-h-[70dvh] overflow-auto bg-inset p-3">
              <img
                src={previewView.url}
                alt="Payment screenshot preview"
                className="mx-auto max-h-[66dvh] w-auto max-w-full rounded-xl object-contain"
              />
            </div>
          )}
          <div className="flex flex-col gap-2 border-t border-border px-5 py-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] sm:flex-row sm:items-center sm:justify-between sm:pb-3.5">
            <p className="text-sm text-muted-foreground">
              Amount: <span className="num font-semibold text-foreground">{Rs}{fmt(previewView?.payment?.amount_entered)}</span>
            </p>
            {previewView && (
              <Button asChild variant="outline" size="sm" className="h-10 sm:h-8">
                <a href={previewView.url} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden="true" />
                  Open Original
                </a>
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <RequestHistoryModal
        open={Boolean(historyStatus)}
        onClose={() => setHistoryStatus(null)}
        kind="investments"
        status={historyStatus}
        refreshKey={historyRefresh}
        renderActions={(row, layout) => (row.status === 'pending' ? renderActions(row, layout) : null)}
        initialSearch={search}
        onSearchChange={setSearch}
      />
    </div>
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

function Detail({ label, value, mono = false, amount = false, accent = false, className }) {
  return (
    <div className={cn('min-w-0 rounded-xl border border-border bg-surface px-3 py-2.5', className)}>
      <dt className="eyebrow">{label}</dt>
      <dd
        className={cn(
          'mt-1 text-sm',
          mono ? 'truncate' : 'break-words',
          accent ? 'text-success' : 'text-foreground',
          mono && 'font-mono text-xs',
          amount && 'num font-semibold',
        )}
        title={typeof value === 'string' ? value : undefined}
      >
        {value}
      </dd>
    </div>
  );
}
