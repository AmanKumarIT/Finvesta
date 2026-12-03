import { useState, useEffect, Fragment } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  ArrowDownRight, ArrowLeft, ArrowUpRight, CheckCircle2, CircleAlert, Coins, Landmark,
  Clock3, Lock, PiggyBank, Target, TrendingUp, Users, UsersRound, Wallet, XCircle,
} from 'lucide-react';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import Rs from '../../lib/rupee';
// Was a local 11-colour rainbow that drifted from the user-facing palette and
// had no styling past L11. Now that turnover runs to full depth, the shared
// helper is the only thing that knows how to style a level beyond the ladder.
import { levelStyle, COMMISSION_MAX_LEVEL } from '../../features/referrals/model/levelStyles';
import AdminActivationSection from '../../features/activation/components/AdminActivationSection';
import AdminLegacyRoiSection from './AdminLegacyRoiSection';
import { cn } from '@/lib/utils';
import {
  Page, PageHeader, Section, StatCard, Amount, StatusBadge, Notice, EmptyState,
  PageLoader, Spinner, Meter, RecordRow, IconTile,
} from '@/components/system';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import ConfirmDialog from '@/components/system/confirm-dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import {
  Table, TableHeader, TableBody, TableHead, TableRow, TableCell,
} from '@/components/ui/table';
import { BlurFade } from '@/components/ui/blur-fade';
import { formatDate } from '@/lib/dates';
import { isAdminDeduction } from '@/lib/adminPrincipal';

/** Withdrawal status tone: approved → success, rejected → danger, anything else → warning (as before). */
const withdrawalVariant = (status) => (
  status === 'APPROVED' ? 'success' : status === 'REJECTED' ? 'danger' : 'warning'
);

/** Static icon per tone so no withdrawal status (e.g. "processing") ever animates in a list. */
const withdrawalIcon = (status) => (
  status === 'APPROVED' ? CheckCircle2 : status === 'REJECTED' ? XCircle : Clock3
);

/** Marks a principal withdrawal booked by an admin principal cut (no payout). */
function AdminDeductionBadge({ className }) {
  return <Badge variant="neutral" className={className}>Admin deduction</Badge>;
}

/** Small label/value tile used inside the 3X cycle summary. */
function MiniStat({ label, children, tone = 'text-foreground' }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-inset p-3">
      <p className="eyebrow mb-1.5 leading-snug break-words">{label}</p>
      <p className={cn('num text-sm font-semibold break-words sm:text-base', tone)}>{children}</p>
    </div>
  );
}

/** Running total shown above each history list. */
function TotalLine({ label, children }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-border px-5 py-3.5 sm:px-6">
      <span className="eyebrow">{label}</span>
      <Amount className="text-base">{children}</Amount>
    </div>
  );
}

export default function AdminUserFinancials() {
  const { userId } = useParams();
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState('investments');
  const [teamTurnover, setTeamTurnover] = useState(null);
  const [teamTurnoverLoading, setTeamTurnoverLoading] = useState(false);
  const [teamTurnoverLoaded, setTeamTurnoverLoaded] = useState(false);
  // Reversal of an admin top-up entered in error (source ADMIN deposits only).
  const [reverseTarget, setReverseTarget] = useState(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseBusy, setReverseBusy] = useState(false);

  useEffect(() => {
    if (userId) {
      setTeamTurnover(null);
      setTeamTurnoverLoaded(false);
      loadData();
    }
  }, [userId]);

  useEffect(() => {
    if (activeTab === 'team_turnover' && userId && !teamTurnoverLoaded && !teamTurnoverLoading) {
      loadTeamTurnover();
    }
  }, [activeTab, userId, teamTurnoverLoaded, teamTurnoverLoading]);

  const loadData = async () => {
    try {
      setLoading(true);
      const res = await api.get(`/admin/users/${userId}/financials`);
      setData(res.data);
    } catch (err) {
      toast.error('Failed to load user financials');
    } finally {
      setLoading(false);
    }
  };

  const loadTeamTurnover = async () => {
    try {
      setTeamTurnoverLoading(true);
      const res = await api.get(`/admin/users/${userId}/team-turnover`);
      setTeamTurnover(res.data.data);
    } catch (err) {
      toast.error('Failed to load team turnover');
    } finally {
      setTeamTurnoverLoading(false);
      setTeamTurnoverLoaded(true);
    }
  };

  const openReverse = (deposit) => {
    setReverseReason('');
    setReverseTarget(deposit);
  };

  const reverseTopup = async () => {
    if (!reverseTarget || !reverseReason.trim()) return;
    setReverseBusy(true);
    try {
      const { data: out } = await api.post(`/admin/deposits/${reverseTarget.id}/reverse`, { reason: reverseReason.trim() });
      const bonus = Number(out.bonus_reversed_total) > 0
        ? ` and ${Rs}${out.bonus_reversed_total} referral bonus taken back`
        : Number(out.bonus_kept_total) > 0 ? ` (uplines keep the ${Rs}${out.bonus_kept_total} referral bonus)` : '';
      const roi = out.roi_already_paid ? ' ROI already paid on it was NOT taken back — adjust the ROI wallet if needed.' : '';
      const entered = out.deposit_amount ?? out.amount;
      const takenOut = Number(entered) !== Number(out.amount) ? ` (${Rs}${out.amount} taken out of principal — its 3X cycle had been recalculated)` : '';
      toast.success(`Top-up of ${Rs}${entered} reversed${takenOut}${bonus}.${roi}`, { duration: 8000 });
      setReverseTarget(null);
      loadData();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Reversal failed', { duration: 8000 });
    } finally {
      setReverseBusy(false);
    }
  };

  const reverseButton = (deposit) => (deposit.source === 'ADMIN' ? (
    <Button
      variant="ghost"
      size="sm"
      className="h-7 px-2 text-xs text-danger hover:bg-danger-soft hover:text-danger"
      onClick={() => openReverse(deposit)}
    >
      Reverse
    </Button>
  ) : null);

  const fmt = (v) => parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtInr = (v) => Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });

  if (loading) {
    return <PageLoader className="max-w-[90rem]" />;
  }

  if (!data) {
    return (
      <Page width="wide">
        <EmptyState title="No data available" />
      </Page>
    );
  }

  const tabs = [
    { key: 'investments', label: 'Investments', icon: PiggyBank },
    { key: 'withdrawals', label: 'Withdrawals', icon: ArrowUpRight },
    { key: 'roi', label: 'ROI History', icon: TrendingUp },
    { key: 'referral', label: 'Referral Income', icon: Users },
    { key: 'team_turnover', label: 'Team Turnover', icon: UsersRound },
  ];

  const lockInfo = data.investment.lock_info;
  const showLock = !!lockInfo?.is_locked;
  const showCap = !!data.cap?.enabled;
  const hasTopBlock = showLock || showCap;

  return (
    <Page width="wide">
      <BlurFade>
        <Button variant="ghost" size="sm" onClick={() => navigate(-1)} className="-ml-2 mb-3 text-muted-foreground">
          <ArrowLeft aria-hidden="true" /> Back
        </Button>
        <PageHeader
          eyebrow="Member financials"
          title={<span className="break-words">{data.user.full_name}</span>}
          description="Financial Details"
          className="sm:mb-6"
        />

        {/* Wallet summary */}
        <div className="grid grid-cols-1 gap-4 min-[480px]:grid-cols-2 min-[87.5rem]:grid-cols-4">
          <StatCard
            label="Principal"
            icon={Landmark}
            value={<>{Rs}{fmt(data.wallet?.principal_balance)}</>}
            emphasis
          />
          <StatCard
            label="ROI"
            icon={TrendingUp}
            tone="positive"
            value={<>{Rs}{fmt(data.wallet?.roi_balance)}</>}
          />
          <StatCard
            label="Referral"
            icon={Users}
            tone="warning"
            value={<>{Rs}{fmt(data.wallet?.referral_balance)}</>}
          />
          <StatCard
            label="Total invested"
            icon={PiggyBank}
            tone="primary"
            value={<>{Rs}{fmt(data.investment.total_invested)}</>}
          />
        </div>
      </BlurFade>

      {/* Main column (lock, cycles, history) + side column (activation, legacy ROI). */}
      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1fr)_22rem] xl:grid-rows-[auto_1fr] xl:items-start min-[87.5rem]:grid-cols-[minmax(0,1fr)_24rem] min-[87.5rem]:gap-6 2xl:grid-cols-[minmax(0,1fr)_27rem]">
        {hasTopBlock && (
          <div className="min-w-0 space-y-6 xl:col-start-1 xl:row-start-1">
            {/* Lock Info */}
            {showLock && (
              <div className="surface p-5 sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <IconTile icon={Lock} tone="warning" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">Principal Locked</p>
                    </div>
                  </div>
                  <span className="num text-sm font-semibold text-warning">{lockInfo.days_remaining} days left</span>
                </div>
                <Meter
                  className="mt-4"
                  tone="warning"
                  label="Principal lock progress"
                  value={Math.max(2, ((200 - lockInfo.days_remaining) / 200) * 100)}
                />
              </div>
            )}

            {/* ── 3X ROI cycles ──
                The first question support gets is "why did my ROI stop / why can't I
                withdraw". Both answers are here, from the SAME payload the member
                sees on their own panel, so admin and member never quote different
                numbers at each other. Absent entirely for legacy members. */}
            {showCap && (
              <div className="space-y-5">
                {data.cap.renewal?.frozen && (
                  <Notice tone="danger" icon={Lock} title="Withdrawals frozen">
                    <p className="leading-relaxed">
                      {data.cap.renewal.slots.length} completed cycle{data.cap.renewal.slots.length === 1 ? '' : 's'} awaiting renewal.
                      Tell the member: <span className="font-semibold text-foreground">top up at least <span className="num">{Rs}{fmt(data.cap.renewal.next_required)}</span></span> to reactivate withdrawals.
                      Renewals are matched one per cycle, so clearing all of them needs {data.cap.renewal.slots.length} separate top-up{data.cap.renewal.slots.length === 1 ? '' : 's'}.
                      Income withdrawals also need one approved ₹10,000 top-up submitted after the Future Nova merger cutover.
                    </p>
                    <ul className="mt-3 divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface">
                      {data.cap.renewal.slots.map((slot, i) => (
                        <li key={slot.deposit_id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-3 py-2 text-xs">
                          <span className="min-w-0 truncate text-muted-foreground">#{i + 1} finished {slot.capped_at_ist || '—'}</span>
                          <span className="num shrink-0 font-semibold text-danger">needs {Rs}{fmt(slot.renewal_required)}</span>
                        </li>
                      ))}
                    </ul>
                  </Notice>
                )}

                <Section
                  title={
                    <span className="inline-flex items-center gap-2">
                      <Target className="size-4 text-primary" aria-hidden="true" />
                      {data.cap.multiplier}X ROI Cycles
                    </span>
                  }
                  actions={
                    <span className="num rounded-full border border-border bg-inset px-2.5 py-1 text-xs text-muted-foreground">
                      {data.cap.daily_roi_percent}%/day · {data.cap.window_days}d window
                    </span>
                  }
                  contentClassName="space-y-5"
                >
                  <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4 xl:grid-cols-2 min-[87.5rem]:grid-cols-4">
                    <MiniStat label="Invested">{Rs}{fmt(data.cap.total_invested)}</MiniStat>
                    <MiniStat label="Total payout (3X)" tone="text-brand-blue">{Rs}{fmt(data.cap.max_3x_amount)}</MiniStat>
                    <MiniStat label="ROI Paid" tone="text-success">{Rs}{fmt(data.cap.total_roi_received)}</MiniStat>
                    <MiniStat label="Remaining" tone="text-warning">{Rs}{fmt(data.cap.remaining_amount)}</MiniStat>
                  </div>

                  {/* Per-cycle rows. Stacked rather than a wide table so this stays
                      readable on the phone an admin actually approves requests from. */}
                  {(data.cap.investments || []).length > 0 && (
                    <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                      {(data.cap.investments || []).map((inv, i) => (
                        <li key={inv.deposit_id} className="space-y-2.5 p-3 sm:p-4">
                          <div className="flex items-center justify-between gap-2">
                            <span className="num min-w-0 text-sm font-semibold break-words text-foreground">
                              <span className="text-muted-foreground">#{i + 1}</span> · {Rs}{fmt(inv.invested)}
                            </span>
                            {inv.needs_renewal ? (
                              <StatusBadge status="blocked" variant="danger" icon={CircleAlert} label="Needs renewal" />
                            ) : inv.is_capped ? (
                              <StatusBadge status="completed" variant="neutral" icon={CheckCircle2} label="Completed" />
                            ) : (
                              <StatusBadge status="active" variant="success" icon={TrendingUp} label="Earning" />
                            )}
                          </div>
                          <Meter
                            value={Math.max(0, Math.min(100, inv.progress_pct || 0))}
                            tone={inv.is_capped ? 'warning' : 'primary'}
                            label={`Cycle ${i + 1} progress`}
                          />
                          <div className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs min-[420px]:grid-cols-2">
                            <div className="flex min-w-0 gap-1.5">
                              <span className="text-muted-foreground">Started</span>
                              <span className="num truncate text-foreground">{inv.started_at_ist || '—'}</span>
                            </div>
                            <div className="flex min-w-0 gap-1.5 min-[420px]:justify-end">
                              <span className="text-muted-foreground">{inv.is_capped ? 'Closed' : 'Ends'}</span>
                              <span className="num truncate text-foreground">{(inv.is_capped ? inv.capped_at_ist : inv.completion_at_ist) || '—'}</span>
                            </div>
                            <div className="flex min-w-0 flex-wrap gap-x-1.5">
                              <span className="text-muted-foreground">ROI</span>
                              <span className="num text-muted-foreground">
                                <span className="text-success">{Rs}{fmt(inv.roi_received)}</span> / {Rs}{fmt(inv.max_3x_amount)}
                              </span>
                            </div>
                            <div className="flex min-w-0 min-[420px]:justify-end">
                              <span className="num text-muted-foreground">
                                {inv.is_capped ? `${inv.roi_days_paid} days paid` : `${Rs}${fmt(inv.daily_roi)}/day · ${inv.days_remaining}d left`}
                              </span>
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </Section>
              </div>
            )}
          </div>
        )}

        {/* Side column — admin controls for this member. */}
        <aside className="min-w-0 space-y-6 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          {/* ── Shopping-bill activation ──
              Self-loading section: gate state, approved-shopping progress, every
              bill this member submitted, the event trail, and the override/hold
              controls. Compact "Not applicable" row for pre-cutoff members. */}
          <AdminActivationSection userId={userId} />

          {/* ── Legacy ROI override ──
              Self-loading section: grants this member's FUTURE deposits the old,
              uncapped ROI policy instead of the 3X cap. Forward-only, per-user,
              never inherited by referrals — see CapService.depositCapFields. */}
          <AdminLegacyRoiSection userId={userId} />
        </aside>

        {/* History tabs */}
        <div className={cn('min-w-0 xl:col-start-1', hasTopBlock ? 'xl:row-start-2' : 'xl:row-start-1 xl:row-span-2')}>
          <Tabs value={activeTab} onValueChange={setActiveTab} className="gap-4">
            <div className="scrollbar-none -mx-4 overflow-x-auto px-4 sm:mx-0 sm:overflow-visible sm:px-0">
              <TabsList aria-label="Financial history" className="sm:flex-wrap sm:justify-start sm:group-data-[orientation=horizontal]/tabs:h-auto">
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  return (
                    <TabsTrigger key={tab.key} value={tab.key} className="flex-none sm:h-9">
                      <Icon aria-hidden="true" />
                      {tab.label}
                    </TabsTrigger>
                  );
                })}
              </TabsList>
            </div>

            {/* Investments */}
            <TabsContent value="investments">
              <section className="surface min-w-0 overflow-hidden">
                <TotalLine label="Total">{Rs}{fmt(data.investment.total_invested)}</TotalLine>
                {data.investment.deposits.length === 0 ? (
                  <EmptyState compact icon={PiggyBank} title="No investments" />
                ) : (
                  <>
                    <ul className="divide-y divide-border md:hidden">
                      {data.investment.deposits.map((d) => (
                        <li key={d.id}>
                          <RecordRow
                            leading={<IconTile icon={PiggyBank} tone="primary" />}
                            title={<Amount>{Rs}{fmt(d.amount)}</Amount>}
                            subtitle={formatDate(d.created_at)}
                            trailing={<StatusBadge status={d.is_active ? 'active' : 'inactive'} label={d.is_active ? 'Active' : 'Inactive'} />}
                            meta={d.lock_end ? <>Lock ends: <span className="num">{formatDate(d.lock_end)}</span></> : null}
                          >
                            {d.source && <span className="eyebrow mt-1 block text-primary">{d.source}</span>}
                            {reverseButton(d)}
                          </RecordRow>
                        </li>
                      ))}
                    </ul>
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="pl-5">Amount</TableHead>
                            <TableHead>Date</TableHead>
                            <TableHead>Source</TableHead>
                            <TableHead>Lock ends</TableHead>
                            <TableHead className="pr-5 text-right">Status</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.investment.deposits.map((d) => (
                            <TableRow key={d.id}>
                              <TableCell className="pl-5"><Amount>{Rs}{fmt(d.amount)}</Amount></TableCell>
                              <TableCell className="num text-muted-foreground">{formatDate(d.created_at)}</TableCell>
                              <TableCell>
                                {d.source ? <span className="eyebrow text-primary">{d.source}</span> : <span className="text-subtle-foreground">—</span>}
                                {reverseButton(d)}
                              </TableCell>
                              <TableCell className="num text-muted-foreground">
                                {d.lock_end ? formatDate(d.lock_end) : <span className="text-subtle-foreground">—</span>}
                              </TableCell>
                              <TableCell className="pr-5 text-right">
                                <StatusBadge status={d.is_active ? 'active' : 'inactive'} label={d.is_active ? 'Active' : 'Inactive'} className="ml-auto" />
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </section>
            </TabsContent>

            {/* Withdrawals */}
            <TabsContent value="withdrawals">
              <section className="surface min-w-0 overflow-hidden">
                <TotalLine label="Total">{Rs}{fmt(data.withdrawals.total_withdrawn)}</TotalLine>
                {data.withdrawals.list.length === 0 ? (
                  <EmptyState compact icon={ArrowUpRight} title="No withdrawals" />
                ) : (
                  <>
                    <ul className="divide-y divide-border md:hidden">
                      {data.withdrawals.list.map((w) => (
                        <li key={w.id}>
                          <RecordRow
                            leading={<IconTile icon={ArrowUpRight} />}
                            title={<Amount>{Rs}{fmt(w.requested_amount)}</Amount>}
                            subtitle={`${w.wallet_type} • ${formatDate(w.created_at)}`}
                            trailing={<StatusBadge status={String(w.status || '').toLowerCase()} variant={withdrawalVariant(w.status)} icon={withdrawalIcon(w.status)} label={w.status} />}
                          >
                            {isAdminDeduction(w) && <AdminDeductionBadge className="mt-1" />}
                          </RecordRow>
                        </li>
                      ))}
                    </ul>
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="pl-5">Amount</TableHead>
                            <TableHead>Wallet</TableHead>
                            <TableHead>Date</TableHead>
                            <TableHead className="pr-5 text-right">Status</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.withdrawals.list.map((w) => (
                            <TableRow key={w.id}>
                              <TableCell className="pl-5"><Amount>{Rs}{fmt(w.requested_amount)}</Amount></TableCell>
                              <TableCell className="text-muted-foreground">
                                {w.wallet_type}
                                {isAdminDeduction(w) && <AdminDeductionBadge className="ml-2" />}
                              </TableCell>
                              <TableCell className="num text-muted-foreground">{formatDate(w.created_at)}</TableCell>
                              <TableCell className="pr-5 text-right">
                                <StatusBadge status={String(w.status || '').toLowerCase()} variant={withdrawalVariant(w.status)} icon={withdrawalIcon(w.status)} label={w.status} className="ml-auto" />
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </section>
            </TabsContent>

            {/* ROI history */}
            <TabsContent value="roi">
              <section className="surface min-w-0 overflow-hidden">
                {data.activity.roi_history.length === 0 ? (
                  <EmptyState compact icon={TrendingUp} title="No ROI history" />
                ) : (
                  <>
                    <ul className="divide-y divide-border md:hidden">
                      {data.activity.roi_history.map((tx) => (
                        <li key={tx.id}>
                          <RecordRow
                            leading={<IconTile icon={ArrowDownRight} tone="success" />}
                            title={<Amount tone="positive">+{Rs}{fmt(tx.amount)}</Amount>}
                            subtitle={tx.description}
                            meta={<span className="num">{formatDate(tx.created_at)}</span>}
                          />
                        </li>
                      ))}
                    </ul>
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="pl-5">Date</TableHead>
                            <TableHead>Description</TableHead>
                            <TableHead className="pr-5 text-right">Amount</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.activity.roi_history.map((tx) => (
                            <TableRow key={tx.id}>
                              <TableCell className="num pl-5 text-muted-foreground">{formatDate(tx.created_at)}</TableCell>
                              <TableCell className="max-w-[28rem] truncate text-foreground" title={tx.description}>{tx.description}</TableCell>
                              <TableCell className="pr-5 text-right"><Amount tone="positive">+{Rs}{fmt(tx.amount)}</Amount></TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </section>
            </TabsContent>

            {/* Referral income */}
            <TabsContent value="referral">
              <section className="surface min-w-0 overflow-hidden">
                {data.activity.referral_income.length === 0 ? (
                  <EmptyState compact icon={Users} title="No referral income" />
                ) : (
                  <>
                    <ul className="divide-y divide-border md:hidden">
                      {data.activity.referral_income.map((tx) => (
                        <li key={tx.id}>
                          <RecordRow
                            leading={<IconTile icon={Coins} tone="warning" />}
                            title={<Amount tone="warning">+{Rs}{fmt(tx.amount)}</Amount>}
                            subtitle={<span className="capitalize">{tx.type.replace(/_/g, ' ')}</span>}
                            meta={<span className="num">{formatDate(tx.created_at)}</span>}
                          />
                        </li>
                      ))}
                    </ul>
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="pl-5">Date</TableHead>
                            <TableHead>Type</TableHead>
                            <TableHead className="pr-5 text-right">Amount</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {data.activity.referral_income.map((tx) => (
                            <TableRow key={tx.id}>
                              <TableCell className="num pl-5 text-muted-foreground">{formatDate(tx.created_at)}</TableCell>
                              <TableCell className="text-foreground capitalize">{tx.type.replace(/_/g, ' ')}</TableCell>
                              <TableCell className="pr-5 text-right"><Amount tone="warning">+{Rs}{fmt(tx.amount)}</Amount></TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}
              </section>
            </TabsContent>

            {/* Team turnover */}
            <TabsContent value="team_turnover" className="space-y-5">
              {teamTurnoverLoading && (
                <div className="surface flex h-40 items-center justify-center">
                  <Spinner className="size-6" label="Loading team turnover" />
                </div>
              )}

              {!teamTurnoverLoading && teamTurnover && (
                <>
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <StatCard
                      label="Total Turnover"
                      icon={Wallet}
                      className="sm:col-span-2"
                      emphasis
                      value={<>{Rs}{fmtInr(teamTurnover.totalTurnover)}</>}
                    />
                    <StatCard
                      label="Team Members"
                      icon={UsersRound}
                      value={teamTurnover.memberCount}
                    />
                    <StatCard
                      label="My Investment"
                      icon={PiggyBank}
                      tone="positive"
                      value={<>{Rs}{fmtInr(teamTurnover.selfDeposit)}</>}
                    />
                  </div>

                  <section className="surface min-w-0 overflow-hidden">
                    <div className="border-b border-border px-5 py-3.5 sm:px-6">
                      <h3 className="text-base font-semibold tracking-tight text-foreground">Turnover by level</h3>
                    </div>

                    {/* Mobile: one row per level */}
                    <ul className="divide-y divide-border md:hidden">
                      {teamTurnover.levelBreakdown.map((level) => {
                        // Turnover runs to full depth; commission stops earlier.
                        const commissionMax = Number(teamTurnover.commissionMaxLevel) || COMMISSION_MAX_LEVEL;
                        const style = levelStyle(level.level, commissionMax);
                        const percentage = teamTurnover.totalTurnover > 0
                          ? (Number(level.totalDeposit || 0) / Number(teamTurnover.totalTurnover || 0)) * 100
                          : 0;
                        const beyond = level.level > commissionMax;
                        return (
                          <Fragment key={level.level}>
                            {level.level === commissionMax + 1 && (
                              <li className="flex items-center gap-2 bg-inset px-4 py-2">
                                <span aria-hidden="true" className="h-px flex-1 bg-border" />
                                <span className="eyebrow whitespace-nowrap">Commission up to L{commissionMax}</span>
                                <span aria-hidden="true" className="h-px flex-1 bg-border" />
                              </li>
                            )}
                            <li className="flex min-w-0 items-center gap-3 px-4 py-3">
                              <span className={cn('inline-flex w-12 shrink-0 items-center justify-center rounded-full px-2 py-1 text-2xs font-semibold tracking-wider text-white uppercase', style.badge)}>
                                L{level.level}
                              </span>
                              <div className="min-w-0 flex-1">
                                <p className={cn('num text-sm font-semibold break-words', beyond ? 'text-muted-foreground' : 'text-foreground')}>
                                  {Rs}{fmtInr(level.totalDeposit)}
                                </p>
                                <p className="num text-xs text-muted-foreground">
                                  {level.memberCount} members · {percentage.toFixed(2)}%
                                </p>
                              </div>
                            </li>
                          </Fragment>
                        );
                      })}
                    </ul>

                    {/* md+: table */}
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="pl-5">Level</TableHead>
                            <TableHead className="text-right">Members</TableHead>
                            <TableHead className="text-right">Volume</TableHead>
                            <TableHead className="pr-5 text-right">% Total</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {teamTurnover.levelBreakdown.map((level) => {
                            // Turnover runs to full depth; commission stops earlier.
                            const commissionMax = Number(teamTurnover.commissionMaxLevel) || COMMISSION_MAX_LEVEL;
                            const style = levelStyle(level.level, commissionMax);
                            const percentage = teamTurnover.totalTurnover > 0
                              ? (Number(level.totalDeposit || 0) / Number(teamTurnover.totalTurnover || 0)) * 100
                              : 0;
                            const beyond = level.level > commissionMax;
                            return (
                              <Fragment key={level.level}>
                                {level.level === commissionMax + 1 && (
                                  <TableRow className="bg-inset hover:bg-inset">
                                    <TableCell colSpan={4} className="py-2">
                                      <div className="flex items-center gap-2">
                                        <span aria-hidden="true" className="h-px flex-1 bg-border" />
                                        <span className="eyebrow">Commission up to L{commissionMax}</span>
                                        <span aria-hidden="true" className="h-px flex-1 bg-border" />
                                      </div>
                                    </TableCell>
                                  </TableRow>
                                )}
                                <TableRow>
                                  <TableCell className="pl-5">
                                    <span className={cn('inline-flex w-fit items-center rounded-full px-2.5 py-1 text-2xs font-semibold tracking-wider text-white uppercase', style.badge)}>
                                      L{level.level}
                                    </span>
                                  </TableCell>
                                  <TableCell className={cn('num text-right font-semibold', beyond ? 'text-muted-foreground' : 'text-foreground')}>{level.memberCount}</TableCell>
                                  <TableCell className={cn('num text-right font-semibold', beyond ? 'text-muted-foreground' : 'text-foreground')}>{Rs}{fmtInr(level.totalDeposit)}</TableCell>
                                  <TableCell className={cn('num pr-5 text-right', beyond ? 'text-subtle-foreground' : 'text-muted-foreground')}>{percentage.toFixed(2)}%</TableCell>
                                </TableRow>
                              </Fragment>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  </section>
                </>
              )}

              {!teamTurnoverLoading && !teamTurnover && (
                <div className="surface">
                  <EmptyState compact icon={UsersRound} title="No team turnover data" />
                </div>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </div>
      <ConfirmDialog
        open={Boolean(reverseTarget)}
        onOpenChange={(open) => { if (!open) setReverseTarget(null); }}
        title="Reverse this admin top-up?"
        description={reverseTarget ? (
          // The server removes the deposit's current 3X cycle base, which a
          // "Recalculate 3X cycle" may have moved away from the original amount.
          // Since 15 Oct 2026 a reversal never claws back direct income: the
          // uplines keep the referral bonus paid on the top-up.
          `${Rs}${fmt(reverseTarget.cycle_amount ?? reverseTarget.amount)} comes back out of this member's principal and the deposit is removed. `
          + 'Uplines keep the referral bonus paid on it. '
          + 'Use this only for a top-up entered in error. ROI already paid on it is not taken back.'
          + (reverseTarget.cycle_amount != null
            && Number(reverseTarget.cycle_amount) !== Number(reverseTarget.amount)
            ? ` (The 3X cycle on this top-up was recalculated from the original ${Rs}${fmt(reverseTarget.amount)}.)`
            : '')
        ) : ''}
        confirmLabel="Reverse top-up"
        tone="danger"
        pending={reverseBusy}
        confirmDisabled={!reverseReason.trim()}
        onConfirm={reverseTopup}
      >
        <Input
          aria-label="Reason for reversal"
          placeholder="Reason (required), e.g. typed 1,00,000 instead of 10,000"
          value={reverseReason}
          onChange={(e) => setReverseReason(e.target.value)}
          disabled={reverseBusy}
        />
      </ConfirmDialog>
    </Page>
  );
}
