import { useState, useEffect, useCallback } from 'react';
import { ChevronLeft, ChevronRight, ReceiptText } from 'lucide-react';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import toast from 'react-hot-toast';
import { COMMISSION_MAX_LEVEL, levelStyle } from '../../features/referrals/model/levelStyles';
import { cn } from '@/lib/utils';
import { Page, PageHeader, Section, EmptyState } from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table, TableHeader, TableBody, TableHead, TableRow, TableCell,
} from '@/components/ui/table';
import { formatDateTime } from '@/lib/dates';

const TYPE_OPTIONS = [
  { value: '', label: 'All' },
  { value: 'ROI', label: 'ROI' },
  { value: 'DEPOSIT', label: 'Deposit' },
  { value: 'DIRECT_BONUS', label: 'Direct Bonus' },
  { value: 'L1_COMMISSION', label: 'L1' },
  { value: 'L2_COMMISSION', label: 'L2' },
  { value: 'L3_COMMISSION', label: 'L3' },
  { value: 'WITHDRAWAL_ROI', label: 'Withdrawal ROI' },
  { value: 'WITHDRAWAL_PRINCIPAL', label: 'Withdrawal Principal' },
  { value: 'WITHDRAWAL_REFERRAL', label: 'Withdrawal Referral' },
  { value: 'ADMIN_CHARGE', label: 'Admin Charge' },
  // Added 2 Oct 2026, appended AFTER the original pills so none of them move
  // (admin UI is additive only): 2nd/3rd-upline referral bonus on new
  // members' deposits, then the rest of the 21-level ladder.
  { value: 'DIRECT_BONUS_L2', label: 'Referral Bonus L2' },
  { value: 'DIRECT_BONUS_L3', label: 'Referral Bonus L3' },
  ...Array.from({ length: COMMISSION_MAX_LEVEL - 3 }, (_, idx) => ({
    value: `L${idx + 4}_COMMISSION`,
    label: `L${idx + 4}`,
  })),
  // Added 8 Oct 2026, appended last (additive only): audit rows written when
  // an admin recalculates a member's running 3X cycle. Members never see them.
  { value: 'ADMIN_CYCLE_RECALC', label: '3X Cycle Recalculated' },
  // Added 15 Oct 2026, appended last (additive only): an admin principal cut,
  // booked as an approved principal withdrawal. Members see it as a plain
  // principal withdrawal.
  { value: 'ADMIN_PRINCIPAL_WITHDRAWAL', label: 'Admin Principal Deduction' },
];

// Same type → category grouping as before, expressed as tokens:
// ROI positive, deposit info, withdrawals negative, commissions/bonuses
// warning (amber), admin charge info, anything else neutral.
const typeTone = (type) => {
  if (!type) return 'neutral';
  if (type === 'ROI') return 'success';
  if (type === 'DEPOSIT' || type === 'ADMIN_PRINCIPAL_ADD') return 'info';
  if (type === 'ADMIN_PRINCIPAL_REVERSAL') return 'danger';
  if (type.includes('WITHDRAWAL')) return 'danger';
  if (type.includes('COMMISSION') || type.startsWith('DIRECT_BONUS')) return 'warning';
  if (type === 'ADMIN_CHARGE') return 'info';
  return 'neutral';
};

const TONE_TEXT = {
  success: 'text-success',
  info: 'text-info',
  danger: 'text-danger',
  warning: 'text-warning',
  neutral: 'text-foreground',
};

// L{n}_COMMISSION → n, for the depth badge (purely presentational).
const commissionLevel = (type) => {
  const m = /^L(\d+)_COMMISSION$/.exec(type || '');
  return m ? Number(m[1]) : null;
};

function TypeBadge({ type }) {
  const level = commissionLevel(type);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {level ? (
        <span
          className={cn(
            'num inline-flex h-5 min-w-[1.75rem] shrink-0 items-center justify-center rounded-md px-1.5 text-2xs font-semibold text-white',
            levelStyle(level).badge,
          )}
        >
          L{level}
        </span>
      ) : null}
      <Badge variant={typeTone(type)} className="uppercase">
        {type.replace(/_/g, ' ')}
      </Badge>
    </span>
  );
}

export default function AdminTransactions() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [type, setType] = useState('');
  const LIMIT = 50;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get('/admin/transactions', {
        params: { page, limit: LIMIT, type: type || undefined },
      });
      setItems(data.transactions || []);
      setPages(data.pagination?.pages || 1);
      setTotal(data.pagination?.total || 0);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to load transactions');
    } finally {
      setLoading(false);
    }
  }, [page, type]);

  useEffect(() => { load(); }, [load]);

  const fmt = (v) => Rs + Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const activeLabel = TYPE_OPTIONS.find((o) => o.value === type)?.label || 'All';

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Ledger"
          title="Transactions"
          description={
            <>
              Immutable ledger · <span className="num font-semibold text-foreground">{total.toLocaleString('en-IN')}</span> entries
            </>
          }
        />
      </BlurFade>

      {/* Filter toolbar — every type pill kept, in its original order */}
      <div className="mb-5 surface p-3 sm:p-4">
        <div className="mb-2.5 flex items-center justify-between gap-3">
          <p className="eyebrow">Filter by type</p>
          <p className="truncate text-xs text-muted-foreground">
            Showing <span className="font-semibold text-foreground">{activeLabel}</span>
          </p>
        </div>
        <div
          role="group"
          aria-label="Transaction type"
          className="scrollbar-none -mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1 md:flex-wrap md:overflow-visible"
        >
          {TYPE_OPTIONS.map((opt) => {
            const active = type === opt.value;
            return (
              <button
                key={opt.value || 'all'}
                type="button"
                aria-pressed={active}
                onClick={() => { setPage(1); setType(opt.value); }}
                className={cn(
                  'h-9 shrink-0 rounded-full border px-3 text-xs font-semibold whitespace-nowrap transition-colors md:h-8',
                  active
                    ? 'border-primary/40 bg-primary-soft text-primary'
                    : 'border-border bg-inset text-muted-foreground hover:border-border-strong hover:text-foreground',
                )}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <Section contentClassName="p-0 sm:p-0" className="overflow-hidden">
        {loading ? (
          <div className="space-y-2 p-5 sm:p-6" aria-busy="true">
            <span className="sr-only">Loading</span>
            {Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-14 w-full rounded-lg" />)}
          </div>
        ) : items.length === 0 ? (
          <EmptyState icon={ReceiptText} title="No transactions" />
        ) : (
          <>
            {/* xl+: ledger table (below that Amount/Date fell off-screen) */}
            <div className="hidden xl:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Type</TableHead>
                    <TableHead>Wallet</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead className="pr-5 text-right">Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((tx) => {
                    const tone = typeTone(tx.type);
                    return (
                      <TableRow key={tx.id}>
                        <TableCell className="pl-5"><TypeBadge type={tx.type} /></TableCell>
                        <TableCell>
                          <span className="rounded-md border border-border bg-elevated px-1.5 py-0.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                            {tx.wallet_type}
                          </span>
                        </TableCell>
                        <TableCell className="max-w-[16rem]">
                          <div className="truncate font-medium text-foreground">{tx.user?.full_name || 'Unknown'}</div>
                          <div className="truncate text-xs text-muted-foreground">{tx.user?.email}</div>
                        </TableCell>
                        <TableCell className="max-w-[22rem]">
                          <span className="block truncate text-xs text-muted-foreground" title={tx.description || undefined}>
                            {tx.description || '—'}
                          </span>
                        </TableCell>
                        <TableCell className={cn('num text-right font-semibold', TONE_TEXT[tone])}>
                          {fmt(tx.corrected_amount ?? tx.amount)}
                        </TableCell>
                        <TableCell className="num pr-5 text-right text-xs text-muted-foreground">
                          {formatDateTime(tx.created_at)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {/* < xl: record cards */}
            <ul className="divide-y divide-border xl:hidden">
              {items.map((tx) => {
                const tone = typeTone(tx.type);
                return (
                  <li key={tx.id} className="flex min-w-0 flex-col gap-2 px-4 py-3.5">
                    <div className="flex min-w-0 items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <TypeBadge type={tx.type} />
                        <span className="rounded-md border border-border bg-elevated px-1.5 py-0.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                          {tx.wallet_type}
                        </span>
                      </div>
                      <span className={cn('num shrink-0 text-sm font-semibold', TONE_TEXT[tone])}>
                        {fmt(tx.corrected_amount ?? tx.amount)}
                      </span>
                    </div>
                    <p className="truncate text-sm text-foreground">
                      <span className="font-medium">{tx.user?.full_name || 'Unknown'}</span>{' '}
                      <span className="text-muted-foreground">· {tx.user?.email}</span>
                    </p>
                    {tx.description && (
                      <p className="line-clamp-2 text-xs break-words text-muted-foreground">{tx.description}</p>
                    )}
                    <p className="num text-2xs text-subtle-foreground">{formatDateTime(tx.created_at)}</p>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </Section>

      {pages > 1 && (
        <nav aria-label="Pagination" className="mt-4 flex items-center justify-between gap-3">
          <Button
            variant="secondary"
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page === 1 || loading}
          >
            <ChevronLeft aria-hidden="true" /> Prev
          </Button>
          <span className="num text-sm text-muted-foreground">Page {page} / {pages}</span>
          <Button
            variant="secondary"
            onClick={() => setPage((p) => Math.min(pages, p + 1))}
            disabled={page >= pages || loading}
          >
            Next <ChevronRight aria-hidden="true" />
          </Button>
        </nav>
      )}
    </Page>
  );
}
