import { useState, useMemo, Fragment } from 'react';
import { ArrowDown, ArrowUp, CalendarDays, Users, Wallet, X, TrendingUp } from 'lucide-react';
import { Rs } from '../lib/rupee';
import { useTeamTurnover } from '../features/referrals/api/useTeamTurnover';
import { levelStyle, COMMISSION_MAX_LEVEL } from '../features/referrals/model/levelStyles';
import { formatMoney } from '../features/referrals/model/formatters';
import { ALL_TIME, resolvePeriod, buildTrendRows } from '../features/referrals/model/turnoverPeriods';
import { cn } from '@/lib/utils';
import { EmptyState, ErrorState, Page, PageHeader, StatCard } from '@/components/system';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';

// Trend rows: label | bar + amount | change.
const TREND_GRID = 'grid grid-cols-[auto_minmax(0,1fr)_auto] gap-4 items-center';

// Stat tiles sit two-up on phones: wrap the eyebrow instead of truncating it,
// and pin the value to the bottom so figures in a row stay aligned.
const STAT_TILE = '@container justify-between [&_.eyebrow]:whitespace-normal';

/**
 * Keeps a formatted amount on one line inside its tile: the type size shrinks
 * with the tile width (container query) and the string length, capped at the
 * `--fit-max` size. Purely presentational — the text is the caller's string.
 */
function FitAmount({ text, factor = 160, className }) {
  const len = Math.max(String(text).length, 1);
  return (
    <span
      className={cn('block whitespace-nowrap [--fit-max:1.5rem]', className)}
      style={{ fontSize: `min(var(--fit-max), ${(factor / len).toFixed(2)}cqi)` }}
    >
      {text}
    </span>
  );
}

function Chip({ active, onClick, children, label }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={label}
      className={cn(
        'inline-flex h-9 shrink-0 items-center justify-center rounded-lg px-3 text-sm font-semibold whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none',
        active
          ? 'border border-border-strong bg-elevated text-foreground'
          : 'border border-transparent text-muted-foreground hover:text-foreground',
      )}
    >
      {children}
    </button>
  );
}

/** Month-over-month change, or an em dash where no honest percentage exists. */
function Delta({ value }) {
  if (value === null || value === undefined) {
    return <span className="num text-xs text-subtle-foreground">—</span>;
  }
  const rising = value > 0;
  const flat = value === 0;
  const tone = flat ? 'text-muted-foreground' : rising ? 'text-success' : 'text-danger';
  const Icon = rising ? ArrowUp : ArrowDown;
  return (
    <span className={cn('num inline-flex items-center gap-0.5 text-xs font-semibold', tone)}>
      {!flat && <Icon className="size-3" aria-hidden="true" />}
      {!flat && <span className="sr-only">{rising ? 'up' : 'down'}</span>}
      {Math.abs(value).toFixed(1)}%
    </span>
  );
}

function TurnoverSkeleton() {
  return (
    <div className="space-y-5" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading</span>
      <Skeleton className="h-11 w-full max-w-md rounded-xl" />
      <div className="grid grid-cols-9 gap-4 lg:grid-cols-3">
        <Skeleton className="col-span-9 h-28 rounded-xl lg:col-span-1" />
        <Skeleton className="col-span-4 h-28 rounded-xl lg:col-span-1" />
        <Skeleton className="col-span-5 h-28 rounded-xl lg:col-span-1" />
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-80 rounded-xl" />
        <Skeleton className="h-80 rounded-xl" />
      </div>
    </div>
  );
}

export default function TeamTurnover({ embedded = false }) {
  const { data, isLoading: loading, isError: error, refetch } = useTeamTurnover();
  const [selection, setSelection] = useState(ALL_TIME);

  const period = useMemo(() => resolvePeriod(data, selection), [data, selection]);
  const trendRows = useMemo(() => buildTrendRows(data?.months), [data?.months]);

  const fmt = (v) => formatMoney(v);

  // Drive the chips off the RESOLVED window, not raw state, so a month that
  // isn't in the payload can never leave a chip lit with all-time figures.
  const activeKey = period.key;
  const thisMonthKey = data?.months?.[0]?.month;
  const lastMonthKey = data?.months?.[1]?.month;
  const customMonth =
    !period.isAllTime && activeKey !== thisMonthKey && activeKey !== lastMonthKey
      ? period
      : null;

  const levelBreakdown = period.levelBreakdown || [];
  const teamDeposit = Number(period.teamDeposit || 0);
  // The API is authoritative on where commission stops; the constant is only a
  // fallback for a payload served before this field existed.
  const commissionMax = Number(data?.commissionMaxLevel) || COMMISSION_MAX_LEVEL;

  if (loading) {
    return embedded ? <TurnoverSkeleton /> : <Page><TurnoverSkeleton /></Page>;
  }

  const errorBlock = (
    <div className="surface">
      <ErrorState title="Couldn't load your team turnover." onRetry={() => refetch()} />
    </div>
  );

  if (error || !data) {
    return embedded ? errorBlock : <Page>{errorBlock}</Page>;
  }

  const body = (
    <>
      {!embedded && (
        <PageHeader
          eyebrow="Network"
          title="Team Turnover"
          description={period.isAllTime
            ? 'Total business volume across your network'
            : `Business volume across your network in ${period.label}`}
          className="mb-0 sm:mb-0"
        />
      )}

      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label="Turnover period"
          className="flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-border bg-inset p-1 sm:w-fit"
        >
          <Chip active={period.isAllTime} onClick={() => setSelection(ALL_TIME)}>
            All time
          </Chip>
          {thisMonthKey && (
            <Chip active={activeKey === thisMonthKey} onClick={() => setSelection(thisMonthKey)}>
              This month
            </Chip>
          )}
          {lastMonthKey && (
            <Chip active={activeKey === lastMonthKey} onClick={() => setSelection(lastMonthKey)}>
              Last month
            </Chip>
          )}
          {customMonth && (
            <Chip
              active
              onClick={() => setSelection(ALL_TIME)}
              label={`${customMonth.label} selected — clear filter`}
            >
              <span className="inline-flex items-center gap-1.5">
                {customMonth.label}
                <X className="size-3.5 opacity-70" aria-hidden="true" />
              </span>
            </Chip>
          )}
        </div>
        {embedded && (
          <p className="text-xs text-muted-foreground">
            {period.isAllTime
              ? 'Total business volume across your network'
              : `Business volume across your network in ${period.label}`}
          </p>
        )}
      </div>

      {/* The turnover tile takes the full row until there's room for three
          across — a third of a tablet is too narrow for a crore-scale figure. */}
      <div className="grid grid-cols-9 gap-4 lg:grid-cols-3 lg:gap-5">
        {/* The period is already stated by the lit chip above and repeated in
            the Level Breakdown header, so this label stays one short word. */}
        <StatCard
          emphasis
          className={cn(STAT_TILE, 'col-span-9 lg:col-span-1')}
          label={period.isAllTime ? 'Total Turnover' : 'Turnover'}
          icon={TrendingUp}
          tone="primary"
          value={(
            <FitAmount
              factor={145}
              className="font-display font-medium [--fit-max:1.75rem] sm:[--fit-max:2rem]"
              text={`${Rs}${fmt(period.totalTurnover)}`}
            />
          )}
        />
        {/* Phones/tablets: the count needs little room, the amount a lot. On
            phones this narrow tile drops its decorative icon so "MEMBERS"
            isn't clipped. */}
        <StatCard
          className={cn(STAT_TILE, 'col-span-4 lg:col-span-1 max-sm:[&>div:first-child>span:last-child]:hidden')}
          label={period.memberLabel}
          icon={Users}
          value={period.memberCount}
        />
        <StatCard
          className={cn(STAT_TILE, 'col-span-5 lg:col-span-1')}
          label="My Investment"
          icon={Wallet}
          tone="positive"
          value={<FitAmount text={`${Rs}${fmt(period.selfDeposit)}`} />}
        />
      </div>

      <div className={cn('grid items-start gap-5 lg:gap-6', trendRows.length > 0 && 'lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]')}>
        {period.isEmpty ? (
          <div className="surface px-4">
            {period.isAllTime ? (
              <EmptyState
                icon={Users}
                title="No team yet"
                description="Share your referral code to start building your network — every direct and downline deposit will count here."
              />
            ) : (
              <EmptyState
                icon={CalendarDays}
                title={`No turnover in ${period.label}`}
                description="Nothing was deposited by you or your network that month. Pick another month, or switch back to All time."
              />
            )}
          </div>
        ) : (
          <section className="surface min-w-0 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-5">
              <h3 className="text-base font-semibold tracking-tight text-foreground">
                Level Breakdown{period.isAllTime ? '' : ` · ${period.label}`}
              </h3>
              <span className="text-xs text-subtle-foreground">% of team volume</span>
            </div>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4 sm:pl-5">Level</TableHead>
                  <TableHead className="text-right">{period.isAllTime ? 'Members' : 'New'}</TableHead>
                  <TableHead className="pr-4 text-right sm:pr-3">Volume</TableHead>
                  <TableHead className="hidden pr-4 text-right sm:table-cell sm:pr-5">% Team</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {levelBreakdown.map((level) => {
                  const style = levelStyle(level.level, commissionMax);
                  const percentage = teamDeposit > 0 ? (Number(level.totalDeposit || 0) / teamDeposit) * 100 : 0;
                  const inactive = level.memberCount === 0 && Number(level.totalDeposit || 0) === 0;
                  // Volume counts to full depth; commission does not. Mark the
                  // crossover once, at the first level past the ladder.
                  const beyond = level.level > commissionMax;
                  return (
                    <Fragment key={level.level}>
                      {level.level === commissionMax + 1 && (
                        <TableRow className="bg-elevated/50 hover:bg-elevated/50">
                          <TableCell colSpan={4} className="px-4 py-2 sm:px-5">
                            <div className="flex items-center gap-2">
                              <span aria-hidden="true" className="h-px flex-1 bg-border-strong" />
                              <span className="text-2xs font-semibold tracking-[0.08em] whitespace-nowrap text-muted-foreground uppercase">
                                Commission up to L{commissionMax}
                              </span>
                              <span aria-hidden="true" className="h-px flex-1 bg-border-strong" />
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                      <TableRow className={cn(inactive && 'opacity-40')}>
                        <TableCell className="py-2.5 pl-4 sm:pl-5">
                          <span className={cn('inline-flex w-fit items-center rounded-full px-2.5 py-1 text-2xs font-semibold tracking-wider text-white uppercase', style.badge)}>
                            L{level.level}
                          </span>
                        </TableCell>
                        <TableCell className={cn('num py-2.5 text-right font-semibold', beyond ? 'text-muted-foreground' : 'text-foreground')}>
                          {level.memberCount}
                        </TableCell>
                        <TableCell className={cn('num py-2.5 pr-4 text-right font-semibold sm:pr-3', beyond ? 'text-muted-foreground' : 'text-foreground')}>
                          {Rs}{fmt(level.totalDeposit)}
                          {/* Phones: the % column is folded in under the volume. */}
                          <span className={cn('block text-2xs font-normal sm:hidden', beyond ? 'text-subtle-foreground' : 'text-muted-foreground')}>
                            {percentage.toFixed(1)}%
                          </span>
                        </TableCell>
                        <TableCell className={cn('num hidden py-2.5 pr-4 text-right sm:table-cell sm:pr-5', beyond ? 'text-subtle-foreground' : 'text-muted-foreground')}>
                          {percentage.toFixed(1)}%
                        </TableCell>
                      </TableRow>
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </section>
        )}

        {/* Monthly trend — doubles as the picker for any month in the window. */}
        {trendRows.length > 0 && (
          <section className="surface min-w-0 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-4 sm:px-5">
              <div className="min-w-0">
                <h3 className="text-base font-semibold tracking-tight text-foreground">Monthly Trend</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">Tap a month to filter</p>
              </div>
              <span className="text-xs text-subtle-foreground">last 12 months</span>
            </div>
            <div className="divide-y divide-border">
              {trendRows.map((row) => {
                const selected = activeKey === row.month;
                return (
                  <button
                    key={row.month}
                    type="button"
                    onClick={() => setSelection(selected ? ALL_TIME : row.month)}
                    aria-pressed={selected}
                    aria-label={`${row.label}: ${Rs}${fmt(row.totalTurnover)}`}
                    className={cn(
                      TREND_GRID,
                      'w-full px-4 py-3 text-left transition-colors focus-visible:bg-accent focus-visible:outline-none sm:px-5',
                      selected ? 'bg-primary-soft' : 'hover:bg-accent',
                    )}
                  >
                    <span className={cn('w-16 text-xs font-semibold whitespace-nowrap', selected ? 'text-primary' : 'text-muted-foreground')}>
                      {row.label}
                    </span>
                    <span className="min-w-0">
                      <span className="num mb-1.5 block text-right text-xs font-semibold whitespace-nowrap text-foreground sm:text-sm">
                        {Rs}{fmt(row.totalTurnover)}
                      </span>
                      <span aria-hidden="true" className="block h-1.5 overflow-hidden rounded-full bg-elevated">
                        <span
                          className={cn('block h-full rounded-full', selected ? 'bg-primary' : 'bg-primary/55')}
                          style={{ width: `${Math.max(row.ratio * 100, row.totalTurnover > 0 ? 2 : 0)}%` }}
                        />
                      </span>
                    </span>
                    <span className="w-14 text-right">
                      <Delta value={row.deltaPercent} />
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </>
  );

  if (embedded) return <div className="space-y-6">{body}</div>;
  return <Page><div className="space-y-6">{body}</div></Page>;
}
