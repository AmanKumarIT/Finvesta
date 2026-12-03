import { SegmentedControl } from '@/components/system';

const PERIODS = [
  { label: '7D', value: '7d' },
  { label: '30D', value: '30d' },
  { label: '90D', value: '90d' },
  { label: 'All', value: 'all' },
];

export default function PeriodFilter({ value, onChange }) {
  return <SegmentedControl size="sm" ariaLabel="Chart period" options={PERIODS} value={value} onChange={onChange} />;
}
