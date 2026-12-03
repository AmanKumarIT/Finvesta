import { useState, useCallback, useMemo, memo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  CheckCircle2, Coins, Copy, Layers, Lightbulb, Link2, Lock, Maximize2, Minus, Network,
  Plus, ShieldAlert, TrendingUp, UserPlus, Users,
} from 'lucide-react';
import Rs from '../lib/rupee';
import TeamTurnover from './TeamTurnover';
import { useDownlineTree } from '../features/referrals/api/useDownlineTree';
import { memberBadge } from '../features/referrals/model/networkInsights';
import { LEVEL_STYLES, COMMISSION_MAX_LEVEL } from '../features/referrals/model/levelStyles';
import { getInitials, formatMoney } from '../features/referrals/model/formatters';
import ReferralErrorBoundary from '../features/referrals/components/ReferralErrorBoundary';
import InsightsView from '../features/referrals/components/InsightsView';
import MemberSearch from '../features/referrals/components/MemberSearch';
import MemberDetailModal from '../features/referrals/components/MemberDetailModal';
import OutlineTree from '../features/referrals/components/OutlineTree';
import useMediaQuery from '../lib/useMediaQuery';
import { cn } from '@/lib/utils';
import { copyText, COPY_FAILED } from '@/lib/clipboard';
import {
  EmptyState, ErrorState, Page, PageHeader, PageLoader, SegmentedControl, StatCard, StatusBadge,
} from '@/components/system';
import { Button } from '@/components/ui/button';
import { BlurFade } from '@/components/ui/blur-fade';

// LEVEL_STYLES, getInitials and formatMoney are imported from features/referrals.
// Member detail dialog lives in the shared MemberDetailModal component.

const VIEW_OPTIONS = [
  { value: 'tree', label: 'Tree', icon: Network },
  { value: 'insights', label: 'Insights', icon: Lightbulb },
  { value: 'turnover', label: 'Turnover', icon: TrendingUp },
];

// memberBadge (model) decides the state; this maps it to token colours + an
// icon so the chip never relies on colour alone.
const BADGE_TONE = {
  'ID inactive': { cls: 'bg-danger-soft text-danger', Icon: ShieldAlert },
  active: { cls: 'bg-success-soft text-success', Icon: CheckCircle2 },
  locked: { cls: 'bg-neutral-soft text-muted-foreground', Icon: Lock },
};

// Tree Node
const TreeNode = memo(function TreeNode({ user, level, onSelect }) {
  // Branches are collapsed by default; the user expands each via the +/- toggle.
  const [expanded, setExpanded] = useState(false);
  const hasChildren = user.children?.length > 0;
  const s = LEVEL_STYLES[level] || LEVEL_STYLES[3];
  const initials = useMemo(() => getInitials(user.full_name), [user.full_name]);
  const badge = useMemo(() => memberBadge(user), [user]);
  const tone = BADGE_TONE[badge.aria] || BADGE_TONE.locked;

  return (
    <div className="flex flex-col items-center select-none">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Member ${user.full_name}, level ${level}, ${badge.aria}`}
        className={cn(
          'relative flex w-[90px] cursor-pointer flex-col items-center rounded-xl border bg-elevated px-2.5 pt-4 pb-3 shadow-sm transition-colors hover:bg-overlay focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 sm:w-[110px]',
          s.border,
          !badge.earning && 'opacity-80',
        )}
        onClick={() => onSelect(user, level)}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(user, level); } }}
      >
        <div className={cn('absolute -top-2.5 left-1/2 -translate-x-1/2 rounded-full px-2 py-0.5 text-[0.5625rem] font-semibold tracking-wider whitespace-nowrap text-white uppercase', s.badge)}>
          L{level}
        </div>
        <div className={cn('mb-2 flex size-10 items-center justify-center rounded-full text-sm font-semibold text-white ring-2 sm:size-12 sm:text-base', s.bg, `${s.ring}/50`)}>
          {initials}
        </div>
        <p title={user.full_name} className="line-clamp-2 w-full text-center text-2xs leading-tight font-semibold break-words text-foreground sm:text-xs">
          {user.full_name}
        </p>
        <span
          title={badge.hint || undefined}
          className={cn('mt-2 inline-flex max-w-full items-center gap-1 rounded-full px-1.5 py-0.5 text-center text-[0.5625rem] leading-tight font-semibold tracking-wide uppercase', tone.cls)}
        >
          <tone.Icon className="size-2.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{badge.label}</span>
        </span>
      </div>

      {hasChildren && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); setExpanded(v => !v); }}
          aria-label={expanded ? `Collapse ${user.full_name}'s downline` : `Expand ${user.full_name}'s downline`}
          aria-expanded={expanded}
          className={cn(
            "relative z-10 mt-1 flex size-5 items-center justify-center rounded-full text-white shadow-sm ring-2 ring-surface transition-transform after:absolute after:-inset-3 after:content-[''] hover:scale-110 focus-visible:ring-ring/60 focus-visible:outline-none",
            s.bg,
          )}
        >
          {expanded ? <Minus className="size-3" aria-hidden="true" /> : <Plus className="size-3" aria-hidden="true" />}
        </button>
      )}
      {!hasChildren && <div className="h-5" />}

      {hasChildren && expanded && (
        <div className="flex flex-col items-center">
          {/* Vertical line from button to horizontal bar */}
          <div className="h-3 w-px bg-border-strong" />
          <div className="relative flex items-start justify-center">
            {/* Horizontal bar spanning all children */}
            {user.children.length > 1 && (
              <div
                className="absolute top-0 h-px bg-border-strong [--tnw:90px] sm:[--tnw:110px]"
                style={{ left: '50%', right: '50%', transform: 'translateX(-50%)', width: 'calc(100% - var(--tnw))' }}
              />
            )}
            <div className="flex gap-3 sm:gap-5">
              {user.children.map((child) => (
                <div key={child.id} className="flex flex-col items-center">
                  {/* Vertical drop to child */}
                  <div className="h-3 w-px bg-border-strong" />
                  <TreeNode user={child} level={level + 1} onSelect={onSelect} />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

// Stat tiles sit two-up on phones: let the eyebrow label wrap instead of
// truncating ("UNLOCKED…"), and pin the value to the bottom so a wrapped label
// in one tile doesn't knock the figures in a row out of line.
const STAT_TILE = '@container justify-between [&_.eyebrow]:whitespace-normal';

/**
 * Keeps a formatted amount on one line inside its tile: the type size shrinks
 * with the tile's content width (cqi) and the string length, capped at
 * `max`. Purely presentational — the text is the caller's formatted string.
 */
function FitAmount({ text, max = '1.5rem', factor = 160, className }) {
  const len = Math.max(String(text).length, 1);
  return (
    <span
      className={cn('block whitespace-nowrap', className)}
      style={{ fontSize: `min(${max}, ${(factor / len).toFixed(2)}cqi)` }}
    >
      {text}
    </span>
  );
}

/** One copyable value (code or link) in the referral hero. */
function CopyRow({ label, icon: Icon, children, onCopy, copyLabel, mono = true, emphasis = false }) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-inset p-3 sm:p-3.5">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted-foreground">
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className={cn(
          'mt-0.5 min-w-0 break-all text-foreground',
          mono && 'font-mono',
          emphasis ? 'text-lg font-semibold tracking-tight sm:text-xl' : 'text-xs sm:text-xs',
        )}
        >
          {children}
        </p>
      </div>
      <Button variant="secondary" size="icon" onClick={onCopy} aria-label={copyLabel} className="size-11 shrink-0 sm:size-10">
        <Copy aria-hidden="true" />
      </Button>
    </div>
  );
}

export default memo(function Referrals() {
  const [searchParams, setSearchParams] = useSearchParams();
  const viewParam = searchParams.get('view');
  const view = viewParam === 'turnover' ? 'turnover' : viewParam === 'insights' ? 'insights' : 'tree';
  const setView = useCallback((next) => {
    const params = new URLSearchParams(searchParams);
    if (next === 'tree') params.delete('view');
    else params.set('view', next);
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  const navigate = useNavigate();
  const { data, roots: treeData, nodeMap, isLoading: loading, isError: loadError, refetch } = useDownlineTree();
  const [selectedNode, setSelectedNode] = useState(null);
  const isDesktop = useMediaQuery('(min-width: 640px)');

  const handleSelectNode = useCallback((user, level) => {
    if (user && user.id !== selectedNode?.id) setSelectedNode({ ...user, level });
  }, [selectedNode?.id]);

  const handleCopyReferralCode = useCallback(async (text = data?.referral_code || '') => {
    if (await copyText(text)) toast.success('Copied!');
    else toast.error(COPY_FAILED);
  }, [data?.referral_code]);

  const handleOpenCanvas = useCallback(() => {
    navigate('/referrals/canvas');
  }, [navigate]);

  if (loading) {
    return <PageLoader />;
  }

  return (
    <Page>
      <BlurFade>
        <PageHeader
          eyebrow="Network"
          title="Referrals"
          description="Your referral code, your team at every level, and the business it brings in."
          actions={(
            <SegmentedControl
              ariaLabel="Network views"
              options={VIEW_OPTIONS}
              value={view}
              onChange={setView}
              className="w-full sm:w-auto"
              fullWidth={!isDesktop}
            />
          )}
        />
      </BlurFade>

      <div role="tabpanel" id="panel-referrals" aria-label={`${VIEW_OPTIONS.find((o) => o.value === view)?.label} view`}>
        {view === 'turnover' ? (
          <TeamTurnover embedded />
        ) : view === 'insights' ? (
          <InsightsView />
        ) : (
          <div className="space-y-5 lg:space-y-6">
            {/* Referral asset + network stats */}
            <div className="grid gap-5 lg:grid-cols-12 lg:gap-6">
              <section className="surface-hero min-w-0 p-4 sm:p-6 lg:col-span-7">
                <div className="mb-4 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="eyebrow">Referral Asset</p>
                    <h2 className="mt-1 text-base font-semibold tracking-tight text-foreground">Invite with your code or link</h2>
                  </div>
                  <StatusBadge status="active" label="Active" />
                </div>
                <div className="space-y-4">
                  <CopyRow
                    label="Your Referral Code"
                    icon={UserPlus}
                    emphasis
                    onCopy={() => handleCopyReferralCode()}
                    copyLabel="Copy referral code"
                  >
                    {data?.referral_code}
                  </CopyRow>
                  <CopyRow
                    label="Your Referral Link"
                    icon={Link2}
                    onCopy={async () => {
                      // Copied with https:// so chat apps turn it into a tappable link.
                      if (await copyText(`https://thefuturegrowth.in/register?ref=${data?.referral_code}`)) toast.success('Link copied!');
                      else toast.error(COPY_FAILED);
                    }}
                    copyLabel="Copy referral link"
                  >
                    {`thefuturegrowth.in/register?ref=${data?.referral_code}`}
                  </CopyRow>
                </div>
              </section>

              <div className="grid grid-cols-2 gap-4 lg:col-span-5 lg:gap-5">
                <StatCard
                  className={STAT_TILE}
                  label="Unlocked Levels"
                  icon={Layers}
                  tone="positive"
                  value={`${data?.unlocked_levels ?? 0} / ${data?.config?.max_level || COMMISSION_MAX_LEVEL}`}
                />
                <StatCard className={STAT_TILE} label="Network Size" icon={Users} tone="primary" value={data?.counts?.total || 0} />
                <StatCard className={STAT_TILE} label="Direct Referrals" icon={UserPlus} tone="info" value={data?.direct_referral_count ?? 0} />
                <StatCard
                  className={STAT_TILE}
                  label="Total Earnings"
                  icon={Coins}
                  tone="warning"
                  value={<FitAmount className="text-brand-sun" text={`${Rs}${formatMoney(data?.total_earnings)}`} />}
                />
              </div>
            </div>

            {/* Find a member + tree */}
            <div className="grid items-start gap-5 lg:grid-cols-[20rem_minmax(0,1fr)] lg:gap-6 xl:grid-cols-[22rem_minmax(0,1fr)]">
              <div className="min-w-0 lg:sticky lg:top-6">
                <MemberSearch nodeMap={nodeMap} onSelectMember={(id) => setSelectedNode(nodeMap[id])} />
              </div>

              <section className="surface min-w-0 overflow-hidden">
                <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
                  <h2 className="flex min-w-0 items-center gap-2 text-base font-semibold tracking-tight text-foreground">
                    <Network className="size-4 shrink-0 text-primary" aria-hidden="true" />
                    <span className="hidden sm:inline">Network Tree</span>
                    <span className="sm:hidden">Network</span>
                  </h2>
                  <Button
                    variant="soft"
                    size="sm"
                    onClick={handleOpenCanvas}
                    title="Open infinite canvas view"
                    className="h-9 sm:h-8"
                  >
                    <Maximize2 aria-hidden="true" />
                    Canvas
                  </Button>
                </div>
                <div className="relative max-h-[60vh] overflow-auto overscroll-contain p-2 sm:p-5 lg:max-h-[70vh]">
                  <ReferralErrorBoundary>
                    {loadError ? (
                      <ErrorState compact title="Couldn't load your network." onRetry={() => refetch()} />
                    ) : treeData && treeData.length > 0 ? (
                      isDesktop ? (
                        // Direct referrals sit side by side (wrapping) like siblings
                        // in the tree, instead of one tall column of L1 cards.
                        <div className="flex min-w-min flex-wrap items-start justify-center gap-x-4 gap-y-5 pt-3 pb-4 xl:gap-x-5">
                          {treeData.map((user) => (
                            <TreeNode
                              key={user.id}
                              user={user}
                              level={1}
                              onSelect={handleSelectNode}
                            />
                          ))}
                        </div>
                      ) : (
                        <OutlineTree roots={treeData} onSelect={handleSelectNode} />
                      )
                    ) : (
                      <EmptyState compact icon={Network} title="No members yet. Share your code!" />
                    )}
                  </ReferralErrorBoundary>
                </div>
              </section>
            </div>
            <MemberDetailModal user={selectedNode} isOpen={Boolean(selectedNode)} onClose={() => setSelectedNode(null)} />
          </div>
        )}
      </div>
    </Page>
  );
});
