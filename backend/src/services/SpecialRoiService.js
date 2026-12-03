const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const commissionService = require('./CommissionService');
const capService = require('./CapService');
const { MIN_ACTIVE_PRINCIPAL, isActivePrincipal } = require('../utils/activeStatus');

// Special ROI program
// Admin-selected users earn a bounded cycle: `rate_percent` (default 10%) paid
// across `duration_days` (default 30) daily credits — i.e. a per-day rate of
// (rate_percent / duration_days)% applied to the user's LIVE principal each
// day (the "recalculated daily on live principal" model). When days_paid
// reaches duration_days the cycle COMPLETES and the next daily run auto-starts
// a fresh cycle while the user stays flagged. These users are EXCLUDED from the
// standard 1%/day ROI run (see ROIService) so they never earn both.
//
// Idempotency: each cycle stores last_roi_date; a day is credited at most once.
// Active-member gate: a user below MIN_ACTIVE_PRINCIPAL is paused for that day
// (days_paid is NOT incremented), mirroring the standard ROI behavior.
//
// 3X cap (members registered on/after the CapService cutoff): the special daily
// credit is yield, so it consumes the same lifetime headroom the standard ROI
// does. The credit is computed on the still-open share of principal and clamped
// to the remaining headroom BEFORE the day is claimed, so a clamped day is
// skipped rather than burned. Legacy members never enter that path — CapService
// hands back a null context for them without a query or a lock, so their credit
// executes exactly the statements it did before the cap existed.

const DEFAULT_RATE_PERCENT = new Decimal('10');
const DEFAULT_DURATION_DAYS = 30;
const MAX_RATE_PERCENT = new Decimal('100');
const MAX_DURATION_DAYS = 3650;

// Namespace for per-user Postgres transaction-advisory locks. Serializes
// cycle-creation across cluster workers / concurrent runs so two transactions
// cannot each mint an ACTIVE cycle for the same user (Prisma can't express a
// partial unique index in-schema, and `db push` would drop a raw one).
const SPECIAL_ROI_LOCK_NS = 778801;

class SpecialRoiService {
  constructor() {
    this.isRunning = false; // In-memory lock to prevent concurrent runs (same process)
    this.MAX_RETRIES = 3;
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Transient DB errors worth retrying (mirrors ROIService). Sponsor-wallet
  // contention during commission distribution can surface as serialization /
  // deadlock / pool-timeout failures.
  isRetryableError(error) {
    const retryableCodes = ['P2034', 'P2028', 'P1017'];
    return retryableCodes.includes(error.code)
      || /deadlock|could not serialize|serialization|timeout|connection/i.test(error.message || '');
  }

  // Serialize all special-ROI mutations for one user. Transaction-scoped
  // advisory lock; auto-released on commit/rollback.
  //
  // hashtext() returns int4. The namespace MUST be cast to int4 (`::int`):
  // Prisma binds the JS number as bigint, and Postgres has no
  // pg_advisory_xact_lock(int4, bigint) overload — only (int4,int4) and
  // (bigint) — so without the cast every call throws SQLSTATE 42883.
  async _acquireUserLock(tx, userId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}), ${SPECIAL_ROI_LOCK_NS}::int)`;
  }

  // Date helpers (IST, mirroring ROIService)
  getISTDateString(date) {
    const d = date || new Date();
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().split('T')[0];
  }

  getTodayString() {
    return this.getISTDateString(new Date());
  }

  // Add N calendar days to a YYYY-MM-DD string, returning YYYY-MM-DD.
  addDaysToDateString(dateStr, days) {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().split('T')[0];
  }

  // Per-day fraction of principal: (rate_percent / 100) / duration_days.
  getDailyRate(ratePercent, durationDays) {
    const days = Number(durationDays) > 0 ? Number(durationDays) : DEFAULT_DURATION_DAYS;
    return new Decimal(ratePercent).div(100).div(days);
  }

  // user_ids that currently have an ACTIVE special cycle.
  async getActiveCycleUserIds() {
    const rows = await prisma.specialRoiCycle.findMany({
      where: { status: 'ACTIVE' },
      select: { user_id: true },
    });
    return new Set(rows.map((r) => r.user_id));
  }

  // user_ids that the standard 1%/day ROI run must SKIP.
  //
  // This is keyed on the is_special_roi FLAG, not on having an ACTIVE cycle.
  // Why: the standard ROI run executes BEFORE the special run in the cron. On a
  // cycle-boundary day the previous cycle is already COMPLETED (not ACTIVE) but
  // the next cycle is only lazy-started during the special run. If we excluded
  // by ACTIVE-cycle state, such a user would slip through and earn BOTH standard
  // ROI and the new cycle's day-1 special credit. The flag is the durable
  // "enrolled in the special program" signal, so a flagged user never earns the
  // standard ROI. (disableForUser clears the flag AND cancels the cycle.)
  async getStandardRoiExcludedUserIds() {
    const rows = await prisma.user.findMany({
      where: { is_special_roi: true },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  // Normalize/validate admin-supplied rate & duration. Returns Decimals/ints or
  // null for "leave unchanged".
  _normalizeConfig({ ratePercent, durationDays }) {
    let rate = null;
    let duration = null;

    if (ratePercent !== undefined && ratePercent !== null && ratePercent !== '') {
      rate = new Decimal(ratePercent);
      if (!rate.isFinite() || rate.lte(0) || rate.gt(MAX_RATE_PERCENT)) {
        throw Object.assign(new Error('rate_percent must be between 0 and 100'), { status: 400 });
      }
    }
    if (durationDays !== undefined && durationDays !== null && durationDays !== '') {
      duration = parseInt(durationDays, 10);
      if (!Number.isFinite(duration) || duration < 1 || duration > MAX_DURATION_DAYS) {
        throw Object.assign(new Error(`duration_days must be between 1 and ${MAX_DURATION_DAYS}`), { status: 400 });
      }
    }
    return { rate, duration };
  }

  // Admin: enable the special program for a user
  // Sets the flag + per-user template. If the user already has principal and no
  // ACTIVE cycle, a cycle starts immediately on their current principal. If an
  // ACTIVE cycle already exists, its rate/duration are updated in place.
  async enableForUser(userId, options = {}) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, full_name: true, special_roi_rate: true, special_roi_duration_days: true },
    });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    const { rate, duration } = this._normalizeConfig(options);
    const ratePercent = rate || new Decimal(user.special_roi_rate ?? DEFAULT_RATE_PERCENT);
    const durationDays = duration || Number(user.special_roi_duration_days ?? DEFAULT_DURATION_DAYS);
    const today = this.getTodayString();

    await prisma.$transaction(async (tx) => {
      // Serialize against the daily run / a concurrent enable so we cannot
      // create a second ACTIVE cycle for this user.
      await this._acquireUserLock(tx, userId);

      await tx.user.update({
        where: { id: userId },
        data: {
          is_special_roi: true,
          special_roi_rate: ratePercent,
          special_roi_duration_days: durationDays,
        },
      });

      const activeCycle = await tx.specialRoiCycle.findFirst({
        where: { user_id: userId, status: 'ACTIVE' },
      });

      if (activeCycle) {
        // Apply the new config to the running cycle. Recompute the informational
        // fields; if the new duration is already met, complete it (the next run
        // auto-starts a fresh one under the new config).
        const wallet = await tx.wallet.findUnique({
          where: { user_id: userId },
          select: { principal_balance: true },
        });
        const principal = new Decimal(wallet?.principal_balance || activeCycle.base_amount);
        const completed = activeCycle.days_paid >= durationDays;
        await tx.specialRoiCycle.update({
          where: { id: activeCycle.id },
          data: {
            rate_percent: ratePercent,
            duration_days: durationDays,
            total_target: principal.mul(ratePercent).div(100),
            end_date: this.addDaysToDateString(activeCycle.start_date, durationDays - 1),
            status: completed ? 'COMPLETED' : 'ACTIVE',
          },
        });
      } else {
        // No active cycle. Start one now if the user is already active; otherwise
        // the daily run will lazy-start it on the first day they cross the
        // active threshold.
        const wallet = await tx.wallet.findUnique({
          where: { user_id: userId },
          select: { principal_balance: true },
        });
        const earnedToday = await tx.specialRoiCycle.findFirst({
          where: { user_id: userId, last_roi_date: today },
          select: { id: true },
        });
        if (isActivePrincipal(wallet?.principal_balance) && !earnedToday) {
          await this._createCycle(tx, userId, new Decimal(wallet.principal_balance), today, ratePercent, durationDays);
        }
      }
    });

    return this.getUserStatus(userId);
  }

  // Admin: disable the program
  // Clears the flag and cancels any ACTIVE cycle. The user rejoins the standard
  // 1%/day ROI pool on the next run.
  async disableForUser(userId) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }
    const today = this.getTodayString();

    await prisma.$transaction(async (tx) => {
      await this._acquireUserLock(tx, userId);
      await tx.user.update({ where: { id: userId }, data: { is_special_roi: false } });

      const activeCycle = await tx.specialRoiCycle.findFirst({
        where: { user_id: userId, status: 'ACTIVE' },
        select: { last_roi_date: true },
      });
      await tx.specialRoiCycle.updateMany({
        where: { user_id: userId, status: 'ACTIVE' },
        data: { status: 'CANCELLED' },
      });

      // Cross-engine guard: clearing the flag re-admits this user to the
      // standard 1%/day run. If special ROI was already credited TODAY, mark
      // their active deposits as paid-today so a same-day forced standard run
      // (POST /admin/roi/run {force:true}) cannot pay them a second time for
      // the same IST day. Tomorrow they resume standard ROI normally.
      if (activeCycle?.last_roi_date === today) {
        await tx.deposit.updateMany({
          where: { user_id: userId, is_active: true },
          data: { last_roi_at: new Date() },
        });
      }
    });

    return this.getUserStatus(userId);
  }

  // Create a fresh cycle row. cycle_number = (#existing cycles) + 1.
  async _createCycle(tx, userId, principal, today, ratePercent, durationDays) {
    const priorCount = await tx.specialRoiCycle.count({ where: { user_id: userId } });
    const base = new Decimal(principal);
    return tx.specialRoiCycle.create({
      data: {
        user_id: userId,
        cycle_number: priorCount + 1,
        base_amount: base,
        rate_percent: new Decimal(ratePercent),
        duration_days: durationDays,
        total_target: base.mul(ratePercent).div(100),
        total_paid: new Decimal(0),
        days_paid: 0,
        start_date: today,
        end_date: this.addDaysToDateString(today, durationDays - 1),
        last_roi_date: null,
        status: 'ACTIVE',
      },
    });
  }

  // Status payload for admin/user views: the active cycle (with progress) plus
  // a short history.
  async getUserStatus(userId) {
    const [user, activeCycle, history] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { is_special_roi: true, special_roi_rate: true, special_roi_duration_days: true },
      }),
      prisma.specialRoiCycle.findFirst({
        where: { user_id: userId, status: 'ACTIVE' },
        orderBy: { created_at: 'desc' },
      }),
      prisma.specialRoiCycle.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: 12,
      }),
    ]);

    return {
      is_special_roi: Boolean(user?.is_special_roi),
      rate_percent: user?.special_roi_rate ?? DEFAULT_RATE_PERCENT,
      duration_days: user?.special_roi_duration_days ?? DEFAULT_DURATION_DAYS,
      active_cycle: activeCycle ? this._serializeCycle(activeCycle) : null,
      history: history.map((c) => this._serializeCycle(c)),
    };
  }

  _serializeCycle(c) {
    const durationDays = Number(c.duration_days);
    const daysPaid = Number(c.days_paid);
    return {
      id: c.id,
      cycle_number: c.cycle_number,
      base_amount: c.base_amount,
      rate_percent: c.rate_percent,
      duration_days: durationDays,
      total_target: c.total_target,
      total_paid: c.total_paid,
      days_paid: daysPaid,
      days_remaining: Math.max(0, durationDays - daysPaid),
      start_date: c.start_date,
      end_date: c.end_date,
      last_roi_date: c.last_roi_date,
      status: c.status,
    };
  }

  // Lazy-start cycles
  // For every flagged + active user without an ACTIVE cycle (and who hasn't
  // already earned a special credit today), create a new cycle. This covers
  // both first-time starts and auto-restart after a previous cycle completed.
  // The "earned today" guard prevents a forced same-day re-run from minting a
  // second cycle for a user whose cycle completed earlier in the same day.
  //
  // The engine mix is read per user from their own deposits inside the
  // transaction below (CapService.loadContext) — never from a column on the user
  // row, because the policy is selected per investment.
  async _lazyStartCycles(today) {
    const flagged = await prisma.user.findMany({
      where: {
        is_special_roi: true,
        wallet: { principal_balance: { gte: MIN_ACTIVE_PRINCIPAL } },
      },
      select: {
        id: true,
        special_roi_rate: true,
        special_roi_duration_days: true,
        wallet: { select: { principal_balance: true } },
        specialRoiCycles: { select: { status: true, last_roi_date: true } },
      },
    });

    let started = 0;
    for (const u of flagged) {
      if (!isActivePrincipal(u.wallet?.principal_balance)) continue;
      const hasActive = u.specialRoiCycles.some((c) => c.status === 'ACTIVE');
      const earnedToday = u.specialRoiCycles.some((c) => c.last_roi_date === today);
      if (hasActive || earnedToday) continue;

      try {
        const created = await prisma.$transaction(async (tx) => {
          // Per-user advisory lock makes the re-check truly race-safe: a
          // concurrent start (other worker / manual run) blocks here, then sees
          // the committed ACTIVE cycle below and skips. Without it, two READ
          // COMMITTED transactions could both pass the re-check and mint two
          // ACTIVE cycles (which would then BOTH be credited daily).
          await this._acquireUserLock(tx, u.id);
          const existingActive = await tx.specialRoiCycle.findFirst({
            where: { user_id: u.id, status: 'ACTIVE' },
            select: { id: true },
          });
          const earned = await tx.specialRoiCycle.findFirst({
            where: { user_id: u.id, last_roi_date: today },
            select: { id: true },
          });
          if (existingActive || earned) return false;

          // 3X cap: don't auto-restart into a dead cycle
          // A capped member whose every investment has reached its 3X ceiling
          // still holds their principal, so they stay above MIN_ACTIVE_PRINCIPAL
          // and stay flagged — this loop would otherwise mint them a fresh cycle
          // every single day, forever, each one skipping with `cap_reached` and
          // each one polluting the cycle history. Headroom is the real
          // eligibility test for a new cycle; a top-up reopens it by itself.
          // Lock order is 778801 (above) then CapService's 778803 (inside), the
          // same order as everywhere else, so the two can never deadlock.
          //
          // Only a member whose 3X tranches are ALL exhausted is blocked from
          // starting a cycle. A member with legacy principal still has something
          // for the promo to pay on, so `hasTopups` gates the test — otherwise a
          // mixed member would be locked out of Special ROI by a finished
          // top-up while their legacy investment was still running.
          const capCtx = await capService.loadContext(tx, u.id);
          if (capCtx && capCtx.hasTopups && !capCtx.hasLegacy && capCtx.headroom.lte(0)) return false;

          await this._createCycle(
            tx,
            u.id,
            new Decimal(u.wallet.principal_balance),
            today,
            new Decimal(u.special_roi_rate ?? DEFAULT_RATE_PERCENT),
            Number(u.special_roi_duration_days ?? DEFAULT_DURATION_DAYS),
          );
          return true;
        });
        if (created) started += 1;
      } catch (err) {
        console.error(`[SPECIAL_ROI] Failed to start cycle for user ${u.id}: ${err.message}`);
      }
    }
    return started;
  }

  // Credit a single cycle for `today` (one transaction)
  async processSingleCycle(cycleId, today) {
    return prisma.$transaction(async (tx) => {
      const cycle = await tx.specialRoiCycle.findUnique({ where: { id: cycleId } });
      if (!cycle || cycle.status !== 'ACTIVE') {
        return { skipped: true, reason: 'not_active' };
      }
      if (cycle.last_roi_date === today) {
        return { skipped: true, reason: 'already_credited_today' };
      }

      // Active-member gate on the LIVE balance (race-safe). Below threshold =>
      // pause this day (no credit, days_paid unchanged).
      const wallet = await tx.wallet.findUnique({
        where: { user_id: cycle.user_id },
        select: { principal_balance: true },
      });
      if (!isActivePrincipal(wallet?.principal_balance)) {
        return { skipped: true, reason: 'inactive_principal_below_minimum' };
      }

      // Cross-engine same-day guard
      // A user must never earn standard ROI AND special ROI for the same IST
      // day. In normal operation a flagged user is excluded from the standard
      // run, so their deposits' last_roi_at predates today. This only trips in
      // an admin edge case (e.g. standard ROI ran while the user was unflagged,
      // then they were re-flagged and a forced special run launched the same
      // day). If they already received standard ROI today, pause special today.
      const latestPaidDeposit = await tx.deposit.findFirst({
        where: { user_id: cycle.user_id, is_active: true, last_roi_at: { not: null } },
        select: { last_roi_at: true },
        orderBy: { last_roi_at: 'desc' },
      });
      if (latestPaidDeposit?.last_roi_at && this.getISTDateString(latestPaidDeposit.last_roi_at) === today) {
        return { skipped: true, reason: 'standard_roi_already_paid_today' };
      }

      // 3X lifetime cap
      // Loaded after the cheap gates and strictly BEFORE the claim below.
      // Unlike the standard ROI run there is no pre-fetched user row to hand in
      // here, so this costs one cohort read per cycle; for a legacy member that
      // read is the whole of it — null context, no lock, no deposit scan, and
      // every cap branch below is gated on it, so their credit still executes
      // exactly the writes it did before the cap shipped.
      //
      // Locking: CapService takes its own per-user advisory lock (NS 778803).
      // This service's own lock is NS 778801 and is always taken FIRST where
      // both are held (see _lazyStartCycles); this path holds only 778803.
      // No transaction anywhere acquires the two in the opposite order, so the
      // namespaces cannot deadlock against each other.
      const capCtx = await capService.loadContext(tx, cycle.user_id);

      // The wallet above was read before loadContext took the 3X lock. For a
      // member holding 3X rows, an admin wallet edit or "Recalculate 3X cycle"
      // that held that lock may have moved the wallet and the cycles together
      // in the meantime; use the figure loadContext read under the lock so the plan never mixes an old wallet with
      // new cycles. Legacy-only members take no lock and keep the read above.
      let walletPrincipal = wallet.principal_balance;
      if (capCtx && capCtx.hasTopups && capCtx.lockedPrincipal) {
        walletPrincipal = capCtx.lockedPrincipal;
        if (!isActivePrincipal(walletPrincipal)) {
          return { skipped: true, reason: 'inactive_principal_below_minimum' };
        }
      }

      const principal = new Decimal(walletPrincipal);
      const dailyRate = this.getDailyRate(cycle.rate_percent, cycle.duration_days);

      // Split the promo across both engines: the legacy half is rated on legacy
      // principal and is never clamped or charged against a 3X budget, and the
      // 3X half is rated on tranche-backed principal, clamped to the remaining
      // headroom and allocated across the open tranches.
      //
      // The clamp MUST happen before the compare-and-set claim below: a day that
      // clamps to zero may not burn days_paid or advance last_roi_date, or a
      // member would silently forfeit cycle days they are still owed.
      //
      // `credit` is the combined figure, and it is what the cycle's total_paid,
      // the wallet, the Transaction and the upline commissions are all computed
      // from — so a short 3X day shrinks commissions automatically.
      const plan = capService.planSpecialCredit(capCtx, principal, dailyRate);
      const credit = plan.amount;

      if (credit.lte(0)) {
        // Distinguish "every tranche is closed and there is no legacy principal
        // behind this member" from a genuinely zero rate, so the run summary is
        // honest about which one happened.
        const capReached = capCtx && capCtx.hasTopups && !capCtx.hasLegacy && capCtx.headroom.lte(0);
        return { skipped: true, reason: capReached ? 'cap_reached' : 'zero_credit' };
      }

      const newDaysPaid = Number(cycle.days_paid) + 1;
      const durationDays = Number(cycle.duration_days);
      const newTotalPaid = new Decimal(cycle.total_paid).add(credit);
      const completed = newDaysPaid >= durationDays;

      // ATOMIC compare-and-set (the real idempotency guard)
      // Flip last_roi_date to `today` only if it isn't already today. The
      // conditional WHERE is the row-level lock: under concurrent runs (cron
      // worker + an admin manual run on another cluster worker), exactly ONE
      // updateMany matches a row; the loser sees count===0 and bails WITHOUT
      // crediting the wallet. The `OR` clause keeps brand-new cycles
      // (last_roi_date = NULL) claimable. If anything below throws, the whole
      // transaction rolls back and the claim is released for a later retry.
      const claim = await tx.specialRoiCycle.updateMany({
        where: {
          id: cycle.id,
          status: 'ACTIVE',
          OR: [{ last_roi_date: null }, { last_roi_date: { not: today } }],
        },
        data: {
          days_paid: newDaysPaid,
          total_paid: newTotalPaid,
          last_roi_date: today,
          status: completed ? 'COMPLETED' : 'ACTIVE',
        },
      });
      if (claim.count === 0) {
        return { skipped: true, reason: 'already_credited_today_race' };
      }

      // Credit ROI wallet (same bucket as standard ROI, so it's withdrawable
      // and shows in all the same places).
      await tx.wallet.update({
        where: { user_id: cycle.user_id },
        data: { roi_balance: { increment: credit } },
      });

      // Charge the headroom in the SAME transaction as the wallet credit, so
      // the payout and the ceiling it was drawn against commit or roll back
      // together, and close any investment that just reached its 3X. A no-op
      // for a legacy-only member: the plan carries no allocations because the
      // legacy half consumes no budget, and applyCredit returns immediately.
      await capService.applyCredit(tx, cycle.user_id, plan, capService.CAP_SOURCE.SPECIAL_ROI, today, new Date());

      const roiTx = await tx.transaction.create({
        data: {
          user_id: cycle.user_id,
          wallet_type: 'ROI',
          type: 'ROI',
          amount: credit,
          description:
            `Special ROI cycle #${cycle.cycle_number} — day ${newDaysPaid}/${durationDays} ` +
            `(${new Decimal(cycle.rate_percent)}% over ${durationDays}d) on principal ₹${principal.toFixed(2)}`,
        },
      });

      // Level/referral income scales automatically: uplines earn their normal
      // L1–L21 percentages of THIS (smaller) special daily credit — and `credit`
      // is the cap-CLAMPED figure, so commission shrinks with a capped downline
      // member's yield without CommissionService knowing the cap exists. Level
      // income itself is never capped, only the base it is computed from.
      await commissionService.distributeCommission(tx, cycle.user_id, credit, roiTx.id);

      return { success: true, amount: credit, completed };
    }, {
      timeout: 30000,
      isolationLevel: 'ReadCommitted',
    });
  }

  // Retry transient failures (sponsor-wallet contention during commission
  // distribution can surface as serialization/deadlock/pool-timeout). The
  // transaction is atomic, so a rolled-back attempt leaves no partial state and
  // is safe to retry. Without this, a transient failure would silently drop the
  // day's credit AND the upline commissions for that event.
  async _processCycleWithRetry(cycleId, today, retryCount = 0) {
    try {
      return await this.processSingleCycle(cycleId, today);
    } catch (error) {
      if (retryCount < this.MAX_RETRIES && this.isRetryableError(error)) {
        const delay = 1000 * Math.pow(2, retryCount); // 1s, 2s, 4s
        console.log(`[SPECIAL_ROI] Retrying cycle ${cycleId} (attempt ${retryCount + 2}/${this.MAX_RETRIES + 1}) after ${delay}ms — ${error.message}`);
        await this.sleep(delay);
        return this._processCycleWithRetry(cycleId, today, retryCount + 1);
      }
      throw error;
    }
  }

  // Daily engine
  async runDailyCycle(force = false) {
    if (this.isRunning) {
      console.log('[SPECIAL_ROI] Run already in progress, skipping...');
      return { skipped: true, reason: 'already_running' };
    }
    this.isRunning = true;
    const today = this.getTodayString();

    try {
      // 1) Lazy-start cycles for newly-eligible / auto-restart users.
      const started = await this._lazyStartCycles(today);

      // 2) Credit every ACTIVE cycle that hasn't been paid today.
      const cycles = await prisma.specialRoiCycle.findMany({
        where: {
          status: 'ACTIVE',
          OR: [{ last_roi_date: null }, { last_roi_date: { not: today } }],
        },
        select: { id: true },
        orderBy: { created_at: 'asc' },
      });

      let processed = 0;
      let skipped = 0;
      let completed = 0;
      let errors = 0;
      let totalDistributed = new Decimal(0);

      for (const { id } of cycles) {
        try {
          const result = await this._processCycleWithRetry(id, today);
          if (result.skipped) {
            skipped += 1;
          } else if (result.success) {
            processed += 1;
            totalDistributed = totalDistributed.add(result.amount);
            if (result.completed) completed += 1;
          }
        } catch (err) {
          errors += 1;
          console.error(`[SPECIAL_ROI] Error crediting cycle ${id}: ${err.message}`);
        }
      }

      const summary = {
        run_date: today,
        cycles_started: started,
        cycles_credited: processed,
        cycles_skipped: skipped,
        cycles_completed: completed,
        errors,
        total_distributed: totalDistributed.toFixed(2),
      };
      console.log('[SPECIAL_ROI] Run complete:', summary);
      return summary;
    } catch (error) {
      console.error('[SPECIAL_ROI] Critical error during run:', error);
      throw error;
    } finally {
      this.isRunning = false;
    }
  }

  async manualRun(force = false) {
    console.log(`[SPECIAL_ROI] Manual run triggered (force=${force})`);
    return this.runDailyCycle(force);
  }
}

module.exports = new SpecialRoiService();
