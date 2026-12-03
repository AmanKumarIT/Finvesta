/**
 * @file Mobile-friendly indented-outline rendering of the downline tree.
 * Replaces the horizontal node-tree on small screens so the network is a single
 * vertical scroll (no two-axis panning). Collapsed by default; expand per row.
 */
import { useState, useMemo, memo } from 'react';
import { ChevronDown, ChevronRight, CheckCircle2, Lock, ShieldAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getInitials } from '../model/formatters';
import { levelStyle } from '../model/levelStyles';
import { memberBadge } from '../model/networkInsights';

// Same effective state the desktop tree chip shows (memberBadge), so phone and
// desktop never disagree about whether a member earns the viewer anything.
const STATE_TONE = {
  'ID inactive': { cls: 'text-danger', Icon: ShieldAlert },
  active: { cls: 'text-success', Icon: CheckCircle2 },
  locked: { cls: 'text-subtle-foreground', Icon: Lock },
};

const OutlineNode = memo(function OutlineNode({ user, level, onSelect }) {
  const [expanded, setExpanded] = useState(false);
  const hasChildren = user.children?.length > 0;
  const s = levelStyle(level);
  const initials = useMemo(() => getInitials(user.full_name), [user.full_name]);
  const badge = useMemo(() => memberBadge(user), [user]);
  const { cls: stateCls, Icon: StateIcon } = STATE_TONE[badge.aria] || STATE_TONE.locked;

  return (
    <div>
      <div className="flex items-center gap-1">
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? `Collapse ${user.full_name}'s downline` : `Expand ${user.full_name}'s downline`}
            aria-expanded={expanded}
            className="flex size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {expanded
              ? <ChevronDown className="size-4" aria-hidden="true" />
              : <ChevronRight className="size-4" aria-hidden="true" />}
          </button>
        ) : (
          <span className="w-10 shrink-0" aria-hidden="true" />
        )}
        <button
          type="button"
          onClick={() => onSelect(user, level)}
          aria-label={`Member ${user.full_name}, level ${level}, ${badge.aria}`}
          className={cn(
            'flex min-h-11 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none',
            !badge.earning && 'opacity-75',
          )}
        >
          <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-full text-2xs font-semibold text-white ring-1', s.bg, `${s.ring}/40`)}>
            {initials}
          </span>
          <span className="min-w-0 flex-1">
            <span title={user.full_name} className="block truncate text-sm leading-tight font-medium text-foreground">{user.full_name}</span>
            <span className="mt-0.5 block truncate font-mono text-2xs text-muted-foreground">L{level} · {user.referral_code || '—'}</span>
          </span>
          <span title={badge.label} className={cn('shrink-0', stateCls)}>
            <StateIcon className="size-3.5" aria-hidden="true" />
            <span className="sr-only">{badge.label}</span>
          </span>
          {hasChildren && (
            <span className="num min-w-5 shrink-0 rounded-full bg-elevated px-1.5 py-0.5 text-center text-2xs font-semibold text-muted-foreground">
              {user.children.length}
            </span>
          )}
        </button>
      </div>
      {hasChildren && expanded && (
        <div className="ml-5 border-l border-border pl-2">
          {user.children.map((child) => (
            <OutlineNode key={child.id} user={child} level={level + 1} onSelect={onSelect} />
          ))}
        </div>
      )}
    </div>
  );
});

export default function OutlineTree({ roots = [], onSelect }) {
  return (
    <div className="relative">
      {roots.map((u) => (
        <OutlineNode key={u.id} user={u} level={1} onSelect={onSelect} />
      ))}
    </div>
  );
}
