/**
 * @file The "Insights" tab — composes the network-analysis components over the
 * shared downline data. Owns member-selection so any card can open the detail
 * modal. All compute happens once in networkInsights; these are presentational.
 */
import { useMemo, useState } from 'react';
import { Lightbulb } from 'lucide-react';
import { useDownlineTree } from '../api/useDownlineTree';
import { computeNetworkInsights } from '../model/networkInsights';
import NetworkIntelligence from './NetworkIntelligence';
import UnlockSimulator from './UnlockSimulator';
import LegLeaderboard from './LegLeaderboard';
import GrowthTimeline from './GrowthTimeline';
import InactivityRadar from './InactivityRadar';
import MemberDetailModal from './MemberDetailModal';
import ReferralErrorBoundary from './ReferralErrorBoundary';
import { EmptyState, ErrorState } from '@/components/system';
import { Skeleton } from '@/components/ui/skeleton';

function InsightsSkeleton() {
  return (
    <div className="space-y-5" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading</span>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <Skeleton className="h-56 rounded-2xl" />
        <div className="space-y-2.5">
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
          <Skeleton className="h-16 rounded-xl" />
        </div>
      </div>
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-72 rounded-xl" />
        <Skeleton className="h-72 rounded-xl" />
      </div>
    </div>
  );
}

export default function InsightsView() {
  const { roots, nodeMap, data, isLoading, isError, refetch } = useDownlineTree();
  const [selectedId, setSelectedId] = useState(null);

  const insights = useMemo(
    () => computeNetworkInsights({ roots, nodeMap, data }),
    [roots, nodeMap, data],
  );

  if (isLoading) {
    return <InsightsSkeleton />;
  }

  if (isError) {
    return (
      <div className="surface">
        <ErrorState title="Couldn't load your network insights." onRetry={() => refetch()} />
      </div>
    );
  }

  if (insights.total === 0) {
    return (
      <div className="surface px-4">
        <EmptyState
          icon={Lightbulb}
          title="No insights yet"
          description="Once you have referrals, this tab analyses your network — health, strongest legs, reactivation targets, and earnings to unlock."
        />
      </div>
    );
  }

  const selected = selectedId ? nodeMap[selectedId] : null;

  return (
    <ReferralErrorBoundary>
      <div className="space-y-5 lg:space-y-6">
        <NetworkIntelligence healthScore={insights.healthScore} metrics={insights.metrics} insights={insights.insights} />
        {/* Two independent columns on desktop: the leg list is far taller than
            the unlock card, and paired rows left a tall hole beneath it. */}
        <div className="grid items-start gap-5 lg:grid-cols-2 lg:gap-6">
          <div className="flex min-w-0 flex-col gap-4 lg:gap-5">
            <UnlockSimulator unlock={insights.unlock} directCount={insights.directCount} unlocked={insights.unlocked} maxLevel={insights.maxLevel} />
            <GrowthTimeline timeline={insights.timeline} joinedLast30={insights.joinedLast30} total={insights.total} />
          </div>
          <div className="flex min-w-0 flex-col gap-4 lg:gap-5">
            <LegLeaderboard legs={insights.legs} maxLegShare={insights.maxLegShare} onSelectMember={setSelectedId} />
            <InactivityRadar inactive={insights.inactive} total={insights.total} onSelectMember={setSelectedId} />
          </div>
        </div>
        <MemberDetailModal user={selected} isOpen={Boolean(selected)} onClose={() => setSelectedId(null)} />
      </div>
    </ReferralErrorBoundary>
  );
}
