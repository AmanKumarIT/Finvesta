import {
  Activity, BadgeCheck, BatteryWarning, Info, LockOpen, Scale, Share2,
  TrendingDown, TrendingUp, Trophy, UserX,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Notice } from '@/components/system';

// Insight tones from the analytics engine → Notice tones.
const TONE = {
  critical: 'danger',
  warning: 'warning',
  positive: 'success',
  info: 'info',
};

// The engine names icons by their old Material Symbols ids.
const ICONS = {
  share: Share2,
  lock_open: LockOpen,
  person_off: UserX,
  balance: Scale,
  trophy: Trophy,
  trending_down: TrendingDown,
  trending_up: TrendingUp,
  verified: BadgeCheck,
  battery_alert: BatteryWarning,
};

function scoreMeta(score) {
  if (score >= 80) return { label: 'Excellent', color: 'text-success', bar: 'bg-success' };
  if (score >= 60) return { label: 'Strong', color: 'text-info', bar: 'bg-info' };
  if (score >= 40) return { label: 'Developing', color: 'text-warning', bar: 'bg-warning' };
  return { label: 'Needs attention', color: 'text-danger', bar: 'bg-danger' };
}

function MetricBar({ label, value, hint }) {
  const color = value >= 67 ? 'bg-success' : value >= 34 ? 'bg-warning' : 'bg-danger';
  return (
    <div className="min-w-0">
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{label}</span>
        <span className="num text-sm font-semibold text-muted-foreground">{value}</span>
      </div>
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        className="h-1.5 overflow-hidden rounded-full bg-elevated"
      >
        <div className={cn('h-full rounded-full', color)} style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}

export default function NetworkIntelligence({ healthScore, metrics = [], insights = [] }) {
  const meta = scoreMeta(healthScore);
  return (
    <div className={cn('grid gap-5', insights.length > 0 && 'lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]')}>
      {/* Score + metrics */}
      <section className="surface-hero flex min-w-0 flex-col p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <Activity className="size-4 text-primary" aria-hidden="true" />
          <h3 className="eyebrow">Network Health</h3>
        </div>
        {/* flex-1 + centring: beside a tall insight list the card stretches, so
            the score block sits in the middle instead of leaving a void below. */}
        <div className="mt-4 flex flex-1 flex-col gap-6 sm:flex-row sm:items-center sm:gap-8 lg:gap-10">
          <div className="flex shrink-0 items-end gap-3 sm:flex-col sm:items-start sm:gap-1">
            <p className="leading-none">
              <span className={cn('num font-display text-6xl font-medium tracking-[-0.03em] lg:text-[3.75rem]', meta.color)}>{healthScore}</span>
              <span className="num ml-1 text-sm text-subtle-foreground">/ 100</span>
            </p>
            <span className={cn('pb-1 text-sm font-semibold sm:pb-0', meta.color)}>{meta.label}</span>
          </div>
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-x-6 gap-y-4 min-[400px]:grid-cols-2 lg:gap-y-7">
            {metrics.map((m) => (
              <MetricBar key={m.key} label={m.label} value={m.value} hint={m.hint} />
            ))}
          </div>
        </div>
      </section>

      {insights.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2.5">
          {insights.map((c) => (
            <Notice key={c.id} tone={TONE[c.tone] || 'info'} icon={ICONS[c.icon] || Info} title={c.title}>
              {c.detail}
            </Notice>
          ))}
        </div>
      )}
    </div>
  );
}
