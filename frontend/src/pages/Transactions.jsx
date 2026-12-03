import Rs from '../lib/rupee';
import { useState, useEffect } from 'react';
import api from '../lib/api';
import toast from 'react-hot-toast';
import { ArrowDownLeft, ArrowUpRight, ChevronLeft, ChevronRight, Minus, ReceiptText } from 'lucide-react';
import { COMMISSION_MAX_LEVEL, levelStyle } from '../features/referrals/model/levelStyles';
import { cn } from '@/lib/utils';
import { txTypeLabel } from '@/lib/transactionLabels';
import { Page, PageHeader, Section, EmptyState, IconTile, SegmentedControl, NativeSelect } from '@/components/system';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { BlurFade } from '@/components/ui/blur-fade';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

const commissionLevels = Array.from({ length: COMMISSION_MAX_LEVEL }, (_, idx) => idx + 1);
// Level commissions wear the shared per-level badge colour (levelStyles.js),
// so "Level 7" here looks like Level 7 everywhere else in the app.
const commissionTypeStyles = Object.fromEntries(
  commissionLevels.map((level) => [`L${level}_COMMISSION`, { level, label: `Level ${level}` }])
);

// `variant` is a Badge variant; labels are unchanged from the previous screen.
const TYPE_STYLES = {
  ROI: { variant: 'success', label: 'ROI Distribution' },
  // The one-time reset took ROI back out of the wallet, so it is a debit —
  // see txDirection(). The two restore types put it back and are credits.
  ROI_RESET: { variant: 'danger', label: 'ROI Reset' },
  ROI_RESTORED: { variant: 'success', label: 'ROI Restored' },
  ROI_RESET_REVERSAL: { variant: 'success', label: 'ROI Restored' },
  DEPOSIT: { variant: 'info', label: 'Deposit' },
  // Backstops only: since 8 Oct 2026 the API returns an admin top-up as a
  // plain DEPOSIT and hides reversals (and every other admin row) entirely.
  ADMIN_PRINCIPAL_ADD: { variant: 'info', label: 'Deposit' },
  ADMIN_PRINCIPAL_REVERSAL: { variant: 'danger', label: 'Deposit Reversed' },
  // Since 15 Oct 2026 the API returns an admin principal cut as a plain
  // WITHDRAWAL_PRINCIPAL; backstop only (txDirection signs it as a debit).
  ADMIN_PRINCIPAL_WITHDRAWAL: { variant: 'danger', label: 'Withdrawal' },
  DIRECT_BONUS: { variant: 'default', label: 'Bonus' },
  // From 2 Oct 2026 a new member's deposit also pays the 2nd and 3rd upline.
  DIRECT_BONUS_L2: { variant: 'default', label: 'Referral Bonus L2' },
  DIRECT_BONUS_L3: { variant: 'default', label: 'Referral Bonus L3' },
  SHOPPING_ACTIVATION_BONUS: { variant: 'default', label: 'Activation Bonus' },
  WITHDRAWAL_PRINCIPAL: { variant: 'danger', label: 'Withdrawal' },
  WITHDRAWAL_ROI: { variant: 'danger', label: 'Withdrawal' },
  WITHDRAWAL_REFERRAL: { variant: 'danger', label: 'Withdrawal' },
  WITHDRAWAL_FUTURE_STAKE: { variant: 'danger', label: 'Withdrawal' },
  // Retired programme. Nothing writes these any more, but they are the only
  // record a member has left of it, so they get a real label and a real sign —
  // see txDirection(), where the same FUTURE_STAKE type is a debit on the
  // principal side and a credit on the future-stake side.
  FUTURE_STAKE: { variant: 'info', label: 'Future Stake' },
  FUTURE_STAKE_UNLOCK: { variant: 'neutral', label: 'Future Stake Unlock' },
  ADMIN_CHARGE: { variant: 'danger', label: 'Admin Fee' },
  ...commissionTypeStyles,
};

const FILTERS = ['All', 'ROI', 'DEPOSIT', 'DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3', ...commissionLevels.map((level) => `L${level}_COMMISSION`), 'WITHDRAWAL_ROI'];

const filterLabel = (f) => (
  f === 'All' ? 'All' :
  f === 'DEPOSIT' ? 'Deposit' :
  f === 'DIRECT_BONUS' ? 'Bonus' :
  f === 'DIRECT_BONUS_L2' ? 'Bonus L2' :
  f === 'DIRECT_BONUS_L3' ? 'Bonus L3' :
  f.startsWith('L') && f.endsWith('_COMMISSION') ? f.replace(/^L/, 'Level ').replace('_COMMISSION', '') :
  f === 'WITHDRAWAL_ROI' ? 'Withdrawal' :
  f
);

const FILTER_OPTIONS = FILTERS.map((f) => ({ value: f, label: filterLabel(f) }));
// Presentation only: the same filter values, split so 21 level filters do not
// push "Withdrawal" off-screen. Levels live in one compact select.
const isLevelFilter = (f) => /^L\d+_COMMISSION$/.test(f);
const PRIMARY_FILTER_OPTIONS = FILTER_OPTIONS.filter((o) => !isLevelFilter(o.value));
const LEVEL_FILTER_OPTIONS = FILTER_OPTIONS.filter((o) => isLevelFilter(o.value));

/** Type chip: level commissions use the level colour, everything else a Badge tone. */
function TypeBadge({ type }) {
  const style = TYPE_STYLES[type] || { variant: 'neutral', label: txTypeLabel(type) };
  if (style.level) {
    return (
      <Badge variant="outline" className={cn('max-w-full border-transparent text-white', levelStyle(style.level).badge)}>
        <span className="truncate">{style.label}</span>
      </Badge>
    );
  }
  return (
    <Badge variant={style.variant} className="max-w-full" title={style.label}>
      <span className="truncate">{style.label}</span>
    </Badge>
  );
}

const DIRECTION_UI = {
  1: { icon: ArrowDownLeft, tone: 'success', text: 'text-success', label: 'Credit' },
  [-1]: { icon: ArrowUpRight, tone: 'danger', text: 'text-danger', label: 'Debit' },
  0: { icon: Minus, tone: 'neutral', text: 'text-muted-foreground', label: 'No money moved' },
};

export default function Transactions() {
  const [transactions, setTransactions] = useState([]);
  const [pagination, setPagination] = useState({});
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('All');
  const [page, setPage] = useState(1);

  useEffect(() => { loadData(); }, [filter, page]);

  const loadData = async () => {
    try {
      const params = { page, limit: 20 };
      if (filter !== 'All') params.type = filter;
      const { data } = await api.get('/wallet/transactions', { params });
      setTransactions(data.transactions || []);
      setPagination(data.pagination || {});
    } catch (err) {
      toast.error('Failed to load');
    } finally {
      setLoading(false);
    }
  };

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  // Which way a row moved money: -1 out, +1 in, 0 nothing.
  //
  // The type alone is NOT enough. The retired Future Stake programme wrote the
  // same FUTURE_STAKE type on both legs of one move, and every reconciliation
  // script in this repo signs it by the wallet: -1 on PRINCIPAL (principal left
  // that wallet) and +1 on FUTURE_STAKE (it arrived in this one). Signing it
  // from the type alone printed the principal-side leg as a green credit — the
  // member's own money shown to them twice, once as if it were income.
  //
  // FUTURE_STAKE_UNLOCK is signed 0 everywhere in this repo: it re-states, 200
  // days later, an amount already credited on the day it was staked. It moves
  // no money and must not read as a second credit.
  const txDirection = (tx) => {
    const type = tx?.type || '';
    const wallet = tx?.wallet_type || '';

    if (type === 'FUTURE_STAKE_UNLOCK') return 0;
    if (type === 'FUTURE_STAKE') return wallet === 'PRINCIPAL' ? -1 : 1;

    // Exact match on ROI_RESET on purpose: ROI_RESET_REVERSAL is the credit that
    // gives the money back, so a substring test would sign it the wrong way.
    if (type.includes('WITHDRAWAL') || type === 'ADMIN_CHARGE' || type === 'ROI_RESET' || type === 'ADMIN_PRINCIPAL_REVERSAL') return -1;
    return 1;
  };

  // Presentation-only view model: same values and formatting as before.
  const rows = transactions.map((tx) => {
    const direction = txDirection(tx);
    const created = new Date(tx.created_at);
    return {
      tx,
      direction,
      dateStr: created.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      timeStr: created.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
      groupKey: created.toDateString(),
      groupLabel: created.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }),
      amountText: `${direction < 0 ? '-' : direction > 0 ? '+' : ''}${Rs}${fmt(tx.corrected_amount ?? tx.amount)}`,
    };
  });

  // Mobile ledger groups consecutive rows by calendar day.
  const groups = [];
  rows.forEach((row) => {
    const last = groups[groups.length - 1];
    if (last && last.key === row.groupKey) last.rows.push(row);
    else groups.push({ key: row.groupKey, label: row.groupLabel, rows: [row] });
  });

  // Titled from the label map, never the raw type (no internal name on screen).
  const typeTitle = (tx) => txTypeLabel(tx.type);

  return (
    <Page>
      <BlurFade>
        <PageHeader
          eyebrow="Wallet"
          title="Transaction History"
          description="Every credit and debit on your wallets, newest first."
        />
      </BlurFade>

      {/* Filters — one select on phones, chips + a level select from sm up. */}
      <div className="mb-4 min-w-0">
        <div className="sm:hidden">
          <label htmlFor="tx-filter-mobile" className="mb-1.5 block text-xs font-medium text-muted-foreground">
            Filter by type
          </label>
          <NativeSelect
            id="tx-filter-mobile"
            value={filter}
            onChange={(e) => { setFilter(e.target.value); setPage(1); }}
          >
            {PRIMARY_FILTER_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.value === 'All' ? 'All transactions' : o.label}</option>
            ))}
            <optgroup label="Level income">
              {LEVEL_FILTER_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </optgroup>
          </NativeSelect>
        </div>

        <div className="hidden flex-wrap items-center gap-2 sm:flex">
          <SegmentedControl
            ariaLabel="Filter transactions by type"
            options={PRIMARY_FILTER_OPTIONS}
            value={filter}
            onChange={(f) => { setFilter(f); setPage(1); }}
            size="sm"
          />
          <NativeSelect
            aria-label="Filter by level income"
            value={isLevelFilter(filter) ? filter : ''}
            onChange={(e) => { if (e.target.value) { setFilter(e.target.value); setPage(1); } }}
            className={cn(
              'h-10 w-auto min-w-[9.5rem] rounded-xl text-xs font-semibold',
              isLevelFilter(filter) ? 'border-primary/40 bg-primary-soft text-foreground' : 'text-muted-foreground',
            )}
          >
            <option value="" disabled>Level income</option>
            {LEVEL_FILTER_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </NativeSelect>
        </div>
      </div>

      <Section contentClassName="p-0 sm:p-0">
        {loading ? (
          <div className="space-y-px p-5 sm:p-6" aria-busy="true" aria-live="polite">
            <span className="sr-only">Loading</span>
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-2.5">
                <Skeleton className="size-10 rounded-xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-3.5 w-40 max-w-full" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <Skeleton className="h-4 w-20" />
              </div>
            ))}
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={ReceiptText}
            title="No transactions found"
            description={filter !== 'All' ? `Nothing under “${filterLabel(filter)}” yet.` : undefined}
          />
        ) : (
          <>
            {/* Mobile: dated ledger */}
            <div className="md:hidden">
              {groups.map((group) => (
                <div key={group.key}>
                  <div className="border-b border-border bg-elevated/60 px-4 py-2">
                    <p className="eyebrow">{group.label}</p>
                  </div>
                  <ul className="divide-y divide-border">
                    {group.rows.map(({ tx, direction, timeStr, amountText }) => {
                      const d = DIRECTION_UI[direction];
                      return (
                        <li key={tx.id} className="flex min-w-0 items-start gap-3 px-4 py-3.5">
                          <IconTile icon={d.icon} tone={d.tone} />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm leading-snug font-semibold break-words text-foreground">{typeTitle(tx)}</p>
                            <div className="mt-1.5 flex min-w-0">
                              <TypeBadge type={tx.type} />
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-col items-end text-right">
                            <span className={cn('num block text-sm leading-snug font-semibold tracking-tight whitespace-nowrap', d.text)}>
                              <span className="sr-only">{d.label}: </span>{amountText}
                            </span>
                            <span className="num mt-1.5 text-xs whitespace-nowrap text-muted-foreground">{timeStr}</span>
                            {direction === 0 && (
                              <p className="mt-0.5 max-w-[9rem] text-2xs text-muted-foreground">
                                already credited · no money moved
                              </p>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>

            {/* md+: table */}
            <div className="hidden md:block">
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Transaction</TableHead>
                    <TableHead className="w-[9.5rem] lg:w-[12rem]">Type</TableHead>
                    <TableHead className="w-[7rem] lg:w-[9rem]">Date</TableHead>
                    <TableHead className="w-[11rem] pr-5 text-right lg:w-[13rem]">Amount</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(({ tx, direction, dateStr, timeStr, amountText }) => {
                    const d = DIRECTION_UI[direction];
                    const Icon = d.icon;
                    return (
                      <TableRow key={tx.id}>
                        <TableCell className="pl-5">
                          <div className="flex min-w-0 items-center gap-3">
                            <span
                              className={cn(
                                'flex size-8 shrink-0 items-center justify-center rounded-lg',
                                direction > 0 ? 'bg-success-soft text-success' : direction < 0 ? 'bg-danger-soft text-danger' : 'bg-elevated text-muted-foreground',
                              )}
                            >
                              <Icon className="size-4" aria-hidden="true" />
                            </span>
                            <span className="min-w-0 font-medium break-words whitespace-normal text-foreground">{typeTitle(tx)}</span>
                          </div>
                        </TableCell>
                        <TableCell><TypeBadge type={tx.type} /></TableCell>
                        <TableCell>
                          <span className="num block text-sm text-foreground">{dateStr}</span>
                          <span className="num block text-xs text-muted-foreground">{timeStr}</span>
                        </TableCell>
                        <TableCell className="pr-5 text-right">
                          <span className={cn('num text-base font-semibold tracking-tight whitespace-nowrap', d.text)}>
                            <span className="sr-only">{d.label}: </span>{amountText}
                          </span>
                          {direction === 0 && (
                            <p className="mt-0.5 text-2xs text-muted-foreground">already credited · no money moved</p>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        )}

        {!loading && pagination.pages > 1 && (
          <nav aria-label="Pagination" className="flex items-center justify-between gap-2 border-t border-border px-5 py-3.5 sm:px-6">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(Math.max(1, page - 1))}
              disabled={page === 1}
              className="h-11 sm:h-9"
            >
              <ChevronLeft aria-hidden="true" /> Previous
            </Button>
            <span className="num text-sm text-muted-foreground">
              Page {page} of {pagination.pages}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(Math.min(pagination.pages, page + 1))}
              disabled={page === pagination.pages}
              className="h-11 sm:h-9"
            >
              Next <ChevronRight aria-hidden="true" />
            </Button>
          </nav>
        )}
      </Section>
    </Page>
  );
}
