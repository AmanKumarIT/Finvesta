import { useState, useEffect, useCallback } from 'react';
import { AreaChart, Area, CartesianGrid, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import ChartShell from './ChartShell';
import PeriodFilter from './PeriodFilter';
import ChartLoading, { ChartEmpty, ChartError } from './ChartStates';
import ChartTooltipPanel from './ChartTooltip';
import { CHART, axisProps, gridProps, lineCursor } from './chartTheme';

// Axis labels only (tooltips keep the exact amounts). One decimal so ticks
// like 1,500 and 4,500 don't round to a misleading "2k"/"5k", and millions
// read as "1.05M" rather than "1050k".
const compactTick = (v) => (v >= 1e6 ? `${+(v / 1e6).toFixed(2)}M` : v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : v);

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <ChartTooltipPanel
      title={label}
      rows={[{
        label: 'Earnings',
        value: `${Rs}${payload[0].value.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
        color: CHART.primary,
      }]}
    />
  );
};

export default function EarningsLineChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/user/earnings-growth?period=${period}`);
      setData(res.data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => { load(); }, [load]);

  const handlePeriodChange = useCallback((p) => setPeriod(p), []);

  return (
    <ChartShell
      title="Earnings Growth"
      right={<PeriodFilter value={period} onChange={handlePeriodChange} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No earnings yet" /> : (
        <ResponsiveContainer width="100%" height={220}>
          <AreaChart data={data} margin={{ top: 8, right: 8, left: -10, bottom: 0 }}>
            <defs>
              <linearGradient id="earningsGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" style={{ stopColor: CHART.primary, stopOpacity: 0.28 }} />
                <stop offset="100%" style={{ stopColor: CHART.primary, stopOpacity: 0 }} />
              </linearGradient>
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
            <Area
              type="monotone"
              dataKey="earnings"
              stroke={CHART.primary}
              strokeWidth={2}
              fill="url(#earningsGrad)"
              activeDot={{ r: 4, strokeWidth: 0, fill: CHART.primary }}
              animationDuration={400}
            />
          </AreaChart>
        </ResponsiveContainer>
      )}
    </ChartShell>
  );
}
