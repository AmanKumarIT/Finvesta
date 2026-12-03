import Rs from '../../lib/rupee';
import { useState, useEffect, useRef } from 'react';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import { AdminGrowthChart, CashFlowChart, RoiDistributionChart, UserGrowthChart, CommissionOverviewChart } from '../../components/charts';

import { Link } from 'react-router-dom';
import {
  AlertTriangle, ArrowUpRight, BarChart3, ChevronRight, Clock3, Download, Landmark, Loader2,
  Percent, Play, ReceiptText, History, TrendingUp, UserRound, Users, Wallet, Banknote,
  CheckCircle2, XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import ConfirmDialog from '@/components/system/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { BlurFade } from '@/components/ui/blur-fade';
import {
  Page, PageHeader, Section, StatCard, DataList, StatusBadge, EmptyState, PageLoader, IconTile, RecordRow,
} from '@/components/system';
import { formatDateTime } from '@/lib/dates';

/* ── Local presentation helpers ───────────────────────────────────────── */

function SectionLabel({ children, right }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="eyebrow">{children}</h2>
      {right}
    </div>
  );
}

function LiveBadge() {
  return (
    <Badge variant="success">
      <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
      Live
    </Badge>
  );
}

/** Card-sized navigation row used for every dashboard destination. */
function NavCard({ to, icon, tone = 'neutral', title, description }) {
  return (
    <Link
      to={to}
      className="surface group flex min-w-0 items-center gap-3.5 p-4 transition-colors hover:border-border-strong hover:bg-elevated focus-visible:border-ring focus-visible:outline-none sm:p-5"
    >
      <IconTile icon={icon} tone={tone} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-foreground">{title}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>
      </div>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
    </Link>
  );
}

/** Pending-request card (Withdrawals / Deposits). */
function ActionCard({ to, icon: Icon, title, count }) {
  const pending = count || 0;
  return (
    <Link
      to={to}
      className={cn(
        'surface group flex min-w-0 flex-col gap-4 p-4 transition-colors hover:border-border-strong hover:bg-elevated focus-visible:border-ring focus-visible:outline-none sm:p-5',
        pending > 0 && 'border-warning/25',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className={cn('flex size-9 items-center justify-center rounded-lg', pending > 0 ? 'bg-warning-soft text-warning' : 'bg-elevated text-muted-foreground')}>
          <Icon className="size-[1.125rem]" aria-hidden="true" />
        </span>
        {count > 0 && (
          <Badge variant="warning">
            <Clock3 aria-hidden="true" />
            <span className="num">{count}</span> New
          </Badge>
        )}
      </div>
      <div className="flex items-end justify-between gap-2">
        <div className="min-w-0">
          <p className="text-base font-semibold tracking-tight text-foreground sm:text-lg">{title}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            <span className="num font-semibold text-foreground">{count || 0}</span> Pending
          </p>
        </div>
        <ArrowUpRight className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />
      </div>
    </Link>
  );
}

// ROI run status → badge. Same four-way split as before
// (COMPLETED / PARTIAL / RUNNING / anything else).
function RunStatusBadge({ status }) {
  const props =
    status === 'COMPLETED' ? { variant: 'success', icon: CheckCircle2 } :
    status === 'PARTIAL' ? { variant: 'warning', icon: AlertTriangle } :
    status === 'RUNNING' ? { variant: 'info', icon: Clock3 } :
    { variant: 'danger', icon: XCircle };
  // Sentence case to match every other status chip on the page.
  const label = status ? status.charAt(0) + status.slice(1).toLowerCase() : status;
  return <StatusBadge status={status} label={label} variant={props.variant} icon={props.icon} />;
}

export default function AdminDashboard() {
  const [stats, setStats] = useState(null);
  const [roiRate, setRoiRate] = useState('');
  const [editingROI, setEditingROI] = useState(false);
  const [loading, setLoading] = useState(true);
  const [processingRetro, setProcessingRetro] = useState(false);
  const [roiStatus, setRoiStatus] = useState(null);
  const [roiHistory, setRoiHistory] = useState([]);
  const [runningRoi, setRunningRoi] = useState(false);

  useEffect(() => {
    loadStats();
    loadRoiEngine();
  }, []);

  const loadStats = async () => {
    try {
      const { data } = await api.get('/admin/dashboard');
      setStats(data);
      setRoiRate(data.roi_rate?.toString() || '0.5');
    } catch {
      toast.error('Failed to load stats');
    } finally {
      setLoading(false);
    }
  };

  const loadRoiEngine = async () => {
    try {
      const [statusRes, historyRes] = await Promise.all([
        api.get('/admin/roi/status'),
        api.get('/admin/roi/history', { params: { limit: 7 } }),
      ]);
      setRoiStatus(statusRes.data);
      setRoiHistory(historyRes.data || []);
    } catch {
      // silently ignore — panel will show Loading state
    }
  };

  // In-app confirmation for one-way actions (replaces the browser's plain
  // OK / Cancel box): { title, description, confirmLabel, tone, run }.
  const [ask, setAsk] = useState(null);
  const [askBusy, setAskBusy] = useState(false);
  const lastAsk = useRef(null);
  if (ask) lastAsk.current = ask;
  const askView = ask || lastAsk.current;
  const runAsk = async () => {
    if (!ask) return;
    setAskBusy(true);
    try {
      await ask.run();
    } finally {
      setAskBusy(false);
      setAsk(null);
    }
  };

  const handleRunRoi = () => setAsk({
    title: 'Run ROI distribution for today?',
    description: 'This will credit all eligible deposits.',
    confirmLabel: 'Run ROI now',
    run: runRoi,
  });

  const runRoi = async () => {
    setRunningRoi(true);
    try {
      const { data } = await api.post('/admin/roi/run', { force: false });
      toast.success(data?.skipped ? 'Already completed today' : 'ROI run started');
      loadRoiEngine();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to run ROI');
    } finally {
      setRunningRoi(false);
    }
  };

  const updateROI = async () => {
    try {
      await api.put('/admin/settings/roi', { daily_roi_percentage: parseFloat(roiRate) });
      toast.success('ROI rate updated');
      setEditingROI(false);
      loadStats();
    } catch {
      toast.error('Failed to update');
    }
  };

  const handleRetroactiveAdjustments = () => setAsk({
    title: 'Process past adjustments?',
    description: 'This will create deposit records for any admin-added principal that was never tracked, and distribute the referral bonus (5% to the sponsor, because this reconciles principal the member already held before 2 Oct 2026; new top-ups pay 3% / 2% / 1%). This is safe to run multiple times.',
    confirmLabel: 'Run now',
    run: runRetroactiveAdjustments,
  });

  const runRetroactiveAdjustments = async () => {
    setProcessingRetro(true);
    try {
      const { data } = await api.post('/admin/retroactive-adjustments');
      toast.success(data.message || `Processed ${data.processed} user(s)`);
      if (data.errors?.length > 0) {
        console.warn('Retroactive errors:', data.errors);
        toast.error(`${data.errors.length} error(s) — check console`);
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to process retroactive adjustments');
    } finally {
      setProcessingRetro(false);
    }
  };

  const fmt = (v) => {
    const num = parseFloat(v || 0);
    if (num >= 1_000_000) return Rs + (num / 1_000_000).toFixed(1) + 'M';
    if (num >= 1_000) return Rs + (num / 1_000).toFixed(1) + 'k';
    return Rs + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  if (loading) {
    return <PageLoader className="max-w-[90rem]" />;
  }

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Admin"
          title="Dashboard"
          description="Pending requests, platform totals, analytics and system controls."
        />

        {/* Action required + overview */}
        {/* Side by side only from 2xl: below that the four stat cards are too
            narrow for their labels, so the two groups stack. */}
        <div className="grid gap-6 2xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          {/* Pending Requests */}
          <section aria-labelledby="dash-action-required" className="min-w-0">
            <SectionLabel>
              <span id="dash-action-required">Action Required</span>
            </SectionLabel>
            <div className="grid grid-cols-2 gap-3 sm:gap-5">
              <ActionCard to="/admin/requests" icon={Landmark} title="Withdrawals" count={stats?.pending_withdrawals} />
              <ActionCard to="/admin/requests" icon={Banknote} title="Deposits" count={stats?.pending_payments} />
            </div>
          </section>

          {/* Overview Stats */}
          <section aria-labelledby="dash-overview" className="min-w-0">
            <SectionLabel right={<LiveBadge />}>
              <span id="dash-overview">Overview Stats</span>
            </SectionLabel>
            <div className="grid grid-cols-2 gap-3 sm:gap-5 lg:grid-cols-4 [&_.eyebrow]:whitespace-normal [&_.eyebrow]:leading-snug">
              <StatCard
                label="Total Users"
                icon={Users}
                tone="info"
                value={stats?.total_users?.toLocaleString() || 0}
                footer={<StatusBadge status="active" label="Active" className="mt-auto" />}
              />
              <StatCard
                label="Active Invest"
                icon={Wallet}
                tone="primary"
                emphasis
                value={fmt(stats?.total_investments)}
              />
              <StatCard
                label="ROI Payout"
                icon={TrendingUp}
                tone="positive"
                value={fmt(stats?.total_roi_paid)}
              />
              <StatCard
                label="Pending Wth."
                icon={Clock3}
                tone="warning"
                value={stats?.pending_withdrawals || 0}
              />
            </div>
          </section>
        </div>
      </BlurFade>

      <div className="mt-8 grid gap-6 xl:grid-cols-[minmax(0,1fr)_24rem] 2xl:grid-cols-[minmax(0,1fr)_26rem]">
        {/* ── Main column: analytics ─────────────────────────────────── */}
        <section aria-labelledby="dash-analytics" className="min-w-0 space-y-5">
          <SectionLabel>
            <span id="dash-analytics">Platform Analytics</span>
          </SectionLabel>
          <NavCard
            to="/admin/analytics"
            icon={BarChart3}
            tone="primary"
            title="Analytics & Leaderboard"
            description="Daily / monthly ROI & withdrawals, turnover, and the team-turnover ranking of all users."
          />
          <div className="grid gap-5 2xl:grid-cols-2">
            <AdminGrowthChart />
            <CashFlowChart />
          </div>
          <CommissionOverviewChart />
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            <RoiDistributionChart />
            <UserGrowthChart />
          </div>
        </section>

        {/* ── Side column: controls, engine, ledger, recent users ────── */}
        <div className="min-w-0 space-y-8">
          {/* System Controls */}
          <section aria-labelledby="dash-system" className="space-y-5">
            <SectionLabel>
              <span id="dash-system">System Controls</span>
            </SectionLabel>

            {/* Global ROI Rate */}
            <div className="surface p-5 sm:p-6">
              <div className="flex items-start gap-3.5">
                <IconTile icon={Percent} tone="primary" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-foreground">
                    {editingROI ? <label htmlFor="admin-roi-rate">Global ROI Rate</label> : 'Global ROI Rate'}
                  </p>
                  {editingROI ? (
                    <div className="mt-2 flex items-center gap-2">
                      <Input
                        id="admin-roi-rate"
                        type="number"
                        step="0.1"
                        value={roiRate}
                        onChange={(e) => setRoiRate(e.target.value)}
                        className="num h-10 w-28 font-mono"
                      />
                      <span className="text-sm text-muted-foreground">% Daily</span>
                    </div>
                  ) : (
                    <p className="mt-0.5 text-sm text-muted-foreground"><span className="num font-semibold text-foreground">{roiRate}%</span> Daily</p>
                  )}
                </div>
                {!editingROI && (
                  <Button variant="secondary" size="sm" onClick={() => setEditingROI(true)} className="shrink-0">
                    Configure
                  </Button>
                )}
              </div>
              {editingROI && (
                <div className="mt-4 flex justify-end gap-2 border-t border-border pt-4">
                  <Button variant="ghost" size="sm" onClick={() => setEditingROI(false)}>
                    Cancel
                  </Button>
                  <Button size="sm" onClick={updateROI}>
                    Save
                  </Button>
                </div>
              )}
            </div>

            {/* Retroactive Principal Adjustment */}
            <div className="surface p-5 sm:p-6">
              <div className="flex items-start gap-3.5">
                <IconTile icon={History} tone="success" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-foreground">Process Past Adjustments</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    Creates deposit records for all admin-added principal that was never tracked.
                    Users will earn ROI and uplines receive their referral bonus (5%, or 3% / 2% / 1% for members who joined from 2 Oct 2026).
                  </p>
                </div>
              </div>
              <div className="mt-4 flex justify-end border-t border-border pt-4">
                <Button
                  variant="soft"
                  size="sm"
                  onClick={handleRetroactiveAdjustments}
                  disabled={processingRetro}
                >
                  {processingRetro ? (
                    <>
                      <Loader2 className="animate-spin" aria-hidden="true" />
                      Running…
                    </>
                  ) : 'Run Now'}
                </Button>
              </div>
            </div>
          </section>

          {/* ROI Engine */}
          <section aria-labelledby="dash-roi-engine" className="space-y-5">
            <SectionLabel>
              <span id="dash-roi-engine">ROI Engine</span>
            </SectionLabel>
            <div className="surface p-5 sm:p-6">
              <DataList
                items={[
                  {
                    label: 'Ran Today',
                    value: roiStatus
                      ? (roiStatus.hasRunToday
                        ? <StatusBadge status="completed" label="Completed" />
                        : <StatusBadge status="pending" label="Pending" />)
                      : '—',
                  },
                  { label: 'Eligible Deposits', value: roiStatus ? roiStatus.pendingDepositsCount : '—', num: true },
                  { label: 'Current Rate', value: roiStatus ? `${roiStatus.roiPercentage}% / day` : '—', num: true },
                  {
                    label: 'Last Run',
                    value: roiStatus?.lastRun?.executed_at
                      ? formatDateTime(roiStatus.lastRun.executed_at)
                      : '—',
                    num: true,
                  },
                ]}
              />
              <Button onClick={handleRunRoi} disabled={runningRoi} className="mt-4 w-full">
                {runningRoi ? (
                  <>
                    <Loader2 className="animate-spin" aria-hidden="true" />
                    Running…
                  </>
                ) : (
                  <>
                    <Play aria-hidden="true" />
                    Run ROI Now
                  </>
                )}
              </Button>
            </div>

            {roiHistory.length > 0 && (
              <Section title="Recent Runs" contentClassName="p-0 pt-3 sm:p-0 sm:pt-3">
                <ul className="divide-y divide-border border-t border-border">
                  {roiHistory.map((run) => (
                    <li key={run.id} className="flex items-center justify-between gap-3 px-5 py-3.5 sm:px-6">
                      <div className="min-w-0">
                        <p className="num text-sm font-semibold text-foreground">{run.run_date}</p>
                        <p className="num mt-0.5 truncate text-xs text-muted-foreground">
                          {formatDateTime(run.executed_at)}
                        </p>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1 text-right">
                        <RunStatusBadge status={run.status} />
                        {run.processed_users !== undefined && (
                          <p className="text-xs text-muted-foreground">
                            <span className="num">{run.processed_users}</span> users
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </Section>
            )}
          </section>

          {/* Transaction Ledger Link */}
          <section aria-labelledby="dash-ledger" className="space-y-4">
            <SectionLabel>
              <span id="dash-ledger">Ledger</span>
            </SectionLabel>
            <NavCard
              to="/admin/transactions"
              icon={ReceiptText}
              tone="info"
              title="All Transactions"
              description="Browse the immutable ledger across all users."
            />
            <NavCard
              to="/admin/exports"
              icon={Download}
              tone="primary"
              title="Download Reports"
              description="Export withdrawals, investments, ROI & more as Excel / CSV."
            />
            <NavCard
              to="/admin/users"
              icon={Users}
              tone="neutral"
              title="Users"
              description="Browse and manage member accounts."
            />
          </section>

          {/* Recent Users */}
          <section aria-labelledby="dash-recent-users">
            <SectionLabel>
              <span id="dash-recent-users">Recent Users</span>
            </SectionLabel>
            <div className="surface overflow-hidden">
              {stats?.recent_users?.length > 0 ? (
                <ul className="divide-y divide-border">
                  {stats.recent_users.map((user) => (
                    <li key={user.id}>
                      <RecordRow
                        leading={<IconTile icon={UserRound} tone="neutral" className="size-9" />}
                        title={user.full_name}
                        subtitle={user.email}
                        meta={
                          <span className="num">
                            {new Date(user.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
                          </span>
                        }
                      />
                    </li>
                  ))}
                </ul>
              ) : null}
              {(!stats?.recent_users || stats.recent_users.length === 0) && (
                <EmptyState compact icon={Users} title="No users yet" />
              )}
            </div>
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={Boolean(ask)}
        onOpenChange={(open) => { if (!open) setAsk(null); }}
        title={askView?.title}
        description={askView?.description}
        confirmLabel={askView?.confirmLabel}
        tone={askView?.tone}
        pending={askBusy}
        onConfirm={runAsk}
      />
    </Page>
  );
}
