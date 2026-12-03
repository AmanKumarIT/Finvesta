/**
 * @file Shared accessible member-detail dialog.
 * Extracted from Referrals.jsx so the tree, search, and insights views all open
 * the same modal. Built on the shadcn Dialog, which supplies Escape-to-close,
 * focus trapping, and focus-return.
 */
import { useRef } from 'react';
import { CheckCircle2, Lock, ShieldAlert } from 'lucide-react';
import Rs from '../../../lib/rupee';
import { getInitials, formatMoney } from '../model/formatters';
import { levelStyle } from '../model/levelStyles';
import { memberBadge } from '../model/networkInsights';
import { cn } from '@/lib/utils';
import { DataList, Notice, StatusBadge } from '@/components/system';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';

// memberBadge decides the label; this maps it onto token tones + an icon so
// the status never relies on colour alone.
const BADGE_TONE = {
  'ID inactive': ['danger', ShieldAlert],
  active: ['success', CheckCircle2],
  locked: ['neutral', Lock],
};

function MemberDetailBody({ user }) {
  const level = user.level || 1;
  const s = levelStyle(level);
  const badge = memberBadge(user);
  const [variant, Icon] = BADGE_TONE[badge.aria] || ['neutral', Lock];

  const items = [
    user.email && { key: 'email', label: 'Email', value: <span className="break-all">{user.email}</span> },
    user.created_at && {
      key: 'joined',
      label: 'Joined',
      value: new Date(user.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
    },
    {
      key: 'principal',
      label: 'Principal',
      value: <span className="num font-semibold text-success">{Rs}{formatMoney(user.wallet?.principal_balance)}</span>,
    },
    user.children?.length > 0 && { key: 'directs', label: 'Direct Refs', value: <span className="num">{user.children.length}</span> },
    {
      key: 'status',
      label: 'Status',
      value: <StatusBadge status={badge.aria} label={badge.label} variant={variant} icon={Icon} className="normal-case" />,
    },
  ];

  return (
    <>
      <DialogHeader className="items-center pr-0 text-center">
        <span className={cn('mb-1 rounded-full px-2.5 py-1 text-2xs font-semibold tracking-widest text-white uppercase', s.badge)}>
          Level {level}
        </span>
        <span className={cn('flex size-16 items-center justify-center rounded-full text-xl font-semibold text-white ring-2', s.bg, s.ring)} aria-hidden="true">
          {getInitials(user.full_name)}
        </span>
        <DialogTitle className="mt-2 max-w-full text-center break-words">{user.full_name}</DialogTitle>
        <DialogDescription className="font-mono text-xs">{user.referral_code || '-'}</DialogDescription>
      </DialogHeader>

      <div className="rounded-xl border border-border bg-inset px-4 py-1">
        <DataList items={items} />
      </div>

      {/* Spelled out, because "ID Inactive" is the state that costs the
          viewer money and the reason is not otherwise visible anywhere. */}
      {user.id_gated && user.id_active === false && (
        <Notice tone="danger">
          You earn no referral bonus or level income from this member until they upload a shopping
          bill and our team approves it.
        </Notice>
      )}
    </>
  );
}

export default function MemberDetailModal({ user, isOpen, onClose }) {
  const open = Boolean(isOpen && user);
  // Parents clear `user` the moment the dialog closes; keep the last member
  // rendered so the exit animation doesn't flash an empty sheet.
  const lastUserRef = useRef(user);
  if (user) lastUserRef.current = user;
  const shown = user || lastUserRef.current;
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-sm" aria-label={shown ? `Member details: ${shown.full_name}` : undefined}>
        {shown ? <MemberDetailBody user={shown} /> : null}
        <DialogFooter>
          <Button className="w-full" size="lg" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
