import Rs from '../../lib/rupee';
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../lib/api';
import toast from 'react-hot-toast';
import {
  BarChart3, Check, ChevronLeft, ChevronRight, Crown, History, KeyRound, Loader2,
  Search, ShieldCheck, Trash2, User as UserIcon, Users, Zap,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  describePrincipalChange, raiseOutsideTopup, RAISE_NEEDS_TOPUP, defaultPrincipalMode, topupCutBlockedHint,
} from '@/lib/adminPrincipal';
import ConfirmDialog from '@/components/system/confirm-dialog';
import {
  Page, PageHeader, Section, DataList, EmptyState, PageLoader, SegmentedControl,
  Field, NativeSelect, Meter, Notice,
} from '@/components/system';
import { BlurFade } from '@/components/ui/blur-fade';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';

/* ── Local presentation helpers ───────────────────────────────────────── */

function MemberAvatar({ core, size = 'md' }) {
  const Icon = core ? Crown : UserIcon;
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-xl border',
        size === 'lg' ? 'size-12' : 'size-10',
        core ? 'border-warning/25 bg-warning-soft text-warning' : 'border-border bg-primary-soft text-primary',
      )}
    >
      <Icon className={size === 'lg' ? 'size-5' : 'size-[1.125rem]'} aria-hidden="true" />
    </span>
  );
}

function CoreBadge({ label = 'Core' }) {
  return (
    <Badge variant="core">
      <Crown aria-hidden="true" />
      {label}
    </Badge>
  );
}

function SpecialBadge({ label = 'Special' }) {
  return (
    <Badge variant="info">
      <Zap aria-hidden="true" />
      {label}
    </Badge>
  );
}

export default function AdminUsers() {
  const navigate = useNavigate();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const requestSeq = useRef(0);
  const [pagination, setPagination] = useState({ page: 1, pages: 1, total: 0 });
  const [selectedUser, setSelectedUser] = useState(null);
  const [editMode, setEditMode] = useState(null); // 'profile' | 'wallet'
  const [formData, setFormData] = useState({});
  const [walletSaving, setWalletSaving] = useState(false);
  const [newPassword, setNewPassword] = useState('');
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [showPromoteModal, setShowPromoteModal] = useState(null);
  const [promoting, setPromoting] = useState(false);
  const [filter, setFilter] = useState('all'); // 'all' | 'core' | 'regular' | 'special'
  const [showSpecialModal, setShowSpecialModal] = useState(null);
  const [specialForm, setSpecialForm] = useState({ rate_percent: 10, duration_days: 30 });
  const [specialBusy, setSpecialBusy] = useState(false);
  // Members with a deposit funded in the last 24h — the only cards that get
  // an "Old RoI" button.
  const [recentDepositIds, setRecentDepositIds] = useState(() => new Set());
  const [oldRoiBusy, setOldRoiBusy] = useState(null);

  // Presentation only: keep the last opened record so a dialog's content stays
  // rendered during its close animation (the state itself is already null).
  const lastSelectedRef = useRef(null);
  const lastPromoteRef = useRef(null);
  const lastSpecialRef = useRef(null);
  if (selectedUser) lastSelectedRef.current = selectedUser;
  if (showPromoteModal) lastPromoteRef.current = showPromoteModal;
  if (showSpecialModal) lastSpecialRef.current = showSpecialModal;
  const detailUser = selectedUser || lastSelectedRef.current;

  // In-app confirmation for one-way actions (replaces the browser's plain
  // OK / Cancel box): { title, description, confirmLabel, tone, run }.
  const [ask, setAsk] = useState(null);
  const [askBusy, setAskBusy] = useState(false);
  const lastAsk = useRef(null);
  if (ask) lastAsk.current = ask;
  const askView = ask || lastAsk.current;
  const runAsk = async () => {
    if (!ask) return;
    setAskBusy(true);
    try {
      await ask.run();
    } finally {
      setAskBusy(false);
      setAsk(null);
    }
  };

  // "Name (CODE)" for a confirmation, so the admin sees who it applies to.
  const memberLabel = (userId) => {
    const u = users.find((x) => x.id === userId) || (selectedUser?.id === userId ? selectedUser : null);
    if (!u) return 'This member';
    return u.referral_code ? `${u.full_name} (${u.referral_code})` : u.full_name;
  };
  const promoteUser = showPromoteModal || lastPromoteRef.current;
  const specialUser = showSpecialModal || lastSpecialRef.current;

  // Debounce typing so we don't fire a request per keystroke, and jump back
  // to page 1 once the term settles.
  useEffect(() => {
    const t = setTimeout(() => {
      setSearch(searchInput.trim());
      setPagination((p) => (p.page === 1 ? p : { ...p, page: 1 }));
    }, 300);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    loadUsers();
  }, [pagination.page, search]);

  useEffect(() => {
    loadRecentDepositors();
  }, []);

  const loadRecentDepositors = async () => {
    try {
      const { data } = await api.get('/admin/deposits/recent');
      setRecentDepositIds(new Set((data.deposits || []).map((d) => d.user.id)));
    } catch {
      // Non-fatal: the page still works, those cards just carry no Old RoI button.
    }
  };

  const loadUsers = async () => {
    const seq = ++requestSeq.current;
    try {
      // `params` URL-encodes the term — a literal "+" in an email or phone
      // number would otherwise decode to a space on the server.
      const { data } = await api.get('/admin/users', {
        params: { page: pagination.page, limit: 15, search },
      });
      if (seq !== requestSeq.current) return; // superseded by a newer request
      setUsers(data.users);
      setPagination(data.pagination);
    } catch (err) {
      if (seq === requestSeq.current) toast.error('Failed to load users');
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  const loadUserDetails = async (userId) => {
    try {
      const { data } = await api.get(`/admin/users/${userId}`);
      setSelectedUser(data);
      setFormData({
        full_name: data.full_name,
        email: data.email,
        phone: data.phone,
        role: data.role,
        principal_balance: data.wallet?.principal_balance || 0,
        roi_balance: data.wallet?.roi_balance || 0,
        referral_balance: data.wallet?.referral_balance || 0,
        reason: '',
        // Top-up by default. "Recalculate 3X cycle" creates no deposit and
        // pays no referral bonus, so it must be picked on purpose: as the
        // default for members with a running cycle (8-14 Oct 2026) it turned
        // new money added by admin into principal no upline was ever paid on.
        // Typing a CUT on a member with a running cycle pre-selects
        // Recalculate (defaultPrincipalMode) until the admin picks a mode by
        // hand: the server refuses a Top-up-mode cut on a 3X member.
        principal_mode: 'TOPUP',
        principal_mode_touched: false,
        override_cap: false,
      });
    } catch (err) {
      toast.error('Failed to load user details');
    }
  };

  const handleUpdateProfile = async () => {
    try {
      await api.put(`/admin/users/${selectedUser.id}`, {
        full_name: formData.full_name,
        email: formData.email,
        phone: formData.phone,
        role: formData.role,
      });
      toast.success('Profile updated');
      setEditMode(null);
      loadUsers();
      loadUserDetails(selectedUser.id);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Update failed');
    }
  };

  // Sends ONLY the balances the admin changed, each with the value the admin
  // was looking at (`expected`). The server leaves untouched balances alone
  // and refuses (409) a change to a balance that moved after this form was
  // loaded — e.g. an ROI withdrawal approved in the meantime — instead of
  // silently putting the old figure back.
  const WALLET_FIELDS = ['principal_balance', 'roi_balance', 'referral_balance'];
  const principalChanged = () => {
    const loaded = selectedUser?.wallet?.principal_balance ?? 0;
    return Number(formData.principal_balance) !== Number(loaded);
  };
  // How far the wallet principal sits below its 3X cycles (an earlier
  // Correction lowered the wallet but not the cycle). '0.00' normally.
  const cycleShortfall = () => Number(selectedUser?.three_x_cycle?.shortfall || 0);
  // Re-sync: Recalculate picked with the principal left as it is, on a member
  // whose wallet sits below its cycles, and NOTHING else edited — a save that
  // only touches ROI or referral must never rebase (or quietly close) the
  // running cycle as a side effect. The server then rebases the running cycle
  // onto the current wallet.
  const otherBalanceChanged = () => ['roi_balance', 'referral_balance'].some(
    (f) => Number(formData[f]) !== Number(selectedUser?.wallet?.[f] ?? 0)
  );
  const principalResync = () => (
    formData.principal_mode === 'RECALCULATE' && cycleShortfall() > 0 && !principalChanged() && !otherBalanceChanged()
  );

  // Helper text under "Principal change is" when "Recalculate 3X cycle" is
  // picked. Figures come from GET /admin/users/:id → three_x_cycle.
  const recalcHint = () => {
    if (formData.principal_mode !== 'RECALCULATE') return null;
    const tx = selectedUser?.three_x_cycle;
    if (!tx || !(Number(tx.open_cycles) > 0)) {
      return 'This member has no running 3X cycle to recalculate. Use Top-up to start a new cycle, or Correction.';
    }
    const minTotal = Number(tx.finished_cycle_principal || 0) + Number(tx.legacy_principal || 0);
    return (
      <>
        Running 3X cycle principal <span className="num">{Rs}{formatAmount(tx.open_cycle_principal)}</span>
        {' '}(finished cycles <span className="num">{Rs}{formatAmount(tx.finished_cycle_principal)}</span>,
        legacy <span className="num">{Rs}{formatAmount(tx.legacy_principal)}</span>).
        {' '}For lowering principal or re-syncing the cycle only — a raise is always a Top-up.
        {' '}The lower principal replaces the running cycle: its ceiling becomes 3× the new amount,
        ROI already paid (<span className="num">{Rs}{formatAmount(tx.open_total_received)}</span>) still counts,
        and the new daily ROI applies from the next run.
        {Number(tx.open_cycles) > 1 && ' With several running cycles, the cut comes out of the newest cycle first (down to 0), then the one before it.'}
        {principalLowered() && ' The amount taken out is recorded as a principal withdrawal; uplines keep their referral bonus.'}
        {' '}Lowest total allowed: <span className="num">{Rs}{formatAmount(minTotal)}</span>.
        {cycleShortfall() > 0 && (
          <>
            {' '}The principal is <span className="num">{Rs}{formatAmount(tx.shortfall)}</span> below its 3X cycles
            (an earlier correction). Saving in Recalculate makes the running cycle follow the principal — with an
            unchanged amount and no other balance edited, Save re-syncs the cycle.
          </>
        )}
      </>
    );
  };

  // Since 15 Oct 2026 every principal cut, in any mode, is also booked as an
  // approved principal withdrawal; the uplines' direct income is never touched.
  const principalLowered = () => (
    principalChanged() && Number(formData.principal_balance) < Number(selectedUser?.wallet?.principal_balance ?? 0)
  );
  const LOWERED_NOTE = 'The amount taken out is recorded as a principal withdrawal; uplines keep their referral bonus.';
  // A Top-up-mode cut on a member under the 3X cap: the server saves it as
  // Recalculate / Correction (19 Oct 2026); say so under the mode select.
  const topupCutBlocked = () => topupCutBlockedHint(
    formData.principal_mode, selectedUser?.wallet?.principal_balance, formData.principal_balance,
    selectedUser?.three_x_cycle, formData.override_cap,
  );
  const principalModeHint = () => (
    formData.principal_mode === 'RECALCULATE' ? recalcHint() : topupCutBlocked() || (principalLowered() ? LOWERED_NOTE : null)
  );

  const handleUpdateWallet = async () => {
    if (walletSaving) return;
    const loaded = selectedUser.wallet || {};
    const payload = { reason: formData.reason, expected: {} };
    for (const field of WALLET_FIELDS) {
      const before = loaded[field] ?? '0';
      if (Number(formData[field]) === Number(before)) continue;
      payload[field] = String(formData[field] ?? '').trim();
      payload.expected[field] = String(before);
    }
    if (principalResync()) {
      // Unchanged principal, sent anyway so the server re-syncs the running
      // 3X cycle to it (still guarded by the usual 409 stale check).
      const before = loaded.principal_balance ?? '0';
      payload.principal_balance = String(before);
      payload.expected.principal_balance = String(before);
    }
    if (payload.principal_balance !== undefined) payload.principal_mode = formData.principal_mode || 'TOPUP';
    if (formData.override_cap) payload.override_cap = true;

    if (!WALLET_FIELDS.some((f) => payload[f] !== undefined)) {
      toast('No balance was changed');
      setEditMode(null);
      return;
    }

    setWalletSaving(true);
    try {
      const { data } = await api.put(`/admin/users/${selectedUser.id}/wallet`, payload);
      const pc = data?.principal_change;
      // Top-up, cut (booked as a principal withdrawal), correction and 3X
      // recalculation fragments — see lib/adminPrincipal.
      const parts = describePrincipalChange(pc, { Rs, fmt: formatAmount });
      toast.success(parts.length ? `Wallet updated: ${parts.join('; ')}` : 'Wallet updated', { duration: 6000 });
      // Server-side notes (e.g. principal below the active minimum, a cycle
      // closed because it was already paid in full, a Top-up-mode cut saved
      // as Recalculate / Correction).
      (pc?.warnings || []).forEach((w) => toast(w, { duration: 10000 }));
      setEditMode(null);
      loadUserDetails(selectedUser.id);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Update failed', { duration: 8000 });
      // The balances moved under this form: reload so the admin starts from
      // the live figures.
      if (err.response?.status === 409) loadUserDetails(selectedUser.id);
    } finally {
      setWalletSaving(false);
    }
  };

  const handleDeleteUser = (userId) => setAsk({
    title: 'Delete this member?',
    description: `${memberLabel(userId)} will be deleted permanently and their direct referrals will move up to their sponsor. This cannot be undone.`,
    confirmLabel: 'Delete member',
    tone: 'danger',
    run: () => deleteUser(userId),
  });

  const deleteUser = async (userId) => {
    try {
      const { data } = await api.delete(`/admin/users/${userId}`);
      toast.success(
        data?.reattached_referrals > 0
          ? `User deleted — ${data.reattached_referrals} direct referral(s) moved up to their sponsor`
          : 'User deleted'
      );
      setSelectedUser(null);
      loadUsers();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Delete failed');
    }
  };

  const handleResetPassword = async () => {
    if (!newPassword || newPassword.length < 6) {
      toast.error('Password must be at least 6 characters');
      return;
    }
    try {
      const { data } = await api.put(`/admin/users/${selectedUser.id}/reset-password`, { newPassword });
      toast.success(data.message || 'Password reset successfully');
      setNewPassword('');
      setShowResetPassword(false);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Password reset failed');
    }
  };

  const formatAmount = (val) => parseFloat(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2 });

  const handlePromoteCore = async (userId) => {
    setPromoting(true);
    try {
      const { data } = await api.post(`/admin/users/${userId}/promote-core`);
      toast.success(data.message);
      setShowPromoteModal(null);
      loadUsers();
      if (selectedUser?.id === userId) loadUserDetails(userId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Promotion failed');
    } finally {
      setPromoting(false);
    }
  };

  const handleDemoteCore = (userId) => setAsk({
    title: 'Remove core member status?',
    description: `${memberLabel(userId)} will no longer be a core member.`,
    confirmLabel: 'Remove core status',
    tone: 'danger',
    run: () => demoteCore(userId),
  });

  const demoteCore = async (userId) => {
    try {
      const { data } = await api.post(`/admin/users/${userId}/demote-core`);
      toast.success(data.message);
      loadUsers();
      if (selectedUser?.id === userId) loadUserDetails(userId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Demotion failed');
    }
  };

  // One press, no reason and no confirm step — see CapService.quickGrantLegacyRoi.
  // Switches this member's FUTURE deposits to the old uncapped ROI engine; the
  // deposit they just made keeps the policy it was already stamped with.
  const handleOldRoi = async (userId) => {
    setOldRoiBusy(userId);
    try {
      await api.post(`/admin/users/${userId}/legacy-roi-quick-grant`);
      setUsers((list) => list.map((u) => (u.id === userId ? { ...u, legacy_roi_override: true } : u)));
      toast.success('Switched to Old ROI');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to switch to Old ROI');
    } finally {
      setOldRoiBusy(null);
    }
  };

  const openSpecialModal = (user) => {
    setSpecialForm({
      rate_percent: user.special_roi_rate ? parseFloat(user.special_roi_rate) : 10,
      duration_days: user.special_roi_duration_days ? parseInt(user.special_roi_duration_days, 10) : 30,
    });
    setShowSpecialModal(user);
  };

  const handleEnableSpecial = async (userId) => {
    const rate = parseFloat(specialForm.rate_percent);
    const days = parseInt(specialForm.duration_days, 10);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 100) {
      toast.error('Rate must be between 0 and 100%');
      return;
    }
    if (!Number.isFinite(days) || days < 1) {
      toast.error('Duration must be at least 1 day');
      return;
    }
    setSpecialBusy(true);
    try {
      await api.post(`/admin/users/${userId}/special-roi`, { rate_percent: rate, duration_days: days });
      toast.success('Special ROI enabled');
      setShowSpecialModal(null);
      loadUsers();
      if (selectedUser?.id === userId) loadUserDetails(userId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to enable Special ROI');
    } finally {
      setSpecialBusy(false);
    }
  };

  const handleDisableSpecial = (userId) => setAsk({
    title: 'Disable Special ROI?',
    description: `${memberLabel(userId)}: the active cycle is cancelled and the member returns to the standard daily ROI.`,
    confirmLabel: 'Disable Special ROI',
    tone: 'danger',
    run: () => disableSpecial(userId),
  });

  const disableSpecial = async (userId) => {
    try {
      await api.delete(`/admin/users/${userId}/special-roi`);
      toast.success('Special ROI disabled');
      loadUsers();
      if (selectedUser?.id === userId) loadUserDetails(userId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to disable Special ROI');
    }
  };

  const cycleProgressLabel = (cycle) => {
    if (!cycle) return null;
    const daysPaid = parseInt(cycle.days_paid ?? 0, 10);
    const duration = parseInt(cycle.duration_days ?? 30, 10);
    const rate = cycle.rate_percent ? parseFloat(cycle.rate_percent) : 10;
    return `Cycle #${cycle.cycle_number} · Day ${daysPaid}/${duration} · ${rate}% · ${Rs}${formatAmount(cycle.total_paid)} / ${Rs}${formatAmount(cycle.total_target)}`;
  };

  const filteredUsers = users.filter((u) => {
    if (filter === 'core') return u.is_core_member;
    if (filter === 'special') return u.is_special_roi;
    if (filter === 'regular') return !u.is_core_member && !u.is_special_roi;
    return true;
  });

  const coreCount = users.filter((u) => u.is_core_member).length;
  const specialCount = users.filter((u) => u.is_special_roi).length;

  if (loading) {
    return <PageLoader className="max-w-[90rem]" />;
  }

  /* Row quick actions — identical controls in the table and the mobile cards. */
  const renderQuickActions = (user, itemClassName) => (
    <>
      {recentDepositIds.has(user.id) && (
        user.legacy_roi_override ? (
          <Badge variant="neutral" className={cn('h-8 rounded-md px-2.5 text-xs', itemClassName)}>
            <Check aria-hidden="true" />
            Old ROI
          </Badge>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => handleOldRoi(user.id)}
            disabled={oldRoiBusy === user.id}
            className={itemClassName}
          >
            {oldRoiBusy === user.id
              ? <Loader2 className="animate-spin" aria-hidden="true" />
              : <History aria-hidden="true" />}
            Old ROI
          </Button>
        )
      )}
      {user.is_special_roi ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => handleDisableSpecial(user.id)}
          className={cn('text-danger hover:bg-danger-soft hover:text-danger', itemClassName)}
        >
          Remove Special
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => openSpecialModal(user)}
          className={cn('text-info hover:text-info', itemClassName)}
        >
          <Zap aria-hidden="true" />
          Special ROI
        </Button>
      )}
      {user.is_core_member ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => handleDemoteCore(user.id)}
          className={cn('text-danger hover:bg-danger-soft hover:text-danger', itemClassName)}
        >
          Remove Core
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setShowPromoteModal(user)}
          className={cn('text-warning hover:text-warning', itemClassName)}
        >
          <Crown aria-hidden="true" />
          Promote
        </Button>
      )}
    </>
  );

  const specialPreview = (() => {
    const rate = parseFloat(specialForm.rate_percent);
    const days = parseInt(specialForm.duration_days, 10);
    if (!Number.isFinite(rate) || !Number.isFinite(days) || days < 1 || rate <= 0) return 'Enter a valid rate and duration';
    return `≈ ${(rate / days).toFixed(4)}% per day on live principal · ${rate}% total over ${days} days`;
  })();

  return (
    <Page width="wide">
      <BlurFade>
        <PageHeader
          eyebrow="Admin · Members"
          title="User Management"
          description="Search members, review balances and manage Core, Special ROI and Old ROI status."
          actions={
            <>
              {coreCount > 0 && <CoreBadge label={`${coreCount} Core`} />}
              {specialCount > 0 && <SpecialBadge label={`${specialCount} Special`} />}
              <Badge variant="neutral">
                <Users aria-hidden="true" />
                <span className="num">{pagination.total}</span> users
              </Badge>
            </>
          }
        />
      </BlurFade>

      {/* Search + filters */}
      <div className="mb-4 flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="relative w-full xl:max-w-md">
          <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            type="text"
            aria-label="Search users"
            placeholder="Search by name, email, phone, or code..."
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            className="pl-10"
          />
        </div>
        <SegmentedControl
          ariaLabel="Filter users"
          className="flex w-full sm:inline-flex sm:w-auto sm:self-start xl:self-auto max-sm:[&_[role=tab]]:flex-1 max-sm:[&_[role=tab]]:px-2 max-sm:[&_svg]:hidden"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All Users' },
            { value: 'core', label: 'Core', icon: Crown },
            { value: 'special', label: 'Special', icon: Zap },
            { value: 'regular', label: 'Regular' },
          ]}
        />
      </div>

      {filteredUsers.length === 0 ? (
        <div className="surface">
          <EmptyState
            icon={Users}
            title="No users to show"
            description={search ? 'No members match this search on the current page.' : 'No members match this filter on the current page.'}
          />
        </div>
      ) : (
        <>
          {/* Desktop / tablet: table */}
          <div className="surface hidden overflow-hidden min-[87.5rem]:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Member</TableHead>
                  <TableHead>Code</TableHead>
                  <TableHead className="text-right">Principal</TableHead>
                  <TableHead className="text-right">ROI</TableHead>
                  <TableHead className="text-right">Referral</TableHead>
                  <TableHead className="pr-4 text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredUsers.map((user) => {
                  const isSelected = selectedUser?.id === user.id;
                  return (
                    <TableRow
                      key={user.id}
                      data-state={isSelected ? 'selected' : undefined}
                      onClick={() => loadUserDetails(user.id)}
                      className={cn(
                        'cursor-pointer',
                        isSelected && 'shadow-[inset_3px_0_0_var(--color-primary)]',
                      )}
                    >
                      <TableCell className="max-w-[22rem] pl-4 whitespace-normal">
                        <div className="flex min-w-0 items-center gap-3">
                          <MemberAvatar core={user.is_core_member} />
                          <div className="min-w-0">
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <span className="truncate font-semibold text-foreground" title={user.full_name}>{user.full_name}</span>
                              {user.is_core_member && <CoreBadge />}
                              {user.is_special_roi && <SpecialBadge />}
                            </div>
                            <p className="truncate text-xs text-muted-foreground" title={user.email}>{user.email}</p>
                            {user.is_special_roi && user.special_roi_cycle && (
                              <p className="num mt-1 text-2xs font-medium break-words text-info">
                                {cycleProgressLabel(user.special_roi_cycle)}
                              </p>
                            )}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <p className="font-mono text-xs text-primary">{user.referral_code}</p>
                        <p className="text-2xs text-muted-foreground"><span className="num">{user.referralCount}</span> referrals</p>
                      </TableCell>
                      <TableCell className="text-right">
                        {user.wallet ? <span className="num font-semibold text-foreground">{Rs}{formatAmount(user.wallet.principal_balance)}</span> : <span className="text-subtle-foreground">—</span>}
                      </TableCell>
                      <TableCell className="text-right">
                        {user.wallet ? <span className="num font-semibold text-success">{Rs}{formatAmount(user.wallet.roi_balance)}</span> : <span className="text-subtle-foreground">—</span>}
                      </TableCell>
                      <TableCell className="text-right">
                        {user.wallet ? <span className="num font-semibold text-brand-sun">{Rs}{formatAmount(user.wallet.referral_balance)}</span> : <span className="text-subtle-foreground">—</span>}
                      </TableCell>
                      <TableCell className="pr-4" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-1.5">
                          {renderQuickActions(user)}
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Open details for ${user.full_name}`}
                            onClick={() => loadUserDetails(user.id)}
                          >
                            <ChevronRight aria-hidden="true" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          {/* Mobile: record cards */}
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 min-[87.5rem]:hidden">
            {filteredUsers.map((user) => {
              const isSelected = selectedUser?.id === user.id;
              return (
                <li key={user.id} className="min-w-0">
                  <div
                    onClick={() => loadUserDetails(user.id)}
                    className={cn(
                      'surface flex h-full cursor-pointer flex-col p-4 transition-colors hover:bg-elevated',
                      isSelected && 'border-primary/50',
                      user.is_core_member && !isSelected && 'border-warning/25',
                    )}
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <MemberAvatar core={user.is_core_member} />
                      <div className="min-w-0 flex-1">
                        <p className="line-clamp-2 text-sm font-semibold break-words text-foreground" title={user.full_name}>{user.full_name}</p>
                        <p className="truncate text-xs text-muted-foreground" title={user.email}>{user.email}</p>
                        {(user.is_core_member || user.is_special_roi) && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {user.is_core_member && <CoreBadge />}
                            {user.is_special_roi && <SpecialBadge />}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                        <p className="font-mono text-xs text-primary">{user.referral_code}</p>
                        <p className="text-2xs text-muted-foreground"><span className="num">{user.referralCount}</span> referrals</p>
                      </div>
                    </div>

                    {user.wallet && (
                      <dl className="mt-3 grid grid-cols-1 gap-1.5 border-t border-border pt-3 min-[440px]:grid-cols-3 min-[440px]:gap-2">
                        {[
                          { label: 'Principal', value: user.wallet.principal_balance, tone: 'text-foreground' },
                          { label: 'ROI', value: user.wallet.roi_balance, tone: 'text-success' },
                          { label: 'Referral', value: user.wallet.referral_balance, tone: 'text-brand-sun' },
                        ].map((w) => (
                          <div key={w.label} className="flex min-w-0 items-baseline justify-between gap-3 min-[440px]:block">
                            <dt className="eyebrow">{w.label}</dt>
                            <dd className={cn('num text-sm font-semibold break-all min-[440px]:mt-1 min-[440px]:text-xs', w.tone)}>{Rs}{formatAmount(w.value)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}

                    {user.is_special_roi && user.special_roi_cycle && (
                      <p className="num mt-3 rounded-lg border border-info/25 bg-info-soft px-2.5 py-1.5 text-2xs font-medium break-words text-info">
                        {cycleProgressLabel(user.special_roi_cycle)}
                      </p>
                    )}

                    <div
                      className="mt-auto flex flex-wrap items-center gap-2 pt-3"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {renderQuickActions(user, 'h-10 min-w-0 flex-1 basis-[7rem]')}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Open details for ${user.full_name}`}
                        onClick={() => loadUserDetails(user.id)}
                        className="text-muted-foreground"
                      >
                        <ChevronRight aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {pagination.pages > 1 && (
        <nav aria-label="Pagination" className="mt-5 flex items-center justify-center gap-2">
          <Button
            variant="secondary"
            onClick={() => setPagination(p => ({ ...p, page: Math.max(1, p.page - 1) }))}
            disabled={pagination.page === 1}
          >
            <ChevronLeft aria-hidden="true" />
            Prev
          </Button>
          <span className="num px-3 text-sm text-muted-foreground">{pagination.page} / {pagination.pages}</span>
          <Button
            variant="secondary"
            onClick={() => setPagination(p => ({ ...p, page: Math.min(p.pages, p.page + 1) }))}
            disabled={pagination.page === pagination.pages}
          >
            Next
            <ChevronRight aria-hidden="true" />
          </Button>
        </nav>
      )}

      {/* User Detail Dialog */}
      <Dialog open={!!selectedUser} onOpenChange={(o) => { if (!o) setSelectedUser(null); }}>
        <DialogContent className="grid-cols-1 gap-5 data-[state=closed]:pointer-events-none sm:max-w-3xl">
          {detailUser && (
            <>
              <DialogHeader>
                <div className="flex min-w-0 items-center gap-3">
                  <MemberAvatar core={detailUser.is_core_member} size="lg" />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <DialogTitle className="min-w-0 text-lg break-words sm:text-xl">{detailUser.full_name}</DialogTitle>
                      {detailUser.is_core_member && <CoreBadge />}
                    </div>
                    <DialogDescription className="break-all">{detailUser.email}</DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="grid grid-cols-3 gap-2 sm:gap-4">
                {[
                  { label: 'Referrals', value: detailUser.stats?.referrals || 0, tone: 'text-primary' },
                  { label: 'Deposits', value: detailUser.stats?.deposits || 0, tone: 'text-success' },
                  { label: 'Withdrawals', value: detailUser.stats?.withdrawals || 0, tone: 'text-brand-sun' },
                ].map((s) => (
                  <div key={s.label} className="min-w-0 rounded-xl border border-border bg-elevated px-3 py-3">
                    <p className="eyebrow truncate">{s.label}</p>
                    <p className={cn('num mt-1.5 text-xl font-semibold sm:text-2xl', s.tone)}>{s.value}</p>
                  </div>
                ))}
              </div>

              <div className="grid gap-5 md:grid-cols-2">
                {/* Profile Section */}
                <Section
                  title="Profile Details"
                  className="bg-surface"
                  actions={
                    editMode !== 'profile' ? (
                      <Button variant="ghost" size="sm" onClick={() => setEditMode('profile')} className="text-primary">Edit</Button>
                    ) : (
                      <>
                        <Button variant="ghost" size="sm" onClick={() => setEditMode(null)}>Cancel</Button>
                        <Button size="sm" onClick={handleUpdateProfile}>Save</Button>
                      </>
                    )
                  }
                >
                  {editMode === 'profile' ? (
                    <div className="space-y-4">
                      <Field label="Full Name" htmlFor="au-full-name">
                        <Input
                          id="au-full-name"
                          type="text"
                          placeholder="Full Name"
                          value={formData.full_name}
                          onChange={(e) => setFormData({ ...formData, full_name: e.target.value })}
                        />
                      </Field>
                      <Field label="Email" htmlFor="au-email">
                        <Input
                          id="au-email"
                          type="email"
                          placeholder="Email"
                          value={formData.email}
                          onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                        />
                      </Field>
                      <Field label="Phone" htmlFor="au-phone">
                        <Input
                          id="au-phone"
                          type="tel"
                          placeholder="Phone"
                          value={formData.phone}
                          onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
                        />
                      </Field>
                      <Field label="Role" htmlFor="au-role">
                        <NativeSelect
                          id="au-role"
                          value={formData.role}
                          onChange={(e) => setFormData({ ...formData, role: e.target.value })}
                        >
                          <option value="user">User</option>
                          <option value="admin">Admin</option>
                        </NativeSelect>
                      </Field>
                    </div>
                  ) : (
                    <DataList
                      items={[
                        { label: 'Name', value: detailUser.full_name },
                        { label: 'Email', value: detailUser.email },
                        { label: 'Phone', value: detailUser.phone },
                        { label: 'Referral Code', value: detailUser.referral_code, mono: true, className: 'text-primary' },
                        {
                          label: 'Role',
                          value: detailUser.role === 'admin' ? (
                            <Badge variant="info"><ShieldCheck aria-hidden="true" />{detailUser.role}</Badge>
                          ) : (
                            <Badge variant="neutral"><UserIcon aria-hidden="true" />{detailUser.role}</Badge>
                          ),
                        },
                        {
                          label: 'Core Member',
                          value: detailUser.is_core_member ? (
                            <span className="inline-flex flex-wrap items-center justify-end gap-2">
                              <CoreBadge label="CORE" />
                              <Button
                                variant="ghost"
                                size="xs"
                                onClick={() => handleDemoteCore(detailUser.id)}
                                className="text-danger hover:bg-danger-soft hover:text-danger"
                              >
                                Remove
                              </Button>
                            </span>
                          ) : (
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => setShowPromoteModal(detailUser)}
                              className="text-warning hover:text-warning"
                            >
                              <Crown aria-hidden="true" />
                              Promote
                            </Button>
                          ),
                        },
                        detailUser.is_core_member && detailUser.core_member_since && {
                          label: 'Core Since',
                          value: new Date(detailUser.core_member_since).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }),
                          className: 'text-warning',
                        },
                        detailUser.sponsor && {
                          label: 'Sponsor',
                          value: `${detailUser.sponsor.full_name} (${detailUser.sponsor.referral_code})`,
                        },
                      ]}
                    />
                  )}
                </Section>

                <div className="flex min-w-0 flex-col gap-4">
                  {/* Wallet Section */}
                  <Section
                    title="Wallet Balance"
                    className="bg-surface"
                    actions={
                      editMode !== 'wallet' ? (
                        <Button variant="ghost" size="sm" onClick={() => setEditMode('wallet')} className="text-primary">Edit</Button>
                      ) : (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => setEditMode(null)} disabled={walletSaving}>Cancel</Button>
                          <Button size="sm" onClick={handleUpdateWallet} disabled={walletSaving} aria-busy={walletSaving}>
                            {walletSaving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
                            Save
                          </Button>
                        </>
                      )
                    }
                  >
                    {editMode === 'wallet' ? (
                      <div className="space-y-4">
                        <Field label="Principal Balance" htmlFor="au-principal">
                          <Input
                            id="au-principal"
                            type="number"
                            step="0.01"
                            className="num"
                            value={formData.principal_balance}
                            onChange={(e) => setFormData({
                              ...formData,
                              principal_balance: e.target.value,
                              // Pre-select the mode for the typed amount until
                              // the admin picks one: a cut on a running 3X
                              // cycle is a Recalculate, everything else Top-up.
                              principal_mode: formData.principal_mode_touched
                                ? formData.principal_mode
                                : defaultPrincipalMode(selectedUser?.wallet?.principal_balance, e.target.value, selectedUser?.three_x_cycle),
                            })}
                          />
                        </Field>
                        {(principalChanged() || cycleShortfall() > 0) && (
                          // A raise is always an investment: the server refuses
                          // one in Correction / Recalculate (400), so say so here.
                          <Field
                            label="Principal change is"
                            htmlFor="au-principal-mode"
                            hint={principalModeHint()}
                            error={raiseOutsideTopup(formData.principal_mode, selectedUser?.wallet?.principal_balance, formData.principal_balance)
                              ? RAISE_NEEDS_TOPUP : null}
                          >
                            <NativeSelect
                              id="au-principal-mode"
                              value={formData.principal_mode || 'TOPUP'}
                              onChange={(e) => setFormData({ ...formData, principal_mode: e.target.value, principal_mode_touched: true })}
                            >
                              <option value="TOPUP">Top-up (new money: deposit + referral bonus, min {Rs}10,000)</option>
                              <option value="CORRECTION">Correction (lowering only — fixing a mistake: no bonus, reason required)</option>
                              <option value="RECALCULATE">Recalculate 3X cycle (lowering / re-sync only)</option>
                            </NativeSelect>
                          </Field>
                        )}
                        <Field label="ROI Balance" htmlFor="au-roi">
                          <Input
                            id="au-roi"
                            type="number"
                            step="0.01"
                            className="num"
                            value={formData.roi_balance}
                            onChange={(e) => setFormData({ ...formData, roi_balance: e.target.value })}
                          />
                        </Field>
                        <Field label="Referral Balance" htmlFor="au-referral">
                          <Input
                            id="au-referral"
                            type="number"
                            step="0.01"
                            className="num"
                            value={formData.referral_balance}
                            onChange={(e) => setFormData({ ...formData, referral_balance: e.target.value })}
                          />
                        </Field>
                        <Field label="Reason (for audit)" htmlFor="au-reason">
                          <Input
                            id="au-reason"
                            type="text"
                            placeholder="e.g., Bonus credit, Error correction"
                            value={formData.reason}
                            onChange={(e) => setFormData({ ...formData, reason: e.target.value })}
                          />
                        </Field>
                        <label htmlFor="au-override-cap" className="flex items-start gap-2 text-xs text-muted-foreground">
                          <input
                            id="au-override-cap"
                            type="checkbox"
                            className="mt-0.5 size-4 shrink-0 accent-primary"
                            checked={Boolean(formData.override_cap)}
                            onChange={(e) => setFormData({ ...formData, override_cap: e.target.checked })}
                          />
                          <span>Override the 3X payout cap (only if the server asks for it; reason required, recorded as a cap override)</span>
                        </label>
                      </div>
                    ) : (
                      <dl className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-inset">
                        {[
                          { label: 'Principal', value: detailUser.wallet?.principal_balance, tone: 'text-foreground' },
                          { label: 'ROI', value: detailUser.wallet?.roi_balance, tone: 'text-success' },
                          { label: 'Referral', value: detailUser.wallet?.referral_balance, tone: 'text-brand-sun' },
                        ].map((w) => (
                          <div key={w.label} className="flex min-w-0 items-center justify-between gap-3 px-3.5 py-3">
                            <dt className="eyebrow">{w.label}</dt>
                            <dd className={cn('num min-w-0 text-right text-sm font-semibold break-all', w.tone)}>{Rs}{formatAmount(w.value)}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </Section>

                  {/* Special ROI Section */}
                  <Section
                    title={
                      <span className="inline-flex items-center gap-2">
                        <Zap className="size-4 text-info" aria-hidden="true" />
                        Special ROI Program
                      </span>
                    }
                    className="border-info/20 bg-surface"
                    actions={
                      detailUser.is_special_roi ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleDisableSpecial(detailUser.id)}
                          className="text-danger hover:bg-danger-soft hover:text-danger"
                        >
                          Disable
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => openSpecialModal({ ...detailUser, special_roi_rate: detailUser.special_roi_rate, special_roi_duration_days: detailUser.special_roi_duration_days })}
                          className="text-info hover:text-info"
                        >
                          <Zap aria-hidden="true" />
                          Enable
                        </Button>
                      )
                    }
                  >
                    {detailUser.is_special_roi ? (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <SpecialBadge label="ENABLED" />
                          <span className="num text-muted-foreground">
                            {detailUser.special_roi_rate ? parseFloat(detailUser.special_roi_rate) : 10}% over {detailUser.special_roi_duration_days || 30} days
                            <span className="text-subtle-foreground"> ({((detailUser.special_roi_rate ? parseFloat(detailUser.special_roi_rate) : 10) / (detailUser.special_roi_duration_days || 30)).toFixed(4)}%/day)</span>
                          </span>
                        </div>

                        {detailUser.special_roi_cycle ? (
                          <div className="space-y-2 rounded-lg border border-border bg-inset p-3">
                            {(() => {
                              const c = detailUser.special_roi_cycle;
                              const daysPaid = parseInt(c.days_paid ?? 0, 10);
                              const duration = parseInt(c.duration_days ?? 30, 10);
                              const pct = duration > 0 ? Math.min(100, Math.round((daysPaid / duration) * 100)) : 0;
                              return (
                                <>
                                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
                                    <span className="num text-muted-foreground">Cycle #{c.cycle_number} · Day {daysPaid}/{duration}</span>
                                    <span className="num font-semibold text-info">{Rs}{formatAmount(c.total_paid)} / {Rs}{formatAmount(c.total_target)}</span>
                                  </div>
                                  <Meter value={pct} tone="info" label="Special ROI cycle progress" className="h-2" />
                                  <p className="num text-2xs text-muted-foreground">Started {c.start_date} · {Math.max(0, duration - daysPaid)} days remaining · base {Rs}{formatAmount(c.base_amount)}</p>
                                </>
                              );
                            })()}
                          </div>
                        ) : (
                          <p className="text-xs text-muted-foreground">No active cycle yet — it starts automatically on the first day the user's principal is at least the active minimum.</p>
                        )}
                      </div>
                    ) : (
                      <p className="text-xs text-muted-foreground">Enroll this user in the bounded special-ROI program. They earn the configured % spread over the duration (instead of the standard daily ROI), then a fresh cycle auto-starts.</p>
                    )}
                  </Section>
                </div>
              </div>

              {/* View Financial Details Button */}
              <Button
                variant="secondary"
                size="lg"
                className="w-full text-info"
                onClick={() => navigate(`/admin/users/${detailUser.id}/financials`)}
              >
                <BarChart3 aria-hidden="true" />
                View Full Financial Details
              </Button>

              <div className={cn('grid gap-5', detailUser.role !== 'admin' && 'md:grid-cols-2')}>
                {/* Reset Password Section */}
                <Section
                  title={
                    <span className="inline-flex items-center gap-2">
                      <KeyRound className="size-4 text-warning" aria-hidden="true" />
                      Reset Password
                    </span>
                  }
                  className="bg-surface"
                  actions={
                    !showResetPassword ? (
                      <Button variant="ghost" size="sm" onClick={() => setShowResetPassword(true)} className="text-warning hover:text-warning">Reset</Button>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={() => { setShowResetPassword(false); setNewPassword(''); }}>Cancel</Button>
                    )
                  }
                >
                  {showResetPassword ? (
                    <div className="space-y-4">
                      <Field label="New password" htmlFor="au-new-password">
                        <Input
                          id="au-new-password"
                          type="text"
                          placeholder="Enter new password (min 6 characters)"
                          value={newPassword}
                          onChange={(e) => setNewPassword(e.target.value)}
                        />
                      </Field>
                      <Button
                        onClick={handleResetPassword}
                        variant="secondary"
                        className="w-full text-warning"
                      >
                        Confirm Password Reset
                      </Button>
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">Set a new password for this user if they forgot their login credentials.</p>
                  )}
                </Section>

                {/* Danger Zone */}
                {detailUser.role !== 'admin' && (
                  <section className="flex min-w-0 flex-col rounded-xl border border-danger/25 bg-danger-soft p-5 sm:p-6">
                    <h2 className="text-base font-semibold text-danger">Danger Zone</h2>
                    <p className="mt-1 mb-3 flex-1 text-xs text-muted-foreground">Permanently delete this user and all their data. This action cannot be undone.</p>
                    <Button
                      variant="destructive"
                      className="w-full"
                      onClick={() => handleDeleteUser(detailUser.id)}
                    >
                      <Trash2 aria-hidden="true" />
                      Delete User
                    </Button>
                  </section>
                )}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Promote to Core Member Dialog */}
      <Dialog open={!!showPromoteModal} onOpenChange={(o) => { if (!o) setShowPromoteModal(null); }}>
        <DialogContent className="grid-cols-1 data-[state=closed]:pointer-events-none sm:max-w-sm">
          <DialogHeader className="items-center pr-0 text-center">
            <span className="mb-1 flex size-14 items-center justify-center rounded-full border border-warning/25 bg-warning-soft text-warning">
              <Crown className="size-6" aria-hidden="true" />
            </span>
            <DialogTitle>Promote to Core Member</DialogTitle>
            <DialogDescription>Grant exclusive core member status</DialogDescription>
          </DialogHeader>

          {promoteUser && (
            <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-elevated p-3.5">
              <MemberAvatar core />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">{promoteUser.full_name}</p>
                <p className="truncate text-xs text-muted-foreground">{promoteUser.email}</p>
              </div>
            </div>
          )}

          <DialogFooter className="sm:grid sm:grid-cols-2">
            <Button variant="outline" onClick={() => setShowPromoteModal(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => showPromoteModal && handlePromoteCore(showPromoteModal.id)}
              disabled={promoting}
              aria-busy={promoting}
            >
              {promoting ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Crown aria-hidden="true" />
              )}
              Confirm
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Enable Special ROI Dialog */}
      <Dialog open={!!showSpecialModal} onOpenChange={(o) => { if (!o) setShowSpecialModal(null); }}>
        <DialogContent className="grid-cols-1 data-[state=closed]:pointer-events-none sm:max-w-sm">
          <DialogHeader className="items-center pr-0 text-center">
            <span className="mb-1 flex size-14 items-center justify-center rounded-full border border-info/25 bg-info-soft text-info">
              <Zap className="size-6" aria-hidden="true" />
            </span>
            <DialogTitle>Enable Special ROI</DialogTitle>
            <DialogDescription>Bounded daily-payout program</DialogDescription>
          </DialogHeader>

          {specialUser && (
            <div className="flex min-w-0 items-center gap-3 rounded-xl border border-border bg-elevated p-3.5">
              <MemberAvatar core={specialUser.is_core_member} />
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-foreground">{specialUser.full_name}</p>
                <p className="truncate text-xs text-muted-foreground">{specialUser.email}</p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <Field label="Total ROI %" htmlFor="au-special-rate">
              <Input
                id="au-special-rate"
                type="number"
                step="0.01"
                min="0.01"
                max="100"
                className="num"
                value={specialForm.rate_percent}
                onChange={(e) => setSpecialForm({ ...specialForm, rate_percent: e.target.value })}
              />
            </Field>
            <Field label="Duration (days)" htmlFor="au-special-days">
              <Input
                id="au-special-days"
                type="number"
                step="1"
                min="1"
                className="num"
                value={specialForm.duration_days}
                onChange={(e) => setSpecialForm({ ...specialForm, duration_days: e.target.value })}
              />
            </Field>
          </div>

          <Notice tone="neutral" className="p-3 sm:p-3">
            <span className="num text-xs">{specialPreview}</span>
          </Notice>

          <DialogFooter className="sm:grid sm:grid-cols-2">
            <Button variant="outline" onClick={() => setShowSpecialModal(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => showSpecialModal && handleEnableSpecial(showSpecialModal.id)}
              disabled={specialBusy}
              aria-busy={specialBusy}
            >
              {specialBusy ? (
                <Loader2 className="animate-spin" aria-hidden="true" />
              ) : (
                <Zap aria-hidden="true" />
              )}
              Enable
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(ask)}
        onOpenChange={(open) => { if (!open) setAsk(null); }}
        title={askView?.title}
        description={askView?.description}
        confirmLabel={askView?.confirmLabel}
        tone={askView?.tone}
        pending={askBusy}
        onConfirm={runAsk}
      />
    </Page>
  );
}
