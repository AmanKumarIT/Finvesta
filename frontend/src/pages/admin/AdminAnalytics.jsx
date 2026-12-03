import { useState, useEffect, useCallback, useRef } from 'react';
import toast from 'react-hot-toast';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import {
  Banknote, Crown, Hourglass, Landmark, Loader2, Medal, RefreshCw,
  Search, SearchX, TrendingDown, TrendingUp, X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import { Page, PageHeader, EmptyState, IconTile } from '@/components/system';

// formatting helpers
const compact = (v) => {
  const num = parseFloat(v || 0);
  const abs = Math.abs(num);
  if (abs >= 10_000_000) return (num / 10_000_000).toFixed(2) + 'Cr';
  if (abs >= 100_000) return (num / 100_000).toFixed(2) + 'L';
  if (abs >= 1_000) return (num / 1_000).toFixed(1) + 'k';
  return num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
};
const money = (v) => Rs + compact(v);
const moneyFull = (v) => Rs + parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function relativeTime(iso) {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'just now';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function deltaOf(value, prev) {
  if (prev === 0 || prev == null) {
    return value > 0 ? { kind: 'new' } : { kind: 'flat' };
  }
  const pct = ((value - prev) / prev) * 100;
  if (Math.abs(pct) < 0.05) return { kind: 'flat' };
  return { kind: pct >= 0 ? 'up' : 'down', pct: Math.abs(pct) };
}

function DeltaChip({ value, prev }) {
  const d = deltaOf(value, prev);
  if (d.kind === 'flat') {
    return (
      <span className="text-xs font-semibold text-subtle-foreground">
        <span aria-hidden="true">—</span>
        <span className="sr-only">No change vs previous period</span>
      </span>
    );
  }
  if (d.kind === 'new') {
    return <Badge variant="info">New</Badge>;
  }
  const up = d.kind === 'up';
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <Badge variant={up ? 'success' : 'danger'} title="vs previous period">
      <Icon aria-hidden="true" />
      <span className="sr-only">{up ? 'Up' : 'Down'} </span>
      <span className="num">{d.pct.toFixed(d.pct >= 10 ? 0 : 1)}%</span>
    </Badge>
  );
}

/** One period figure inside a metric group card. */
function MetricCell({ label, sublabel, value, prev }) {
  return (
    <div className="flex min-w-0 flex-col gap-2 p-5 sm:p-6">
      <p className="eyebrow leading-snug">{label}</p>
      <p
        className="num min-w-0 text-xl leading-none font-semibold tracking-tight break-words text-foreground sm:text-2xl"
        title={moneyFull(value)}
      >
        {money(value)}
      </p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <DeltaChip value={value} prev={prev} />
        <span className="text-xs text-muted-foreground">{sublabel}</span>
      </div>
    </div>
  );
}

/** A category card: two period metrics + the all-time total. */
function MetricGroup({ title, icon, tone, children, totalLabel, total }) {
  return (
    <section className="surface flex min-w-0 flex-col overflow-hidden">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3.5 sm:px-6">
        <IconTile icon={icon} tone={tone} className="size-8 rounded-lg" />
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      </div>
      <div className="grid flex-1 grid-cols-2 divide-x divide-border">{children}</div>
      <div className="flex items-baseline justify-between gap-3 border-t border-border bg-elevated/50 px-5 py-3.5 sm:px-6">
        <span className="eyebrow">{totalLabel}</span>
        <span className="num text-sm font-semibold text-foreground" title={moneyFull(total)}>{money(total)}</span>
      </div>
    </section>
  );
}

// Podium styling (rank shown as text too, so it never relies on colour).
const RANK_STYLES = {
  1: { tile: 'border-brand-sun/30 bg-brand-sun/15 text-brand-sun', row: 'bg-brand-sun/[0.05]', Icon: Crown, label: 'Gold' },
  2: { tile: 'border-border-strong bg-elevated text-foreground', row: 'bg-elevated/40', Icon: Medal, label: 'Silver' },
  3: { tile: 'border-warning/25 bg-warning-soft text-warning', row: 'bg-warning-soft/40', Icon: Medal, label: 'Bronze' },
};

function RankBadge({ rank, className }) {
  const podium = RANK_STYLES[rank];
  return (
    <span
      className={cn(
        'num flex size-9 shrink-0 items-center justify-center rounded-lg border text-sm font-semibold',
        podium ? podium.tile : 'border-border bg-inset text-muted-foreground',
        className,
      )}
    >
      {podium ? <podium.Icon className="size-[1.125rem]" aria-hidden="true" /> : rank}
    </span>
  );
}

/** Mobile ranked card. */
function LeaderRow({ entry }) {
  const podium = RANK_STYLES[entry.rank];
  return (
    <li className={cn('flex min-w-0 items-start gap-3 px-4 py-3.5', podium && podium.row)}>
      <RankBadge rank={entry.rank} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {podium && <span className="num text-xs font-semibold text-muted-foreground">#{entry.rank}</span>}
          <p className="truncate text-sm font-semibold text-foreground" title={entry.full_name}>{entry.full_name}</p>
        </div>
        <p className="mt-0.5 text-xs break-words text-muted-foreground">
          <span className="font-mono text-foreground/80">{entry.referral_code}</span>
          <span className="mx-1 text-subtle-foreground" aria-hidden="true">·</span>
          <span className="whitespace-nowrap">Team <span className="num">{entry.team_size.toLocaleString('en-IN')}</span></span>
          <span className="mx-1 text-subtle-foreground" aria-hidden="true">·</span>
          <span className="whitespace-nowrap">Direct <span className="num">{entry.direct_count}</span></span>
        </p>
        <p className="mt-0.5 text-xs break-words text-subtle-foreground">
          <span className="whitespace-nowrap">Self <span className="num">{money(entry.self_deposit)}</span></span>
          <span className="mx-1" aria-hidden="true">·</span>
          <span className="whitespace-nowrap">Team <span className="num">{money(entry.team_deposit)}</span></span>
        </p>
      </div>
      <div className="shrink-0 text-right">
        <p className="num text-base font-semibold tracking-tight text-primary" title={moneyFull(entry.total_turnover)}>
          {money(entry.total_turnover)}
        </p>
        <p className="eyebrow mt-0.5">Turnover</p>
      </div>
    </li>
  );
}

/** Desktop table row. */
function LeaderTableRow({ entry }) {
  const podium = RANK_STYLES[entry.rank];
  return (
    <TableRow className={cn(podium && podium.row)}>
      <TableCell className="w-16 pl-5">
        <div className="flex items-center gap-2">
          <RankBadge rank={entry.rank} className="size-8" />
          {podium && <span className="num text-xs font-semibold text-muted-foreground">#{entry.rank}</span>}
        </div>
      </TableCell>
      <TableCell className="max-w-[18rem]">
        <p className="truncate font-semibold text-foreground" title={entry.full_name}>{entry.full_name}</p>
        <p className="mt-0.5 font-mono text-xs text-muted-foreground">{entry.referral_code}</p>
      </TableCell>
      <TableCell className="num text-right">{entry.team_size.toLocaleString('en-IN')}</TableCell>
      <TableCell className="num text-right">{entry.direct_count}</TableCell>
      <TableCell className="num text-right text-muted-foreground" title={moneyFull(entry.self_deposit)}>{money(entry.self_deposit)}</TableCell>
      <TableCell className="num text-right text-muted-foreground" title={moneyFull(entry.team_deposit)}>{money(entry.team_deposit)}</TableCell>
      <TableCell className="num pr-5 text-right font-semibold text-primary" title={moneyFull(entry.total_turnover)}>
        {money(entry.total_turnover)}
      </TableCell>
    </TableRow>
  );
}

export default function AdminAnalytics() {
  const [summary, setSummary] = useState(null);
  const [summaryLoading, setSummaryLoading] = useState(true);

  const [entries, setEntries] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [totalUsers, setTotalUsers] = useState(0);
  const [generatedAt, setGeneratedAt] = useState(null);
  const [lbLoading, setLbLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  const [search, setSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const searchRef = useRef('');        // live input value (for manual refresh)
  const appliedSearchRef = useRef('');  // term the visible rows were loaded with
  const didMount = useRef(false);

  const loadSummary = useCallback(async () => {
    try {
      const { data } = await api.get('/admin/analytics/summary');
      setSummary(data);
    } catch {
      toast.error('Failed to load analytics');
    } finally {
      setSummaryLoading(false);
    }
  }, []);

  const loadLeaderboard = useCallback(async (nextPage, searchTerm, append) => {
    if (append) setLoadingMore(true);
    else {
      setLbLoading(true);
      // A fresh (non-append) load replaces the list — record the filter it now
      // reflects so "Load more" paginates the SAME filter, not the live input.
      appliedSearchRef.current = searchTerm || '';
    }
    try {
      const { data } = await api.get('/admin/analytics/leaderboard', {
        params: { page: nextPage, limit: 50, search: searchTerm || undefined },
      });
      setEntries((prev) => (append ? [...prev, ...data.entries] : data.entries));
      setPage(data.pagination.page);
      setHasMore(data.pagination.hasMore);
      setTotalUsers(data.total_users);
      setGeneratedAt(data.generated_at);
    } catch {
      if (!append) setEntries([]);
      toast.error('Failed to load leaderboard');
    } finally {
      setLbLoading(false);
      setLoadingMore(false);
    }
  }, []);

  useEffect(() => {
    loadSummary();
    loadLeaderboard(1, '', false);
  }, [loadSummary, loadLeaderboard]);

  // Debounced search. Skips the initial mount (the effect above already did the
  // first load) so we don't fire a duplicate leaderboard fetch on open.
  useEffect(() => {
    searchRef.current = search;
    if (!didMount.current) {
      didMount.current = true;
      return;
    }
    const id = setTimeout(() => {
      loadLeaderboard(1, search.trim(), false);
    }, 350);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const { data } = await api.post('/admin/analytics/leaderboard/refresh');
      if (data?.skipped) {
        toast('Refresh already in progress…', { icon: '⏳' });
      } else {
        toast.success(`Ranked ${data.users_ranked?.toLocaleString('en-IN') ?? ''} users`);
      }
      await Promise.all([loadSummary(), loadLeaderboard(1, searchRef.current.trim(), false)]);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to refresh leaderboard');
    } finally {
      setRefreshing(false);
    }
  };

  const s = summary;

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Admin"
          title="Analytics"
          description="ROI delivered, withdrawals & turnover across today, this week and this month (IST) — plus the live team-turnover leaderboard."
        />

        {/* Metric cards */}
        <section aria-labelledby="analytics-key-metrics">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 id="analytics-key-metrics" className="eyebrow">Key Metrics</h2>
            <Badge variant="success">
              <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
              Live
            </Badge>
          </div>

          {summaryLoading || !s ? (
            <div className="grid gap-5 xl:grid-cols-3" aria-busy="true">
              <span className="sr-only">Loading metrics</span>
              {Array.from({ length: 3 }).map((_, i) => (
                <Skeleton key={i} className="h-52 rounded-xl" />
              ))}
            </div>
          ) : (
            <div className="grid gap-5 xl:grid-cols-3">
              <MetricGroup title="ROI Delivered" icon={Banknote} tone="success" totalLabel="Total ROI" total={s.roi.total}>
                <MetricCell
                  label="Daily ROI Delivered" sublabel="Since IST midnight"
                  value={s.roi.day} prev={s.roi.day_prev}
                />
                <MetricCell
                  label="Monthly ROI Delivered" sublabel="Month to date"
                  value={s.roi.month} prev={s.roi.month_prev}
                />
              </MetricGroup>
              <MetricGroup title="Withdrawals" icon={Landmark} tone="danger" totalLabel="Total Paid" total={s.withdrawals.total}>
                <MetricCell
                  label="Daily Withdrawals" sublabel="Approved payouts today"
                  value={s.withdrawals.day} prev={s.withdrawals.day_prev}
                />
                <MetricCell
                  label="Weekly Withdrawals" sublabel="Approved · this week"
                  value={s.withdrawals.week} prev={s.withdrawals.week_prev}
                />
              </MetricGroup>
              <MetricGroup title="Turnover" icon={TrendingUp} tone="primary" totalLabel="Total Turnover" total={s.turnover.total}>
                <MetricCell
                  label="Weekly Turnover" sublabel="New deposits this week"
                  value={s.turnover.week} prev={s.turnover.week_prev}
                />
                <MetricCell
                  label="Monthly Turnover" sublabel="New deposits · month to date"
                  value={s.turnover.month} prev={s.turnover.month_prev}
                />
              </MetricGroup>
            </div>
          )}
        </section>
      </BlurFade>

      {/* Leaderboard */}
      <section aria-labelledby="analytics-leaderboard" className="surface mt-8 min-w-0 overflow-hidden">
        <div className="flex flex-col gap-4 border-b border-border p-5 sm:p-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex items-start justify-between gap-3 lg:block">
            <div className="min-w-0">
              <h2 id="analytics-leaderboard" className="text-base font-semibold tracking-tight text-foreground">
                Team Turnover Leaderboard
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                <span className="num">{totalUsers > 0 ? `${totalUsers.toLocaleString('en-IN')} users` : 'All users'}</span> · ranked by total team turnover · updated {relativeTime(generatedAt)}
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={handleRefresh}
              disabled={refreshing}
              className="shrink-0 lg:hidden"
            >
              {refreshing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              {refreshing ? 'Refreshing' : 'Refresh'}
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1 lg:w-80 lg:flex-none">
              <label htmlFor="leaderboard-search" className="sr-only">Search name, email or referral code</label>
              <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                id="leaderboard-search"
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, email or referral code…"
                className="pr-10 pl-10"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-1.5 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button
              variant="secondary"
              onClick={handleRefresh}
              disabled={refreshing}
              className="hidden shrink-0 lg:inline-flex"
            >
              {refreshing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
              {refreshing ? 'Refreshing' : 'Refresh'}
            </Button>
          </div>
        </div>

        {/* Rows */}
        {lbLoading ? (
          <div className="space-y-2 p-5 sm:p-6" aria-busy="true">
            <span className="sr-only">Loading leaderboard</span>
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-14 rounded-lg" />
            ))}
          </div>
        ) : entries.length === 0 ? (
          <EmptyState
            icon={generatedAt ? SearchX : Hourglass}
            title={
              search
                ? 'No users match your search'
                : generatedAt
                ? 'No users to rank yet'
                : 'Leaderboard is being prepared — hit Refresh'
            }
          />
        ) : (
          <>
            {/* Below xl: ranked cards (the 7-column table needs the room — at
                md/lg it pushed the Turnover column out of view) */}
            <ol className="divide-y divide-border xl:hidden">
              {entries.map((entry) => (
                <LeaderRow key={entry.user_id} entry={entry} />
              ))}
            </ol>

            {/* xl+: table */}
            <div className="hidden xl:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">Rank</TableHead>
                    <TableHead>Member</TableHead>
                    <TableHead className="text-right">Team</TableHead>
                    <TableHead className="text-right">Direct</TableHead>
                    <TableHead className="text-right">Self</TableHead>
                    <TableHead className="text-right">Team Deposit</TableHead>
                    <TableHead className="pr-5 text-right">Turnover</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <LeaderTableRow key={entry.user_id} entry={entry} />
                  ))}
                </TableBody>
              </Table>
            </div>

            {hasMore && (
              <div className="border-t border-border p-5 sm:p-6">
                <Button
                  variant="secondary"
                  onClick={() => loadLeaderboard(page + 1, appliedSearchRef.current, true)}
                  disabled={loadingMore}
                  className="w-full"
                >
                  {loadingMore ? (
                    <>
                      <Loader2 className="animate-spin" aria-hidden="true" />
                      Loading…
                    </>
                  ) : (
                    'Load more'
                  )}
                </Button>
              </div>
            )}
          </>
        )}
      </section>
    </Page>
  );
}
