/**
 * @file Admin "Activation" section for the user-financials page.
 *
 * Self-loading: GET /admin/users/:userId/activation → { state, bills, events }.
 * Shows the raw state (admins DO see ACTIVE_OVERRIDE, unlike the member card),
 * approved-shopping progress, every bill this member has submitted, the audit
 * trail, and the two emergency controls.
 *
 * The controls are deliberately hostile to use: both need a typed reason,
 * enabling either asks to confirm, and the copy says what it does to the
 * member's money. The NORMAL path to an active ID is an approved bill in the
 * Requests → Bills queue, never this panel.
 */
import { useState, useEffect, useCallback, useId } from 'react';
import toast from 'react-hot-toast';
import {
  Ban, CheckCircle2, CircleDashed, Clock3, Hourglass, Loader2, PauseCircle,
  Receipt, RefreshCw, ShieldCheck, ShoppingBag,
} from 'lucide-react';
import Rs from '../../../lib/rupee';
import { getImageUrl } from '../../../lib/api';
import { fetchAdminUserActivation, setActivationHold, setActivationOverride } from '../api';
import ActivationProgress from './ActivationProgress';
import BillStatusChip from './BillStatusChip';
import { billErrorMessage, fmtAmount, fmtDate } from '../model/bills';
import { cn } from '@/lib/utils';
import { Field, SegmentedControl, Spinner, StatusBadge } from '@/components/system';
import ConfirmDialog from '@/components/system/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDate } from '@/lib/dates';

/** Gate status → badge tone + icon (status is never colour-only). */
const STATUS_CHIPS = {
  NOT_APPLICABLE: { variant: 'neutral', icon: CircleDashed },
  PENDING_SHOPPING_BILL: { variant: 'warning', icon: ShoppingBag },
  PENDING_BILL_REVIEW: { variant: 'info', icon: Hourglass },
  ACTIVE: { variant: 'success', icon: CheckCircle2 },
  ACTIVE_OVERRIDE: { variant: 'info', icon: ShieldCheck },
  SUSPENDED_BILL_REVOKED: { variant: 'danger', icon: Ban },
  HOLD_RECONCILIATION: { variant: 'danger', icon: PauseCircle },
};

const OVERRIDE_CONFIRM_COPY = 'This member will be able to withdraw WITHOUT an approved shopping bill, and their sponsor starts earning from them. The deferred referral bonus on this member\'s deposits is paid now (3% / 2% / 1% to the sponsor and the next two uplines on money invested from 2 Oct 2026; 5% to the sponsor on money invested before then); the 10% activation commission is NOT (it needs an approved bill).';
const HOLD_CONFIRM_COPY = 'Their withdrawals stop immediately, even if their bills are approved.';

function FlagPill({ label, on, onTone }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs',
        on ? onTone : 'border-border bg-inset text-muted-foreground',
      )}
    >
      {label} <span className={cn('font-semibold', on ? '' : 'text-subtle-foreground')}>{on ? 'ON' : 'off'}</span>
    </span>
  );
}

export default function AdminActivationSection({ userId }) {
  const [activation, setActivation] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [control, setControl] = useState('override'); // 'override' | 'hold'
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [saving, setSaving] = useState(false);
  // Replaces the native confirm() — same branch: only ENABLING asks.
  const [confirmOpen, setConfirmOpen] = useState(false);
  const fieldId = useId();

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setFailed(false);
      setActivation(await fetchAdminUserActivation(userId));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (userId) load();
  }, [userId, load]);

  const state = activation?.state;
  const bills = activation?.bills || [];
  const overrideActive = !!state?.override_active;
  const holdActive = !!state?.hold_active;
  const isOverrideControl = control === 'override';
  const controlActive = isOverrideControl ? overrideActive : holdActive;

  const applyControl = async (trimmed, enable) => {
    try {
      setSaving(true);
      const apply = isOverrideControl ? setActivationOverride : setActivationHold;
      const newState = await apply(userId, { enable, reason: trimmed, ticket: ticket.trim() });
      setActivation((prev) => (prev ? { ...prev, state: newState } : prev));
      setReason('');
      setTicket('');
      toast.success(
        isOverrideControl
          ? (enable ? 'Override enabled — member is now ACTIVE_OVERRIDE' : 'Override removed')
          : (enable ? 'Hold applied — withdrawals stopped' : 'Hold lifted')
      );
      // Events are appended server-side; reload so the audit trail shows it.
      load();
    } catch (err) {
      toast.error(billErrorMessage(err, 'Failed to update activation'));
    } finally {
      setSaving(false);
      setConfirmOpen(false);
    }
  };

  const handleControl = async () => {
    const trimmed = reason.trim();
    if (!trimmed) return;
    const enable = !controlActive;
    // Enabling asks to confirm first; removing/lifting goes straight through.
    if (enable) {
      setConfirmOpen(true);
      return;
    }
    await applyControl(trimmed, enable);
  };

  const confirmEnable = () => {
    if (saving) return;
    const trimmed = reason.trim();
    if (!trimmed) { setConfirmOpen(false); return; }
    applyControl(trimmed, !controlActive);
  };

  const chip = state ? (STATUS_CHIPS[state.status] || STATUS_CHIPS.NOT_APPLICABLE) : null;
  const events = activation?.events || [];

  return (
    <section className="surface @container min-w-0 overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-5 pt-5 sm:px-6 sm:pt-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-warning-soft text-brand-sun">
            <Receipt className="size-4" aria-hidden="true" />
          </span>
          <h2 className="truncate text-base font-semibold tracking-tight text-foreground">Activation</h2>
        </div>
        {state && chip && (
          <StatusBadge
            status={String(state.status || '').toLowerCase()}
            variant={chip.variant}
            icon={chip.icon}
            label={String(state.status || '').replace(/_/g, ' ')}
            className="normal-case"
          />
        )}
      </div>

      <div className="space-y-5 p-4 pt-3 sm:p-5 sm:pt-4">
        {loading && (
          <div className="flex items-center justify-center py-6">
            <Spinner label="Loading activation state" />
          </div>
        )}

        {!loading && failed && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2.5" role="alert">
            <p className="text-sm text-muted-foreground">Failed to load activation state</p>
            <Button variant="outline" size="sm" onClick={load}>
              <RefreshCw aria-hidden="true" /> Retry
            </Button>
          </div>
        )}

        {!loading && !failed && state && !state.gated && (
          <p className="rounded-lg border border-border bg-inset px-3 py-2.5 text-sm text-muted-foreground">
            Not applicable — this account registered before the 1 Sept 2026 cutoff, so it is active by construction and withdrawals are not gated on shopping.
          </p>
        )}

        {!loading && !failed && state && state.gated && (
          <>
            {/* Totals + flags */}
            <div className="grid grid-cols-1 gap-2.5 @[24rem]:grid-cols-2">
              <div className="min-w-0 rounded-lg border border-border bg-inset p-3">
                <p className="eyebrow mb-1.5">Approved Shopping</p>
                <p className="num text-base font-semibold break-words text-foreground">{Rs}{fmtAmount(state.approved_bill_total)}</p>
                <p className="num mt-1 text-xs text-muted-foreground">
                  {Number(state.remaining_amount) > 0 ? `${Rs}${fmtAmount(state.remaining_amount)} to go` : 'requirement met'}
                  {state.pending_bill_count > 0 && ` · ${state.pending_bill_count} pending`}
                </p>
              </div>
              <div className="min-w-0 rounded-lg border border-border bg-inset p-3">
                <p className="eyebrow mb-2">Flags</p>
                <div className="flex flex-wrap gap-1.5">
                  <FlagPill label="override" on={overrideActive} onTone="border-info/25 bg-info-soft text-info" />
                  <FlagPill label="hold" on={holdActive} onTone="border-danger/25 bg-danger-soft text-danger" />
                </div>
                <p className="mt-2 text-xs text-muted-foreground">enforcement {state.enforcement_active ? 'active' : 'inactive'}</p>
              </div>
            </div>

            <ActivationProgress
              approved={state.approved_bill_total}
              required={state.required_amount}
              complete={!!state.shopping_satisfied}
            />

            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="eyebrow">Shopping Bills</p>
                {bills.length > 0 && <span className="num text-xs text-muted-foreground">{bills.length}</span>}
              </div>
              {bills.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-sm text-muted-foreground">No bills submitted yet</p>
              ) : (
                <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                  {bills.map((bill) => {
                    const url = getImageUrl(bill.bill_url);
                    return (
                      <li key={bill.id} className="px-3 py-2.5">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-3">
                            {url && (
                              <a
                                href={url}
                                target="_blank"
                                rel="noreferrer"
                                className="h-11 w-10 shrink-0 overflow-hidden rounded-md border border-border bg-inset transition-colors hover:border-border-strong"
                                title="Open the bill"
                                aria-label="Open the bill"
                              >
                                <img src={url} alt="Bill" className="h-full w-full object-cover" />
                              </a>
                            )}
                            <div className="min-w-0">
                              <p className="num text-sm font-semibold break-words text-foreground">
                                {Rs}{fmtAmount(bill.verified_amount ?? bill.claimed_amount)}
                                {bill.verified_amount != null && Number(bill.verified_amount) !== Number(bill.claimed_amount) && (
                                  <span className="font-normal text-muted-foreground"> (claimed {Rs}{fmtAmount(bill.claimed_amount)})</span>
                                )}
                              </p>
                              <p className="text-xs break-words text-muted-foreground">
                                {(() => {
                                  const [shop, date] = [bill.shop_name, fmtDate(bill.created_at)];
                                  return (
                                    <>
                                      {shop}
                                      {shop && date ? ' · ' : null}
                                      {date ? <span className="whitespace-nowrap">{date}</span> : null}
                                    </>
                                  );
                                })()}
                              </p>
                            </div>
                          </div>
                          <BillStatusChip status={bill.status} compact className="shrink-0" />
                        </div>
                        {bill.admin_note && (
                          <p className="mt-1.5 text-xs break-words text-muted-foreground italic">Note: {bill.admin_note}</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div>
              <p className="eyebrow mb-2">Recent Events</p>
              {events.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-sm text-muted-foreground">No activation events</p>
              ) : (
                <ol className="space-y-0">
                  {events.slice(0, 10).map((ev, i) => (
                    <li key={`${ev.kind}-${ev.created_at}-${i}`} className="relative flex gap-3 pb-3 last:pb-0">
                      {i < Math.min(events.length, 10) - 1 && (
                        <span aria-hidden="true" className="absolute top-4 bottom-0 left-[3.5px] w-px bg-border" />
                      )}
                      <span aria-hidden="true" className="relative mt-1.5 size-2 shrink-0 rounded-full bg-border-strong" />
                      <div className="flex min-w-0 flex-1 items-start justify-between gap-3">
                        <p className="min-w-0 text-xs break-words">
                          <span className="font-semibold text-foreground uppercase">{String(ev.kind || '').replace(/_/g, ' ')}</span>
                          {ev.reason && <span className="text-muted-foreground"> — {ev.reason}</span>}
                        </p>
                        <span className="num inline-flex shrink-0 items-center gap-1 text-xs text-subtle-foreground">
                          <Clock3 className="size-3" aria-hidden="true" />
                          {ev.created_at ? formatDate(ev.created_at) : '—'}
                        </span>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>

            <div className="space-y-4 rounded-xl border border-border-strong bg-elevated p-3.5 sm:p-4">
              <p className="text-sm font-semibold text-foreground">Emergency controls</p>

              <SegmentedControl
                ariaLabel="Activation control"
                fullWidth
                size="sm"
                value={control}
                onChange={(key) => { setControl(key); setReason(''); setTicket(''); }}
                options={[
                  { value: 'override', label: 'Override' },
                  { value: 'hold', label: 'Hold' },
                ]}
              />

              <p className="text-xs leading-relaxed text-muted-foreground">
                {isOverrideControl
                  ? overrideActive
                    ? 'Override is active — this member can withdraw with no approved bill. A reason is required to remove it.'
                    : 'Lets this member withdraw without an approved shopping bill. A reason is required; add a support ticket if there is one.'
                  : holdActive
                    ? 'A reconciliation hold is active — withdrawals are stopped regardless of approved bills. A reason is required to lift it.'
                    : 'Stops this member withdrawing while something is being reconciled, even if their bills are approved.'}
              </p>

              <Field label="Reason" htmlFor={`${fieldId}-reason`} required>
                <Input
                  id={`${fieldId}-reason`}
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Reason (required)"
                />
              </Field>
              <Field label="Support ticket" htmlFor={`${fieldId}-ticket`} optional>
                <Input
                  id={`${fieldId}-ticket`}
                  type="text"
                  value={ticket}
                  onChange={(e) => setTicket(e.target.value)}
                  placeholder="Support ticket (optional)"
                  className="font-mono placeholder:font-sans"
                />
              </Field>
              <Button
                type="button"
                onClick={handleControl}
                disabled={!reason.trim() || saving}
                aria-busy={saving}
                variant={controlActive ? 'destructive' : 'secondary'}
                className="h-11 w-full"
              >
                {saving && <Loader2 className="animate-spin" aria-hidden="true" />}
                {saving
                  ? 'Saving...'
                  : isOverrideControl
                    ? (overrideActive ? 'Remove Override' : 'Enable Override')
                    : (holdActive ? 'Lift Hold' : 'Apply Hold')}
              </Button>
            </div>
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={isOverrideControl ? 'Enable the activation override?' : 'Apply a reconciliation hold?'}
        description={isOverrideControl ? OVERRIDE_CONFIRM_COPY : HOLD_CONFIRM_COPY}
        confirmLabel={isOverrideControl ? 'Enable Override' : 'Apply Hold'}
        tone="danger"
        pending={saving}
        onConfirm={confirmEnable}
      >
        <p className="rounded-lg border border-border bg-inset px-3 py-2 text-xs break-words text-muted-foreground">
          Reason: <span className="text-foreground">{reason.trim()}</span>
          {ticket.trim() && <span className="font-mono text-subtle-foreground"> · {ticket.trim()}</span>}
        </p>
      </ConfirmDialog>
    </section>
  );
}
