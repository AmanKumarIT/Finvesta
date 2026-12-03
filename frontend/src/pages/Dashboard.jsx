import Rs, { BV } from '../lib/rupee';
import { useState, useEffect, useCallback, memo } from 'react';
import api from '../lib/api';
import toast from 'react-hot-toast';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowDownLeft, ArrowUpRight, BarChart3, CheckCircle2, ChevronRight, Copy, Crown, Gauge,
  Headset, Link2, Lock, PieChart, PiggyBank, ReceiptText, TrendingUp, Users, Wallet, Zap,
} from 'lucide-react';
import { EarningsLineChart, EarningsBreakdownChart, WalletPieChart, InvestmentVsReturnChart, ReferralIncomeChart } from '../components/charts';
import useActivationStatus from '../features/activation/useActivationStatus';
import ActivationCard from '../features/activation/components/ActivationCard';
import IdStatusBadge from '../features/activation/components/IdStatusBadge';
import {
  Page, PageHeader, Section, StatCard, Amount, StatusBadge, EmptyState, PageLoader, Meter, RecordRow, IconTile,
} from '@/components/system';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { BlurFade } from '@/components/ui/blur-fade';
import { PvCoin } from '@/components/system/pv-coin';
import { cn } from '@/lib/utils';
import { copyText, COPY_FAILED } from '@/lib/clipboard';
import { formatDate } from '@/lib/dates';
import { txTypeLabel } from '@/lib/transactionLabels';

const CORE_PRIVILEGES = [
  { key: 'speed', icon: Gauge, title: 'Priority Withdrawals', desc: 'Faster processing for all withdrawals' },
  { key: 'trending_up', icon: TrendingUp, title: 'Enhanced ROI', desc: 'Boosted daily returns on investment' },
  { key: 'support_agent', icon: Headset, title: 'VIP Support', desc: 'Direct priority support access' },
];

/** Leading icon + tone for a recent-activity row (same branches as before). */
function txVisual(type) {
  if (type.includes('WITHDRAWAL')) return { icon: ArrowUpRight, tone: 'danger' };
  if (type === 'ROI') return { icon: TrendingUp, tone: 'success' };
  if (type === 'DEPOSIT') return { icon: ArrowDownLeft, tone: 'primary' };
  return { icon: Users, tone: 'warning' };
}

function Dashboard() {
  const navigate = useNavigate();
  const [wallet, setWallet] = useState(null);
  const [profile, setProfile] = useState(null);
  const [recentTx, setRecentTx] = useState([]);
  const [special, setSpecial] = useState(null);
  // 3X cap summary. { enabled: false } for legacy members, null if the call
  // failed — either way the dashboard renders unchanged.
  const [capStatus, setCapStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  // Shopping-activation gate. null (call failed) and { gated: false } (exempt
  // pre-cutoff member) both render nothing — the dashboard is unchanged.
  const { status: activation } = useActivationStatus();

  const loadData = useCallback(async () => {
    try {
      const [walletRes, profileRes, txRes, specialRes, capRes] = await Promise.all([
        api.get('/wallet'),
        api.get('/auth/profile'),
        api.get('/wallet/transactions?limit=5'),
        // Non-fatal: dashboard still loads if this endpoint errors.
        // Router is mounted at the PLURAL '/investments' (see server.js).
        api.get('/investments/special-roi').catch(() => ({ data: null })),
        api.get('/investments/cap-status').catch(() => ({ data: null })),
      ]);
      setWallet(walletRes.data);
      setProfile(profileRes.data);
      setRecentTx(txRes.data.transactions || []);
      setSpecial(specialRes.data);
      setCapStatus(capRes.data);
    } catch (err) {
      toast.error('Failed to load dashboard');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const formatAmount = useCallback((val) => {
    return parseFloat(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }, []);

  // Bar width only — the API already did the money math in Decimal.
  const capPercent = useCallback((part, whole) => {
    const total = parseFloat(whole || 0);
    if (!(total > 0)) return 0;
    return Math.min(100, Math.max(0, (parseFloat(part || 0) / total) * 100));
  }, []);

  const totalBalance = wallet
    ? parseFloat(wallet.principal_balance || 0) + parseFloat(wallet.roi_balance || 0) + parseFloat(wallet.referral_balance || 0)
    : 0;

  const isCore = profile?.is_core_member;

  const handleCopyReferralCode = useCallback(async () => {
    if (await copyText(profile?.referral_code)) toast.success('Copied!');
    else toast.error(COPY_FAILED);
  }, [profile?.referral_code]);

  // Copied with https:// so chat apps turn it into a tappable link.
  const handleCopyReferralLink = useCallback(async () => {
    if (await copyText(`https://thefuturegrowth.in/register?ref=${profile?.referral_code}`)) toast.success('Link copied!');
    else toast.error(COPY_FAILED);
  }, [profile?.referral_code]);

  if (loading) {
    return <PageLoader />;
  }

  const capFrozen = capStatus?.renewal?.frozen;
  const capCount = capStatus?.investments?.length || 0;
  const specialCyclePct = special?.active_cycle
    ? (special.active_cycle.duration_days > 0
      ? Math.min(100, Math.round((special.active_cycle.days_paid / special.active_cycle.duration_days) * 100))
      : 0)
    : 0;
  const hasProgrammes = special?.is_special_roi || capStatus?.enabled || isCore;
  // Layout only: a lone card spans the full row instead of leaving half empty.
  const programmeCount = [special?.is_special_roi, capStatus?.enabled, isCore].filter(Boolean).length;
  // Layout only: below sm the ROI/Referral cards sit two-up (~125px of text
  // each). Past 8 characters (e.g. "14,000.00") the figure would break
  // mid-number, so those two cards take a full row each instead.
  const wideBalances = Math.max(
    formatAmount(wallet?.roi_balance).length,
    formatAmount(wallet?.referral_balance).length,
  ) > 8;

  return (
    <Page>
      {/* ── Overview ── */}
      <BlurFade>
        <PageHeader eyebrow="Overview" title="Dashboard" />

        <div className={cn('grid gap-5', profile && 'lg:grid-cols-3')}>
          {/* Total portfolio — the hero */}
          <section className={cn('surface-hero relative flex min-w-0 flex-col overflow-hidden p-6 sm:p-8', profile && 'lg:col-span-2')} aria-labelledby="portfolio-heading">
            {/* The unit itself, turning in the corner of the card (decorative). */}
            <PvCoin size={112} speed={14} glow className="pointer-events-none !absolute right-9 bottom-8 hidden sm:block" />
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <PvCoin size={40} speed={10} className="sm:hidden" />
                <IconTile icon={Wallet} tone="primary" className="hidden size-10 rounded-xl border border-border-gold sm:flex" />
                <p id="portfolio-heading" className="eyebrow">Total Portfolio Value</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isCore && (
                  <Badge variant="core" className="uppercase">
                    <Crown aria-hidden="true" />
                    Core
                  </Badge>
                )}
                {/* The ID's own state, said plainly. "Live" below is about the
                    platform; this is about THIS member's account, and while it
                    is inactive they cannot withdraw and their sponsor earns
                    nothing. Renders nothing for members the gate exempts. */}
                <IdStatusBadge status={activation} />
                <Badge variant="success" className="uppercase">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                  Live
                </Badge>
              </div>
            </div>

            <p className="num mt-6 min-w-0 font-display text-[1.875rem] leading-[1.05] font-medium tracking-[-0.025em] break-words text-foreground sm:text-[2.625rem]">
              {BV}{formatAmount(totalBalance)}
            </p>

            {isCore && (
              <p className="mt-3 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />
                Core benefits active
              </p>
            )}

            {/* Below sm the three actions stack icon-over-label so they fit a
                360px screen without clipping; from sm they sit in one row.
                mt-auto pins them to the card's foot when the hero is stretched
                to the referral card's height on desktop. */}
            <div className="relative mt-auto grid grid-cols-3 gap-2 pt-7 sm:flex sm:flex-wrap sm:pt-9">
              <Button asChild className="h-auto min-h-11 min-w-0 flex-col gap-1 py-2 text-xs has-[>svg]:px-1 sm:h-10 sm:min-h-0 sm:flex-row sm:gap-2 sm:py-2 sm:text-sm sm:has-[>svg]:px-3.5">
                <Link to="/investments"><TrendingUp aria-hidden="true" />Invest</Link>
              </Button>
              <Button asChild variant="secondary" className="h-auto min-h-11 min-w-0 flex-col gap-1 py-2 text-xs has-[>svg]:px-1 sm:h-10 sm:min-h-0 sm:flex-row sm:gap-2 sm:py-2 sm:text-sm sm:has-[>svg]:px-3.5">
                <Link to="/wallet"><Wallet aria-hidden="true" />Wallet</Link>
              </Button>
              <Button asChild variant="secondary" className="h-auto min-h-11 min-w-0 flex-col gap-1 py-2 text-xs has-[>svg]:px-1 sm:h-10 sm:min-h-0 sm:flex-row sm:gap-2 sm:py-2 sm:text-sm sm:has-[>svg]:px-3.5">
                <Link to="/transactions"><ReceiptText aria-hidden="true" />History</Link>
              </Button>
            </div>
          </section>

          {/* Referral code — side column on desktop */}
          {profile && (
            <Section title="Your Referral Code" description="Share it to grow your network." className="flex flex-col">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-inset px-3.5 py-3">
                <span className="min-w-0 truncate font-mono text-lg font-semibold tracking-tight text-foreground">{profile.referral_code}</span>
                <Button size="sm" variant="soft" onClick={handleCopyReferralCode} className="h-11 sm:h-9">
                  <Copy aria-hidden="true" />
                  Copy
                </Button>
              </div>

              <div className="mt-4 border-t border-border pt-4">
                <p className="eyebrow mb-2 flex items-center gap-1.5">
                  <Link2 className="size-3.5" aria-hidden="true" />
                  Your Referral Link
                </p>
                <p className="font-mono text-xs break-all text-primary">{`thefuturegrowth.in/register?ref=${profile.referral_code}`}</p>
                <Button
                  size="sm"
                  variant="outline"
                  className="mt-3 h-11 w-full sm:h-9 sm:w-auto lg:w-full"
                  onClick={handleCopyReferralLink}
                >
                  <Copy aria-hidden="true" />
                  Copy Link
                </Button>
              </div>
            </Section>
          )}
        </div>
      </BlurFade>

      <div className="mt-5 space-y-5 sm:mt-6 sm:space-y-6">
        {/* ── Account Activation (shopping gate) ──
            Only for members registered on/after 1 Sept 2026 IST; ActivationCard
            itself renders null when status.gated is false. */}
        <ActivationCard status={activation} />

        {/* ── Balances ── */}
        <div className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-3">
          <StatCard
            className="col-span-2 lg:col-span-1"
            label="Principal Balance"
            icon={PiggyBank}
            tone="primary"
            value={<span className="text-foreground">{BV}{formatAmount(wallet?.principal_balance)}</span>}
          />
          <StatCard
            className={cn(wideBalances && 'col-span-2 sm:col-span-1')}
            label="ROI Earned"
            icon={TrendingUp}
            tone="positive"
            value={<>{BV}{formatAmount(wallet?.roi_balance)}</>}
          />
          <StatCard
            className={cn(wideBalances && 'col-span-2 sm:col-span-1')}
            label="Referrals"
            icon={Users}
            tone="info"
            value={<>{BV}{formatAmount(wallet?.referral_balance)}</>}
          />
        </div>

        {/* ── Plans: Special ROI · 3X cycle · Core privileges ── */}
        {hasProgrammes && (
          <div className={cn('grid gap-5', programmeCount > 1 && 'lg:grid-cols-2')}>
            {special?.is_special_roi && (
              <section className="surface min-w-0 p-5 sm:p-6" aria-label="Special ROI Plan">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <IconTile icon={Zap} tone="info" />
                    <div className="min-w-0">
                      <p className="eyebrow">Special ROI Plan</p>
                      <p className="mt-0.5 text-sm font-semibold text-foreground">
                        <span className="num">{parseFloat(special.rate_percent || 10)}%</span> over <span className="num">{special.duration_days || 30}</span> days
                      </p>
                    </div>
                  </div>
                  <Badge variant="info" className="num shrink-0">
                    {(parseFloat(special.rate_percent || 10) / (special.duration_days || 30)).toFixed(4)}% daily
                  </Badge>
                </div>

                {special.active_cycle ? (
                  <div className="mt-4 space-y-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
                      <span className="font-medium text-muted-foreground">
                        Cycle #<span className="num">{special.active_cycle.cycle_number}</span> · Day <span className="num">{special.active_cycle.days_paid}/{special.active_cycle.duration_days}</span>
                      </span>
                      <span className="num font-semibold text-foreground">
                        {Rs}{formatAmount(special.active_cycle.total_paid)} / {Rs}{formatAmount(special.active_cycle.total_target)}
                      </span>
                    </div>
                    <Meter value={specialCyclePct} max={100} tone="info" label="Special ROI cycle progress" />
                    <p className="text-xs text-muted-foreground">
                      <span className="num">{special.active_cycle.days_remaining}</span> days remaining in this cycle · a new cycle starts automatically when this one ends
                    </p>
                  </div>
                ) : (
                  <p className="mt-4 text-xs text-muted-foreground">Your daily plan starts as soon as your principal is active. Earnings are credited to your ROI balance every day.</p>
                )}
              </section>
            )}

            {/* ── 3X ROI cycle — compact summary ──
                Taps through to /roi-cycles for the per-top-up dates. Hidden entirely
                for legacy (pre-cutoff) members. */}
            {capStatus?.enabled && (
              <button
                type="button"
                onClick={() => navigate('/roi-cycles')}
                className={cn(
                  'surface group flex min-w-0 flex-col p-4 text-left transition-colors hover:border-border-strong hover:bg-elevated focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none sm:p-5',
                  capFrozen && 'border-danger/30',
                )}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <IconTile icon={capFrozen ? Lock : PieChart} tone={capFrozen ? 'danger' : 'primary'} />
                    <div className="min-w-0">
                      <p className="eyebrow">{capStatus.multiplier}X ROI Cycle</p>
                      <p className="num mt-0.5 text-sm font-semibold break-words text-foreground">
                        {Rs}{formatAmount(capStatus.total_roi_received)} <span className="font-normal text-muted-foreground">of</span> {Rs}{formatAmount(capStatus.max_3x_amount)}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {capFrozen ? (
                      <StatusBadge status="hold" variant="danger" icon={Lock} label="Renew" />
                    ) : capStatus.is_fully_capped ? (
                      <StatusBadge status="completed" variant="warning" label="Complete" />
                    ) : (
                      <Badge variant="neutral" className="num">
                        {`${capPercent(capStatus.total_roi_received, capStatus.max_3x_amount).toFixed(1)}%`}
                      </Badge>
                    )}
                    <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                  </div>
                </div>

                <Meter
                  className="mt-4"
                  value={capPercent(capStatus.total_roi_received, capStatus.max_3x_amount)}
                  max={100}
                  tone={capStatus.is_fully_capped ? 'warning' : 'primary'}
                  label={`${capStatus.multiplier}X ROI cycle progress`}
                />

                <dl className="mt-4 grid grid-cols-2 gap-4">
                  <div className="min-w-0">
                    <dt className="eyebrow">Per day</dt>
                    <dd className="num mt-0.5 text-sm font-semibold break-words text-success">{Rs}{formatAmount(capStatus.daily_roi_total)}</dd>
                  </div>
                  <div className="min-w-0 text-right">
                    <dt className="eyebrow">Remaining ROI</dt>
                    <dd className="num mt-0.5 text-sm font-semibold break-words text-brand-sun">{Rs}{formatAmount(capStatus.remaining_amount)}</dd>
                  </div>
                </dl>

                {capFrozen ? (
                  <p className="mt-4 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-xs text-danger">
                    Withdrawals paused — top up at least <span className="num font-semibold">{Rs}{formatAmount(capStatus.renewal.next_required)}</span> to reactivate. Tap for details.
                  </p>
                ) : (
                  <p className="mt-4 text-xs text-muted-foreground">
                    <span className="num">{capCount}</span> top-up cycle{capCount === 1 ? '' : 's'} · tap to see each one’s dates
                  </p>
                )}
              </button>
            )}

            {isCore && (
              <Section
                className={cn(programmeCount === 3 && 'lg:col-span-2')}
                title={(
                  <span className="flex items-center gap-2">
                    <Crown className="size-4 text-primary" aria-hidden="true" />
                    Core Privileges
                  </span>
                )}
              >
                <ul className="space-y-2">
                  {CORE_PRIVILEGES.map((b) => (
                    <li key={b.key} className="flex items-center gap-3 rounded-lg border border-border bg-elevated p-3">
                      <IconTile icon={b.icon} tone="primary" className="size-9 rounded-lg" />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-foreground">{b.title}</p>
                        <p className="text-xs text-muted-foreground">{b.desc}</p>
                      </div>
                      <CheckCircle2 className="size-4 shrink-0 text-success" role="img" aria-label="Included" />
                    </li>
                  ))}
                </ul>
              </Section>
            )}
          </div>
        )}

        {/* ── Recent Transactions ── */}
        <Section
          title="Recent Activity"
          actions={(
            <Button asChild variant="ghost" size="sm" className="-my-1">
              <Link to="/transactions">View all <ChevronRight aria-hidden="true" /></Link>
            </Button>
          )}
          contentClassName="p-0 sm:p-0 pt-2 sm:pt-2"
        >
          {recentTx.length === 0 ? (
            <EmptyState compact icon={ReceiptText} title="No transactions yet" />
          ) : (
            <ul className="divide-y divide-border">
              {recentTx.map((tx) => {
                const v = txVisual(tx.type);
                const negative = tx.type.includes('WITHDRAWAL') || tx.type === 'ADMIN_CHARGE' || tx.type === 'ROI_RESET';
                return (
                  <li key={tx.id}>
                    <RecordRow
                      leading={<IconTile icon={v.icon} tone={v.tone} />}
                      title={txTypeLabel(tx.type)}
                      subtitle={formatDate(tx.created_at)}
                      trailing={(
                        <Amount tone={negative ? 'negative' : 'positive'} className="text-sm">
                          {negative ? '-' : '+'}{Rs}{formatAmount(tx.corrected_amount ?? tx.amount)}
                        </Amount>
                      )}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        {/* ── Charts Section ── */}
        <section aria-labelledby="analytics-heading">
          <div className="mb-3 flex items-center gap-2">
            <BarChart3 className="size-4 text-muted-foreground" aria-hidden="true" />
            <h2 id="analytics-heading" className="eyebrow">Analytics</h2>
          </div>
          <div className="grid gap-5 lg:grid-cols-2">
            {/* [&>section]:h-full — side-by-side chart cards share one bottom edge. */}
            <div className="min-w-0 [&>section]:h-full"><EarningsLineChart /></div>
            <div className="min-w-0 [&>section]:h-full"><EarningsBreakdownChart /></div>
            <div className="min-w-0 lg:col-span-2"><ReferralIncomeChart /></div>
            <div className="min-w-0 [&>section]:h-full"><WalletPieChart /></div>
            <div className="min-w-0 [&>section]:h-full"><InvestmentVsReturnChart /></div>
          </div>
        </section>
      </div>
    </Page>
  );
}

export default memo(Dashboard);
