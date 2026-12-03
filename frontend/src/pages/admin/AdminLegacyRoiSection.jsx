/**
 * @file Admin "Legacy ROI Override" panel for a single member.
 *
 * Self-loading: GET /admin/users/:userId/legacy-roi-override.
 * Grants (or revokes) the LEGACY policy for this member's FUTURE deposits
 * instead of the default 3X cap — never touches a deposit already created,
 * and never inherited by anyone this member refers.
 *
 * ── what this panel is FOR ──
 * Answering, before the click, the only two questions that decide whether the
 * click is right:
 *
 *   1. What will this member's next deposit actually be stamped?
 *      Rendered from `next_deposit_policy`, which the API computes with the
 *      SAME function that stamps the row (CapService.policyVersionForNextDeposit).
 *      It is not a description of the rule, it is the rule.
 *
 *   2. Are they frozen by an exhausted 3X investment right now?
 *      If they are, ORDER MATTERS: a deposit made under the override carries no
 *      3X budget, so it renews nothing and the freeze survives. The admin has
 *      to know that before granting, not after a member complains.
 *
 * This panel shows NOTHING derived from the member's registration date. An
 * earlier draft rendered an "already legacy, granting has no effect" note for
 * accounts created before the cutoff; that was false — policy is chosen from
 * each deposit's own funding time. `next_deposit_policy` is the honest version
 * of what that note was reaching for.
 *
 * The confirmation is INLINE rather than a native confirm(). The copy has to
 * cover uncapped ROI, the withdrawal rule and the renewal caveat, and a browser
 * alert renders that as an unreadable wall of text in a box nobody can style —
 * on the one screen where the admin most needs to actually read it. A typed
 * reason is still required, and the confirm step is still deliberate: this
 * changes how much money a member's future top-ups can earn.
 */
import { useState, useEffect, useCallback, useId } from 'react';
import toast from 'react-hot-toast';
import {
  AlertTriangle, ArrowRight, CheckCircle2, CircleDashed, History, Loader2, RefreshCw, Undo2,
} from 'lucide-react';
import api from '../../lib/api';
import R from '../../lib/rupee';
import { cn } from '@/lib/utils';
import { Field, Spinner, StatusBadge } from '@/components/system';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { formatDate } from '@/lib/dates';

async function fetchLegacyRoiStatus(userId) {
  const res = await api.get(`/admin/users/${userId}/legacy-roi-override`);
  return res.data;
}

async function setLegacyRoiOverride(userId, { enable, reason, ticket }) {
  const body = { enable, reason };
  if (ticket) body.ticket = ticket;
  const res = await api.post(`/admin/users/${userId}/legacy-roi-override`, body);
  return res.data;
}

/** How each stamped policy reads on screen, and what it means for the member. */
const POLICY = {
  LEGACY: {
    label: 'Legacy · uncapped',
    detail: 'No ceiling on total payout — the daily stream keeps paying. The principal is not separately withdrawable.',
    tone: 'border-success/25 bg-success-soft text-success',
  },
  TOPUP_3X_V1: {
    label: '3X capped',
    detail: 'Pays back 3X the deposit in total — capital plus profit — at the current daily ROI rate until 3X is paid (600 days at 0.5%), then stops.',
    tone: 'border-info/25 bg-info-soft text-info',
  },
};

const policyOf = (v) => POLICY[v] || { label: v || '—', detail: '', tone: 'border-border bg-inset text-foreground' };

export default function AdminLegacyRoiSection({ userId }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const fieldId = useId();

  const load = useCallback(async () => {
    try {
      setLoading(true);
      setFailed(false);
      setStatus(await fetchLegacyRoiStatus(userId));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    if (userId) load();
  }, [userId, load]);

  const active = !!status?.legacy_roi_override;
  const frozen = !!status?.renewal?.frozen;
  const slots = status?.renewal?.slot_count || 0;
  const history = status?.history || [];

  const current = policyOf(status?.next_deposit_policy);
  const after = policyOf(status?.next_deposit_policy_if_toggled);

  const commit = async () => {
    const trimmed = reason.trim();
    if (!trimmed) return;
    try {
      setSaving(true);
      const next = await setLegacyRoiOverride(userId, { enable: !active, reason: trimmed, ticket: ticket.trim() });
      setStatus(next);
      setReason('');
      setTicket('');
      setConfirming(false);
      toast.success(!active ? 'Legacy ROI override granted' : 'Legacy ROI override revoked');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update legacy ROI override');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="surface min-w-0 overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-5 pt-5 sm:px-6 sm:pt-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary">
            <History className="size-4" aria-hidden="true" />
          </span>
          <h2 className="truncate text-base font-semibold tracking-tight text-foreground">Legacy ROI Override</h2>
        </div>
        {status && (
          <StatusBadge
            status={active ? 'active' : 'inactive'}
            variant={active ? 'success' : 'neutral'}
            icon={active ? CheckCircle2 : CircleDashed}
            label={active ? 'GRANTED' : 'OFF'}
          />
        )}
      </div>

      <div className="space-y-5 p-4 pt-3 sm:p-5 sm:pt-4">
        {loading && (
          <div className="flex items-center justify-center py-6">
            <Spinner label="Loading legacy ROI status" />
          </div>
        )}

        {!loading && failed && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2.5" role="alert">
            <p className="text-sm text-muted-foreground">Failed to load legacy ROI status</p>
            <Button variant="outline" size="sm" onClick={load}>
              <RefreshCw aria-hidden="true" /> Retry
            </Button>
          </div>
        )}

        {!loading && !failed && status && (
          <>
            {/* The headline fact: what the NEXT deposit gets, as the engine
                itself decides it. Everything else on this card is context. */}
            <div className={cn('rounded-xl border p-3.5', current.tone)}>
              <p className="eyebrow mb-1">Their next deposit</p>
              <p className="text-base font-semibold">{current.label}</p>
              {current.detail && <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{current.detail}</p>}
            </div>

            {/* Only shown when it changes something — which is the question the
                rejected "registered_pre_cutoff" banner tried and failed to answer. */}
            {status.next_deposit_policy !== status.next_deposit_policy_if_toggled && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                {active ? 'Revoking' : 'Granting'} changes that to{' '}
                <span className="font-semibold text-foreground">{after.label}</span> for deposits funded from then on.
              </p>
            )}

            {frozen && (
              <div className="flex gap-3 rounded-xl border border-warning/25 bg-warning-soft p-3.5">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                <div className="min-w-0 text-xs">
                  <p className="font-semibold text-foreground">
                    Frozen — {slots} investment{slots === 1 ? '' : 's'} exhausted, <span className="num">{R}{status.renewal.required_amount}</span> outstanding
                  </p>
                  <p className="mt-1 leading-relaxed text-muted-foreground">
                    Order matters here. A deposit made under the override carries no 3X budget, so it
                    renews nothing and this freeze stays. Have them clear it with a normal top-up of at
                    least <span className="num">{R}{status.renewal.next_required}</span> first, then grant.
                    Income withdrawals also need one approved ₹10,000 top-up submitted after the Future Nova merger cutover.
                  </p>
                </div>
              </div>
            )}

            <p className="text-xs leading-relaxed text-subtle-foreground">
              Applies to deposits funded from now on. It does not change any deposit already
              created — every deposit keeps the policy it was stamped with — and it applies only
              to this member, never to anyone they refer. How long ago this member registered does
              not affect what their next deposit earns.
            </p>

            {history.length > 0 && (
              <div>
                <p className="eyebrow mb-2">History</p>
                <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                  {history.map((h, i) => (
                    <li key={`${h.kind}-${h.at}-${i}`} className="px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <StatusBadge
                          status={h.granted ? 'approved' : 'cancelled'}
                          variant={h.granted ? 'success' : 'neutral'}
                          icon={h.granted ? CheckCircle2 : Undo2}
                          label={h.granted ? 'Granted' : 'Revoked'}
                        />
                        <span className="num shrink-0 text-xs text-subtle-foreground">
                          {h.at ? formatDate(h.at) : '—'}
                        </span>
                      </div>
                      {(h.reason || h.actor || h.ticket) && (
                        <p className="mt-1.5 text-xs break-words text-muted-foreground">
                          {h.actor && <span className="font-medium text-foreground">{h.actor}</span>}
                          {h.actor && h.reason && ' — '}
                          {h.reason}
                          {h.ticket && <span className="font-mono text-subtle-foreground"> · {h.ticket}</span>}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!confirming && (
              <div className="space-y-4 rounded-xl border border-border-strong bg-elevated p-3.5 sm:p-4">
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
                  onClick={() => setConfirming(true)}
                  disabled={!reason.trim()}
                  variant={active ? 'destructive' : 'soft'}
                  className="h-11 w-full"
                >
                  {active ? 'Revoke Override' : 'Grant Override'}
                </Button>
              </div>
            )}

            {confirming && (
              <div
                className={cn(
                  'space-y-4 rounded-xl border p-3.5 sm:p-4',
                  active ? 'border-danger/30 bg-danger-soft' : 'border-primary/30 bg-primary-soft',
                )}
                role="group"
                aria-label={active ? 'Confirm revoking the legacy ROI override' : 'Confirm granting the legacy ROI override'}
              >
                <p className="text-sm font-semibold text-foreground">
                  {active ? 'Revoke the legacy ROI override?' : 'Grant the legacy ROI override?'}
                </p>

                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                  <span className="rounded-md border border-border bg-surface px-2 py-1 text-muted-foreground">{current.label}</span>
                  <ArrowRight className="size-4 text-subtle-foreground" aria-hidden="true" />
                  <span className="rounded-md border border-border-strong bg-surface px-2 py-1 text-foreground">{after.label}</span>
                </div>

                <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground marker:text-subtle-foreground">
                  {!active && (
                    <>
                      <li>ROI on those deposits is no longer capped at 3X — total payout can exceed 3X.</li>
                      <li>
                        The principal is <span className="font-semibold text-foreground">not</span> separately
                        withdrawable. Money arriving after the 1 Sept cutoff comes back inside the daily
                        payout stream either way — the override changes the rate, not the withdrawal door.
                      </li>
                      {frozen && (
                        <li className="text-warning">
                          They are frozen right now. A deposit under the override renews nothing, so the
                          freeze will stay until they top up <span className="num">{R}{status.renewal.next_required}</span> with the
                          override off.
                        </li>
                      )}
                    </>
                  )}
                  {active && (
                    <li>
                      Deposits already made under the override keep their uncapped policy — this cannot
                      rewrite them. Only deposits funded from now on go back to the 3X cap.
                    </li>
                  )}
                  <li>Existing deposits are unaffected, and this is never inherited by anyone they refer.</li>
                </ul>

                <p className="rounded-lg border border-border bg-surface px-3 py-2 text-xs break-words text-muted-foreground">
                  Reason: <span className="text-foreground">{reason.trim()}</span>
                  {ticket.trim() && <span className="font-mono text-subtle-foreground"> · {ticket.trim()}</span>}
                </p>

                <div className="flex flex-col-reverse gap-2 min-[380px]:flex-row">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => setConfirming(false)}
                    disabled={saving}
                    className="h-11 flex-1"
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    onClick={commit}
                    disabled={saving}
                    aria-busy={saving}
                    variant={active ? 'destructive-solid' : 'default'}
                    className="h-11 flex-1"
                  >
                    {saving && <Loader2 className="animate-spin" aria-hidden="true" />}
                    {saving ? 'Saving...' : active ? 'Yes, revoke' : 'Yes, grant'}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
