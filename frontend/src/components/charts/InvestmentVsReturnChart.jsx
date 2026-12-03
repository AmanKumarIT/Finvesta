import { useState, useEffect, useCallback } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell } from 'recharts';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import ChartShell from './ChartShell';
import ChartLoading, { ChartEmpty, ChartError } from './ChartStates';
import ChartTooltipPanel from './ChartTooltip';
import { CHART, axisProps, barCursor } from './chartTheme';

const CustomTooltip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  return (
    <ChartTooltipPanel
      rows={[{
        label,
        value: `${Rs}${payload[0].value.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
        color: payload[0].payload?.fill ?? payload[0].fill,
      }]}
    />
  );
};

export default function InvestmentVsReturnChart() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get('/graphs/user/investment-vs-returns');
      setData(res.data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const fmt = (v) => Rs + parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });

  const chartData = data ? [
    { name: 'Invested', value: data.total_invested, fill: CHART.blue },
    { name: 'Earned', value: data.total_earned, fill: CHART.primary },
  ] : [];

  const roi = data && data.total_invested > 0
    ? ((data.total_earned / data.total_invested) * 100).toFixed(1)
    : '0.0';

  return (
    <ChartShell title="Investment vs Returns">
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       !data || (data.total_invested === 0 && data.total_earned === 0) ? <ChartEmpty message="No investment data" /> : (
        <div>
          <dl className="mx-2 mb-4 grid grid-cols-1 divide-y divide-border rounded-lg border border-border bg-inset sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            <div className="flex min-w-0 items-center justify-between gap-3 px-3 py-2.5 sm:block sm:text-center">
              <dt className="flex shrink-0 items-center gap-1.5 sm:justify-center text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                <span className="size-2 rounded-sm" style={{ background: CHART.blue }} aria-hidden="true" />
                Invested
              </dt>
              <dd className="num min-w-0 text-right text-sm font-semibold break-words sm:mt-1 sm:text-center text-foreground sm:text-base">{fmt(data.total_invested)}</dd>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-3 px-3 py-2.5 sm:block sm:text-center">
              <dt className="flex shrink-0 items-center gap-1.5 sm:justify-center text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                <span className="size-2 rounded-sm" style={{ background: CHART.primary }} aria-hidden="true" />
                Earned
              </dt>
              <dd className="num min-w-0 text-right text-sm font-semibold break-words sm:mt-1 sm:text-center text-success sm:text-base">{fmt(data.total_earned)}</dd>
            </div>
            <div className="flex min-w-0 items-center justify-between gap-3 px-3 py-2.5 sm:block sm:text-center">
              <dt className="shrink-0 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">ROI</dt>
              <dd className="num min-w-0 text-right text-sm font-semibold break-words sm:mt-1 sm:text-center text-brand-sun sm:text-base">{roi}%</dd>
            </div>
          </dl>
          <ResponsiveContainer width="100%" height={132}>
            <BarChart data={chartData} margin={{ top: 0, right: 20, left: 20, bottom: 0 }} barCategoryGap="30%">
              <XAxis
                {...axisProps}
                dataKey="name"
              />
              <YAxis hide />
              <Tooltip content={<CustomTooltip />} cursor={barCursor} />
              <Bar dataKey="value" radius={[6, 6, 0, 0]} maxBarSize={72} animationDuration={400}>
                {chartData.map((entry, i) => (
                  <Cell key={i} fill={entry.fill} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </ChartShell>
  );
}
