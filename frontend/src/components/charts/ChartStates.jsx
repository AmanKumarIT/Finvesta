import { BarChart3, AlertCircle, RefreshCw } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';

export default function ChartLoading() {
  return (
    <div className="flex h-48 items-end gap-2 px-2" aria-busy="true">
      <span className="sr-only">Loading chart</span>
      {[40, 65, 50, 80, 60, 90, 70].map((h, i) => (
        <Skeleton key={i} className="flex-1 rounded-md" style={{ height: `${h}%` }} />
      ))}
    </div>
  );
}

export function ChartEmpty({ message = 'No data available' }) {
  return (
    <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
      <BarChart3 className="size-6" aria-hidden="true" />
      <p className="text-sm">{message}</p>
    </div>
  );
}

export function ChartError({ onRetry }) {
  return (
    <div role="alert" className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
      <AlertCircle className="size-6 text-danger" aria-hidden="true" />
      <p className="text-sm">Failed to load chart</p>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw /> Retry
        </Button>
      )}
    </div>
  );
}
