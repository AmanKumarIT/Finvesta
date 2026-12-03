import { useState, useEffect, useCallback } from 'react';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, BarChart, Bar, CartesianGrid } from 'recharts';
import api from '../../lib/api';
import Rs from '../../lib/rupee';
import ChartShell from './ChartShell';
import PeriodFilter from './PeriodFilter';
import ChartLoading, { ChartEmpty, ChartError } from './ChartStates';
import ChartTooltipPanel, { ChartLegend } from './ChartTooltip';
import { CHART, axisProps, gridProps, lineCursor, barCursor } from './chartTheme';
import { levelSeries, DIRECT_BONUS_COLOR } from './levelColors';

// ═══════════════════════════════════════════
// Shared tooltip
// ═══════════════════════════════════════════
// hideZero: drop zero-value rows. Used by Commission Overview, whose 22 series
// (L1..L21 + direct) would otherwise overflow the card and clip the last rows.
const MultiTooltip = ({ active, payload, label, hideZero = false }) => {
  if (!active || !payload?.length) return null;
  const rows = hideZero ? payload.filter((p) => Number(p.value) > 0) : payload;
  const fmt = (v) => typeof v === 'number' ? (v >= 1000 ? `${(v/1000).toFixed(1)}k` : v.toLocaleString('en-IN', { minimumFractionDigits: 2 })) : v;
  return (
    <ChartTooltipPanel
      title={label}
      rows={rows.map((p) => ({
        label: <span className="capitalize">{String(p.name || p.dataKey).replace(/_/g, ' ')}</span>,
        value: p.dataKey === 'users' || p.dataKey === 'new_users' || p.dataKey === 'total_users' ? p.value : Rs + fmt(p.value),
        color: p.color,
      }))}
    />
  );
};

const legendLabel = (value) => String(value).replace(/_/g, ' ');

const tickDate = (d) => d.slice(5);
const tickThousands = (v) => v >= 1000 ? `${(v/1000).toFixed(0)}k` : v;

// ═══════════════════════════════════════════
// Admin: Platform Growth (users + revenue)
// ═══════════════════════════════════════════
const GROWTH_SERIES = [
  { key: 'users', name: 'New Users', color: CHART.blue, axis: 'left' },
  { key: 'revenue', name: 'Deposit Revenue', color: CHART.primary, axis: 'right' },
];

export function AdminGrowthChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/admin/platform-growth?period=${period}`);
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
      title="Platform Growth"
      description="New users (left axis) and deposit revenue (right axis)"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No growth data" /> : (
        <>
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={data} margin={{ top: 8, right: 4, left: -10, bottom: 0 }} barGap={2}>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="date" tickFormatter={tickDate} {...axisProps} minTickGap={16} />
              <YAxis yAxisId="left" {...axisProps} width={44} />
              <YAxis yAxisId="right" orientation="right" {...axisProps} width="auto" tickFormatter={tickThousands} />
              <Tooltip content={<MultiTooltip />} cursor={barCursor} />
              {GROWTH_SERIES.map((s) => (
                <Bar
                  key={s.key}
                  yAxisId={s.axis}
                  dataKey={s.key}
                  name={s.name}
                  fill={s.color}
                  radius={[3, 3, 0, 0]}
                  maxBarSize={12}
                  isAnimationActive={false}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
          <ChartLegend items={GROWTH_SERIES.map((s) => ({ label: legendLabel(s.name), color: s.color }))} />
        </>
      )}
    </ChartShell>
  );
}

// ═══════════════════════════════════════════
// Admin: Deposits vs Withdrawals (Cash Flow)
// ═══════════════════════════════════════════
const CASHFLOW_SERIES = [
  { key: 'deposits', name: 'Deposits', color: CHART.success, grad: 'depGrad' },
  { key: 'withdrawals', name: 'Approved Withdrawals', color: CHART.danger, grad: 'wdGrad' },
];

export function CashFlowChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/admin/deposits-vs-withdrawals?period=${period}`);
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
      title="Deposits vs Withdrawals"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No cash flow data" /> : (
        <>
          <ResponsiveContainer width="100%" height={220}>
            <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <defs>
                {CASHFLOW_SERIES.map((s) => (
                  <linearGradient key={s.grad} id={s.grad} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" style={{ stopColor: s.color, stopOpacity: 0.22 }} />
                    <stop offset="100%" style={{ stopColor: s.color, stopOpacity: 0 }} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="date" tickFormatter={tickDate} {...axisProps} minTickGap={16} />
              <YAxis {...axisProps} width="auto" tickFormatter={tickThousands} />
              <Tooltip content={<MultiTooltip />} cursor={lineCursor} />
              {CASHFLOW_SERIES.map((s) => (
                <Area
                  key={s.key}
                  type="monotone"
                  dataKey={s.key}
                  name={s.name}
                  stroke={s.color}
                  fill={`url(#${s.grad})`}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
          <ChartLegend items={CASHFLOW_SERIES.map((s) => ({ label: legendLabel(s.name), color: s.color }))} />
        </>
      )}
    </ChartShell>
  );
}

// ═══════════════════════════════════════════
// Admin: ROI Distribution Over Time
// ═══════════════════════════════════════════
export function RoiDistributionChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/admin/roi-distribution?period=${period}`);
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
      title="ROI Distribution"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No ROI data" /> : (
        <>
          <ResponsiveContainer width="100%" height={200}>
            <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="roiDistGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" style={{ stopColor: CHART.sun, stopOpacity: 0.22 }} />
                  <stop offset="100%" style={{ stopColor: CHART.sun, stopOpacity: 0 }} />
                </linearGradient>
              </defs>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="date" tickFormatter={tickDate} {...axisProps} minTickGap={16} />
              <YAxis {...axisProps} width="auto" tickFormatter={tickThousands} />
              <Tooltip content={<MultiTooltip />} cursor={lineCursor} />
              <Area
                type="monotone"
                dataKey="roi_paid"
                name="ROI Paid"
                stroke={CHART.sun}
                fill="url(#roiDistGrad)"
                strokeWidth={2}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
          <ChartLegend items={[{ label: 'ROI Paid', color: CHART.sun }]} />
        </>
      )}
    </ChartShell>
  );
}

// ═══════════════════════════════════════════
// Admin: User Growth (Cumulative)
// ═══════════════════════════════════════════
export function UserGrowthChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/admin/user-growth?period=${period}`);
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
      title="User Growth"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No user data" /> : (
        <>
          <ResponsiveContainer width="100%" height={200}>
            <AreaChart data={data} margin={{ top: 8, right: 8, left: -10, bottom: 0 }}>
              <defs>
                <linearGradient id="userGrowthGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" style={{ stopColor: CHART.blue, stopOpacity: 0.22 }} />
                  <stop offset="100%" style={{ stopColor: CHART.blue, stopOpacity: 0 }} />
                </linearGradient>
              </defs>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="date" tickFormatter={tickDate} {...axisProps} minTickGap={16} />
              <YAxis {...axisProps} width={44} />
              <Tooltip content={<MultiTooltip />} cursor={lineCursor} />
              <Area
                type="monotone"
                dataKey="total_users"
                name="Total Users"
                stroke={CHART.blue}
                fill="url(#userGrowthGrad)"
                strokeWidth={2}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
          <ChartLegend items={[{ label: 'Total Users', color: CHART.blue }]} />
        </>
      )}
    </ChartShell>
  );
}

// ═══════════════════════════════════════════
// Admin: Commission Overview (by level, daily)
// ═══════════════════════════════════════════
// `direct` carries every referral-bonus type (DIRECT_BONUS, _L2, _L3).
const COMMISSION_SERIES = [
  ...levelSeries(),
  { key: 'direct', color: DIRECT_BONUS_COLOR },
];

const commissionName = (key) => (key === 'direct' ? 'Direct Bonus' : `L${key.slice(1)} Commission`);

export function CommissionOverviewChart() {
  const [data, setData] = useState([]);
  const [period, setPeriod] = useState('30d');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await api.get(`/graphs/admin/commission-overview?period=${period}`);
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
      title="Commission Overview"
      description="Daily level commission and direct bonus, stacked"
      right={<PeriodFilter value={period} onChange={(p) => setPeriod(p)} />}
    >
      {loading ? <ChartLoading /> :
       error ? <ChartError onRetry={load} /> :
       data.length === 0 ? <ChartEmpty message="No commission data" /> : (
        <>
          <ResponsiveContainer width="100%" height={240}>
            <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <defs>
                {COMMISSION_SERIES.map(({ key, color }) => (
                  <linearGradient key={key} id={`grad-comm-${key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={color} stopOpacity={0.25} />
                    <stop offset="100%" stopColor={color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid {...gridProps} />
              <XAxis dataKey="date" tickFormatter={tickDate} {...axisProps} minTickGap={16} />
              <YAxis {...axisProps} width="auto" tickFormatter={tickThousands} />
              <Tooltip content={<MultiTooltip hideZero />} cursor={lineCursor} />
              {COMMISSION_SERIES.map(({ key, color }) => (
                <Area
                  key={key}
                  type="monotone"
                  dataKey={key}
                  name={commissionName(key)}
                  stackId="1"
                  stroke={color}
                  fill={`url(#grad-comm-${key})`}
                  strokeWidth={1.5}
                  isAnimationActive={false}
                />
              ))}
            </AreaChart>
          </ResponsiveContainer>
          <ChartLegend items={COMMISSION_SERIES.map(({ key, color }) => ({ label: legendLabel(commissionName(key)), color }))} />
        </>
      )}
    </ChartShell>
  );
}
