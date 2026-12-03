/**
 * @file Admin shopping-bill review queue — the third tab of Requests.
 *
 * THE POINT OF THIS SCREEN IS THAT A HUMAN READS A DOCUMENT. Everything else
 * is arrangement: the image opens large enough to read a paper bill, and the
 * amount is typed by the admin from what they can see on it, never accepted
 * from the member. That typed figure is what reaches the activation threshold,
 * so it gets its own field, its own confirmation, and a visible statement of
 * the consequence.
 *
 * The sponsor's 10% is NOT 10% of this bill: the server pays it once, on the
 * member's whole approved total, the first time that total crosses the
 * requirement. The approve modal therefore loads the member's activation state
 * before it quotes any figure — see sponsorBonusPreview().
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  ImageOff,
  Loader2,
  Receipt,
  ScanSearch,
  Search,
  Undo2,
  X,
  ZoomIn,
} from 'lucide-react';
import Rs from '../../lib/rupee';
import { getImageUrl } from '../../lib/api';
import {
  approveBill,
  fetchAdminBills,
  fetchAdminUserActivation,
  rejectBill,
  revokeBill,
} from '../../features/activation/api';
import BillStatusChip from '../../features/activation/components/BillStatusChip';
import {
  billErrorMessage,
  fmtAmount,
  fmtDate,
  fmtDateTime,
  sponsorBonusPreview,
  validateAdminNote,
  validateVerifiedAmount,
} from '../../features/activation/model/bills';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { EmptyState, Field, Notice } from '@/components/system';

const PAGE_SIZE = 25;
const TABS = ['PENDING', 'APPROVED', 'REJECTED', 'REVOKED', 'ALL'];
const isCancelled = (err) => err?.code === 'ERR_CANCELED' || err?.name === 'CanceledError';

/** Append the next page, dropping any row an earlier page already holds. */
const mergePage = (prev, page) => {
  const seen = new Set(prev.map((b) => b.id));
  return [...prev, ...page.filter((b) => !seen.has(b.id))];
};

export default function AdminBills() {
  const [tab, setTab] = useState('PENDING');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [reloadToken, setReloadToken] = useState(0);
  const [reachedEnd, setReachedEnd] = useState(false);
  const [bills, setBills] = useState([]);
  const [total, setTotal] = useState(0);
  const [statusCounts, setStatusCounts] = useState({});
  const [requiredAmount, setRequiredAmount] = useState(null);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState(null);
  const [zoom, setZoom] = useState(null);
  const [modal, setModal] = useState(null); // { type: 'approve'|'reject'|'revoke', bill }
  const [verifiedAmount, setVerifiedAmount] = useState('');
  const [adminNote, setAdminNote] = useState('');
  const [ticket, setTicket] = useState('');
  const [processing, setProcessing] = useState(false);
  // The member's own activation state, loaded when an approve modal opens. The
  // sponsor's 10% is paid on their CUMULATIVE approved total, so this bill's
  // amount alone cannot answer "what does this button pay?".
  const [memberState, setMemberState] = useState(null);
  const [memberLoading, setMemberLoading] = useState(false);
  const memberRequestRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // A new filter or a new search starts from the top of the list again, with
  // nothing of the old one left on screen under the new tab.
  useEffect(() => {
    setOffset(0);
    setReachedEnd(false);
    setBills([]);
  }, [tab, debouncedSearch]);

  const load = useCallback(async (signal) => {
    setLoading(true);
    try {
      const data = await fetchAdminBills({
        status: tab === 'ALL' ? undefined : tab,
        search: debouncedSearch || undefined,
        limit: PAGE_SIZE,
        offset,
        signal,
      });
      const page = data.bills || [];
      // Real offset pagination. Growing `limit` against offset 0 instead used
      // to stall silently at the backend's 200-row clamp: `total` kept
      // climbing, the list stopped, and "Load more" stayed forever and did
      // nothing.
      setBills((prev) => (offset === 0 ? page : mergePage(prev, page)));
      setTotal(data.total || 0);
      setStatusCounts(data.status_counts || {});
      setRequiredAmount(data.required_amount || null);
      // A short page is the end of the list, whatever `total` claims.
      setReachedEnd(page.length < PAGE_SIZE);
    } catch (err) {
      if (!isCancelled(err)) toast.error(billErrorMessage(err, 'Failed to load the bill queue'));
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
    // `reloadToken` is a dependency on purpose: an approve/reject/revoke bumps
    // it to force a fresh page 0 even when the offset is already 0.
  }, [tab, debouncedSearch, offset, reloadToken]);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /** Back to the top of the queue — used after every action that changes a row. */
  const refresh = () => {
    setOffset(0);
    setReloadToken((n) => n + 1);
  };

  // What approving pays depends on the member's WHOLE approved history, not on
  // this row, so the modal fetches it. A failure leaves it null and the preview
  // quotes no figure at all — better than quoting a wrong one.
  const loadMemberState = async (userId) => {
    if (!userId) return;
    // Close one modal, open another, and a slow first response must not land
    // in the second one — quoting member A's approved total under member B's
    // bill is the same wrong number by another route.
    const requestId = ++memberRequestRef.current;
    setMemberLoading(true);
    try {
      const view = await fetchAdminUserActivation(userId);
      if (memberRequestRef.current !== requestId) return;
      setMemberState({
        ...(view?.state || {}),
        // The bonus is paid on the FIRST activation only, so what matters is
        // whether one was EVER recorded — not whether they are active today.
        ever_activated: (view?.events || []).some((e) => e.kind === 'ACTIVATED'),
      });
    } catch {
      if (memberRequestRef.current === requestId) setMemberState(null);
    } finally {
      if (memberRequestRef.current === requestId) setMemberLoading(false);
    }
  };

  const openModal = (type, bill) => {
    setModal({ type, bill });
    // DELIBERATELY EMPTY. Pre-filling this with the member's own claim makes
    // "open, click Approve" a rubber stamp of a self-declared number, and the
    // over-claim warning can never fire because the two start equal. The whole
    // point of the field is that a human reads the figure off the document.
    setVerifiedAmount('');
    setAdminNote('');
    setTicket('');
    setMemberState(null);
    if (type === 'approve') loadMemberState(bill.user?.id);
  };

  const closeModal = () => {
    if (processing) return;
    setModal(null);
  };

  const handleApprove = async () => {
    const problem = validateVerifiedAmount(verifiedAmount);
    if (problem) return toast.error(problem);
    setProcessing(true);
    try {
      const data = await approveBill(modal.bill.id, { verifiedAmount, adminNote, ticket });
      if (data?.activated) {
        toast.success(`Approved — ${modal.bill.user?.full_name || 'the member'}'s ID is now ACTIVE.`);
      } else {
        const remaining = data?.state?.remaining_amount;
        toast.success(
          remaining != null
            ? `Bill approved. ${Rs}${fmtAmount(remaining)} of approved shopping still to go.`
            : 'Bill approved.'
        );
      }
      setModal(null);
      refresh();
    } catch (err) {
      toast.error(billErrorMessage(err, 'Approval failed'));
    } finally {
      setProcessing(false);
    }
  };

  const handleReject = async () => {
    const problem = validateAdminNote(adminNote, 'reject');
    if (problem) return toast.error(problem);
    setProcessing(true);
    try {
      await rejectBill(modal.bill.id, { adminNote, ticket });
      toast.success('Bill rejected — the member can see your reason.');
      setModal(null);
      refresh();
    } catch (err) {
      toast.error(billErrorMessage(err, 'Rejection failed'));
    } finally {
      setProcessing(false);
    }
  };

  const handleRevoke = async () => {
    const problem = validateAdminNote(adminNote, 'revoke');
    if (problem) return toast.error(problem);
    setProcessing(true);
    try {
      const data = await revokeBill(modal.bill.id, { adminNote, ticket });
      toast.success(
        data?.suspended
          ? 'Approval revoked — the member is back under the requirement and is now INACTIVE.'
          : 'Approval revoked.'
      );
      setModal(null);
      refresh();
    } catch (err) {
      toast.error(billErrorMessage(err, 'Revoke failed'));
    } finally {
      setProcessing(false);
    }
  };

  const pendingCount = statusCounts.PENDING || 0;
  const allCount = Object.values(statusCounts).reduce((sum, n) => sum + (n || 0), 0);
  // What the Approve button will actually pay the sponsor, from the member's
  // cumulative approved total — never from this one bill's amount.
  const bonus = modal?.type === 'approve' ? sponsorBonusPreview(verifiedAmount, memberState) : null;

  const tabOptions = TABS.map((t) => ({
    value: t,
    label: t.charAt(0) + t.slice(1).toLowerCase(),
    count: t === 'ALL' ? allCount : statusCounts[t] || 0,
  }));

  /** The row-level actions, shared by the mobile card and the desktop table. */
  const renderActions = (bill, url, { compact = false } = {}) => (
    <>
      {url && (
        <Button
          type="button"
          variant="secondary"
          size={compact ? 'icon-sm' : 'default'}
          onClick={() => setZoom({ url, bill })}
          // Card grid: "Read bill" takes a full row (approve/reject share the
          // next one), except on an approved bill where Revoke sits beside it.
          className={cn(!compact && 'min-h-11', !compact && bill.status !== 'APPROVED' && 'col-span-2')}
          aria-label={compact ? 'Read bill' : undefined}
          title={compact ? 'Read bill' : undefined}
        >
          <ScanSearch aria-hidden="true" />
          {compact ? null : 'Read bill'}
        </Button>
      )}
      {bill.status === 'PENDING' && (
        <>
          <Button
            type="button"
            size={compact ? 'sm' : 'default'}
            onClick={() => openModal('approve', bill)}
            className={cn(!compact && 'min-h-11')}
          >
            <Check aria-hidden="true" />
            Approve
          </Button>
          <Button
            type="button"
            variant="destructive"
            size={compact ? 'sm' : 'default'}
            onClick={() => openModal('reject', bill)}
            className={cn(!compact && 'min-h-11')}
          >
            <X aria-hidden="true" />
            Reject
          </Button>
        </>
      )}
      {bill.status === 'APPROVED' && (
        <Button
          type="button"
          variant="outline"
          size={compact ? 'sm' : 'default'}
          onClick={() => openModal('revoke', bill)}
          className={cn('border-warning/30 text-warning hover:bg-warning-soft', !compact && 'min-h-11', !compact && !url && 'col-span-2')}
        >
          <Undo2 aria-hidden="true" />
          Revoke
        </Button>
      )}
    </>
  );

  const billMeta = (bill) =>
    bill.shop_name || bill.bill_number || bill.bill_date
      ? [bill.shop_name, bill.bill_number && `Bill no. ${bill.bill_number}`, bill.bill_date && fmtDate(bill.bill_date)]
          .filter(Boolean)
          .join(' · ')
      : null;

  const confirmTone = modal?.type === 'approve' ? 'approve' : modal?.type === 'reject' ? 'reject' : 'revoke';

  return (
    // AdminRequests already wraps every tab in <Page width="wide">, so this
    // tab must not add a second page gutter (it would double the 360px padding).
    <div className="min-w-0">
      {/* Queue summary */}
      <BlurFade inView={false}>
        <section className="surface-hero mb-5 grid gap-6 p-5 sm:p-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] lg:items-center lg:gap-8">
          <div className="flex min-w-0 items-end justify-between gap-4">
            <div className="min-w-0">
              <p className="eyebrow mb-2">Bills awaiting review</p>
              <div className="flex items-baseline gap-2">
                <span className="num font-display text-4xl leading-none font-medium tracking-tight text-foreground sm:text-5xl">
                  {pendingCount}
                </span>
                <span className="text-sm text-muted-foreground">to read</span>
              </div>
            </div>
            {requiredAmount && (
              <div className="shrink-0 rounded-xl border border-border bg-elevated px-3.5 py-2.5 text-right">
                <p className="eyebrow">Activates at</p>
                <p className="num mt-1 text-base font-semibold whitespace-nowrap text-brand-sun">
                  {Rs}{fmtAmount(requiredAmount)}
                </p>
              </div>
            )}
          </div>
          <div className="flex min-w-0 gap-3 border-t border-border pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
            <FileText className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <p className="text-sm leading-relaxed text-muted-foreground">
              Approve for the amount printed on the document, not the amount the member typed. That figure counts toward
              the member's activation, and their first activation pays the sponsor 10% of everything approved so far.
            </p>
          </div>
        </section>
      </BlurFade>

      {/* Search + status filter */}
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="relative min-w-0 lg:max-w-[26rem] lg:flex-1">
          <label htmlFor="admin-bills-search" className="sr-only">Search bills</label>
          <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            id="admin-bills-search"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name, email, phone or referral code"
            className="pl-10"
          />
        </div>
        <StatusFilter
          options={tabOptions}
          value={tab}
          onChange={setTab}
          ariaLabel="Filter bills by status"
          className="w-full lg:w-[36rem] lg:shrink-0"
        />
      </div>

      {/* Queue — the spinner replaces the list only on a first page; loading a
          later page leaves the rows already on screen alone. */}
      {loading && bills.length === 0 ? (
        <div className="surface divide-y divide-border overflow-hidden" aria-busy="true" aria-live="polite">
          <span className="sr-only">Loading bills</span>
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="flex items-center gap-4 p-4">
              <Skeleton className="h-[72px] w-14 shrink-0 rounded-lg" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3 w-56 max-w-full" />
              </div>
              <Skeleton className="hidden h-6 w-24 sm:block" />
            </div>
          ))}
        </div>
      ) : bills.length === 0 ? (
        <div className="surface">
          <EmptyState icon={Receipt} title={`No ${tab === 'ALL' ? '' : tab.toLowerCase()} bills found`} />
        </div>
      ) : (
        <div className="space-y-5">
          {/* Below xl: one card per bill, two across from md. */}
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:hidden">
            {bills.map((bill) => {
              const url = getImageUrl(bill.bill_url);
              const isExpanded = expandedId === bill.id;
              const meta = billMeta(bill);
              return (
                <li key={bill.id} className="surface flex min-w-0 flex-col p-4">
                  <div className="flex items-start gap-3">
                    <BillThumb url={url} bill={bill} onOpen={() => setZoom({ url, bill })} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-2">
                        <MemberIdentity bill={bill} />
                        <BillStatusChip status={bill.status} className="shrink-0" />
                      </div>
                    </div>
                  </div>

                  {/* Two columns: claimed | verified. Without a verified figure the
                      date takes the right column; with one it drops to a footer line. */}
                  <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg border border-border bg-inset p-3">
                    <div className="min-w-0">
                      <dt className="eyebrow whitespace-nowrap">Member claims</dt>
                      <dd className="num mt-1 text-base font-semibold whitespace-nowrap text-foreground">
                        {Rs}{fmtAmount(bill.claimed_amount)}
                      </dd>
                    </div>
                    {bill.verified_amount != null && (
                      <div className="min-w-0 text-right">
                        <dt className="eyebrow">Verified</dt>
                        <dd className="num mt-1 text-base font-semibold whitespace-nowrap text-success">
                          {Rs}{fmtAmount(bill.verified_amount)}
                        </dd>
                      </div>
                    )}
                    <div
                      className={cn(
                        'min-w-0',
                        bill.verified_amount != null
                          ? 'col-span-2 flex items-baseline justify-between gap-3 border-t border-border pt-2.5'
                          : 'text-right',
                      )}
                    >
                      <dt className="eyebrow">Submitted</dt>
                      <dd className={cn('num text-xs text-foreground', bill.verified_amount == null && 'mt-1')}>{fmtDate(bill.created_at)}</dd>
                    </div>
                  </dl>

                  {meta && <p className="mt-2.5 text-xs break-words text-muted-foreground">{meta}</p>}

                  {bill.admin_note && <AdminNote note={bill.admin_note} className="mt-3" />}

                  <button
                    type="button"
                    onClick={() => setExpandedId(isExpanded ? null : bill.id)}
                    className="mt-1 -ml-1 inline-flex min-h-11 items-center gap-1 self-start rounded-md px-1 text-xs font-semibold text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    aria-expanded={isExpanded}
                  >
                    {isExpanded ? 'Hide details' : 'Details'}
                    <ChevronDown className={cn('size-4 transition-transform', isExpanded && 'rotate-180')} aria-hidden="true" />
                  </button>

                  {isExpanded && <BillDetails bill={bill} className="mt-2" />}

                  <div className="mt-auto grid grid-cols-2 gap-2 pt-3">{renderActions(bill, url)}</div>
                </li>
              );
            })}
          </ul>

          {/* xl+: a review table */}
          <div className="surface hidden overflow-hidden xl:block">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-[4.5rem] pl-4">Bill</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead className="text-right">Claimed</TableHead>
                    <TableHead className="text-right">Verified</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="pr-4 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {bills.map((bill) => {
                    const url = getImageUrl(bill.bill_url);
                    const isExpanded = expandedId === bill.id;
                    const meta = billMeta(bill);
                    return (
                      <BillTableRows
                        key={bill.id}
                        isExpanded={isExpanded}
                        details={<BillDetails bill={bill} />}
                      >
                        <TableCell className="py-3 pl-4">
                          <BillThumb url={url} bill={bill} onOpen={() => setZoom({ url, bill })} size="sm" />
                        </TableCell>
                        <TableCell className="max-w-[17rem] whitespace-normal">
                          <MemberIdentity bill={bill} />
                          {meta && (
                            <p className="mt-1.5 line-clamp-2 text-xs break-words text-muted-foreground">{meta}</p>
                          )}
                          {bill.admin_note && (
                            <p className="mt-1.5 text-xs break-words text-muted-foreground">
                              <span className="font-semibold text-foreground">Admin note:</span> {bill.admin_note}
                            </p>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <span className="num font-semibold text-foreground">{Rs}{fmtAmount(bill.claimed_amount)}</span>
                        </TableCell>
                        <TableCell className="text-right">
                          {bill.verified_amount != null ? (
                            <span className="num font-semibold text-success">{Rs}{fmtAmount(bill.verified_amount)}</span>
                          ) : (
                            <span className="text-subtle-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          <BillStatusChip status={bill.status} />
                          <p className="num mt-1.5 text-xs text-muted-foreground">
                            <span className="sr-only">Submitted </span>{fmtDate(bill.created_at)}
                          </p>
                        </TableCell>
                        <TableCell className="pr-4">
                          <div className="flex items-center justify-end gap-1.5">
                            {renderActions(bill, url, { compact: true })}
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => setExpandedId(isExpanded ? null : bill.id)}
                              aria-expanded={isExpanded}
                              aria-label={isExpanded ? 'Hide details' : 'Details'}
                            >
                              <ChevronDown className={cn('transition-transform', isExpanded && 'rotate-180')} aria-hidden="true" />
                            </Button>
                          </div>
                        </TableCell>
                      </BillTableRows>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>

          {!reachedEnd && bills.length < total && (
            <Button
              type="button"
              variant="outline"
              onClick={() => setOffset((n) => n + PAGE_SIZE)}
              disabled={loading}
              className="min-h-11 w-full"
            >
              {loading && <Loader2 className="animate-spin" aria-hidden="true" />}
              {loading ? 'Loading…' : 'Load more'}
              <span className="num text-xs font-medium text-muted-foreground">{bills.length} of {total}</span>
            </Button>
          )}
        </div>
      )}

      {/* The document, big enough to actually read. */}
      <Dialog open={!!zoom} onOpenChange={(open) => { if (!open) setZoom(null); }}>
        {zoom && (
          <DialogContent showCloseButton={false} className="gap-0 overflow-hidden p-0 sm:max-w-4xl sm:p-0">
            <DialogHeader className="flex-row items-center justify-between gap-3 border-b border-border px-4 py-3 pr-4 sm:px-5">
              <div className="min-w-0">
                <DialogTitle className="truncate font-sans text-base font-semibold">
                  {zoom.bill.user?.full_name || 'Shopping bill'}
                </DialogTitle>
                <DialogDescription className="num truncate font-mono text-xs">
                  {zoom.bill.user?.referral_code} · claims {Rs}{fmtAmount(zoom.bill.claimed_amount)}
                </DialogDescription>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                onClick={() => setZoom(null)}
                className="shrink-0 rounded-full"
                aria-label="Close bill preview"
              >
                <X className="size-5" aria-hidden="true" />
              </Button>
            </DialogHeader>
            <div className="max-h-[62dvh] overflow-auto bg-inset p-3 sm:max-h-[70vh]">
              <img src={zoom.url} alt="Shopping bill" className="mx-auto max-h-none w-auto max-w-full rounded-lg object-contain" />
            </div>
            <DialogFooter className="flex-col items-stretch gap-3 border-t border-border px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:items-center sm:justify-between sm:px-5 sm:pb-3">
              <p className="text-xs text-muted-foreground">Scroll the image to read the whole bill.</p>
              <div className="flex gap-2">
                <Button asChild variant="secondary" className="flex-1 sm:flex-none">
                  <a href={zoom.url} target="_blank" rel="noreferrer">
                    <ExternalLink aria-hidden="true" />
                    Open original
                  </a>
                </Button>
                {zoom.bill.status === 'PENDING' && (
                  <Button
                    type="button"
                    onClick={() => { const b = zoom.bill; setZoom(null); openModal('approve', b); }}
                    className="flex-1 sm:flex-none"
                  >
                    <Check aria-hidden="true" />
                    Approve this bill
                  </Button>
                )}
              </div>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      {/* Approve / reject / revoke */}
      <Dialog open={!!modal} onOpenChange={(open) => { if (!open) closeModal(); }}>
        {modal && (
          <DialogContent showCloseButton={!processing} className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {modal.type === 'approve' ? 'Approve bill' : modal.type === 'reject' ? 'Reject bill' : 'Revoke approval'}
              </DialogTitle>
              <DialogDescription className="truncate">
                {modal.bill.user?.full_name} · <span className="font-mono">{modal.bill.user?.referral_code}</span>
              </DialogDescription>
            </DialogHeader>

            {modal.type === 'approve' && (
              <>
                <div className="rounded-lg border border-border bg-inset p-3.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="eyebrow">Member claims (unverified)</p>
                    <p className="num text-sm font-semibold whitespace-nowrap text-muted-foreground">
                      {Rs}{fmtAmount(modal.bill.claimed_amount)}
                    </p>
                  </div>
                  <p className="mt-1.5 text-xs text-subtle-foreground">
                    Their own figure. Read the document and type what it says below.
                  </p>
                </div>

                <Field label="Amount you can read on the bill" htmlFor="verified-amount">
                  <Input
                    id="verified-amount"
                    type="number"
                    inputMode="decimal"
                    value={verifiedAmount}
                    onChange={(e) => setVerifiedAmount(e.target.value)}
                    className="num h-12 font-mono text-lg md:text-lg"
                    placeholder="0.00"
                    min="0.01"
                    step="0.01"
                    autoFocus
                  />
                </Field>

                {/* The consequence, stated in money, right above the button. */}
                <div className="space-y-2 rounded-lg border border-warning/25 bg-warning-soft p-3.5">
                  {memberLoading ? (
                    <p className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      Checking this member's approved total…
                    </p>
                  ) : (
                    <>
                      {bonus?.amount && (
                        <p className="flex flex-wrap items-baseline gap-x-1.5">
                          <span className="num text-base font-semibold text-warning">{bonus.amount}</span>
                          <span className="text-xs text-muted-foreground">to the sponsor</span>
                        </p>
                      )}
                      <p className="text-xs leading-relaxed text-foreground">{bonus?.message}</p>
                    </>
                  )}
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    An approval cannot be undone by editing — only by revoking the whole bill.
                  </p>
                  {Number(verifiedAmount) > Number(modal.bill.claimed_amount) && (
                    <p className="flex items-start gap-1.5 text-xs font-semibold text-danger" role="alert">
                      <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden="true" />
                      You are approving MORE than the member claimed. Check the document.
                    </p>
                  )}
                </div>
              </>
            )}

            {modal.type === 'revoke' && (
              <Notice tone="danger">
                <span className="text-foreground">
                  Revoking removes <span className="num font-semibold">{Rs}{fmtAmount(modal.bill.verified_amount ?? modal.bill.claimed_amount)}</span> of approved
                  shopping. If that drops the member under the requirement their ID goes inactive again. A sponsor bonus
                  already paid is NOT clawed back.
                </span>
              </Notice>
            )}

            <Field
              label={modal.type === 'approve' ? 'Admin note (optional)' : 'Reason (required — the member sees this)'}
              htmlFor="admin-note"
            >
              <Textarea
                id="admin-note"
                value={adminNote}
                onChange={(e) => setAdminNote(e.target.value)}
                rows={3}
                maxLength={500}
                placeholder={modal.type === 'approve' ? 'Note for the audit trail…' : 'e.g. The bill shows 500, not 2000'}
                autoFocus={modal.type !== 'approve'}
              />
            </Field>

            <Field label="Support ticket" htmlFor="admin-bill-ticket" optional>
              <Input
                id="admin-bill-ticket"
                type="text"
                value={ticket}
                onChange={(e) => setTicket(e.target.value)}
                placeholder="Support ticket (optional)"
                className="font-mono"
              />
            </Field>

            <DialogFooter className="pt-1">
              <Button type="button" variant="outline" onClick={closeModal} disabled={processing}>
                Cancel
              </Button>
              <Button
                type="button"
                variant={confirmTone === 'reject' ? 'destructive-solid' : 'default'}
                onClick={modal.type === 'approve' ? handleApprove : modal.type === 'reject' ? handleReject : handleRevoke}
                disabled={
                  processing ||
                  (modal.type === 'approve' ? !!validateVerifiedAmount(verifiedAmount) : !adminNote.trim())
                }
                className={cn(
                  'sm:min-w-40',
                  confirmTone === 'revoke' && 'bg-warning text-background shadow-none hover:bg-warning/90',
                )}
              >
                {processing && <Loader2 className="animate-spin" aria-hidden="true" />}
                <span className={cn(modal.type === 'approve' && 'num')}>
                  {processing
                    ? 'Processing…'
                    : modal.type === 'approve'
                      // No amount typed yet — the button is disabled, and quoting
                      // ₹0 on it would only look like a broken figure.
                      ? (validateVerifiedAmount(verifiedAmount) ? 'Approve' : `Approve ${Rs}${fmtAmount(verifiedAmount)}`)
                      : modal.type === 'reject'
                        ? 'Confirm reject'
                        : 'Confirm revoke'}
                </span>
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

/** A bill row plus its optional full-width details row. */
function BillTableRows({ children, isExpanded, details }) {
  return (
    <>
      <TableRow className={cn(isExpanded && 'border-b-0 bg-accent/60')}>{children}</TableRow>
      {isExpanded && (
        <TableRow className="bg-accent/60 hover:bg-accent/60">
          <TableCell colSpan={6} className="px-4 pt-0 pb-4 whitespace-normal">
            {details}
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

function BillThumb({ url, bill, onOpen, size = 'md' }) {
  const box = size === 'sm' ? 'h-14 w-11' : 'h-[72px] w-14';
  if (!url) {
    return (
      <div className={cn('grid shrink-0 place-items-center rounded-lg border border-border bg-inset text-subtle-foreground', box)}>
        <ImageOff className="size-5" aria-hidden="true" />
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      className={cn(
        'group relative shrink-0 overflow-hidden rounded-lg border border-border bg-inset outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
        box,
      )}
      aria-label={`Open the bill photo for ${bill.user?.full_name || 'this member'}`}
    >
      <img src={url} alt="Shopping bill" className="h-full w-full object-cover" />
      <span className="absolute inset-0 grid place-items-center bg-black/35 text-white opacity-70 transition-opacity group-hover:bg-black/50 group-hover:opacity-100">
        <ZoomIn className="size-4" aria-hidden="true" />
      </span>
    </button>
  );
}

function MemberIdentity({ bill }) {
  return (
    <div className="min-w-0">
      <p className="truncate text-sm font-semibold text-foreground">{bill.user?.full_name || 'Unknown member'}</p>
      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="shrink-0 rounded-md border border-primary/25 bg-primary-soft px-1.5 py-px font-mono text-2xs font-semibold text-primary">
          {bill.user?.referral_code || '—'}
        </span>
        <span className="max-w-full min-w-0 truncate text-xs text-muted-foreground">{bill.user?.email}</span>
      </div>
    </div>
  );
}

function AdminNote({ note, className }) {
  return (
    <div className={cn('min-w-0 rounded-lg border border-border bg-inset p-3', className)}>
      <p className="eyebrow">Admin note</p>
      <p className="mt-1 text-sm break-words text-foreground">{note}</p>
    </div>
  );
}

function BillDetails({ bill, className }) {
  return (
    <div className={cn('grid grid-cols-2 gap-2 xl:grid-cols-3', className)}>
      <Detail label="Bill ID" value={bill.id} mono className="col-span-2 xl:col-span-1" />
      <Detail label="Member ID" value={bill.user?.id || '—'} mono className="col-span-2 xl:col-span-1" />
      <Detail label="Phone" value={bill.user?.phone || '—'} mono />
      <Detail label="Registered" value={fmtDate(bill.user?.created_at)} />
      <Detail label="Submitted" value={fmtDateTime(bill.created_at)} />
      <Detail label="Reviewed" value={bill.reviewed_at ? fmtDateTime(bill.reviewed_at) : '—'} />
    </div>
  );
}

function Detail({ label, value, mono = false, className }) {
  return (
    <div className={cn('min-w-0 rounded-lg border border-border bg-inset px-3 py-2.5', className)}>
      <p className="eyebrow">{label}</p>
      <p className={cn('mt-1 text-xs text-foreground', mono ? 'truncate font-mono' : 'num break-words')} title={typeof value === 'string' ? value : undefined}>
        {value}
      </p>
    </div>
  );
}

/**
 * Five-way status filter that always fits: content-sized, growing cells (no hidden
 * horizontal scroll at 360px), 44px tall, count stacked under the label on
 * phones and inline from sm up. Same pattern as the withdrawal/investment tabs.
 */
function StatusFilter({ options, value, onChange, ariaLabel, className }) {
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
      className={cn('flex gap-1 rounded-xl border border-border bg-inset p-1', className)}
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
              'flex min-h-11 min-w-0 flex-auto flex-col items-center justify-center gap-0.5 rounded-lg border px-1 text-xs font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-row sm:gap-1.5 sm:px-1 sm:text-sm',
              active
                ? 'border-border-strong bg-elevated text-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <span className="max-w-full truncate">{opt.label}</span>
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
