/**
 * @file Ranks the user's "legs" (each direct referral roots a leg) by team
 * principal, with size/active/depth and a concentration warning. The natural
 * unit of MLM analysis.
 */
import { AlertTriangle, ChevronRight, Network } from 'lucide-react';
import Rs from '../../../lib/rupee';
import { getInitials, formatMoney } from '../model/formatters';
import { Badge } from '@/components/ui/badge';
import { IconTile } from '@/components/system';

export default function LegLeaderboard({ legs = [], maxLegShare = 0, onSelectMember }) {
  if (legs.length === 0) return null;
  const top = legs[0].principal || 1;
  const concentrated = legs.length > 1 && maxLegShare > 0.6;

  return (
    <section className="surface flex min-w-0 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-5 sm:p-6">
        <div className="flex min-w-0 items-center gap-3">
          <IconTile icon={Network} tone="primary" />
          <h3 className="text-base font-semibold tracking-tight text-foreground">
            Your legs <span className="num font-normal text-muted-foreground">({legs.length})</span>
          </h3>
        </div>
        {concentrated && (
          <Badge variant="warning">
            <AlertTriangle aria-hidden="true" />
            <span className="num">{Math.round(maxLegShare * 100)}%</span> one leg
          </Badge>
        )}
      </div>
      <ol className="divide-y divide-border">
        {legs.map((leg, i) => (
          <li key={leg.id}>
            <button
              type="button"
              onClick={() => onSelectMember?.(leg.id)}
              className="flex w-full min-w-0 items-center gap-3 px-4 py-3.5 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none sm:px-5"
            >
              <span className="num w-5 shrink-0 text-center text-xs font-semibold text-subtle-foreground">{i + 1}</span>
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-soft text-2xs font-semibold text-primary" aria-hidden="true">
                {getInitials(leg.name)}
              </span>
              <span className="min-w-0 flex-1">
                {/* Phones: amount on its own line under the name, rather than
                    clipping the name to a few letters. Side by side from sm. */}
                <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:justify-between sm:gap-3">
                  <span className="min-w-0 truncate text-sm font-medium text-foreground">{leg.name}</span>
                  <span className="num shrink-0 text-sm font-semibold whitespace-nowrap text-success">{Rs}{formatMoney(leg.principal, { decimals: 0 })}</span>
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  <span className="num">{leg.teamSize}</span> member{leg.teamSize > 1 ? 's' : ''} · <span className="num">{leg.activeMembers}</span> active · depth <span className="num">{leg.depth}</span>
                </span>
                <span className="mt-2 block h-1 overflow-hidden rounded-full bg-elevated" aria-hidden="true">
                  <span className="block h-full rounded-full bg-primary" style={{ width: `${Math.max(3, (leg.principal / top) * 100)}%` }} />
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
