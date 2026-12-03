import { useState, useEffect, useMemo, useId } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../lib/api';
import toast from 'react-hot-toast';
import Rs from '../lib/rupee';
import {
  CalendarClock, CheckCircle2, ChevronDown, CircleCheckBig, Flag, Hourglass, Infinity as InfinityIcon,
  Lock, PiggyBank, PlayCircle, RefreshCw, Target, TrendingUp, ArrowRight,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  Page, PageHeader, Section, StatusBadge, PageLoader, Meter, EmptyState,
} from '@/components/system';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { BlurFade } from '@/components/ui/blur-fade';

/**
 * ROI Cycles — the per-top-up detail panel.
 *
 * Every top-up is an independent engine: its own 3X total payout, its own daily
 * payment at the current daily rate on ITS OWN amount, its own window and its own finish
 * date. The wallet shows the sum; this page shows the parts, which is the only
 * place a member can answer "when does THIS money stop paying me".
 *
 * Built mobile-first: a single column, 44px+ touch targets, tabular figures so
 * columns of money line up, and no element that can push the page sideways —
 * long amounts wrap rather than scroll. On wide screens the hero gains a side
 * column and the cycle cards sit two abreast.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-09-01 10:32' (IST, from the API) -> { date: '01 Sep 2026', time: '10:32' } */
function splitIst(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (!m) return { date: raw, time: null };
  const [, y, mo, d, hh, mm] = m;
  const idx = parseInt(mo, 10) - 1;
  return {
    date: `${d} ${MONTHS[idx] || mo} ${y}`,
    time: `${hh}:${mm}`,
  };
}

const money = (v) =>
  parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Compact form for the hero, where 6 significant digits stop fitting on a phone. */
const pctOf = (part, whole) => {
  const a = parseFloat(part) || 0;
  const b = parseFloat(whole) || 0;
  return b > 0 ? Math.min(100, Math.max(0, (a / b) * 100)) : 0;
};

const compact = (v) => {
  const n = parseFloat(v || 0);
  if (Math.abs(n) >= 1e7) return `${(n / 1e7).toFixed(2)}Cr`;
  if (Math.abs(n) >= 1e5) return `${(n / 1e5).toFixed(2)}L`;
  return n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
};

function Ring({ pct, capped }) {
  const R = 52;
  const C = 2 * Math.PI * R;
  const clamped = Math.max(0, Math.min(100, pct || 0));
  return (
    <div
      className="relative size-[120px] shrink-0 sm:size-[148px]"
      role="img"
      aria-label={`${clamped.toFixed(0)}% unlocked`}
    >
      <svg viewBox="0 0 132 132" className="size-full -rotate-90" aria-hidden="true">
        <circle cx="66" cy="66" r={R} fill="none" strokeWidth="9" className="stroke-elevated" />
        <circle
          cx="66" cy="66" r={R} fill="none" strokeWidth="9" strokeLinecap="round"
          className={capped ? 'stroke-warning' : 'stroke-primary'}
          strokeDasharray={C}
          strokeDashoffset={C - (C * clamped) / 100}
          style={{ transition: 'stroke-dashoffset 700ms cubic-bezier(.22,1,.36,1)' }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center" aria-hidden="true">
        <span className="num font-display text-[1.5rem] leading-none font-medium tracking-[-0.02em] text-foreground sm:text-[1.75rem]">
          {clamped.toFixed(0)}<span className="text-sm text-muted-foreground">%</span>
        </span>
        <span className="mt-1.5 text-2xs font-semibold tracking-[0.12em] text-muted-foreground uppercase">Unlocked</span>
      </div>
    </div>
  );
}

function Stat({ label, value, tone = 'text-foreground', prefix = true, sub }) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-inset px-3 py-2.5">
      <p className="truncate text-2xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</p>
      <p className={cn('num mt-1 text-base leading-tight font-semibold break-words', tone)}>
        {prefix && Rs}{value}
      </p>
      {sub && <p className="mt-0.5 truncate text-2xs text-subtle-foreground">{sub}</p>}
    </div>
  );
}

/** One label/value row inside the dates panel. */
function DetailRow({ icon: Icon, label, children, valueClassName }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
        <Icon className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden="true" />
        <span className="truncate">{label}</span>
      </span>
      <span className={cn('num min-w-0 text-right text-xs font-medium break-words text-foreground', valueClassName)}>
        {children}
      </span>
    </div>
  );
}

function CycleCard({ inv, index, onRenew, dailyRate }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const started = splitIst(inv.started_at_ist);
  const ends = splitIst(inv.completion_at_ist);
  const done = inv.is_capped;
  const pct = Math.max(0, Math.min(100, inv.progress_pct || 0));

  const status = done
    ? (inv.needs_renewal
      ? <StatusBadge status="blocked" variant="danger" label="Renew to unlock" icon={Lock} />
      : <StatusBadge status="completed" variant="neutral" label="Completed" />)
    : <StatusBadge status="active" label="Earning" icon={TrendingUp} />;

  return (
    <article
      className={cn(
        'surface min-w-0 overflow-hidden',
        inv.needs_renewal && 'border-danger/40',
      )}
    >
      {/* ── Always-visible summary. The whole header is the tap target. ── */}
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="w-full p-4 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-inset sm:p-5"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="num flex size-9 shrink-0 items-center justify-center rounded-lg border border-primary/25 bg-primary-soft text-xs font-semibold text-primary">
              <span className="sr-only">Cycle </span>{index}
            </span>
            <div className="min-w-0">
              <p className="num text-lg leading-tight font-semibold break-words text-foreground">
                {Rs}{money(inv.invested)}
              </p>
              {started && (
                <p className="num mt-0.5 truncate text-xs text-muted-foreground">
                  {started.date}{started.time ? ` · ${started.time}` : ''}
                </p>
              )}
            </div>
          </div>
          {status}
        </div>

        {/* Progress toward this top-up's own 3X budget */}
        <Meter
          value={pct}
          tone={done ? 'warning' : 'primary'}
          label={`Cycle ${index} progress`}
          className="h-2"
        />
        <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-xs">
          <span className="num font-semibold text-success">{Rs}{money(inv.roi_received)}</span>
          <span className="num text-muted-foreground">{pct.toFixed(1)}% of {Rs}{money(inv.max_3x_amount)}</span>
        </div>

        <div className="mt-3 flex items-center justify-between gap-2 border-t border-border pt-3 text-xs">
          <span className="num text-muted-foreground">
            {!done && inv.days_remaining !== null
              ? `${inv.days_remaining} of ${inv.window_days || '—'} days left`
              : ''}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-primary">
            {open ? 'Hide details' : 'View details'}
            <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
          </span>
        </div>
      </button>

      {/* ── Expanded detail ── */}
      {open && (
        <div id={panelId} className="space-y-5 border-t border-border px-4 pt-4 pb-4 sm:px-5 sm:pb-5">
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Daily payout" value={money(inv.daily_roi)} tone="text-info" sub={`${dailyRate}% of this top-up`} />
            <Stat label="Total payout" value={money(inv.max_3x_amount)} tone="text-primary" sub="3X, capital included" />
            <Stat label="Released" value={money(inv.roi_received)} tone="text-success" sub={`${inv.roi_days_paid || 0} days paid`} />
            <Stat label="Still to come" value={money(inv.remaining_amount)} tone={done ? 'text-muted-foreground' : 'text-warning'} />
          </div>

          {/* Where the money actually goes. The stream returns the member's own
              capital first, so until break-even they are getting their own
              money back — saying so plainly is what makes the 3X readable. */}
          <div className="space-y-4 rounded-xl border border-border bg-inset p-3.5">
            <div>
              <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="text-xs font-medium text-muted-foreground">Your capital back</span>
                <span className="num text-xs font-semibold text-info">
                  {Rs}{money(inv.capital_recovered)}<span className="font-normal text-subtle-foreground"> / {Rs}{money(inv.capital_part)}</span>
                </span>
              </div>
              <Meter value={pctOf(inv.capital_recovered, inv.capital_part)} tone="info" label="Capital returned" />
            </div>
            <div>
              <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="text-xs font-medium text-muted-foreground">Profit</span>
                <span className="num text-xs font-semibold text-success">
                  {Rs}{money(inv.profit_earned)}<span className="font-normal text-subtle-foreground"> / {Rs}{money(inv.profit_part)}</span>
                </span>
              </div>
              <Meter value={pctOf(inv.profit_earned, inv.profit_part)} tone="success" label="Profit earned" />
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {inv.is_in_profit
                ? 'Your capital is fully back — everything from here is profit.'
                : `Your own money comes back first — from day ${inv.breakeven_day || '—'} onward it is all profit.`}
            </p>
          </div>

          {/* The two dates a member actually asks about */}
          <div className="divide-y divide-border rounded-xl border border-border">
            <DetailRow icon={PlayCircle} label="Started">
              {started ? `${started.date}${started.time ? ` · ${started.time}` : ''}` : '—'}
            </DetailRow>
            <DetailRow
              icon={done ? CheckCircle2 : CalendarClock}
              label={done ? 'Completed' : 'Finishes'}
              valueClassName={done ? 'text-warning' : 'text-info'}
            >
              {done
                ? (splitIst(inv.capped_at_ist)?.date || '—')
                : (ends ? ends.date : '—')}
            </DetailRow>
            {!done && inv.days_remaining !== null && (
              <DetailRow icon={Hourglass} label="Days left">
                {inv.days_remaining} of {inv.window_days || '—'}
              </DetailRow>
            )}
            {inv.breakeven_at_ist && (
              <DetailRow
                icon={inv.is_in_profit ? CircleCheckBig : Flag}
                label={inv.is_in_profit ? 'Broke even' : 'Breaks even'}
                valueClassName={inv.is_in_profit ? 'text-success' : undefined}
              >
                {splitIst(inv.breakeven_at_ist)?.date || '—'}
                <span className="text-subtle-foreground"> · day {inv.breakeven_day}</span>
              </DetailRow>
            )}
            <DetailRow icon={PiggyBank} label="Total payout" valueClassName="font-semibold">
              {Rs}{money(inv.lifetime_payout)}
            </DetailRow>
          </div>
          <p className="text-xs leading-relaxed text-subtle-foreground">
            Your <span className="num">{Rs}{money(inv.max_3x_amount)}</span> total is your <span className="num">{Rs}{money(inv.capital_part)}</span> capital
            coming back plus <span className="num">{Rs}{money(inv.profit_part)}</span> profit, released at {dailyRate}% a day.
            There is no separate principal payout. Dates assume today&apos;s daily rate continues.
          </p>

          {inv.needs_renewal && (
            <Button
              type="button"
              variant="destructive"
              onClick={onRenew}
              className="h-auto min-h-11 w-full py-2.5 whitespace-normal"
            >
              <RefreshCw aria-hidden="true" />
              <span>Top up <span className="num">{Rs}{money(inv.renewal_required ?? inv.invested)}</span> to reactivate withdrawals</span>
            </Button>
          )}
        </div>
      )}
    </article>
  );
}

export default function RoiCycles() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await api.get('/investments/cap-status');
        if (alive) setData(res.data);
      } catch (_err) {
        if (alive) toast.error('Could not load your ROI cycles');
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, []);

  const goTopUp = () => navigate('/investments');

  // Newest first: the top-up a member just made is the one they want to see.
  const cycles = useMemo(() => {
    const list = data?.investments || [];
    return list.map((inv, i) => ({ inv, index: i + 1 })).reverse();
  }, [data]);

  if (loading) {
    return <PageLoader />;
  }

  // Legacy members are not part of the 3X system at all. Say so plainly rather
  // than rendering an empty panel that looks broken.
  if (!data?.enabled) {
    return (
      <Page>
        <PageHeader eyebrow="Portfolio" title="ROI Cycles" />
        <Section className="max-w-2xl">
          <EmptyState
            icon={InfinityIcon}
            title="Your ROI has no cycle limit"
            description={
              <>
                The 3X cycle applies to members who join from {data?.cutoff_ist?.slice(0, 10) || '1 Sep 2026'}.
                Your account earns daily ROI on the original terms, with no cap and no renewal requirement.
              </>
            }
            action={
              <Button type="button" variant="outline" className="mt-1" onClick={() => navigate('/investments')}>
                Go to Investments
                <ArrowRight aria-hidden="true" />
              </Button>
            }
          />
        </Section>
      </Page>
    );
  }

  const frozen = data.renewal?.frozen;
  const pctUnlocked = parseFloat(data.max_3x_amount) > 0
    ? (parseFloat(data.amount_unlocked) / parseFloat(data.max_3x_amount)) * 100
    : 0;
  const finish = splitIst(data.completion_at_ist);

  const rules = [
    [TrendingUp, `Every top-up earns ${data.daily_roi_percent}% of its own amount daily — adding a new one never slows down an older one.`],
    [Target, `Each top-up pays out 3X itself in total — your capital coming back plus twice as much profit — then that cycle closes.`],
    [PiggyBank, `Your capital is returned inside that daily payout, not separately, so there is no principal withdrawal to wait for.`],
    [RefreshCw, `When a cycle finishes, top up at least the same amount to start a fresh cycle and keep withdrawals open.`],
  ];

  return (
    <Page>
      <BlurFade>
        <PageHeader
          eyebrow="Portfolio"
          title="ROI Cycles"
          description="Each top-up runs its own cycle. Track what every one has paid and when it finishes."
          actions={
            <Badge variant="neutral" className="num h-7 px-3 text-xs">
              {data.multiplier}X · {data.daily_roi_percent}%/day
            </Badge>
          }
        />

        {/* ── Freeze banner. Deliberately the first thing on the page: while this
               is up, nothing else the member does will result in a payout. ── */}
        {frozen && (
          <section className="mb-4 rounded-2xl border border-danger/30 bg-danger-soft p-5 sm:p-6">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-6">
              <div className="flex min-w-0 flex-1 items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-danger/15 text-danger">
                  <Lock className="size-[1.125rem]" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">Withdrawals are paused</p>
                  <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                    {data.renewal.slots.length === 1
                      ? 'One investment has finished its 3X cycle.'
                      : `${data.renewal.slots.length} investments have finished their 3X cycles.`}
                    {' '}Top up at least <span className="num font-semibold text-foreground">{Rs}{money(data.renewal.next_required)}</span> to reactivate them.
                    Your ROI keeps accruing in the meantime.
                  </p>
                </div>
              </div>
              <div className="flex min-w-0 flex-col gap-2 lg:w-[22rem] lg:shrink-0">
                <ul className="space-y-1.5">
                  {data.renewal.slots.map((s, i) => (
                    <li key={s.deposit_id} className="flex items-center justify-between gap-2 rounded-lg bg-background/50 px-3 py-2 text-xs">
                      <span className="num min-w-0 truncate text-muted-foreground">
                        Cycle {i + 1} · finished {splitIst(s.capped_at_ist)?.date || '—'}
                      </span>
                      <span className="num shrink-0 font-semibold text-danger">
                        needs {Rs}{money(s.renewal_required)}
                      </span>
                    </li>
                  ))}
                </ul>
                <Button type="button" variant="destructive-solid" className="h-11 w-full" onClick={goTopUp}>
                  Top up now
                  <ArrowRight aria-hidden="true" />
                </Button>
              </div>
            </div>
          </section>
        )}

        {/* ── Hero + portfolio column ── */}
        <div className="grid gap-5 lg:grid-cols-3">
          <section className="surface-hero min-w-0 p-4 sm:p-6 lg:col-span-2">
            <div className="flex items-center gap-4 sm:gap-6">
              <Ring pct={pctUnlocked} capped={data.is_fully_capped} />
              <div className="min-w-0 flex-1">
                <p className="eyebrow">Remaining ROI</p>
                <p className="num mt-1.5 font-display text-[1.5rem] leading-none font-medium tracking-[-0.02em] break-words text-warning sm:text-[2rem]">
                  {Rs}{compact(data.remaining_amount)}
                </p>
                <p className="num mt-1.5 text-xs text-muted-foreground">
                  of {Rs}{compact(data.max_3x_amount)} total
                </p>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-2.5 sm:gap-4">
              <div className="min-w-0 rounded-xl border border-border bg-inset px-3 py-2.5 sm:px-4 sm:py-3">
                <p className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Today</p>
                <p className="num mt-1 truncate text-sm font-semibold text-success sm:text-base">
                  {Rs}{money(data.todays_roi_unlocked)}
                </p>
              </div>
              <div className="min-w-0 rounded-xl border border-border bg-inset px-3 py-2.5 sm:px-4 sm:py-3">
                <p className="text-2xs font-semibold tracking-wide text-muted-foreground uppercase">Per day</p>
                <p className="num mt-1 truncate text-sm font-semibold text-info sm:text-base">
                  {Rs}{money(data.daily_roi_total)}
                </p>
              </div>
            </div>

            {finish && !data.is_fully_capped && (
              <div className="mt-4 flex items-start gap-2 border-t border-border pt-4">
                <Flag className="mt-0.5 size-4 shrink-0 text-info" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">
                  All cycles complete around <span className="num font-semibold text-foreground">{finish.date}</span>
                  {' '}(<span className="num">{data.days_remaining}</span> days)
                </p>
              </div>
            )}
          </section>

          <section className="surface flex min-w-0 flex-col p-5 sm:p-6">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Portfolio</h2>
            <dl className="mt-2 flex-1">
              {[
                { label: 'Invested', value: money(data.total_invested), tone: 'text-foreground' },
                { label: 'ROI Paid', value: money(data.total_roi_received), tone: 'text-success' },
                { label: 'Total payout', value: compact(data.lifetime_payout), tone: 'text-primary' },
              ].map((row) => (
                <div key={row.label} className="flex min-w-0 items-baseline justify-between gap-4 border-b border-border py-3 last:border-b-0">
                  <dt className="shrink-0 text-sm text-muted-foreground">{row.label}</dt>
                  <dd className={cn('num min-w-0 text-right text-base font-semibold break-words', row.tone)}>{Rs}{row.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      </BlurFade>

      <div className="mt-6 grid gap-6 sm:mt-8 lg:grid-cols-3 lg:items-start">
        {/* ── How it works: the rule members most often get wrong. ── */}
        <Section title="How your cycles work" className="lg:sticky lg:top-6 lg:order-2">
          <ul className="space-y-4">
            {rules.map(([Icon, text]) => (
              <li key={text} className="flex items-start gap-3">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
                  <Icon className="size-3.5" aria-hidden="true" />
                </span>
                <p className="text-sm leading-relaxed text-muted-foreground">{text}</p>
              </li>
            ))}
          </ul>
        </Section>

        {/* ── The timeline ── */}
        <section className="min-w-0 lg:order-1 lg:col-span-2">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Top-up history</h2>
            <span className="num text-xs text-muted-foreground">{cycles.length} total</span>
          </div>

          {cycles.length === 0 ? (
            <div className="surface">
              <EmptyState
                icon={PiggyBank}
                title="No investments yet."
                action={
                  <Button type="button" onClick={goTopUp}>
                    Make your first investment
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="grid gap-4 xl:grid-cols-2 xl:items-start">
              {cycles.map(({ inv, index }) => (
                <CycleCard key={inv.deposit_id} inv={inv} index={index} onRenew={goTopUp} dailyRate={data.daily_roi_percent} />
              ))}
            </div>
          )}
        </section>
      </div>
    </Page>
  );
}
