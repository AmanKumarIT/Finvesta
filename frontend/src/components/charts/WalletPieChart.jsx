import { useState, useEffect, useCallback } from 'react';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import ChartShell from './ChartShell';
import ChartLoading, { ChartEmpty, ChartError } from './ChartStates';
import ChartTooltipPanel from './ChartTooltip';
import { CHART } from './chartTheme';

const COLORS = [
  { key: 'principal', color: CHART.blue, label: 'Principal' },
  { key: 'roi', color: CHART.primary, label: 'ROI' },
  { key: 'referral', color: CHART.violet, label: 'Referral' },
];

const CustomTooltip = ({ active, payload }) => {
  if (!active || !payload?.length) return null;
  const item = payload[0];
  return (
    <ChartTooltipPanel
      rows={[{
        label: item.name,
        value: `${Rs}${item.value.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
        color: item.payload.fill,
      }]}
    />
  );
};

export default function WalletPieChart() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get('/graphs/user/wallet-distribution');
      setData(res.data);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const fmt = (v) => Rs + parseFloat(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const total = data ? data.principal + data.roi + data.referral : 0;

  const pieData = data ? COLORS.map(c => ({
    name: c.label,
    value: data[c.key],
    fill: c.color,
  })).filter(d => d.value > 0) : [];

  return (
    <ChartShell title="Wallet Distribution">
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       total === 0 ? <ChartEmpty message="No balance yet" /> : (
        <div className="flex flex-col items-center gap-4 px-2 sm:flex-row sm:items-center sm:gap-6">
          <div className="relative w-full max-w-[11rem] shrink-0 sm:w-[42%]">
            <ResponsiveContainer width="100%" height={168}>
              <PieChart>
                <Pie
                  data={pieData}
                  cx="50%"
                  cy="50%"
                  innerRadius={48}
                  outerRadius={72}
                  paddingAngle={3}
                  dataKey="value"
                  animationDuration={400}
                  stroke="none"
                >
                  {pieData.map((entry, i) => (
                    <Cell key={i} fill={entry.fill} />
                  ))}
                </Pie>
                <Tooltip content={<CustomTooltip />} />
              </PieChart>
            </ResponsiveContainer>
          </div>
          <dl className="w-full min-w-0 flex-1">
            {COLORS.map((c) => (
              <div key={c.key} className="flex min-w-0 items-center justify-between gap-3 border-b border-border py-2.5">
                <dt className="flex items-center gap-2 text-sm text-muted-foreground">
                  <span className="size-2.5 shrink-0 rounded-sm" style={{ background: c.color }} aria-hidden="true" />
                  {c.label}
                </dt>
                <dd className="num min-w-0 text-right text-sm font-semibold break-words text-foreground">{fmt(data?.[c.key])}</dd>
              </div>
            ))}
            <div className="flex min-w-0 items-center justify-between gap-3 pt-3">
              <dt className="eyebrow">Total</dt>
              <dd className="num min-w-0 text-right text-base font-semibold break-words text-foreground">{fmt(total)}</dd>
            </div>
          </dl>
        </div>
      )}
    </ChartShell>
  );
}
