/**
 * Shared Recharts styling so every chart reads as one system.
 * Colours are CSS tokens, so core members get the gold variant automatically.
 */
export const CHART = {
  primary: 'var(--chart-1)',
  blue: 'var(--chart-2)',
  sun: 'var(--chart-3)',
  violet: 'var(--chart-4)',
  rose: 'var(--chart-5)',
  success: 'var(--success)',
  danger: 'var(--danger)',
  grid: 'var(--chart-grid)',
  axis: 'var(--chart-axis)',
};

/** Spread onto <XAxis>/<YAxis>. */
export const axisProps = {
  tick: { fontSize: 10.5, fill: 'var(--chart-axis)', fontFamily: 'Geist, sans-serif' },
  axisLine: false,
  tickLine: false,
};

/** Spread onto <CartesianGrid>. */
export const gridProps = {
  stroke: 'var(--chart-grid)',
  strokeDasharray: '3 4',
  vertical: false,
};

export const lineCursor = { stroke: 'var(--border-strong)', strokeWidth: 1 };
export const barCursor = { fill: 'var(--accent)' };
