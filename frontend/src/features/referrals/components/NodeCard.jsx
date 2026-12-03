/**
 * @file Shared presentational node card for the referral graph.
 * Used as the React Flow custom node in the canvas; designed so the compact
 * tree can adopt it too. Pure presentation — no data fetching, no layout math.
 *
 * Footprint stays 176px wide and ~84px tall: the canvas lays the tree out with
 * d3-hierarchy using those dimensions (NODE_W / NODE_H), so the card must keep
 * to them.
 *
 * `status` (optional) is a memberBadge() result; without it the card falls back
 * to isActive.
 */
import { CheckCircle2, Crown, Lock, ShieldAlert, Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import Rs from '../../../lib/rupee';
import { getInitials, formatMoney } from '../model/formatters';
import { levelStyle } from '../model/levelStyles';

export default function NodeCard({
  name,
  level,
  referralCode,
  principalBalance,
  isActive,
  isRoot = false,
  selected = false,
  directCount,
  status,
}) {
  const s = levelStyle(level);
  const state = status?.aria || (isActive ? 'active' : 'locked');
  const statusLabel = status?.label || (isActive ? 'Active' : 'Locked');
  const StatusIcon = state === 'ID inactive' ? ShieldAlert : state === 'active' ? CheckCircle2 : Lock;
  const statusTone = state === 'ID inactive'
    ? 'bg-danger-soft text-danger'
    : state === 'active' ? 'bg-success-soft text-success' : 'bg-neutral-soft text-subtle-foreground';

  return (
    <div
      className={cn(
        'w-[176px] rounded-xl border px-2.5 py-2.5 shadow-[var(--shadow-card)] transition-[border-color,box-shadow] duration-150',
        isRoot ? 'border-brand-sun/40 bg-elevated' : 'bg-surface',
        selected
          ? 'border-primary ring-2 ring-primary/60'
          : isRoot
            ? null
            : cn('border-border-strong hover:border-primary/50'),
      )}
    >
      <div className="flex items-center gap-2">
        <div
          aria-hidden="true"
          className={cn(
            'relative flex size-8 shrink-0 items-center justify-center rounded-full text-2xs font-semibold tracking-wide',
            isRoot ? 'bg-brand-sun text-primary-foreground' : cn(s.bg, 'text-white ring-1', `${s.ring}/40`),
          )}
        >
          {isRoot ? <Crown className="size-4" aria-hidden="true" /> : getInitials(name)}
        </div>
        <div className="min-w-0 flex-1">
          <p title={isRoot ? 'You' : name} className="truncate text-[0.75rem] leading-tight font-semibold text-foreground">
            {isRoot ? 'You' : name}
          </p>
          <p className="mt-0.5 truncate font-mono text-[0.625rem] text-muted-foreground">{referralCode || '—'}</p>
        </div>
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2">
        {/* Level + status share the footer so the name line gets the width. */}
        <span className="flex shrink-0 items-center gap-1.5">
          <span
            className={cn(
              'inline-flex h-[1.125rem] items-center rounded-md px-1.5 text-[0.5625rem] font-semibold tracking-[0.08em] uppercase',
              isRoot ? 'border border-brand-sun/30 bg-warning-soft text-brand-sun' : cn(s.badge, 'text-white'),
            )}
          >
            {isRoot ? 'Root' : `L${level}`}
          </span>
          {!isRoot && (
            <span
              title={statusLabel}
              className={cn('flex size-[1.125rem] shrink-0 items-center justify-center rounded-full', statusTone)}
            >
              <StatusIcon className="size-3" aria-hidden="true" />
              <span className="sr-only">{statusLabel}</span>
            </span>
          )}
        </span>
        {isRoot ? (
          directCount != null && (
            <span className="inline-flex items-center gap-1 text-[0.625rem] text-muted-foreground">
              <Users className="size-3" aria-hidden="true" />
              <span className="num">{directCount}</span> direct
            </span>
          )
        ) : (
          <span className="num min-w-0 truncate text-2xs font-semibold text-foreground">
            {Rs}
            {formatMoney(principalBalance, { decimals: 0 })}
          </span>
        )}
      </div>
    </div>
  );
}
