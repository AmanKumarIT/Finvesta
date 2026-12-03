/**
 * @file Search + filter across the whole downline. Find any member by name,
 * code or email (and filter active/inactive); clicking a result opens detail.
 * Essential once the tree is too large to scan by eye.
 */
import { useId, useMemo, useState } from 'react';
import { CheckCircle2, ChevronRight, Lock, Search, SearchX, ShieldAlert, X } from 'lucide-react';
import { getInitials } from '../model/formatters';
import { memberBadge } from '../model/networkInsights';
import { SegmentedControl, EmptyState } from '@/components/system';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

const FILTERS = ['all', 'active', 'inactive'];
// Result rows show the same effective state the filter uses (memberBadge), so
// an ID-inactive member listed under "Inactive" never wears a green tick.
const STATE_TONE = {
  'ID inactive': { cls: 'text-danger', Icon: ShieldAlert },
  active: { cls: 'text-success', Icon: CheckCircle2 },
  locked: { cls: 'text-subtle-foreground', Icon: Lock },
};
const FILTER_OPTIONS = FILTERS.map((f) => ({ value: f, label: f.charAt(0).toUpperCase() + f.slice(1) }));

export default function MemberSearch({ nodeMap = {}, onSelectMember }) {
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const all = useMemo(() => Object.values(nodeMap), [nodeMap]);
  const inputId = useId();

  const results = useMemo(() => {
    const term = q.trim().toLowerCase();
    let list = all;
    // Filter on the EFFECTIVE state — whether the viewer earns from them —
    // not on principal alone. An ID-inactive member pays their upline nothing,
    // so hiding them from the "inactive" filter would hide exactly the people
    // a sponsor needs to chase.
    if (filter === 'active') list = list.filter((n) => memberBadge(n).earning);
    else if (filter === 'inactive') list = list.filter((n) => !memberBadge(n).earning);
    if (term) {
      list = list.filter((n) =>
        (n.full_name || '').toLowerCase().includes(term) ||
        (n.referral_code || '').toLowerCase().includes(term) ||
        (n.email || '').toLowerCase().includes(term));
    }
    return list.slice().sort((a, b) => a.level - b.level).slice(0, 40);
  }, [all, q, filter]);

  const showResults = q.trim() !== '' || filter !== 'all';

  return (
    <section className="surface min-w-0 p-5 sm:p-6">
      <label htmlFor={inputId} className="mb-2 block text-base font-semibold tracking-tight text-foreground">
        Find a member
      </label>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          id={inputId}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search members by name, code, email…"
          aria-label="Search members"
          className={cn('pl-10', q && 'pr-11')}
        />
        {q && (
          <button
            type="button"
            onClick={() => setQ('')}
            aria-label="Clear search"
            className="absolute top-1/2 right-1 flex size-9 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      <SegmentedControl
        className="mt-3"
        size="sm"
        fullWidth
        ariaLabel="Filter members"
        options={FILTER_OPTIONS}
        value={filter}
        onChange={setFilter}
      />
      {showResults && (
        <div className="-mx-2 mt-3 max-h-80 overflow-y-auto border-t border-border pt-2">
          {results.length === 0 ? (
            <EmptyState compact icon={SearchX} title="No members match." />
          ) : (
            <ul className="divide-y divide-border">
              {results.map((n) => {
                const badge = memberBadge(n);
                const { cls: stateCls, Icon: StateIcon } = STATE_TONE[badge.aria] || STATE_TONE.locked;
                return (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => onSelectMember?.(n.id)}
                      className="flex min-h-12 w-full min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary-soft text-2xs font-semibold text-primary" aria-hidden="true">
                        {getInitials(n.full_name)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-baseline gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">{n.full_name}</span>
                          <span className="shrink-0 text-2xs font-semibold text-subtle-foreground">L{n.level}</span>
                        </span>
                        <span className="block truncate font-mono text-2xs text-muted-foreground">{n.referral_code}</span>
                      </span>
                      <span title={badge.label} className={cn('inline-flex shrink-0 items-center gap-1 text-2xs font-semibold whitespace-nowrap', stateCls)}>
                        <StateIcon className="size-3.5" aria-hidden="true" />
                        <span className="sr-only sm:not-sr-only">{badge.label}</span>
                      </span>
                      <ChevronRight className="size-4 shrink-0 text-subtle-foreground" aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
