/**
 * @file Admin "Withdrawal Exemptions" page.
 *
 * Every member's INCOME withdrawals are paused until they make a ₹10,000
 * top-up (Future Nova merger). This page lets the admin exempt any member
 * from that requirement with one tap, and revoke it just as easily.
 *
 * GET  /admin/withdrawal-exemptions?search=&page=&only_exempt=
 * POST /admin/users/:userId/withdrawal-exemption { enable }
 *
 * Search matches name, email, referral code and phone (digits-only match
 * works too). Exempted members sort to the top.
 */
import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  ChevronLeft, ChevronRight, Filter, Loader2, Search, ShieldCheck, ShieldOff, UserX,
} from 'lucide-react';
import api from '../../lib/api';
import { cn } from '@/lib/utils';
import { Page, PageHeader, StatusBadge, EmptyState } from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table, TableHeader, TableBody, TableHead, TableRow, TableCell,
} from '@/components/ui/table';

function ExemptBadge() {
  return <StatusBadge status="approved" label="Exempt" icon={ShieldCheck} />;
}

function ToggleButton({ exempt, busy, onClick, className }) {
  return (
    <Button
      size="sm"
      variant={exempt ? 'destructive' : 'soft'}
      onClick={onClick}
      disabled={busy}
      aria-busy={busy}
      className={cn('h-9 min-w-[9.5rem]', className)}
    >
      {busy ? (
        <Loader2 className="animate-spin" aria-hidden="true" />
      ) : exempt ? (
        <ShieldOff aria-hidden="true" />
      ) : (
        <ShieldCheck aria-hidden="true" />
      )}
      {busy ? '…' : exempt ? 'Require top-up' : 'Exempt from top-up'}
    </Button>
  );
}

export default function AdminWithdrawalExemptions() {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [onlyExempt, setOnlyExempt] = useState(false);
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 });
  const [exemptCount, setExemptCount] = useState(0);
  const [busyId, setBusyId] = useState(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput.trim());
      setPagination((p) => (p.page === 1 ? p : { ...p, page: 1 }));
    }, 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagination.page, search, onlyExempt]);

  const load = async () => {
    const seq = ++requestSeq.current;
    try {
      setLoading(true);
      const { data } = await api.get('/admin/withdrawal-exemptions', {
        params: { page: pagination.page, limit: 20, search, only_exempt: onlyExempt ? 1 : 0 },
      });
      if (seq !== requestSeq.current) return;
      setUsers(data.users || []);
      setPagination(data.pagination || { page: 1, pages: 1, total: 0 });
      setExemptCount(data.exempt_count || 0);
    } catch {
      if (seq === requestSeq.current) toast.error('Failed to load members');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  const toggle = async (u) => {
    const enable = !u.income_withdrawal_exempt;
    try {
      setBusyId(u.id);
      const { data } = await api.post(`/admin/users/${u.id}/withdrawal-exemption`, { enable });
      setUsers((list) => (onlyExempt && !data.income_withdrawal_exempt)
        ? list.filter((x) => x.id !== u.id)
        : list.map((x) => (x.id === u.id ? { ...x, income_withdrawal_exempt: data.income_withdrawal_exempt } : x)));
      setExemptCount((c) => c + (enable ? 1 : -1));
      toast.success(enable
        ? `${u.full_name || u.email}: ₹10,000 top-up NOT required`
        : `${u.full_name || u.email}: ₹10,000 top-up required again`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Page width="wide">
      <BlurFade>
        <div className="mb-6 grid gap-5 sm:mb-8 lg:grid-cols-[minmax(0,1fr)_16rem] lg:items-end">
          <PageHeader
            className="mb-0 sm:mb-0"
            eyebrow="Future Nova"
            title="Withdrawal Exemptions"
            description={
              <>
                Members marked <span className="font-semibold text-success">Exempt</span> can withdraw ROI &amp; referral income
                <span className="font-semibold text-foreground"> without</span> the ₹10,000 Future Nova top-up. Everyone else must top up first.
              </>
            }
          />
          <div className="surface flex items-center justify-between gap-3 p-4">
            <div className="min-w-0">
              <p className="eyebrow">Exempt</p>
              <p className="mt-1 text-xs text-muted-foreground">members exempted</p>
            </div>
            <span className="num font-display text-3xl leading-none font-medium text-success">{exemptCount}</span>
          </div>
        </div>
      </BlurFade>

      <div className="mb-4 flex gap-2">
        <div className="relative min-w-0 flex-1">
          <label htmlFor="exemption-search" className="sr-only">Search members</label>
          <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-subtle-foreground" aria-hidden="true" />
          <Input
            id="exemption-search"
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="Search name, email, ID or phone"
            className="pl-10"
          />
        </div>
        <button
          type="button"
          aria-pressed={onlyExempt}
          onClick={() => { setOnlyExempt((v) => !v); setPagination((p) => ({ ...p, page: 1 })); }}
          className={cn(
            'inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-semibold whitespace-nowrap transition-colors sm:px-4 sm:text-sm',
            onlyExempt
              ? 'border-success/40 bg-success-soft text-success'
              : 'border-border bg-inset text-muted-foreground hover:border-border-strong hover:text-foreground',
          )}
        >
          <Filter className="size-4" aria-hidden="true" />
          Exempt only
        </button>
      </div>

      <section className={cn('surface overflow-hidden transition-opacity', loading && users.length > 0 && 'opacity-70')} aria-busy={loading}>
        {loading && users.length === 0 ? (
          <div className="space-y-2 p-5 sm:p-6">
            <span className="sr-only">Loading…</span>
            {Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-14 w-full rounded-lg" />)}
          </div>
        ) : users.length === 0 ? (
          <EmptyState icon={UserX} title="No members found" />
        ) : (
          <>
            {/* xl+: table (below that the Action column was clipped) */}
            <div className="hidden xl:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Member</TableHead>
                    <TableHead>ID · Phone</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="pr-5 text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.map((u) => {
                    const exempt = !!u.income_withdrawal_exempt;
                    const busy = busyId === u.id;
                    return (
                      <TableRow key={u.id} className={cn(exempt && 'bg-success-soft/40')}>
                        <TableCell className="max-w-[22rem] pl-5">
                          <Link
                            to={`/admin/users/${u.id}/financials`}
                            className="block truncate font-semibold text-foreground hover:text-primary"
                          >
                            {u.full_name || '—'}
                          </Link>
                          <div className="truncate text-xs text-muted-foreground">{u.email}</div>
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {u.referral_code}{u.phone ? ` · ${u.phone}` : ''}
                        </TableCell>
                        <TableCell>
                          {exempt ? <ExemptBadge /> : <span className="text-xs text-subtle-foreground">Top-up required</span>}
                        </TableCell>
                        <TableCell className="pr-5 text-right">
                          <ToggleButton exempt={exempt} busy={busy} onClick={() => toggle(u)} />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {/* < xl: cards */}
            <ul className="divide-y divide-border xl:hidden">
              {users.map((u) => {
                const exempt = !!u.income_withdrawal_exempt;
                const busy = busyId === u.id;
                return (
                  <li key={u.id} className={cn('flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5', exempt && 'bg-success-soft/40')}>
                    <div className="min-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <Link
                          to={`/admin/users/${u.id}/financials`}
                          className="min-w-0 truncate text-sm font-semibold text-foreground hover:text-primary"
                        >
                          {u.full_name || '—'}
                        </Link>
                        {exempt ? <ExemptBadge /> : <span className="shrink-0 text-2xs text-subtle-foreground">Top-up required</span>}
                      </div>
                      <div className="truncate text-xs text-muted-foreground">{u.email}</div>
                      <div className="truncate font-mono text-2xs text-subtle-foreground">{u.referral_code}{u.phone ? ` · ${u.phone}` : ''}</div>
                    </div>
                    <ToggleButton exempt={exempt} busy={busy} onClick={() => toggle(u)} className="h-11 w-full shrink-0 sm:h-10 sm:w-auto" />
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </section>

      {pagination.pages > 1 && (
        <nav aria-label="Pagination" className="mt-4 flex items-center justify-between gap-3">
          <Button
            variant="secondary"
            disabled={pagination.page <= 1}
            onClick={() => setPagination((p) => ({ ...p, page: p.page - 1 }))}
          >
            <ChevronLeft aria-hidden="true" /> Prev
          </Button>
          <span className="num text-center text-xs text-muted-foreground sm:text-sm">
            Page {pagination.page} of {pagination.pages} · {pagination.total} members
          </span>
          <Button
            variant="secondary"
            disabled={pagination.page >= pagination.pages}
            onClick={() => setPagination((p) => ({ ...p, page: p.page + 1 }))}
          >
            Next <ChevronRight aria-hidden="true" />
          </Button>
        </nav>
      )}
    </Page>
  );
}
