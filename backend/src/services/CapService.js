const prisma = require('../config/database');
const demoClock = require('../utils/demoClock');
const { Decimal } = require('@prisma/client/runtime/library');
const {
  CAP_CUTOFF_IST,
  CAP_CUTOFF_UTC,
  CAP_MULTIPLIER,
  DEFAULT_DAILY_ROI_PERCENT,
  POLICY_VERSION,
  policyVersionFor,
  isTopupDeposit,
  cycleBaseOf,
  maxEligibleFor,
  windowDaysFor,
} = require('../utils/capPolicy');

// Namespace for per-user Postgres transaction-advisory locks guarding the
// 3X headroom read-modify-write. Distinct from SPECIAL_ROI_LOCK_NS (778801)
// and LEADERBOARD_LOCK_KEY (778802).
//
// Lock ordering: SpecialRoiService takes ITS user lock first and then this one;
// ROIService takes only this one. No transaction ever takes them in the
// opposite order, so the two namespaces cannot deadlock against each other.
const CAP_LOCK_NS = 778803;

// Source tags written to CapCredit.source_type. They identify which engine
// consumed the budget, and together with (deposit_id, credit_date) they form
// the unique key that makes a double-credit physically impossible.
const CAP_SOURCE = Object.freeze({
  ROI: 'ROI',
  SPECIAL_ROI: 'SPECIAL_ROI',
});

// Post-cutoff funding predicate
// Lives HERE, not in utils/capPolicy, for two reasons. It is a Prisma `where`
// fragment — a data-access concern, and capPolicy is deliberately free of any
// client. And capPolicy carries an absolute regression guard forbidding the
// string `created_at` anywhere in its code, because reading User.created_at to
// infer a cohort IS the documented over-payment incident. The column below is
// Deposit.created_at, a different column with a legitimate use, but the guard
// is a plain scan and cannot tell them apart — and it should stay that
// absolute. So the predicate moved rather than the guard bending.
/**
 * A Prisma `where` fragment matching every Deposit whose money ARRIVED at or
 * after the 3X cutoff — whichever engine ends up paying it out.
 *
 * ── why this exists alongside isTopupDeposit ──
 * The two questions are genuinely different, and the withdrawal rules need the
 * second one:
 *
 *   isTopupDeposit          — "which ENGINE pays this out?" (a 3X budget, or
 *                             uncapped legacy ROI)
 *   funded at/after cutoff  — "WHEN did this money arrive?"
 *
 * For almost every row the answers coincide. They come apart for exactly one
 * kind of row: a deposit funded after the cutoff by a member holding
 * `legacy_roi_override`, which CapService.depositCapFields stamps LEGACY with
 * no ceiling. That row earns under the legacy engine — which is what the admin
 * granted — but it is NOT pre-cutoff money, so it does not inherit pre-cutoff
 * WITHDRAWAL rights. Since the cutoff, capital comes back through the daily
 * payout stream rather than as a separate withdrawal, and the override decides
 * which stream returns it, not whether the separate door is open.
 *
 * Keyed on the funding instant rather than on the override flag on purpose:
 * the rule is about when the money arrived, so any future mechanism that mints
 * a post-cutoff uncapped row is covered without this predicate being revisited.
 *
 * COALESCE(funds_received_at, created_at) is the comparison, written as two
 * branches because Prisma has no COALESCE. That is the same rule the
 * funds_received_at migration used to backfill historical rows, so a row the
 * backfill somehow missed still answers the way the backfill would have made
 * it answer. The fallback also points the safe way: a genuine pre-cutoff row
 * with a null funding instant falls back to a pre-cutoff created_at and stays
 * withdrawable, while a row created today falls back to today and does not.
 *
 * `since` defaults to the 3X cutoff but is a parameter so the same COALESCE
 * rule can answer a different question elsewhere — see getRecentDeposits,
 * which asks "funded in the last 24h" rather than "funded at/after cutoff".
 */
function fundedAtOrAfterCutoffWhere(since = CAP_CUTOFF_UTC) {
  return {
    OR: [
      { funds_received_at: { gte: since } },
      { funds_received_at: null, created_at: { gte: since } },
    ],
  };
}

const ZERO = new Decimal(0);
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * CapService — the 3X ROI cap engine.
 *
 * The policy is selected PER INVESTMENT, never per user (see utils/capPolicy.js).
 * One account may therefore hold both engines at once, and this service's job is
 * to keep them apart:
 *
 *   LEGACY tranches  — no ceiling, principal separately withdrawable under the
 *                      200-day lock, ROI computed on legacy principal.
 *   3X tranches      — own budget, own clock (3X ÷ daily rate: 600 days at 0.5%), principal returned inside
 *                      the payout stream and never separately withdrawable.
 *
 * A member who holds only legacy deposits still costs exactly what they cost
 * before this engine existed: `loadContext` takes no advisory lock for them and
 * `planDailyRoi` reduces to the original one-line wallet calculation, so their
 * daily transaction is byte-for-byte the one that always ran. A member who holds
 * only 3X tranches gets exactly the behaviour the 3X engine always had. The
 * mixed case is the new one, and it is the sum of the two — never a blend.
 *
 * The split rests on one fact: 3X principal can never leave the wallet
 * (legacyWithdrawablePrincipal below is the only door, and it excludes it), so
 * `wallet.principal_balance - (3X notional)` IS the legacy principal, at every
 * instant, without needing a separate ledger to track it.
 */
class CapService {
  get CAP_SOURCE() { return CAP_SOURCE; }

  // Serialize all budget mutations for one user. Transaction-scoped; auto
  // released on commit/rollback.
  //
  // hashtext() returns int4 and the namespace MUST be cast to int4 (`::int`):
  // Prisma binds a JS number as bigint and Postgres has no
  // pg_advisory_xact_lock(int4, bigint) overload, so without the cast every
  // call throws SQLSTATE 42883. (Same footgun documented in SpecialRoiService.)
  async _acquireUserLock(tx, userId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}), ${CAP_LOCK_NS}::int)`;
  }

  // IST helpers, mirroring ROIService/SpecialRoiService
  getISTDateString(date) {
    const d = date || new Date();
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().split('T')[0];
  }

  getTodayString() {
    // demoClock, not new Date(): getUserCapStatus derives `now` from the demo
    // clock, and CapCredit.credit_date is written from it too. Leaving this on
    // the real clock made todays_roi_unlocked filter a real date against
    // virtual-dated rows — permanently zero while the balance visibly climbed.
    // Identical to new Date() in production.
    return this.getISTDateString(demoClock.now());
  }

  /** 'YYYY-MM-DD HH:mm' in IST — the "exact date and time" the panel shows. */
  formatIST(date) {
    if (!date) return null;
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return null;
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return `${ist.toISOString().slice(0, 10)} ${ist.toISOString().slice(11, 16)}`;
  }

  /**
   * The daily ROI rate as a FRACTION (0.005 for 0.5%/day), read from the live
   * settings row. Projections must use the same number the cron uses, so an
   * admin changing the rate moves every projected completion date with it.
   */
  async _dailyRate(client) {
    const db = client || prisma;
    const s = await db.systemSetting.findUnique({
      where: { id: 1 },
      select: { daily_roi_percentage: true },
    });
    const pct = new Decimal(s?.daily_roi_percentage ?? DEFAULT_DAILY_ROI_PERCENT);
    return { percent: pct, rate: pct.div(100) };
  }

  // Deposit creation

  /**
   * Extra `data` fields to spread into a `deposit.create({ data: ... })`.
   *
   * THE ENGINE IS CHOSEN FROM THIS INVESTMENT'S OWN FUNDING TIME — never from
   * the member's registration date, account age, or any AUTOMATIC user-level
   * flag. That is the whole correction: an existing member's new top-up is a
   * 3X tranche exactly like a brand-new member's first one, and their
   * pre-cutoff deposits stay legacy forever regardless.
   *
   * ── legacy_roi_override: the one deliberate exception ──
   * `User.legacy_roi_override` IS read here, on purpose. It is NOT the
   * account-level cohort bug capPolicy.js warns against reviving: that one was
   * INFERRED silently from registration date/created_at and applied
   * automatically to every member on one side of a date. This one is an
   * explicit admin grant — set only via CapService.setLegacyRoiOverride /
   * POST /admin/users/:userId/legacy-roi-override, audited on ActivationEvent
   * (LEGACY_ROI_ON/OFF) — extended or revoked for one member at a time. It
   * only ever affects deposits funded AFTER the flag is set: every existing
   * Deposit row already carries the policy_version it was stamped with at
   * creation, and this never rewrites one. And it is never inherited: a user
   * this member refers is a separate User row whose own flag defaults false,
   * so their deposits are still decided purely by capPolicy's date rule below.
   *
   * ── what the grant buys, and what it does not ──
   * It buys the ROI ENGINE: the deposit earns uncapped legacy ROI instead of
   * running down a 3X budget. It does NOT buy back the pre-cutoff WITHDRAWAL
   * rights, and the row it stamps is not pre-cutoff money however much it
   * looks like it. Since the cutoff, capital comes back through the daily
   * payout stream rather than as a separate withdrawal, and that rule is keyed
   * on when the money arrived — see legacyWithdrawablePrincipal. Nor does such
   * a deposit renew an exhausted 3X tranche: it replaces no budget, so it
   * clears no slot (see linkRenewal).
   *
   * That separation is the point. A flag that opened a money-out door would be
   * the same shape as every leak this engine exists to close, and combining
   * the two most generous settings — uncapped ROI and freely withdrawable
   * capital — is what turned this grant into a free renewal before the two
   * guards were keyed on the funding instant.
   *
   * `total_received` is deliberately left at its 0 default: the 3X budget is
   * the TOTAL payout and the whole of it is delivered by the daily stream, so
   * seeding the principal here would silently cut the member's payout by a
   * third and finish the top-up on day 200 instead of day 300.
   *
   * Deliberately does NOT inherit anything from a previous deposit: unlike the
   * unified 200-day lock (InvestmentService._getLockEndDate), every top-up
   * opens a brand-new 3X window against its own amount.
   *
   * @param {object} tx      the transaction client every live call site already
   *        runs inside — the override read below joins that same transaction
   *        rather than opening a second one.
   * @param {string} userId  whose override flag to check.
   * @param {Decimal|string|number} amount the deposit amount
   * @param {Date}   [fundedAt] when the money was received. Defaults to now,
   *        which is correct for every live path; the demo harness passes its
   *        virtual clock so a simulated pre-cutoff deposit is genuinely legacy.
   */
  /**
   * Which engine a deposit made right now would be stamped with — the whole
   * decision, as one pure function of (flag, funding instant).
   *
   * Extracted so the admin panel's "next deposit" preview is the SAME code
   * path that stamps the row, not a second opinion about it. The panel exists
   * to tell an admin what their click will actually do; a preview that
   * reimplements the branch is one edit away from confidently saying the
   * opposite. Pure and synchronous, so the agreement is testable without a
   * database — see capServiceDepositCapFields.test.js.
   */
  policyVersionForNextDeposit(hasOverride, fundedAt) {
    if (hasOverride) return POLICY_VERSION.LEGACY;
    return policyVersionFor(fundedAt || demoClock.now());
  }

  async depositCapFields(tx, userId, amount, fundedAt) {
    const db = tx || prisma;
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { legacy_roi_override: true },
    });

    const version = this.policyVersionForNextDeposit(user?.legacy_roi_override, fundedAt);

    if (version !== POLICY_VERSION.TOPUP_3X) {
      // Pre-cutoff: a legacy investment. Stamped with its version so the row
      // states its own engine, but carrying no ceiling — which is exactly the
      // shape every pre-existing legacy row already has.
      return { policy_version: POLICY_VERSION.LEGACY };
    }

    // cycle_amount starts equal to the money received. Only the admin
    // "Recalculate 3X cycle" mode moves it afterwards (together with
    // max_eligible); `amount` itself is never rewritten.
    return {
      policy_version: POLICY_VERSION.TOPUP_3X,
      cap_multiplier: CAP_MULTIPLIER,
      max_eligible: maxEligibleFor(new Decimal(amount), CAP_MULTIPLIER),
      cycle_amount: new Decimal(amount),
    };
  }

  // Legacy ROI override (admin-only, per user, forward-only)

  /**
   * Grant or revoke this member's legacy-ROI override. Reason mandatory,
   * audited on ActivationEvent — the same append-only table ActivationService
   * uses for its own admin overrides — so every grant/revoke, by whom and why,
   * stays permanently readable.
   *
   * Only ever changes what depositCapFields stamps onto DEPOSITS CREATED FROM
   * NOW ON. `policy_version` is set once, at deposit-creation time, and is
   * otherwise immutable, so this call never rewrites an existing Deposit row —
   * granting or revoking the flag has no effect on money already earned.
   */
  async setLegacyRoiOverride(userId, { enable, reason, actorId, correlationId }) {
    const trimmed = String(reason || '').trim();
    if (!trimmed) {
      throw Object.assign(new Error('A reason is required to change a legacy ROI override'), { status: 400 });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

    await prisma.$transaction(async (tx) => {
      // Same lock as leaderboard recompute: an old snapshot cannot be
      // published after the visibility change commits.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${778802})`;
      await tx.user.update({
        where: { id: userId },
        data: { legacy_roi_override: enable },
      });

      await tx.activationEvent.create({
        data: {
          user_id: userId,
          kind: enable ? 'LEGACY_ROI_ON' : 'LEGACY_ROI_OFF',
          reason: trimmed,
          actor_id: actorId,
          correlation_id: correlationId || null,
        },
      });
      await tx.teamTurnoverRank.deleteMany({});
    });

    this._invalidateLegacyReporting();

    console.warn(
      `[CAP] Legacy ROI override ${enable ? 'GRANTED' : 'REVOKED'} user=${userId} actor=${actorId} reason="${trimmed}"`
    );
    return this.getLegacyRoiStatus(userId);
  }

  /**
   * "Old RoI" — the one-click grant next to a recent deposit on the admin's
   * quick list. Owner call, 21 Sept: this one path is allowed to ask the
   * admin nothing, not even a reason. setLegacyRoiOverride above stays
   * exactly as strict as it was for anyone using the reasoned panel — this is
   * a second, narrower door, not a bypass of the first one's guard.
   *
   * Deliberately ALWAYS grants and never toggles: a quick "was it already
   * on?" read isn't worth the round trip the button is trying to save, and a
   * click on an already-granted row is a harmless no-op (same flag, one more
   * audit row). Revoking is not offered here — an admin undoing an override
   * still goes through setLegacyRoiOverride, where a revoke SHOULD cost them
   * a typed reason.
   *
   * Same shape as setLegacyRoiOverride's own transaction (flag flip + one
   * ActivationEvent, same table, same kind), just with a fixed reason string
   * standing in for the one nobody typed — so every quick grant is still
   * traceable to an admin and a moment.
   */
  async quickGrantLegacyRoi(userId, { actorId, correlationId } = {}) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

    const reason = 'Old RoI — admin quick action from the recent-deposits list';

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${778802})`;
      await tx.user.update({
        where: { id: userId },
        data: { legacy_roi_override: true },
      });

      await tx.activationEvent.create({
        data: {
          user_id: userId,
          kind: 'LEGACY_ROI_ON',
          reason,
          actor_id: actorId,
          correlation_id: correlationId || null,
        },
      });
      await tx.teamTurnoverRank.deleteMany({});
    });

    this._invalidateLegacyReporting();

    console.warn(`[CAP] Legacy ROI override GRANTED (quick) user=${userId} actor=${actorId}`);
    return this.getLegacyRoiStatus(userId);
  }

  _invalidateLegacyReporting() {
    // Lazy imports avoid the CapService / CommissionService dependency cycle.
    require('./CacheInvalidationService').invalidateAll();
    require('./AnalyticsService').clearSummaryCache();
    require('./GraphService').clearAdminCache();
  }

  /**
   * Current override flag — and deliberately NOTHING derived from the member's
   * registration date.
   *
   * An earlier draft returned `registered_pre_cutoff` (created_at <
   * CAP_CUTOFF_UTC) so the admin panel could say "this account is already
   * legacy, so granting the override changes nothing". That claim is false,
   * and false in the dangerous direction. capPolicy selects the engine from
   * EACH DEPOSIT'S OWN FUNDING TIME (policyVersionFor) and never from an
   * account age: a member who registered in March 2026 keeps every pre-cutoff
   * deposit legacy forever AND puts every new top-up under the 3X engine. For
   * exactly those accounts the grant is at its most consequential, not a
   * no-op — and with the cutoff now past, that banner would have rendered for
   * essentially the entire existing member base.
   *
   * Reading created_at as a proxy for "is this member legacy" is the precise
   * inference behind the documented over-payment incident. It is kept out of
   * the engine (see utils/capPolicy.js) and it is kept out of the advice given
   * to the admin who operates the engine.
   */
  /**
   * This member's grant/revoke trail, newest first, with the admin who did it.
   *
   * A separate method rather than inline in getLegacyRoiStatus for the same
   * reason fundedAtOrAfterCutoffWhere lives outside capPolicy: that method
   * carries a blunt regression guard forbidding the string `created_at` in its
   * body, because reading User.created_at to infer a cohort IS the documented
   * incident. This orders ActivationEvent.created_at — a different table, an
   * entirely legitimate use — but the guard is a plain scan and cannot tell
   * them apart, and it should stay that absolute. So the query moved rather
   * than the guard bending.
   *
   * actor_id has no relation on ActivationEvent, so the admin names are
   * resolved in one batched lookup rather than N+1 per event.
   */
  async _legacyRoiHistory(userId, take = 10) {
    const events = await prisma.activationEvent.findMany({
      where: { user_id: userId, kind: { in: ['LEGACY_ROI_ON', 'LEGACY_ROI_OFF'] } },
      orderBy: { created_at: 'desc' },
      take,
      select: {
        kind: true, reason: true, actor_id: true, correlation_id: true, created_at: true,
      },
    });
    if (events.length === 0) return [];

    const actorIds = [...new Set(events.map((e) => e.actor_id).filter(Boolean))];
    const actors = actorIds.length
      ? await prisma.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, full_name: true, email: true },
      })
      : [];
    const byId = new Map(actors.map((a) => [a.id, a]));

    return events.map((e) => {
      const actor = e.actor_id ? byId.get(e.actor_id) : null;
      return {
        kind: e.kind,
        granted: e.kind === 'LEGACY_ROI_ON',
        reason: e.reason,
        ticket: e.correlation_id,
        at: e.created_at,
        at_ist: this.formatIST(e.created_at),
        actor: actor ? (actor.full_name || actor.email) : null,
      };
    });
  }

  async getLegacyRoiStatus(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, legacy_roi_override: true },
    });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

    const [renewal, history] = await Promise.all([
      this.getRenewalState(userId),
      this._legacyRoiHistory(userId),
    ]);

    return {
      legacy_roi_override: user.legacy_roi_override,

      // What a deposit made right now WOULD be stamped, under the flag as it
      // stands and as it would stand after toggling. This is the true version
      // of the claim the rejected `registered_pre_cutoff` banner tried to make:
      // it answers "does this grant change anything?" from the engine's own
      // decision function instead of from the member's account age.
      next_deposit_policy: this.policyVersionForNextDeposit(user.legacy_roi_override),
      next_deposit_policy_if_toggled: this.policyVersionForNextDeposit(!user.legacy_roi_override),

      // Whether an exhausted 3X tranche is currently freezing this member.
      // A fact about their DEPOSITS, not about when they registered — and the
      // one the admin needs before granting, because a deposit made under the
      // override carries no 3X budget and so renews nothing. Granting before
      // the member renews leaves them stuck; the panel says so.
      renewal: {
        frozen: renewal.frozen,
        slot_count: renewal.slots.length,
        required_amount: renewal.required_amount,
        next_required: renewal.next_required || '0.00',
      },

      history,
    };
  }

  /**
   * Deposits funded in the last `hours` (default 24), across every member —
   * the admin's "Old RoI" quick-grant list. Read-only: it never stamps or
   * rewrites anything, it just tells the admin what recently landed and
   * whether that member already carries the override.
   *
   * Reuses fundedAtOrAfterCutoffWhere's COALESCE(funds_received_at,
   * created_at) rule with a rolling `since` instead of the fixed cutoff, so
   * "funded in the last 24h" answers the same way a cap decision would.
   *
   * Hard-capped at 200 rows rather than paginated — this list exists to be
   * glanced at between deposits, not paged through. If a 24h window ever
   * needs more than that, the fix is narrowing the window, not adding
   * pagination to what is supposed to be the simple view.
   */
  async getRecentDeposits({ hours = 24 } = {}) {
    const since = new Date(Date.now() - Number(hours) * 60 * 60 * 1000);

    const deposits = await prisma.deposit.findMany({
      where: fundedAtOrAfterCutoffWhere(since),
      select: {
        id: true,
        amount: true,
        funds_received_at: true,
        created_at: true,
        policy_version: true,
        user: { select: { id: true, full_name: true, email: true, legacy_roi_override: true } },
      },
      orderBy: [{ funds_received_at: 'desc' }, { created_at: 'desc' }],
      take: 200,
    });

    return deposits.map((d) => ({
      deposit_id: d.id,
      amount: d.amount,
      funded_at: d.funds_received_at || d.created_at,
      policy_version: d.policy_version,
      user: d.user,
    }));
  }

  /**
   * Match a freshly created deposit against the oldest exhausted investment
   * that is still waiting to be renewed, clearing one slot of the withdrawal
   * freeze. Call immediately after `deposit.create`, inside the same
   * transaction.
   *
   * One new top-up clears at most ONE slot, and only a slot whose amount it
   * meets or exceeds ("at least the exhausted amount"). A member with three
   * exhausted 1,000 slots therefore needs three renewals, not one large one —
   * that is the rule as chosen, and getRenewalState surfaces every outstanding
   * slot individually so the app can spell it out.
   *
   * Written as a single atomic UPDATE ... WHERE id = (SELECT ... FOR UPDATE
   * SKIP LOCKED) rather than a read-then-write: two deposits landing
   * concurrently would otherwise both read the same unrenewed slot and the
   * second would overwrite the first's claim, clearing two slots for the price
   * of one. SKIP LOCKED makes the loser take the next slot instead.
   *
   * Returns the renewed deposit id, or null when nothing matched (the normal
   * case: no exhausted slots, or a legacy member who can never have any).
   */
  async linkRenewal(tx, userId, newDepositId, amount, now) {
    const amt = new Decimal(amount);
    if (amt.lte(0)) return null;

    // the renewing deposit must itself carry a 3X budget
    // A slot exists because a tranche paid out its whole budget; clearing it
    // is supposed to REPLACE that budget with a fresh one. A deposit with no
    // ceiling replaces nothing, so it cannot discharge the obligation however
    // large it is.
    //
    // Two kinds of row reach here without one, and neither is a renewal:
    // a post-cutoff deposit by a member holding `legacy_roi_override`, and
    // AdminService's retroactive backfill stamped LEGACY_BACKFILL_AT. Left
    // unguarded, the first was a free lift: deposit under the override, clear
    // a slot, and — because that principal used to count as withdrawable —
    // take the same money straight back out, discharging the renewal at no
    // cost. legacyWithdrawablePrincipal closes the exit; this closes the
    // entrance, so the loop stays shut even if one of them is ever relaxed.
    //
    // Read rather than passed in: every creation path already created this row
    // inside `tx`, so asking the row is both cheap and impossible for a call
    // site to get wrong. (`max_eligible` can later be rewritten by an admin
    // cycle recalculation, but never from null to non-null or back, so whether
    // a row carries a 3X budget is fixed at creation.)
    //
    // The slot match below compares the ORIGINAL `amount`, not cycle_amount:
    // owner decision 8 Oct 2026, the renewal requirement of an exhausted cycle
    // stays the money originally put in, whatever an admin recalculated the
    // cycle to. A cycle an admin recalculation closed is stamped
    // renewed_by_deposit_id = its own id, so it never matches here.
    const renewing = await tx.deposit.findUnique({
      where: { id: newDepositId },
      select: { policy_version: true, max_eligible: true },
    });
    if (!isTopupDeposit(renewing)) return null;

    const stamp = now || new Date();

    const rows = await tx.$queryRaw`
      UPDATE "Deposit" AS d
         SET renewed_by_deposit_id = ${newDepositId},
             renewed_at = ${stamp}
       WHERE d.id = (
             SELECT s.id
               FROM "Deposit" s
              WHERE s.user_id = ${userId}
                AND s.is_capped = true
                AND s.max_eligible IS NOT NULL
                AND s.renewed_by_deposit_id IS NULL
                AND s.id <> ${newDepositId}
                AND s.amount <= ${amt}
              ORDER BY s.capped_at ASC NULLS LAST, s.created_at ASC
              LIMIT 1
                FOR UPDATE SKIP LOCKED
             )
      RETURNING d.id
    `;

    return rows?.[0]?.id || null;
  }

  // Renewal gate (withdrawal freeze)

  /**
   * Every exhausted investment still awaiting its renewal top-up.
   *
   * Intentionally NOT gated on the cohort check. A legacy member cannot match
   * this predicate at all — `is_capped` is only ever set by the cap engine and
   * `max_eligible` is only ever stamped for the capped cohort — so they are
   * provably never frozen without the code having to remember to ask. That
   * costs one indexed lookup (@@index([user_id, is_capped])) on the withdrawal
   * path, which is a user action, not the cron hot path.
   *
   * A cycle an admin "Recalculate 3X cycle" closed is stamped
   * renewed_by_deposit_id = its own id, so the `renewed_by_deposit_id: null`
   * filter below never treats it as a slot: it freezes nothing. The renewal
   * requirement of a genuine slot is its ORIGINAL `amount`, never the
   * recalculated cycle principal (owner decision, 8 Oct 2026).
   */
  async getRenewalState(userId, client) {
    const db = client || prisma;

    const slots = await db.deposit.findMany({
      where: {
        user_id: userId,
        is_capped: true,
        max_eligible: { not: null },
        renewed_by_deposit_id: null,
      },
      select: {
        id: true,
        amount: true,
        max_eligible: true,
        total_received: true,
        capped_at: true,
        created_at: true,
      },
      orderBy: [{ capped_at: 'asc' }, { created_at: 'asc' }],
    });

    if (slots.length === 0) {
      return { frozen: false, slots: [], required_amount: '0.00', largest_required: '0.00' };
    }

    let required = ZERO;
    let largest = ZERO;
    const detail = slots.map((s) => {
      const amt = new Decimal(s.amount);
      required = required.add(amt);
      if (amt.gt(largest)) largest = amt;
      return {
        deposit_id: s.id,
        invested: amt.toFixed(2),
        renewal_required: amt.toFixed(2),
        roi_paid: new Decimal(s.total_received).toFixed(2),
        capped_at: s.capped_at,
        capped_at_ist: this.formatIST(s.capped_at),
        started_at: s.created_at,
        started_at_ist: this.formatIST(s.created_at),
      };
    });

    return {
      frozen: true,
      slots: detail,
      // Sum of every outstanding slot — what it costs to clear the freeze
      // entirely. Because renewals are matched one-for-one, this must be paid
      // as separate top-ups of at least each slot's amount, not as one lump.
      required_amount: required.toFixed(2),
      // The OLDEST outstanding slot — renewals are matched oldest-first, so
      // this is the slot the member's next top-up will actually clear. It is
      // NOT enough to lift the freeze unless it is the only slot: the freeze
      // is all-or-nothing across every exhausted, unrenewed investment.
      next_required: detail[0].renewal_required,
      largest_required: largest.toFixed(2),
    };
  }

  /**
   * Refuse a withdrawal while any 3X tranche is exhausted and unrenewed.
   *
   * ── SCOPE, and its one honest limitation ──
   * The freeze is a NEW-ENGINE rule: it exists to make a member renew an
   * exhausted 3X tranche. It must never reach into money the legacy engine owns.
   *
   *   PRINCIPAL  — exempt whenever the member has PRE-CUTOFF principal
   *                available. That capital is cleanly separable (see
   *                legacyWithdrawablePrincipal), so a member's pre-cutoff
   *                investment keeps every withdrawal right it had, no matter
   *                what their 3X tranches are doing. Everything post-cutoff is
   *                already unreachable via assertPrincipalNotWithdrawable.
   *
   *                The exemption reads `available`, so it is exactly as narrow
   *                as that figure. It must stay that way: when `available`
   *                still counted override deposits, one such deposit bought a
   *                member out of a freeze three exhausted tranches had imposed,
   *                for the price of money they could withdraw again the same day.
   *
   *   ROI / REFERRAL — still frozen, as before.
   *                LIMITATION: `roi_balance` and `referral_balance` are single
   *                aggregate columns. Legacy ROI and 3X ROI are credited into
   *                the SAME column and nothing records which rupee came from
   *                which engine, so there is no honest way to release only the
   *                legacy share. Freezing the whole balance is the conservative
   *                direction — it withholds money temporarily rather than paying
   *                out money that may be owed to a 3X budget. Separating these
   *                needs a source-attributed ledger, which is a deliberate
   *                follow-up and NOT something to fake with a FIFO guess.
   *
   * Call inside the withdrawal transaction so the check and the balance debit
   * cannot straddle a concurrent renewal.
   *
   * @param {object} tx
   * @param {string} userId
   * @param {string} [walletType] the wallet being withdrawn from. Omitted by
   *        callers that are gating the whole action rather than one wallet.
   */
  async assertWithdrawalsUnfrozen(tx, userId, walletType) {
    const state = await this.getRenewalState(userId, tx);
    if (!state.frozen) return state;

    // Pre-cutoff principal is exempt — see SCOPE above.
    if (walletType === 'PRINCIPAL') {
      const legacy = await this.legacyWithdrawablePrincipal(tx, userId);
      if (legacy.available.gt(0)) return state;
    }

    // One slot: naming its amount is exact. Several: the freeze only lifts
    // when ALL of them are renewed, and because renewals are matched one-for-one
    // that has to be paid as separate top-ups, not one lump — so quote the
    // total AND the individual amounts, or the member pays and stays frozen.
    const amounts = state.slots.map((sl) => sl.renewal_required).join(', ');
    const err = new Error(
      state.slots.length === 1
        ? `Withdrawals are paused. Your investment has completed its 3X cycle — ` +
          `top up at least ₹${state.next_required} to reactivate withdrawals.`
        : `Withdrawals are paused. ${state.slots.length} investments have completed their 3X cycles — ` +
          `top up ₹${state.required_amount} in total, as separate top-ups of at least ` +
          `₹${amounts}, to reactivate withdrawals.`
    );
    err.status = 403;
    err.code = 'RENEWAL_REQUIRED';
    err.renewal = state;
    throw err;
  }

  /**
   * How much PRINCIPAL this member may withdraw, and what is holding the rest.
   *
   * ── the rule is about WHEN the money arrived ──
   * Since the cutoff, invested capital comes back through the daily payout
   * stream rather than as a separate withdrawal. Two streams can return it and
   * the rule is the same for both:
   *
   *   3X tranche              the budget IS the total lifetime payout, capital
   *                           included — 1X of the stream is the money coming
   *                           back, 2X is profit. Paying the principal out on
   *                           top would make the lifetime total 4X.
   *   post-cutoff LEGACY      a deposit funded after the cutoff by a member
   *   (`legacy_roi_override`) holding the admin override. It earns uncapped
   *                           legacy ROI — that is what the grant buys — and
   *                           the capital comes back through that stream,
   *                           which is unbounded and so returns it faster than
   *                           the 3X one does.
   *
   * The override decides which stream returns the capital. It does not decide
   * whether the separate withdrawal door is open, and it must not: it is a
   * flag, and a flag that opens a money-out door is the shape of every leak
   * this engine exists to close. Before this was keyed on the funding instant,
   * an override deposit counted as withdrawable, which made it a free renewal —
   * deposit, clear an exhausted slot (see linkRenewal), withdraw the same money
   * back, and three exhausted 3X tranches stopped freezing anything.
   *
   *   available = wallet principal
   *             - (every 3X tranche's principal)
   *             - (every post-cutoff LEGACY deposit's principal)
   *
   * PRE-cutoff money is untouched by all of it. A member who holds pre-cutoff
   * deposits keeps every legacy right they had, including withdrawing that
   * principal under the 200-day lock, and nothing a post-cutoff deposit does
   * can take it away. For a purely legacy member `available` is their whole
   * wallet and nothing changes; for a purely 3X member it is zero and the
   * withdrawal is refused exactly as before; for a mixed member it is precisely
   * their pre-cutoff money.
   *
   * ── deliberately NOT the same figure the ROI engine uses ──
   * `legacyPrincipal(ctx, ...)` subtracts only the 3X notional, so an override
   * deposit DOES earn uncapped legacy ROI there. That asymmetry is the whole
   * point of the grant and the two must not be reconciled into one number: one
   * answers "what earns at the legacy rate?", this one answers "what may leave
   * the building?".
   *
   * The two sums are kept apart rather than added in SQL so the refusal can
   * name the right stream — quoting the 3X window at a member whose capital is
   * actually in an uncapped legacy stream would be false.
   *
   * @param {object} client an open transaction, or the module client
   * @returns {Promise<{available: Decimal, locked: Decimal, topupLocked: Decimal, postCutoffLegacyLocked: Decimal, walletPrincipal: Decimal, hasTopups: boolean, hasLocked: boolean}>}
   */
  async legacyWithdrawablePrincipal(client, userId) {
    // 3X principal held in the wallet is each cycle's CYCLE principal
    // (cycle_amount ?? amount): an admin recalculation moves wallet and
    // cycle_amount together, so this keeps a raised cycle locked and a cut one
    // from freeing legacy money. Two aggregates stand in for SQL COALESCE,
    // which Prisma's aggregate cannot express; they are disjoint on
    // `cycle_amount` so nothing is counted twice.
    const [wallet, topupCycleAgg, topupUnstampedAgg, postCutoffLegacyAgg] = await Promise.all([
      client.wallet.findUnique({
        where: { user_id: userId },
        select: { principal_balance: true },
      }),
      client.deposit.aggregate({
        where: { user_id: userId, max_eligible: { not: null }, cycle_amount: { not: null } },
        _sum: { cycle_amount: true },
      }),
      client.deposit.aggregate({
        where: { user_id: userId, max_eligible: { not: null }, cycle_amount: null },
        _sum: { amount: true },
      }),
      // Post-cutoff money with no 3X ceiling. `max_eligible: null` keeps the
      // two sums disjoint, so adding them cannot double-count: a 3X tranche is
      // post-cutoff by construction and would otherwise match both.
      client.deposit.aggregate({
        where: {
          user_id: userId,
          max_eligible: null,
          ...fundedAtOrAfterCutoffWhere(),
        },
        _sum: { amount: true },
      }),
    ]);

    const walletPrincipal = Decimal.max(new Decimal(wallet?.principal_balance || 0), ZERO);
    const topupLocked = new Decimal(topupCycleAgg._sum.cycle_amount || 0)
      .add(new Decimal(topupUnstampedAgg._sum.amount || 0));
    const postCutoffLegacyLocked = new Decimal(postCutoffLegacyAgg._sum.amount || 0);
    const locked = topupLocked.add(postCutoffLegacyLocked);

    return {
      walletPrincipal,
      topupLocked,
      postCutoffLegacyLocked,
      locked,
      // Retained with its original meaning — "holds a 3X tranche" — because the
      // read model and the diagnostics ask exactly that. The withdrawal guard
      // must NOT use it: an override-only member has no tranche and would fall
      // straight through the check. It asks hasLocked.
      hasTopups: topupLocked.gt(0),
      hasLocked: locked.gt(0),
      available: Decimal.max(walletPrincipal.sub(locked), ZERO),
    };
  }

  /**
   * The member-facing sentence explaining why principal is not withdrawable,
   * naming the stream that is actually returning their capital.
   */
  _lockedPrincipalReason(state) {
    const head = 'Your invested capital is returned inside your daily payout, not as a separate withdrawal.';

    if (state.topupLocked.gt(0) && state.postCutoffLegacyLocked.gt(0)) {
      return `${head} Your top-ups pay back 3X their amount in total — capital plus profit — ` +
        'and your legacy-rate investments pay theirs back through uncapped daily ROI.';
    }
    if (state.topupLocked.gt(0)) {
      return `${head} Each top-up pays back 3X its amount in total — your capital plus ` +
        'profit — released at the daily ROI rate (0.5% a day, so 600 days) until 3X is paid.';
    }
    return `${head} Your investments earn the uncapped legacy rate, so the capital comes ` +
      'back through the daily ROI and that ROI keeps paying after it.';
  }

  /**
   * Refuse a PRINCIPAL withdrawal that would reach into post-cutoff capital.
   *
   * Throws only for the part that is genuinely locked inside a payout stream —
   * a 3X budget, or the uncapped legacy stream an override deposit earns in.
   * A PRE-cutoff member is never touched by this — `available` is their whole
   * wallet — so they fall through to the unchanged 200-day lock, and a mixed
   * member can still withdraw their pre-cutoff principal in full.
   *
   * @param {object} client an open transaction, or the module client
   * @param {string} userId
   * @param {Decimal|string|number} [amount] the amount being requested. Omitted
   *        by the pre-OTP courtesy check, which only asks "is anything at all
   *        withdrawable?".
   * @returns {Promise<Decimal>} the legacy principal available.
   */
  async assertPrincipalNotWithdrawable(client, userId, amount) {
    const state = await this.legacyWithdrawablePrincipal(client, userId);

    // Nothing post-cutoff at all — behaviour identical to before this engine
    // existed. Guarded on hasLocked, NOT hasTopups: a member whose only
    // post-cutoff money is an override deposit holds no 3X tranche, so
    // hasTopups is false for them and this would hand back the whole wallet.
    if (!state.hasLocked) return state.available;

    const wanted = amount === undefined || amount === null ? null : new Decimal(amount);

    if (state.available.lte(0)) {
      const err = new Error(
        `${this._lockedPrincipalReason(state)} Withdraw from your ROI balance instead.`
      );
      err.status = 400;
      err.code = 'PRINCIPAL_IN_CAP_STREAM';
      throw err;
    }

    if (wanted && wanted.gt(state.available)) {
      const err = new Error(
        `Only ${state.available.toFixed(2)} of your principal is withdrawable. ` +
        `${state.locked.toFixed(2)} is invested in deposits whose capital is returned ` +
        'inside their daily payout rather than as a separate withdrawal.'
      );
      err.status = 400;
      err.code = 'PRINCIPAL_PARTIALLY_IN_CAP_STREAM';
      err.available = state.available.toFixed(2);
      throw err;
    }

    return state.available;
  }

  // Daily credit path

  /**
   * Load a user's engine context inside an open transaction.
   *
   * Splits the member's ACTIVE deposits into their two halves and returns both,
   * so the caller can pay legacy ROI and 3X ROI in the same transaction without
   * either one seeing the other's principal.
   *
   * Returns null only when the member holds no active deposits at all.
   *
   * The advisory lock is taken ONLY when the member actually holds a 3X tranche,
   * because only 3X budgets are read-modify-written. A purely legacy member
   * takes no lock — exactly as before this engine existed — at the cost of one
   * indexed existence check, which replaces the user lookup this method used to
   * do for everyone. Same round-trip count, no new cost on the legacy path.
   *
   * @param {object} tx
   * @param {string} userId
   */
  async loadContext(tx, userId) {
    // Cheap existence probe on @@index([user_id, policy_version]). We must know
    // whether to lock BEFORE reading the budgets, or the read-modify-write below
    // would straddle the lock and two concurrent credits could both see the same
    // headroom.
    const anyTopup = await tx.deposit.findFirst({
      where: { user_id: userId, max_eligible: { not: null } },
      select: { id: true },
    });

    if (anyTopup) await this._acquireUserLock(tx, userId);

    // Wallet principal as of the lock, read BEFORE the deposits. An admin edit
    // or "Recalculate 3X cycle" holds this lock while it moves the wallet and
    // the cycles together, so this read never mixes an old wallet with new
    // cycles. Reading it before the deposits also means a payment approval
    // (which takes no advisory lock) committing in between can only leave an
    // OLD wallet against NEW deposits — legacy reads low, an underpay for one
    // day — never a raised wallet against old deposits, which would pay the new
    // money as uncapped legacy ROI.
    const lockedWallet = anyTopup
      ? await tx.wallet.findUnique({ where: { user_id: userId }, select: { principal_balance: true } })
      : null;

    const deposits = await tx.deposit.findMany({
      where: { user_id: userId, is_active: true },
      select: {
        id: true,
        amount: true,
        cycle_amount: true,
        policy_version: true,
        max_eligible: true,
        total_received: true,
        is_capped: true,
      },
      orderBy: { created_at: 'asc' }, // oldest investment first
    });

    if (deposits.length === 0) return null;

    let legacyNotional = new Decimal(0);
    // EVERY 3X tranche's principal, exhausted ones included. This is the figure
    // subtracted from the wallet to find legacy principal, and it must include
    // capped tranches: their capital was returned inside the payout stream but
    // it never physically left principal_balance, so it is still sitting there
    // and must not be handed to the legacy calculation as if it were legacy money.
    let topupTotalNotional = new Decimal(0);
    let uncappedSum = new Decimal(0);
    let headroom = new Decimal(0);
    const open = [];

    for (const d of deposits) {
      // A 3X tranche earns on its CYCLE principal (cycle_amount ?? amount),
      // which an admin recalculation may have moved; a legacy row on amount.
      // Carrying it here is what makes planDailyRoi, planSpecialCredit and
      // scaleBase follow a recalculated cycle from the next run on.
      const amt = cycleBaseOf(d);

      if (!isTopupDeposit(d)) {
        legacyNotional = legacyNotional.add(amt);
        continue;
      }

      topupTotalNotional = topupTotalNotional.add(amt);
      if (d.is_capped) continue;

      const room = new Decimal(d.max_eligible).sub(new Decimal(d.total_received));
      if (room.lte(0)) continue; // exhausted but not yet flagged

      open.push({
        id: d.id,
        amount: amt,
        headroom: room,
        total_received: new Decimal(d.total_received),
        max_eligible: new Decimal(d.max_eligible),
      });
      uncappedSum = uncappedSum.add(amt);
      headroom = headroom.add(room);
    }

    return {
      hasLegacy: legacyNotional.gt(0),
      hasTopups: topupTotalNotional.gt(0),
      legacyNotional,
      topupTotalNotional,
      deposits: open,
      headroom,
      uncappedSum,
      // Retained for the Special ROI path, which bounds a promo credit by the
      // member's yielding principal rather than computing it per tranche.
      totalSum: legacyNotional.add(topupTotalNotional),
      // Wallet principal read under the 3X lock (null for legacy-only members,
      // who take no lock). Engines must plan with this, not an earlier read.
      lockedPrincipal: lockedWallet ? new Decimal(String(lockedWallet.principal_balance ?? 0)) : null,
    };
  }

  /**
   * The member's LEGACY principal: the part of the wallet that is not backing a
   * 3X tranche.
   *
   * 3X principal can never be withdrawn, so it is always fully present in
   * `principal_balance`. The notional is each cycle's CYCLE principal
   * (cycle_amount ?? amount); the one path that changes a cycle principal, the
   * admin "Recalculate 3X cycle" mode, moves the wallet by exactly the same
   * amount in the same transaction. Subtracting the 3X notional therefore
   * yields the legacy principal exactly, at every instant, with no separate
   * ledger to keep in step.
   *
   * Deliberately NOT bounded by `legacyNotional`. A legacy member's wallet may
   * legitimately exceed their tracked deposit rows (admin-credited principal
   * that predates the retroactive-deposit backfill), and they have always
   * earned on the wallet figure. Bounding it here would quietly cut their ROI,
   * which is the one thing the legacy half must never do.
   *
   * The `hasLegacy` guard is what keeps that generosity from leaking the other
   * way: a member with no legacy deposits at all gets zero, so a 3X-only member
   * whose wallet somehow exceeds their tranches cannot earn uncapped ROI on the
   * difference.
   */
  legacyPrincipal(ctx, walletPrincipal) {
    const principal = Decimal.max(new Decimal(walletPrincipal || 0), ZERO);
    if (!ctx) return principal;
    if (!ctx.hasLegacy) return ZERO;
    return Decimal.max(principal.sub(ctx.topupTotalNotional), ZERO);
  }

  /**
   * The share of a member's wallet principal that is still earning.
   *
   * Legacy principal always earns. 3X principal earns only while the tranche
   * behind it still has budget, so an exhausted tranche's capital drops out —
   * it keeps contributing to the 3X notional forever but must stop yielding.
   *
   * Used by the Special ROI path, where the credit is decided by the promotion
   * rather than per tranche; the daily ROI path uses planDailyRoi, which
   * applies the same bound per deposit.
   *
   * Returns the balance untouched — no arithmetic at all — for a member holding
   * no 3X tranche, which is the pre-existing behaviour for every legacy member.
   */
  scaleBase(ctx, principalBalance) {
    const base = Decimal.max(new Decimal(principalBalance || 0), ZERO);
    if (!ctx || !ctx.hasTopups) return base;
    const legacyPart = this.legacyPrincipal(ctx, base);
    return Decimal.min(base, legacyPart.add(ctx.uncappedSum));
  }

  /**
   * Plan one day of standard ROI for a member, across BOTH engines.
   *
   * The result is the SUM of two independent calculations that never see each
   * other's principal:
   *
   *   legacy half — `legacyPrincipal x rate`, exactly the one-line calculation
   *                 that has always run. Uncapped, unbounded, unchanged.
   *   3X half     — every open tranche earns the daily rate on ITS OWN amount, clamped to
   *                 its own remaining budget. Adding a tranche never changes
   *                 what an existing one pays; each runs its own clock (600 days at 0.5%).
   *
   * For a member holding only legacy deposits the 3X half is empty and this
   * reduces to `principal x rate` — the original expression, same number. For a
   * member holding only 3X tranches the legacy half is zero and this reduces to
   * the per-tranche sum the 3X engine always produced. Neither existing shape
   * changes; only the mixed account is new.
   *
   * Two bounds apply to the 3X half, in this order:
   *   1. `cover` — the open tranches' notional, capped at the 3X-attributable
   *      wallet principal. Scaling is proportional so the result cannot depend
   *      on deposit ordering; in the normal case cover === the notional and no
   *      scaling happens at all.
   *   2. each share is clamped to that tranche's own remaining budget, so a
   *      final partial day pays out the exact remainder and not a rupee more.
   *
   * @param {object} ctx    from loadContext (null when the member has no deposits)
   * @param {Decimal} rate  daily rate as a FRACTION (0.005 for 0.5%)
   * @param {Decimal|string|number} walletPrincipal live wallet principal
   * @returns {{amount, legacyAmount, topupAmount, allocations, full, exhausted, hasOpenTopups}}
   */
  planDailyRoi(ctx, rate, walletPrincipal) {
    const r = new Decimal(rate);
    const principal = Decimal.max(new Decimal(walletPrincipal || 0), ZERO);

    const empty = {
      amount: ZERO,
      legacyAmount: ZERO,
      topupAmount: ZERO,
      allocations: [],
      full: ZERO,
      exhausted: false,
      hasOpenTopups: false,
    };

    if (!ctx || r.lte(0) || principal.lte(0)) return empty;

    // Legacy half
    const legacyBase = this.legacyPrincipal(ctx, principal);
    const legacyAmount = legacyBase.mul(r);

    // 3X half
    // Whatever principal is not legacy is backing the tranches. For a mixed
    // member that is exactly topupTotalNotional; for a 3X-only member it is the
    // whole wallet, which is what the engine always used.
    const topupPrincipal = Decimal.max(principal.sub(legacyBase), ZERO);
    const notional = ctx.uncappedSum;
    const cover = Decimal.min(notional, topupPrincipal);

    const allocations = [];
    let topupAmount = ZERO;
    let full = ZERO;

    if (ctx.deposits.length > 0 && ctx.headroom.gt(0) && cover.gt(0)) {
      // 1 in the normal case — computed only when the member is actually
      // under-collateralised, so the common path does no division.
      const scale = cover.lt(notional) && notional.gt(0) ? cover.div(notional) : null;

      for (const d of ctx.deposits) {
        const base = scale ? d.amount.mul(scale) : d.amount;
        const due = base.mul(r);
        if (due.lte(0)) continue;

        full = full.add(due);
        const share = Decimal.min(due, d.headroom);
        if (share.lte(0)) continue;

        allocations.push({ deposit_id: d.id, amount: share });
        topupAmount = topupAmount.add(share);
      }
    }

    // No reconciliation pass is needed (unlike planCredit): each share is
    // computed independently against its own deposit and the total is the honest
    // sum of exactly the numbers written, so wallet and deposits can never
    // disagree by a rounding ulp.
    return {
      amount: legacyAmount.add(topupAmount),
      legacyAmount,
      topupAmount,
      allocations,
      full,
      // "Every 3X tranche this member holds is finished." Says nothing about the
      // legacy half, which never exhausts — so ROIService must not read this as
      // "stop paying this member".
      exhausted: ctx.hasTopups && topupAmount.gte(ctx.headroom),
      hasOpenTopups: ctx.deposits.length > 0 && ctx.headroom.gt(0),
    };
  }

  /**
   * Plan one day of SPECIAL ROI across both engines.
   *
   * Special ROI pays a promo rate on live principal rather than a per-tranche
   * 1%, so it cannot reuse planDailyRoi. But it faces the same mixed-account
   * problem, and gets the same answer: split the principal, rate each half
   * independently, and let only the 3X half consume 3X budget.
   *
   *   legacy half — `legacy principal x rate`. Never clamped, never allocated,
   *                 consumes no headroom. It is not part of the 3X system.
   *   3X half     — rated on the tranche-backed principal, then clamped to the
   *                 remaining headroom and split across the open tranches by
   *                 planCredit.
   *
   * Without this split a mixed member's legacy promo income would be silently
   * capped by — and charged against — a 3X budget it has nothing to do with,
   * and would stop entirely the moment their top-up exhausted.
   *
   * @param {object} ctx from loadContext (may be null)
   * @param {Decimal|string|number} walletPrincipal
   * @param {Decimal|string|number} dailyRate promo rate as a FRACTION
   * @returns {{amount, legacyAmount, topupAmount, allocations, exhausted}}
   */
  planSpecialCredit(ctx, walletPrincipal, dailyRate) {
    const principal = Decimal.max(new Decimal(walletPrincipal || 0), ZERO);
    const rate = new Decimal(dailyRate || 0);

    if (rate.lte(0) || principal.lte(0)) {
      return { amount: ZERO, legacyAmount: ZERO, topupAmount: ZERO, allocations: [], exhausted: false };
    }

    // No deposits at all — nothing to attribute the promo to either way, so
    // fall back to the plain calculation the pre-cap engine did.
    if (!ctx) {
      const flat = principal.mul(rate);
      return { amount: flat, legacyAmount: flat, topupAmount: ZERO, allocations: [], exhausted: false };
    }

    const legacyBase = this.legacyPrincipal(ctx, principal);
    const legacyAmount = legacyBase.mul(rate);

    // The tranche-backed principal, bounded by what the OPEN tranches actually
    // hold — an exhausted tranche's capital must stop producing yield.
    const topupPrincipal = Decimal.min(
      ctx.uncappedSum,
      Decimal.max(principal.sub(legacyBase), ZERO)
    );

    let topupAmount = ZERO;
    let allocations = [];
    if (topupPrincipal.gt(0)) {
      const plan = this.planCredit(ctx, topupPrincipal.mul(rate));
      topupAmount = plan.amount;
      allocations = plan.allocations;
    }

    return {
      amount: legacyAmount.add(topupAmount),
      legacyAmount,
      topupAmount,
      allocations,
      exhausted: ctx.hasTopups && ctx.headroom.lte(0),
    };
  }

  /**
   * Clamp a PRE-COMPUTED credit to the remaining budget and split it across the
   * user's open investments. Used by the Special ROI promo cycles, where the
   * amount is decided by the promotion rather than per investment.
   *
   * Allocation is pro-rata by REMAINING BUDGET, not by deposit amount. That
   * choice is load-bearing: budget-weighted shares can never push any single
   * investment past its own ceiling (so no spill-over pass is needed) and they
   * always sum to exactly the clamped total.
   *
   * @returns {{amount: Decimal, allocations: Array, exhausted: boolean}}
   */
  planCredit(ctx, rawAmount) {
    const raw = new Decimal(rawAmount);

    if (!ctx || ctx.deposits.length === 0 || ctx.headroom.lte(0)) {
      return { amount: ZERO, allocations: [], exhausted: true };
    }

    const amount = Decimal.min(raw, ctx.headroom);
    if (amount.lte(0)) {
      return { amount: ZERO, allocations: [], exhausted: false };
    }

    const allocations = [];
    let assigned = ZERO;

    for (let i = 0; i < ctx.deposits.length; i += 1) {
      const d = ctx.deposits[i];
      const outstanding = amount.sub(assigned);
      if (outstanding.lte(0)) break;

      let share;
      if (i === ctx.deposits.length - 1) {
        // The last investment absorbs the remainder, so the parts add back up
        // to the credited total instead of leaving rounding dust stranded.
        share = outstanding;
      } else {
        share = amount.mul(d.headroom).div(ctx.headroom);
      }

      // An allocation may never exceed the ceiling it is charged against, nor
      // the amount still to be handed out.
      if (share.gt(d.headroom)) share = d.headroom;
      if (share.gt(outstanding)) share = outstanding;
      if (share.lte(0)) continue;

      allocations.push({ deposit_id: d.id, amount: share });
      assigned = assigned.add(share);
    }

    // Reconciliation
    // Decimal division and subtraction both round to the runtime's significant-
    // digit limit, so a proportional split followed by "give the last one the
    // remainder" can land a single ulp (~1e-15 rupees) ABOVE the requested
    // amount. Financially that is nothing, but it would mean the wallet is
    // credited a different figure than the deposits are charged. Trim the
    // overshoot off the last allocation and then take the HONEST sum as the
    // credited amount, so `plan.amount === sum(allocations)` is true by
    // construction rather than by assumption.
    let total = allocations.reduce((s, a) => s.add(a.amount), ZERO);
    if (total.gt(amount) && allocations.length > 0) {
      const last = allocations[allocations.length - 1];
      last.amount = Decimal.max(last.amount.sub(total.sub(amount)), ZERO);
      total = allocations.reduce((s, a) => s.add(a.amount), ZERO);
    }

    return { amount: total, allocations, exhausted: total.gte(ctx.headroom) };
  }

  /**
   * Persist an allocation plan: charge each investment and close any that have
   * now reached their ceiling. Must run inside the same transaction that
   * credits the wallet, so a credit and its budget consumption commit or roll
   * back together.
   */
  async applyCredit(tx, userId, plan, sourceType, creditDate, now) {
    if (!plan || plan.allocations.length === 0) return;

    const stamp = now || new Date();

    for (const a of plan.allocations) {
      await tx.deposit.update({
        where: { id: a.deposit_id },
        data: { total_received: { increment: a.amount } },
      });
    }

    // Durable audit trail + the idempotency backstop. The unique index on
    // (deposit_id, source_type, credit_date) means a same-day re-credit raises
    // P2002 and rolls the whole transaction back rather than paying twice.
    //
    // This ledger — not SUM(Transaction.amount) — is the source of truth for
    // "unlocked today", because the transaction ledger re-states amounts it did
    // not credit (FUTURE_STAKE_UNLOCK replays the original stake amount 200
    // days later), which would corrupt any total derived from it.
    await tx.capCredit.createMany({
      data: plan.allocations.map((a) => ({
        deposit_id: a.deposit_id,
        user_id: userId,
        source_type: sourceType,
        credit_date: creditDate,
        amount: a.amount,
      })),
    });

    // Close every investment that has reached its ceiling. Expressed as one
    // set-based statement so the comparison happens against the values just
    // written, with no read-back into JS.
    await tx.$executeRaw`
      UPDATE "Deposit"
         SET is_capped = true,
             capped_at = ${stamp}
       WHERE user_id = ${userId}
         AND is_capped = false
         AND max_eligible IS NOT NULL
         AND total_received >= max_eligible
    `;
  }

  // Read model (user portal + admin)

  /**
   * The 3X panel payload. Returns `{ enabled: false }` for a member who holds no
   * 3X tranche, so the frontend can simply not render the panel for them.
   *
   * "Holds a 3X tranche" is a fact about their DEPOSITS, not about when they
   * registered: a member who joined in March and topped up in September sees
   * this panel for that top-up, alongside their untouched legacy investments.
   *
   * Every investment carries its own projection: when it started, what it pays
   * a day, how much of its budget is gone, and the exact date it is expected to
   * finish. Projections assume the CURRENT daily rate continues, which is
   * stated in the payload so the UI can label them as estimates rather than
   * promises.
   *
   * ── recalculated cycles (8 Oct 2026) ──
   * Every per-cycle figure that is about what the cycle EARNS (invested,
   * daily ROI, capital/profit split, break-even) reads the cycle principal,
   * cycle_amount ?? amount, so after an admin "Recalculate 3X cycle" the panel
   * shows exactly what the engine will pay from the next run. Nothing in the
   * member payload says a recalculation happened: cycle_rebased_at and the
   * original amount are added ONLY when `opts.admin` is set (the admin
   * financials view), and a cycle the recalculation closed (renewed by its own
   * id) is shown as a plain completed cycle, not as "renewed".
   *
   * `renewal_required` per cycle is the ORIGINAL amount (owner decision: the
   * renewal requirement of an exhausted cycle never follows a recalculation),
   * which is what getRenewalState and linkRenewal enforce.
   *
   * @param {string} userId
   * @param {{admin?: boolean}} [opts]
   */
  async getUserCapStatus(userId, opts = {}) {
    const forAdmin = Boolean(opts && opts.admin);
    const multiplier = CAP_MULTIPLIER;

    // Does this member hold any 3X tranche at all? One indexed probe, and it
    // asks about deposits rather than about the member — a legacy-only account
    // gets `enabled: false` and a mixed account gets the panel.
    const anyTopup = await prisma.deposit.findFirst({
      where: { user_id: userId, max_eligible: { not: null } },
      select: { id: true },
    });

    if (!anyTopup) {
      return {
        enabled: false,
        cutoff_ist: CAP_CUTOFF_IST,
      };
    }

    const today = this.getTodayString();
    const now = demoClock.now();

    const [deposits, todaySum, rateInfo, renewal, lastCredits] = await Promise.all([
      prisma.deposit.findMany({
        where: { user_id: userId, max_eligible: { not: null } },
        select: {
          id: true,
          amount: true,
          cycle_amount: true,
          cycle_rebased_at: true,
          policy_version: true,
          max_eligible: true,
          total_received: true,
          is_capped: true,
          capped_at: true,
          is_active: true,
          created_at: true,
          renewed_by_deposit_id: true,
          renewed_at: true,
        },
        orderBy: { created_at: 'asc' },
      }),
      prisma.capCredit.aggregate({
        where: { user_id: userId, credit_date: today },
        _sum: { amount: true },
      }),
      this._dailyRate(),
      this.getRenewalState(userId),
      prisma.capCredit.groupBy({
        by: ['deposit_id'],
        where: { user_id: userId },
        _max: { credit_date: true },
        _count: { _all: true },
      }),
    ]);

    const lastByDeposit = new Map(
      lastCredits.map((c) => [c.deposit_id, { last: c._max.credit_date, days: c._count._all }])
    );

    const windowDays = windowDaysFor(rateInfo.percent, multiplier);

    let totalInvested = new Decimal(0);
    let max3x = new Decimal(0);
    let unlocked = new Decimal(0);
    let dailyTotal = new Decimal(0);

    const investments = deposits.map((d) => {
      // The CYCLE principal: what this cycle earns on and what its 3X is
      // measured against. Equal to `amount` unless an admin recalculated it.
      const amount = cycleBaseOf(d);
      const originalAmount = new Decimal(d.amount);
      const rebased = Boolean(d.cycle_rebased_at);
      // A cycle an admin recalculation closed is stamped renewed by ITSELF so
      // it never freezes withdrawals. Present it as a plain completed cycle.
      const closedByRecalc = Boolean(d.renewed_by_deposit_id) && d.renewed_by_deposit_id === d.id;
      const maxEligible = new Decimal(d.max_eligible);
      // What the MEMBER sees as this cycle's principal. A cycle the
      // recalculation closed has a ceiling of exactly what it received, which
      // against its cut principal would read as more (or less) than 3X. The
      // member sees it as an ordinary finished 3X cycle: principal = ceiling /
      // 3, so capital + profit add up to a plain 3X. The admin view keeps the
      // real cycle principal.
      const base = closedByRecalc && !forAdmin
        ? maxEligible.div(multiplier).toDecimalPlaces(2)
        : amount;
      const received = new Decimal(d.total_received);
      const remaining = Decimal.max(maxEligible.sub(received), ZERO);
      const dailyRoi = base.mul(rateInfo.rate);

      totalInvested = totalInvested.add(base);
      max3x = max3x.add(maxEligible);
      unlocked = unlocked.add(received);
      if (!d.is_capped && remaining.gt(0)) dailyTotal = dailyTotal.add(dailyRoi);

      // Days still to run at the current rate. Rounded UP: a part-day remainder
      // is still a payout day.
      let daysRemaining = null;
      let completionAt = null;
      if (d.is_capped || remaining.lte(0)) {
        daysRemaining = 0;
        completionAt = d.capped_at || null;
      } else if (dailyRoi.gt(0)) {
        daysRemaining = Math.ceil(remaining.div(dailyRoi).toNumber());
        // ROI lands at 00:01 IST, so the finishing credit arrives on the
        // morning `daysRemaining` days from now.
        completionAt = new Date(now.getTime() + daysRemaining * MS_PER_DAY);
      }

      const daysElapsed = Math.max(
        0,
        Math.floor((now.getTime() - new Date(d.created_at).getTime()) / MS_PER_DAY)
      );
      const credited = lastByDeposit.get(d.id);

      // BREAK-EVEN. The stream returns the member's own capital first, so the
      // day the running total reaches 1X is the day they stop being exposed:
      // everything after it is profit. At 0.5%/day that is day 200 of 600. Shown
      // because "when do I have my money back" is the question members
      // actually ask, and the 3X ceiling alone does not answer it.
      //
      // A recalculated cycle changed its daily figure part-way through, so
      // "start + principal / daily" would be wrong in both directions. For it:
      //   - not yet broken even: project from TODAY at the new daily figure;
      //   - already broken even: estimate the past day from the average paid
      //     per credited day so far (the exact day would need the CapCredit
      //     history; this keeps the row meaningful without that read).
      let breakevenDay = null;
      let breakevenAt = null;
      const startMs = new Date(d.created_at).getTime();
      if (dailyRoi.gt(0) && rebased && received.lt(base)) {
        const toGo = Math.ceil(base.sub(received).div(dailyRoi).toNumber());
        breakevenDay = daysElapsed + toGo;
        breakevenAt = new Date(now.getTime() + toGo * MS_PER_DAY);
      } else if (dailyRoi.gt(0) && rebased) {
        const paidDays = credited?.days || 0;
        const avgDaily = paidDays > 0 ? received.div(paidDays) : dailyRoi;
        breakevenDay = avgDaily.gt(0) ? Math.max(1, Math.ceil(base.div(avgDaily).toNumber())) : null;
        breakevenAt = breakevenDay !== null ? new Date(startMs + breakevenDay * MS_PER_DAY) : null;
      } else if (dailyRoi.gt(0)) {
        breakevenDay = Math.ceil(base.div(dailyRoi).toNumber());
        breakevenAt = new Date(startMs + breakevenDay * MS_PER_DAY);
      }

      return {
        deposit_id: d.id,
        invested: base.toFixed(2),
        // Started — exact date AND time, as requested for the detail panel.
        started_at: d.created_at,
        started_at_ist: this.formatIST(d.created_at),
        days_elapsed: daysElapsed,

        max_3x_amount: maxEligible.toFixed(2),
        roi_received: received.toFixed(2),
        remaining_amount: remaining.toFixed(2),
        // The 3X IS the lifetime payout. The capital is delivered INSIDE the
        // daily stream, never on top of it, so these two are the same number
        // by design — anything that adds `amount` here restores the 4X bug.
        lifetime_payout: maxEligible.toFixed(2),

        // 1X / 2X split, so the panel can say "your capital back, plus profit"
        // rather than quoting one opaque ceiling.
        capital_part: base.toFixed(2),
        profit_part: Decimal.max(maxEligible.sub(base), ZERO).toFixed(2),
        // Of what has ALREADY been released: capital comes back first, so a
        // member is genuinely in profit only once the full 1X has been repaid.
        capital_recovered: Decimal.min(received, base).toFixed(2),
        profit_earned: Decimal.max(received.sub(base), ZERO).toFixed(2),
        is_in_profit: received.gte(base),
        breakeven_day: breakevenDay,
        breakeven_at: breakevenAt,
        breakeven_at_ist: breakevenAt ? this.formatIST(breakevenAt) : null,

        daily_roi: dailyRoi.toFixed(2),
        progress_pct: maxEligible.gt(0)
          ? Number(received.div(maxEligible).mul(100).toFixed(2))
          : 0,
        window_days: windowDays ? Math.ceil(windowDays.toNumber()) : null,
        days_remaining: daysRemaining,
        completion_at: completionAt,
        completion_at_ist: this.formatIST(completionAt),
        roi_days_paid: credited?.days || 0,
        last_credit_date: credited?.last || null,

        is_capped: d.is_capped,
        capped_at: d.capped_at,
        capped_at_ist: this.formatIST(d.capped_at),
        is_active: d.is_active,
        // Renewal bookkeeping — an exhausted slot freezes withdrawals until a
        // top-up of at least `renewal_required` (the ORIGINAL amount) clears it.
        needs_renewal: d.is_capped && !d.renewed_by_deposit_id,
        // (A recalc-closed cycle never needs renewal; the member sees it equal
        // to its invested figure, as on any ordinary cycle.)
        renewal_required: (closedByRecalc && !forAdmin ? base : originalAmount).toFixed(2),
        renewed_at: closedByRecalc ? null : d.renewed_at,
        renewed_at_ist: closedByRecalc ? null : this.formatIST(d.renewed_at),
        renewed_by_deposit_id: closedByRecalc ? null : d.renewed_by_deposit_id,
        created_at: d.created_at, // kept for backward compatibility
        // Admin-only view of a recalculation. Never in the member payload.
        ...(forAdmin && {
          original_amount: originalAmount.toFixed(2),
          cycle_amount: amount.toFixed(2),
          cycle_rebased_at: d.cycle_rebased_at || null,
          cycle_rebased_at_ist: this.formatIST(d.cycle_rebased_at),
          closed_by_recalc: closedByRecalc,
        }),
      };
    });

    const remaining = Decimal.max(max3x.sub(unlocked), ZERO);
    const todaysRoi = new Decimal(todaySum._sum.amount || 0);

    // Portfolio-level finish date: the LAST investment to complete, which is
    // what "when am I fully done" means to a member holding several.
    const openDays = investments
      .filter((i) => !i.is_capped && i.days_remaining !== null && i.days_remaining > 0)
      .map((i) => i.days_remaining);
    const portfolioDays = openDays.length ? Math.max(...openDays) : 0;

    return {
      enabled: true,
      cutoff_ist: CAP_CUTOFF_IST,
      multiplier: multiplier.toNumber(),
      daily_roi_percent: rateInfo.percent.toString(),
      window_days: windowDays ? Math.ceil(windowDays.toNumber()) : null,

      total_invested: totalInvested.toFixed(2),
      max_3x_amount: max3x.toFixed(2),
      // The whole 3X is delivered as ROI, so "unlocked" and "ROI received"
      // are the same figure. Both are returned because the spec names both.
      amount_unlocked: unlocked.toFixed(2),
      total_roi_received: unlocked.toFixed(2),
      remaining_amount: remaining.toFixed(2),
      remaining_roi_eligibility: remaining.toFixed(2),
      todays_roi_unlocked: todaysRoi.toFixed(2),
      daily_roi_total: dailyTotal.toFixed(2),
      // Sum of the per-slot 3X totals. The capital is already inside them,
      // so total_invested must NOT be added on top.
      lifetime_payout: max3x.toFixed(2),
      capital_part: totalInvested.toFixed(2),
      profit_part: Decimal.max(max3x.sub(totalInvested), ZERO).toFixed(2),
      capital_recovered: Decimal.min(unlocked, totalInvested).toFixed(2),
      profit_earned: Decimal.max(unlocked.sub(totalInvested), ZERO).toFixed(2),
      is_in_profit: unlocked.gte(totalInvested),

      days_remaining: portfolioDays,
      completion_at: portfolioDays > 0 ? new Date(now.getTime() + portfolioDays * MS_PER_DAY) : null,
      completion_at_ist: portfolioDays > 0
        ? this.formatIST(new Date(now.getTime() + portfolioDays * MS_PER_DAY))
        : null,

      is_fully_capped: deposits.length > 0 && deposits.every((d) => d.is_capped),
      renewal,
      investments,
    };
  }

  /**
   * Remaining payout budget across a member's 3X tranches, outside any
   * transaction. Used by the admin guard, which only needs the number, not a
   * lock. Returns null for a member holding no 3X tranche — "not under the cap"
   * rather than "no headroom left".
   */
  async getHeadroom(userId, client = prisma) {
    const agg = await client.deposit.aggregate({
      where: { user_id: userId, max_eligible: { not: null } },
      _sum: { max_eligible: true, total_received: true },
    });

    const max = new Decimal(agg._sum.max_eligible || 0);
    // No stamped tranche at all -> this member is not under the cap, and the
    // admin guard must read that as "unbounded", not as "zero headroom".
    if (max.lte(0)) return null;

    const received = new Decimal(agg._sum.total_received || 0);
    return Decimal.max(max.sub(received), ZERO);
  }
}

module.exports = new CapService();
module.exports.CAP_SOURCE = CAP_SOURCE;
module.exports.CAP_LOCK_NS = CAP_LOCK_NS;
