import { useState, useEffect, useCallback } from 'react';
import { AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import ChartShell from './ChartShell';
import PeriodFilter from './PeriodFilter';
import ChartLoading, { ChartEmpty, ChartError } from './ChartStates';
import ChartTooltipPanel, { ChartLegend } from './ChartTooltip';
import { axisProps, gridProps, lineCursor } from './chartTheme';
import { levelSeries, LEVEL_COLORS, DIRECT_BONUS_COLOR } from './levelColors';

// `direct` carries every referral-bonus type (DIRECT_BONUS, _L2, _L3).
const SERIES = [
  ...levelSeries(),
  { key: 'direct', color: DIRECT_BONUS_COLOR },
];

// Axis labels only (tooltips keep the exact amounts). One decimal so ticks
// like 1,500 and 4,500 don't round to a misleading "2k"/"5k", and millions
// read as "1.05M" rather than "1050k".
const compactTick = (v) => (v >= 1e6 ? `${+(v / 1e6).toFixed(2)}M` : v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : v);

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  const fmt = (v) => Rs + Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });
  return (
    <ChartTooltipPanel
      title={label}
      rows={payload.filter((p) => p.value > 0).map((p) => ({
        label: String(p.dataKey).toUpperCase(),
        value: fmt(p.value),
        color: p.color,
      }))}
    />
  );
};

// Grouped legend; the tooltip names each level exactly.
const LEGEND = [
  { label: `Level income (L1–L${SERIES.length - 1})`, color: `linear-gradient(90deg, ${LEVEL_COLORS.slice(0, 4).join(', ')})` },
  { label: 'Direct', color: DIRECT_BONUS_COLOR },
];

export default function ReferralIncomeChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/user/referral-income?period=${period}`);
      setData(res.data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => { load(); }, [load]);

  return (
    <ChartShell
      title="Referral Income by Level"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No referral income yet" /> : (
        <>
          <ResponsiveContainer width="100%" height={240}>
            <AreaChart data={data} margin={{ top: 8, right: 8, left: -10, bottom: 0 }}>
              <defs>
                {SERIES.map(({ key, color }) => (
                  <linearGradient key={key} id={`grad-ref-${key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" style={{ stopColor: color, stopOpacity: 0.22 }} />
                    <stop offset="100%" style={{ stopColor: color, stopOpacity: 0 }} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid {...gridProps} />
              <XAxis
                {...axisProps}
                dataKey="date"
                tickFormatter={(d) => d.slice(5)}
                minTickGap={16}
              />
              <YAxis
                {...axisProps}
                width={48}
                tickFormatter={compactTick}
              />
              <Tooltip content={<CustomTooltip />} cursor={lineCursor} />
              {SERIES.map(({ key, color }) => (
                <Area
                  key={key}
                  type="monotone"
                  dataKey={key}
                  stackId="1"
                  stroke={color}
                  fill={`url(#grad-ref-${key})`}
                  strokeWidth={1.5}
                  isAnimationActive={false}
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
          <ChartLegend items={LEGEND} />
        </>
      )}
    </ChartShell>
  );
}
