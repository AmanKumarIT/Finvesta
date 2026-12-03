/**
 * @file Network growth over time (cumulative members + per-month joins),
 * derived from each member's created_at. Lets users read momentum at a glance.
 */
import { useId } from 'react';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import ChartShell from '@/components/charts/ChartShell';
import ChartTooltipPanel from '@/components/charts/ChartTooltip';
import { CHART, axisProps, gridProps, lineCursor } from '@/components/charts/chartTheme';

function formatMonth(key) {
  // "2026-06" -> "Jun '26"
  const [y, m] = key.split('-');
  const d = new Date(Number(y), Number(m) - 1, 1);
  return `${d.toLocaleString('en-US', { month: 'short' })} '${y.slice(2)}`;
}

function GrowthTooltip({ active, payload }) {
  if (!active || !payload || !payload.length) return null;
  const p = payload[0].payload;
  return (
    <ChartTooltipPanel
      title={p.label}
      rows={[
        { label: 'Total members', value: p.total, color: CHART.primary },
        { label: 'Joined', value: `+${p.joined}` },
      ]}
    />
  );
}

export default function GrowthTimeline({ timeline = [], joinedLast30 = 0, total = 0 }) {
  const gradientId = `gGrow-${useId().replace(/:/g, '')}`;
  if (timeline.length < 2) return null;
  const data = timeline.map((t) => ({ ...t, label: formatMonth(t.month) }));

  return (
    <ChartShell
      title="Network growth"
      description="Cumulative members by month"
      right={(
        <span className="text-xs text-muted-foreground">
          <span className="num font-semibold text-foreground">+{joinedLast30}</span> in 30 days · <span className="num font-semibold text-foreground">{total}</span> total
        </span>
      )}
    >
      <div className="h-[200px] w-full lg:h-[240px]">
        <ResponsiveContainer>
          <AreaChart data={data} margin={{ top: 5, right: 8, left: -4, bottom: 0 }}>
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={CHART.primary} stopOpacity={0.35} />
                <stop offset="100%" stopColor={CHART.primary} stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid {...gridProps} />
            <XAxis dataKey="label" {...axisProps} />
            <YAxis {...axisProps} allowDecimals={false} width={32} />
            <Tooltip content={<GrowthTooltip />} cursor={lineCursor} />
            <Area type="monotone" dataKey="total" stroke={CHART.primary} strokeWidth={2} fill={`url(#${gradientId})`} isAnimationActive={false} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </ChartShell>
  );
}
