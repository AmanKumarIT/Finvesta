/**
 * @file Surfaces inactive members (principal below the active threshold),
 * sorted by how close they are to reactivating — your highest-leverage
 * follow-ups, since inactive members earn the upline nothing.
 */
import { CheckCircle2, ChevronRight, UserX } from 'lucide-react';
import Rs from '../../../lib/rupee';
import { getInitials, formatMoney } from '../model/formatters';
import { IconTile } from '@/components/system';

export default function InactivityRadar({ inactive = [], total = 0, onSelectMember }) {
  if (inactive.length === 0) {
    return (
      <section className="surface flex min-w-0 items-center gap-3 p-5 sm:p-6">
        <IconTile icon={CheckCircle2} tone="success" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Everyone's active</p>
          <p className="text-sm text-muted-foreground">All <span className="num">{total}</span> members meet the active-principal threshold.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="surface flex min-w-0 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-5 sm:p-6">
        <div className="flex min-w-0 items-center gap-3">
          <IconTile icon={UserX} tone="danger" />
          <h3 className="text-base font-semibold tracking-tight text-foreground">
            Reactivation targets <span className="num font-normal text-muted-foreground">({inactive.length})</span>
          </h3>
        </div>
        <span className="ml-auto text-xs text-subtle-foreground">needed to reactivate →</span>
      </div>
      <ul className="max-h-80 divide-y divide-border overflow-y-auto">
        {inactive.map((m) => (
          <li key={m.id}>
            <button
              type="button"
              onClick={() => onSelectMember?.(m.id)}
              className="flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none sm:px-5"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-elevated text-2xs font-semibold text-muted-foreground" aria-hidden="true">
                {getInitials(m.name)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate text-sm font-medium text-foreground">{m.name}</span>
                  <span className="shrink-0 text-2xs font-semibold text-subtle-foreground">L{m.level}</span>
                </span>
                <span className="block text-xs text-muted-foreground">
                  Principal <span className="num">{Rs}{formatMoney(m.principal, { decimals: 0 })}</span>
                </span>
              </span>
              <span className="num shrink-0 text-sm font-semibold whitespace-nowrap text-warning" title="More principal needed to become active">
                +{Rs}{formatMoney(m.toReactivate, { decimals: 0 })}
              </span>
              <ChevronRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
