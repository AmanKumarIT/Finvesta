const prisma = require('../config/database');
const demoClock = require('../utils/demoClock');
const { Decimal } = require('@prisma/client/runtime/library');
const commissionService = require('./CommissionService');
const principalSnapshotService = require('./PrincipalSnapshotService');
const specialRoiService = require('./SpecialRoiService');
const capService = require('./CapService');
const { MIN_ACTIVE_PRINCIPAL, isActivePrincipal } = require('../utils/activeStatus');

// Bounded-concurrency runner. Inline (no `p-limit` dep) so the cron stays
// self-contained. Each call returns a promise that resolves with fn()'s
// result; only `concurrency` fns run at a time.
function createLimiter(concurrency) {
  let active = 0;
  const queue = [];
  const pump = () => {
    if (active >= concurrency || queue.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(
        (value) => { active -= 1; resolve(value); pump(); },
        (error) => { active -= 1; reject(error); pump(); },
      );
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

// Concurrency must stay <= the worker's Prisma connection_limit minus a
// small headroom for incoming HTTP traffic. With connection_limit=15 per
// worker (see config/database.js) and cron pinned to one worker, 8 leaves
// ~7 connections for everything else.
const ROI_CONCURRENCY = 8;
// Hard ceiling on a single ROI run. Brief target is under 5 minutes;
// budget 4.5 to leave room for the COMPLETED/PARTIAL upsert and logs.
const RUN_TIMEOUT_MS = 4 * 60 * 1000 + 30 * 1000;
// A RUNNING RoiRun row older than this is a crashed process's leftover lease,
// not a live run, and may be reclaimed. Comfortably past the run timeout plus
// the 30s per-user transaction that may still be finishing when it trips.
const RUN_LEASE_STALE_MS = RUN_TIMEOUT_MS + 2 * 60 * 1000;

class ROIService {
  constructor() {
    this.isRunning = false; // In-memory lock to prevent concurrent runs
    this.MAX_RETRIES = 3;
  }

  // Get IST midnight as UTC Date (18:30 UTC = 00:00 IST)
  getISTMidnightUTC(forDate) {
    const d = forDate ? new Date(forDate) : demoClock.now();
    // Shift to IST context, floor to IST midnight, shift back
    const istMs = d.getTime() + 5.5 * 60 * 60 * 1000;
    const istMidnight = new Date(istMs);
    istMidnight.setUTCHours(0, 0, 0, 0);
    return new Date(istMidnight.getTime() - 5.5 * 60 * 60 * 1000);
  }

  // Get a YYYY-MM-DD date string expressed in IST
  getISTDateString(date) {
    const d = date || demoClock.now();
    const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
    return ist.toISOString().split('T')[0];
  }

  // Convenience: today's IST date string
  getTodayString() {
    return this.getISTDateString(demoClock.now());
  }

  /**
   * Claim today's run in the database — the cross-process half of the lock.
   *
   * `this.isRunning` only guards ONE process. The cron leader is a single
   * worker, but POST /admin/roi/run is served by whichever worker the cluster
   * hands the request to, so an admin clicking "Run ROI" during the scheduled
   * run started a second, concurrent run in another process. Legacy-only
   * members take no advisory lock (CapService.loadContext), and their
   * transaction re-reads last_roi_at under ReadCommitted, so two runs racing
   * on the same member could both see it unpaid and both pay — a double ROI
   * and a double commission for that day. The RoiRun row is the lease: the
   * row for run_date is claimed as RUNNING only when nobody holds it (or the
   * holder's lease is stale, i.e. the process died mid-run). The final
   * COMPLETED/PARTIAL upsert releases it; a crash marks it FAILED.
   *
   * @returns {boolean} true if this process now owns the run.
   */
  async _claimRun(runDate, now) {
    const staleBefore = new Date(now.getTime() - RUN_LEASE_STALE_MS);

    // Deliberately Prisma operations, not one raw upsert: a JS Date handed to
    // $queryRaw arrives as timestamptz and is converted through the SESSION
    // time zone on its way into the naive timestamp column, so on a
    // non-UTC server the lease timestamp lands hours off (verified: +330 min
    // on an Asia/Calcutta session). The ORM stores DateTime as UTC regardless.
    //
    // Race-safety without the upsert: run_date is UNIQUE, so of two processes
    // creating at once exactly one succeeds and the other gets P2002; the
    // loser then falls through to the conditional UPDATE, which is a single
    // statement whose WHERE is re-evaluated against the committed row under
    // READ COMMITTED — it sees status = RUNNING and updates nothing.
    const existing = await prisma.roiRun.findUnique({ where: { run_date: runDate }, select: { id: true } });
    if (!existing) {
      try {
        await prisma.roiRun.create({
          data: { run_date: runDate, status: 'RUNNING', executed_at: now },
        });
        return true;
      } catch (err) {
        if (err.code !== 'P2002') throw err; // lost the create race — fall through
      }
    }

    const claimed = await prisma.roiRun.updateMany({
      where: {
        run_date: runDate,
        OR: [
          { status: { not: 'RUNNING' } },
          { executed_at: { lt: staleBefore } },
        ],
      },
      data: { status: 'RUNNING', executed_at: now },
    });
    return claimed.count === 1;
  }

  // Check if ROI already ran today (idempotency)
  async hasRunToday() {
    const today = this.getTodayString();
    const existingRun = await prisma.roiRun.findUnique({
      where: { run_date: today },
    });
    return existingRun?.status === 'COMPLETED';
  }

  // Get ROI run history
  async getRunHistory(limit = 10) {
    return prisma.roiRun.findMany({
      orderBy: { executed_at: 'desc' },
      take: limit,
    });
  }

  // Get ROI system status
  async getStatus() {
    const [lastRun, pendingDeposits, settings] = await Promise.all([
      prisma.roiRun.findFirst({ orderBy: { executed_at: 'desc' } }),
      this.getEligibleDepositsCount(),
      prisma.systemSetting.findUnique({ where: { id: 1 } }),
    ]);

    return {
      isRunning: this.isRunning,
      lastRun,
      pendingDepositsCount: pendingDeposits,
      roiPercentage: settings?.daily_roi_percentage || 0.5,
      hasRunToday: await this.hasRunToday(),
    };
  }

  // Count deposits that haven't been paid today yet (IST midnight boundary)
  async getEligibleDepositsCount() {
    const todayStart = this.getISTMidnightUTC();
    return prisma.deposit.count({
      where: {
        is_active: true,
        // An investment that has paid out its full 3X stops YIELDING, but it is
        // deliberately left is_active: the principal is untouched and the member
        // stays "active" so their own and their uplines' referral income keeps
        // flowing. is_capped is therefore the only thing that removes it from
        // the ROI run — and it is never set on a legacy user's deposits, so this
        // predicate is a no-op for the pre-cutoff cohort.
        is_capped: false,
        OR: [
          { last_roi_at: null },
          { last_roi_at: { lt: todayStart } },
        ],
      },
    });
  }

  /**
   * Flag a capped user's investments that have already reached their ceiling.
   *
   * CapService.applyCredit runs this same statement, but only when a credit
   * actually had allocations to write. A user whose final credit landed exactly
   * on the ceiling of every investment therefore ends the day at zero headroom
   * with is_capped still false — loadContext skips those deposits ("exhausted
   * but not yet flagged"), so every subsequent run would re-select them, plan a
   * zero credit and skip, forever. Running the close pass on the cap_reached
   * branch breaks that loop permanently: once is_capped is true the deposits
   * fall out of the eligibility filter above and the user is never scheduled
   * again. Idempotent — the WHERE clause matches nothing on a second pass.
   */
  async _closeExhaustedDeposits(tx, userId, now) {
    await tx.$executeRaw`
      UPDATE "Deposit"
         SET is_capped = true,
             capped_at = ${now}
       WHERE user_id = ${userId}
         AND is_capped = false
         AND max_eligible IS NOT NULL
         AND total_received >= max_eligible
    `;
  }

  /**
   * Process ROI for a single USER (not per-deposit).
   * Calculates ROI once on the user's principal balance, credits it once,
   * then marks ALL their eligible deposits as processed.
   *
   * The member's engine mix is read from their DEPOSITS inside the transaction
   * (CapService.loadContext), never from anything on the user row — that is the
   * per-investment policy rule. A member holding only legacy deposits takes no
   * advisory lock and lands on the same one-line calculation as always.
   */
  async processUserROIWithRetry(userId, userName, depositIds, principalBalance, roiPercentage, settings, now, retryCount = 0) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Re-verify: fetch fresh deposits inside the transaction to avoid races
        const freshDeposits = await tx.deposit.findMany({
          where: {
            id: { in: depositIds },
            is_active: true,
          },
          select: { id: true, last_roi_at: true, is_active: true },
        });

        // Filter out any already-processed or deactivated deposits
        const todayDate = this.getISTDateString(now);
        const stillEligible = freshDeposits.filter((d) => {
          if (!d.is_active) return false;
          if (d.last_roi_at) {
            const paidDate = this.getISTDateString(d.last_roi_at);
            if (paidDate === todayDate) return false;
          }
          return true;
        });

        if (stillEligible.length === 0) {
          return { skipped: true, reason: 'all_deposits_already_processed' };
        }

        // ACTIVE-MEMBER GATE
        // A user earns ROI only while their LIVE wallet principal is at least
        // MIN_ACTIVE_PRINCIPAL. Read the live balance inside the transaction so
        // the decision is race-safe and reflects the real current balance (not
        // just the pre-run snapshot). Inactive users are skipped WITHOUT any
        // wallet write and WITHOUT marking deposits as paid, so a same-day
        // top-up that crosses the threshold can still earn on the next run.
        const liveWallet = await tx.wallet.findUnique({
          where: { user_id: userId },
          select: { principal_balance: true },
        });
        if (!isActivePrincipal(liveWallet?.principal_balance)) {
          return {
            skipped: true,
            reason: 'inactive_principal_below_minimum',
            principal: new Decimal(liveWallet?.principal_balance || 0).toNumber(),
          };
        }

        // ENGINE MIX
        // Splits this member's active deposits into their legacy half and their
        // 3X half. Takes the per-user advisory lock only if they actually hold a
        // 3X tranche, so a legacy-only member pays for no lock at all. Loaded
        // AFTER the active-member gate on purpose: an inactive user must not pay
        // for the lock either.
        const capCtx = await capService.loadContext(tx, userId);

        // Wallet principal as of the 3X lock
        // `liveWallet` was read BEFORE loadContext took the per-member advisory
        // lock. An admin wallet edit or "Recalculate 3X cycle" holds that lock
        // while it moves the wallet and the cycles together, so a member who
        // holds 3X rows could otherwise be planned on the OLD wallet against the
        // NEW cycles (a cut overpays the legacy half, a raise underpays), so use
        // the figure loadContext read under that lock. Legacy-only members take no lock and
        // keep the single read above.
        let walletPrincipal = liveWallet?.principal_balance ?? principalBalance;
        if (capCtx && capCtx.hasTopups && capCtx.lockedPrincipal) {
          walletPrincipal = capCtx.lockedPrincipal;
          if (!isActivePrincipal(walletPrincipal)) {
            return {
              skipped: true,
              reason: 'inactive_principal_below_minimum',
              principal: new Decimal(walletPrincipal || 0).toNumber(),
            };
          }
        }

        // Same-day guard for members holding 3X tranches
        // `stillEligible` above filters by last_roi_at, but loadContext returns
        // ALL of a member's open tranches. So on a forced same-day re-run by a
        // member who deposited AFTER this morning's run, the new tranche is
        // eligible while an older one — already credited today, still holding
        // headroom — is back in the allocation set. applyCredit would then write
        // a second CapCredit row for that older tranche on the same IST date and
        // hit the unique index; P2002 is not in isRetryableError, so the whole
        // transaction rolls back, the member lands in failedUsers and the run
        // records PARTIAL. Catching it here turns a crash into a clean skip and
        // closes the underlying double-pay that last_roi_at was already meant to
        // prevent. Uses the existing @@index([user_id, credit_date]); runs only
        // for members with tranches, so legacy-only members issue no extra query.
        if (capCtx && capCtx.hasTopups) {
          const alreadyToday = await tx.capCredit.findFirst({
            where: {
              user_id: userId,
              source_type: capService.CAP_SOURCE.ROI,
              credit_date: this.getISTDateString(now),
            },
            select: { id: true },
          });
          if (alreadyToday) {
            return { skipped: true, reason: 'already_credited_today' };
          }
        }

        // The day's ROI: the SUM of two independent engines
        //
        // LEGACY half — `legacy principal x rate`, the same one-line calculation
        //   that has always run, on the part of the wallet not backing a 3X
        //   tranche. Uncapped, and never affected by anything the 3X half does.
        //
        // 3X half — every open tranche pays the configured daily rate on its
        // own amount, independently
        //   and clamped to its own remaining budget. Adding a top-up never
        //   changes what an existing one earns, and each runs its own 600-day
        //   clock.
        //
        // For a legacy-only member the 3X half is empty and this reduces to the
        // original expression on the original number. For a 3X-only member the
        // legacy half is zero. The mixed account is the new case, and it is the
        // sum — a member's pre-cutoff investment keeps paying exactly what it
        // always paid while their new top-up runs its own budget alongside.
        //
        // `roiAmount` ends up holding the SAME figure the wallet, the ledger row
        // and distributeCommission all see — commissions are computed from it,
        // which is how they shrink on a short day without CommissionService
        // knowing that caps exist.
        const capPlan = capService.planDailyRoi(capCtx, roiPercentage, walletPrincipal);
        const roiAmount = capPlan.amount;

        // Every tranche has reached its ceiling. Flag them so they drop out of
        // tomorrow's selection — this must happen even when the LEGACY half is
        // still paying, or exhausted tranches would be re-selected forever.
        if (capCtx && capCtx.hasTopups && capCtx.headroom.lte(0)) {
          await this._closeExhaustedDeposits(tx, userId, now);
        }

        if (roiAmount.lte(0)) {
          // Nothing to pay from either engine. Distinguish the two reasons so a
          // shrinking daily payout is visibly the cap doing its job rather than
          // a silent failure.
          if (capCtx && capCtx.hasTopups && !capCtx.hasLegacy) {
            await this._closeExhaustedDeposits(tx, userId, now);
            return { skipped: true, reason: 'cap_reached' };
          }
          return { skipped: true, reason: 'zero_principal' };
        }

        // A short day is the final partial credit against a 3X budget that no
        // longer covers a full day. Measured on the 3X half alone — the legacy
        // half never clamps, so including it would hide the transition.
        const capClamped = capPlan.topupAmount.lt(capPlan.full);

        // Credit ROI to roi_balance — single wallet update
        await tx.wallet.update({
          where: { user_id: userId },
          data: { roi_balance: { increment: roiAmount } },
        });

        // Mark ALL eligible deposits as processed in one batch.
        // This runs on a clamped/partial final credit too: last_roi_at is the
        // once-per-day guard, so skipping it would let an admin force:true
        // re-run pay the same day twice against whatever headroom remains.
        await tx.deposit.updateMany({
          where: { id: { in: stillEligible.map((d) => d.id) } },
          data: { last_roi_at: now },
        });

        // Charge the headroom in the same transaction that credits the wallet,
        // so a credit and its consumption commit or roll back together. Also
        // closes any investment this credit just took to its ceiling.
        // applyCredit is a no-op when there are no allocations, which is
        // exactly the legacy-only case: the legacy half consumes no budget and
        // writes no CapCredit row.
        await capService.applyCredit(
          tx,
          userId,
          capPlan,
          capService.CAP_SOURCE.ROI,
          this.getISTDateString(now),
          now
        );

        // Record single ROI transaction for this user
        const roiTx = await tx.transaction.create({
          data: {
            ...demoClock.stamp(),
            user_id: userId,
            wallet_type: 'ROI',
            type: 'ROI',
            amount: roiAmount,
            description:
              `Daily ROI (${settings.daily_roi_percentage}%) on principal ₹${principalBalance} ` +
              `(${stillEligible.length} deposits)` +
              // Spell out the split on a mixed account, so a member can see that
              // their legacy investment kept paying alongside the new top-up
              // rather than wondering why one number covers both.
              (capPlan.legacyAmount.gt(0) && capPlan.topupAmount.gt(0)
                ? ` — legacy ₹${capPlan.legacyAmount.toFixed(2)} + 3X top-ups ₹${capPlan.topupAmount.toFixed(2)}`
                : '') +
              (capClamped ? ' — final partial credit, 3X total payout reached' : ''),
          },
        });

        // Distribute commissions to sponsors — once per user, not per deposit
        await commissionService.distributeCommission(
          tx,
          userId,
          roiAmount,
          roiTx.id
        );

        return {
          success: true,
          amount: roiAmount,
          principalUsed: principalBalance,
          depositsMarked: stillEligible.length,
        };
      }, {
        timeout: 30000,
        isolationLevel: 'ReadCommitted', // Prevent serialization failures when sponsors share wallet rows
      });
    } catch (error) {
      if (retryCount < this.MAX_RETRIES && this.isRetryableError(error)) {
        const delay = 1000 * Math.pow(2, retryCount); // Exponential backoff: 1s, 2s, 4s
        console.log(`[ROI] Retrying user ${userName} (attempt ${retryCount + 2}/${this.MAX_RETRIES + 1}) after ${delay}ms — ${error.message}`);
        await this.sleep(delay);
        return this.processUserROIWithRetry(userId, userName, depositIds, principalBalance, roiPercentage, settings, now, retryCount + 1);
      }
      throw error;
    }
  }

  isRetryableError(error) {
    const retryableCodes = ['P2034', 'P2028', 'P1017']; // Prisma transaction/connection errors
    return retryableCodes.includes(error.code) || 
           error.message?.includes('deadlock') ||
           error.message?.includes('could not serialize access') ||
           error.message?.includes('serialization') ||
           error.message?.includes('timeout') ||
           error.message?.includes('connection');
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async runDailyROI(force = false) {
    // Prevent concurrent runs
    if (this.isRunning) {
      console.log('ROI run already in progress, skipping...');
      return { skipped: true, reason: 'already_running' };
    }

    // Idempotency: skip if ROI already completed today (unless forced by admin)
    if (!force && await this.hasRunToday()) {
      console.log('[ROI] Already completed today, skipping (use force=true to override)');
      return { skipped: true, reason: 'already_completed_today' };
    }

    this.isRunning = true;
    // Demo: one tick is one virtual day, so this advances a day per run and
    // every date-keyed idempotency guard below behaves exactly as in prod.
    const now = demoClock.now();
    const runId = now.toISOString();
    const todayStart = this.getISTMidnightUTC(now);
    const todayDate = this.getTodayString();

    // Cross-process lock — see _claimRun. Released by the COMPLETED/PARTIAL
    // upsert at the end, or marked FAILED in the catch below.
    let claimed = false;
    try {
      claimed = await this._claimRun(todayDate, now);
    } catch (claimErr) {
      this.isRunning = false;
      throw claimErr;
    }
    if (!claimed) {
      this.isRunning = false;
      console.log(`[ROI] Run for ${todayDate} is already in progress in another process, skipping...`);
      return { skipped: true, reason: 'already_running_elsewhere' };
    }

    try {
      // Take principal balance snapshots BEFORE processing ROI
      // This guarantees snapshots exist and reflect balances before any ROI changes
      console.log(`[ROI] Taking principal balance snapshots for ${todayDate} before processing...`);
      try {
        const snapshotResult = await principalSnapshotService.takeSnapshotForDate(todayDate);
        console.log(`[ROI] Snapshots taken: ${snapshotResult.created} users captured`);
      } catch (snapErr) {
        console.warn(`[ROI] Snapshot failed (will use fallback): ${snapErr.message}`);
      }

      // Get ROI percentage
      let settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
      if (!settings) {
        settings = await prisma.systemSetting.create({
          data: { id: 1, daily_roi_percentage: new Decimal('0.5') },
        });
      }

      const roiPercentage = new Decimal(settings.daily_roi_percentage).div(100);

      // All active deposits that haven't been paid yet today.
      // is_capped drops investments that have paid out their full 3X: they keep
      // their principal and their is_active flag (so referral income keeps
      // working) but they no longer yield. Legacy deposits are never flagged.
      const eligibleDeposits = await prisma.deposit.findMany({
        where: {
          is_active: true,
          is_capped: false,
          OR: [
            { last_roi_at: null },
            { last_roi_at: { lt: todayStart } },
          ],
        },
        include: {
          // Only what the log line needs. The engine mix is NOT resolved from
          // the user — it is read from the member's own deposits inside the
          // per-user transaction (CapService.loadContext), because the policy is
          // selected per investment. Selecting a cohort column here would be the
          // first step back towards classifying by account.
          user: { select: { id: true, full_name: true } },
        },
        orderBy: { created_at: 'asc' },
      });

      // GROUP deposits by user_id
      // ROI is calculated ONCE per user on their principal balance,
      // not once per deposit.
      const userDepositsMap = new Map();
      for (const deposit of eligibleDeposits) {
        const uid = deposit.user_id;
        if (!userDepositsMap.has(uid)) {
          userDepositsMap.set(uid, {
            userId: uid,
            userName: deposit.user.full_name,
            depositIds: [],
          });
        }
        userDepositsMap.get(uid).depositIds.push(deposit.id);
      }

      const allUserEntries = Array.from(userDepositsMap.values());

      // EXCLUDE special-ROI users
      // Users enrolled in the special program (is_special_roi flag) earn the
      // bounded program (e.g. 10% over 30 days) via SpecialRoiService instead of
      // the standard daily ROI. Skip them here so they never earn BOTH. We key on
      // the FLAG, not on having an ACTIVE cycle: the standard run executes before
      // the special run, so on a cycle-boundary day the old cycle is already
      // COMPLETED and the new one isn't started yet — an ACTIVE-only check would
      // let them double-earn. Their deposits are left untouched (last_roi_at
      // unchanged); removing the flag resumes the standard run next day.
      const specialUserIds = await specialRoiService.getStandardRoiExcludedUserIds();
      let usersSkippedSpecial = 0;
      const userEntries = allUserEntries.filter((entry) => {
        if (specialUserIds.has(entry.userId)) {
          usersSkippedSpecial += 1;
          return false;
        }
        return true;
      });

      let usersProcessed = 0;
      let usersSkipped = 0;
      let usersInactive = 0;
      // Users whose investments have all reached their 3X ceiling. A subset of
      // usersSkipped (same relationship usersInactive has), broken out so a
      // shrinking daily payout is visibly the cap doing its job rather than a
      // silent failure. They are counted at most once: the cap_reached branch
      // flags their deposits, which removes them from tomorrow's run entirely.
      let usersCapped = 0;
      // Users the run-level deadline stopped before they were even started.
      // Their deposits are untouched (last_roi_at unchanged), so a follow-up
      // run — the cron's continuation pass, or an admin re-trigger — picks up
      // exactly these and nobody else. Until 2026-09-05 they were folded into
      // usersSkipped and nothing re-ran, so on a slow night the members at the
      // END of the oldest-deposit-first batch — always the newest members —
      // silently lost that day's ROI, and their uplines that day's commission.
      let usersAbortedBeforeStart = 0;
      let errors = 0;
      let usingSnapshots = 0;
      let usingFallback = 0;
      let totalRoiDistributed = new Decimal(0);
      let totalDepositsMarked = 0;
      const failedUsers = [];

      console.log(`[ROI] Starting run: ${runId}. Found ${eligibleDeposits.length} eligible deposits across ${allUserEntries.length} users (${usersSkippedSpecial} skipped: special-ROI cycle active, ${userEntries.length} standard).`);
      console.log(`[ROI] Using snapshots from date: ${todayDate}. Concurrency=${ROI_CONCURRENCY}, run timeout=${RUN_TIMEOUT_MS}ms.`);

      // ── Run-level deadline. Once tripped, no new users are scheduled and
      //    in-flight users finish on the per-transaction timeout. Partial
      //    completion is logged below; the run is recorded as PARTIAL. ──
      let aborted = false;
      let abortReason = null;
      const abortTimer = setTimeout(() => {
        aborted = true;
        abortReason = 'run_timeout';
        console.error(`[ROI] ⏰ Run timeout reached (${RUN_TIMEOUT_MS}ms). Aborting remaining users.`);
      }, RUN_TIMEOUT_MS);

      const limit = createLimiter(ROI_CONCURRENCY);

      // ── Process users in bounded-concurrency batches.
      //    The 200ms inter-user sleep is gone — the limiter and the
      //    transaction-level ReadCommitted isolation + internal retry are
      //    what actually keep sponsor-wallet contention safe. ──
      const userTasks = userEntries.map((entry) => limit(async () => {
        if (aborted) {
          return { skipped: true, reason: 'aborted_before_start', entry };
        }

        try {
          // Get principal balance SNAPSHOT for today (taken at 11:59 PM yesterday)
          const snapshot = await principalSnapshotService.getSnapshot(entry.userId, todayDate);
          let principalBalance;
          let sourceType;

          if (snapshot) {
            principalBalance = new Decimal(snapshot.principal_balance);
            sourceType = 'snapshot';
          } else {
            // Fallback: use current wallet principal balance if snapshot not found
            const wallet = await prisma.wallet.findUnique({
              where: { user_id: entry.userId },
              select: { principal_balance: true },
            });
            principalBalance = new Decimal(wallet?.principal_balance || 0);
            sourceType = 'fallback';
            console.warn(
              `[ROI] User ${entry.userName} (${entry.userId}): NO SNAPSHOT FOUND for ${todayDate}. Using fallback wallet principal=${principalBalance}`
            );
          }

          const result = await this.processUserROIWithRetry(
            entry.userId,
            entry.userName,
            entry.depositIds,
            principalBalance,
            roiPercentage,
            settings,
            now,
          );

          return { entry, sourceType, result };
        } catch (err) {
          return { entry, error: err };
        }
      }));

      const settled = await Promise.all(userTasks);
      clearTimeout(abortTimer);

      for (const item of settled) {
        if (item.error) {
          errors++;
          console.error(`[ROI] Failed user ${item.entry.userId} (${item.entry.userName}):`, item.error.message);
          failedUsers.push({ userId: item.entry.userId, userName: item.entry.userName, error: item.error.message });
          continue;
        }
        if (item.skipped && item.reason === 'aborted_before_start') {
          usersAbortedBeforeStart++;
          continue;
        }
        if (item.sourceType === 'snapshot') usingSnapshots++;
        else if (item.sourceType === 'fallback') usingFallback++;

        const result = item.result;
        if (result.skipped) {
          usersSkipped++;
          if (result.reason === 'inactive_principal_below_minimum') usersInactive++;
          if (result.reason === 'cap_reached') usersCapped++;
          console.log(`[ROI] Skipped user ${item.entry.userName}: ${result.reason}`);
        } else if (result.success) {
          usersProcessed++;
          totalRoiDistributed = totalRoiDistributed.add(result.amount);
          totalDepositsMarked += result.depositsMarked;
        }
      }

      // ── Self-healing: retry all failed users once more.
      //    Skip the retry pass entirely if the run was aborted — we
      //    don't want to extend a timeout-killed run. ──
      if (failedUsers.length > 0 && !aborted) {
        console.log(`[ROI] ⚠️ ${failedUsers.length} users failed. Starting self-healing retry pass...`);
        await this.sleep(2000); // Backoff before retrying serialization failures

        const retryList = [...failedUsers];
        failedUsers.length = 0;
        errors = 0;

        const retryLimit = createLimiter(Math.max(2, Math.floor(ROI_CONCURRENCY / 2)));
        const retryTasks = retryList.map((failed) => retryLimit(async () => {
          if (aborted) return { failed, skipped: true };
          try {
            const snapshot = await principalSnapshotService.getSnapshot(failed.userId, todayDate);
            let principalBalance;

            if (snapshot) {
              principalBalance = new Decimal(snapshot.principal_balance);
            } else {
              const wallet = await prisma.wallet.findUnique({
                where: { user_id: failed.userId },
                select: { principal_balance: true },
              });
              principalBalance = new Decimal(wallet?.principal_balance || 0);
            }

            // Re-fetch eligible deposits for this user
            const retryDeposits = await prisma.deposit.findMany({
              where: {
                user_id: failed.userId,
                is_active: true,
                is_capped: false,
                OR: [
                  { last_roi_at: null },
                  { last_roi_at: { lt: todayStart } },
                ],
              },
              select: { id: true },
            });

            if (retryDeposits.length === 0) {
              return { failed, noDeposits: true };
            }

            const result = await this.processUserROIWithRetry(
              failed.userId,
              failed.userName,
              retryDeposits.map(d => d.id),
              principalBalance,
              roiPercentage,
              settings,
              now,
            );

            return { failed, result };
          } catch (retryErr) {
            return { failed, error: retryErr };
          }
        }));

        const retrySettled = await Promise.all(retryTasks);
        for (const item of retrySettled) {
          if (item.skipped) continue;
          if (item.noDeposits) {
            console.log(`[ROI] Retry skip ${item.failed.userName}: no eligible deposits remaining`);
            continue;
          }
          if (item.error) {
            errors++;
            console.error(`[ROI] ❌ Retry failed ${item.failed.userName}:`, item.error.message);
            failedUsers.push({ userId: item.failed.userId, userName: item.failed.userName, error: item.error.message });
            continue;
          }
          const result = item.result;
          if (result.success) {
            usersProcessed++;
            totalRoiDistributed = totalRoiDistributed.add(result.amount);
            totalDepositsMarked += result.depositsMarked;
            console.log(`[ROI] ✅ Retry success ${item.failed.userName}: ₹${result.amount}`);
          } else if (result.skipped) {
            usersSkipped++;
            // Mirror the main pass so a user recovered by the self-healing pass
            // and then found to be at their ceiling is still counted as capped
            // rather than vanishing into the generic skipped total.
            if (result.reason === 'cap_reached') usersCapped++;
            console.log(`[ROI] Retry skipped ${item.failed.userName}: ${result.reason}`);
          }
        }

        console.log(`[ROI] Self-healing complete. Recovered: ${usersProcessed - (userEntries.length - retryList.length)}, Still failed: ${failedUsers.length}`);
      } else if (failedUsers.length > 0 && aborted) {
        console.warn(`[ROI] Skipping self-healing pass (run aborted: ${abortReason}). ${failedUsers.length} users left in failed state.`);
      }

      // Record this ROI run — PARTIAL if any errors OR if the run was aborted
      const runStatus = (errors > 0 || aborted) ? 'PARTIAL' : 'COMPLETED';
      await prisma.roiRun.upsert({
        where: { run_date: todayDate },
        create: { run_date: todayDate, status: runStatus },
        update: { status: runStatus },
      });

      const result = {
        success: true,
        runId,
        usersProcessed,
        usersSkipped,
        usersInactive,
        usersCapped,
        usersSkippedSpecial,
        usersAbortedBeforeStart,
        aborted,
        abortReason,
        minActivePrincipal: MIN_ACTIVE_PRINCIPAL.toNumber(),
        errors,
        failedUsers,
        totalDistributed: totalRoiDistributed.toNumber(),
        depositsChecked: eligibleDeposits.length,
        depositsMarked: totalDepositsMarked,
        uniqueUsers: userEntries.length,
        snapshotsUsed: usingSnapshots,
        fallbacksUsed: usingFallback,
        snapshotDate: todayDate,
        timestamp: now,
      };

      if (aborted) {
        console.warn(
          `[ROI] Run finished in aborted state. Reason=${abortReason}. status=${runStatus}. ` +
          `${usersAbortedBeforeStart} user(s) were never started and remain unpaid for ${todayDate} — ` +
          'a follow-up run (cron continuation or admin re-trigger) will pick them up.'
        );
      }

      console.log(`[ROI] Run complete:`, JSON.stringify(result, null, 2));
      return result;

    } catch (error) {
      console.error('[ROI] Critical error during run:', error);
      // Release the lease so the next attempt is not told the run is still in
      // progress. FAILED is not COMPLETED, so hasRunToday() still allows a
      // re-run, exactly as PARTIAL does.
      try {
        await prisma.roiRun.updateMany({
          where: { run_date: todayDate, status: 'RUNNING' },
          data: { status: 'FAILED' },
        });
      } catch (releaseErr) {
        console.error('[ROI] Could not release run lease after failure:', releaseErr.message);
      }
      throw error;
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Run the day's ROI and, if the run-level deadline stopped it before every
   * member was started, run again for the remainder — up to `maxPasses` in
   * total. Each pass re-selects only deposits still unpaid for today, so a
   * continuation touches exactly the members the previous pass never reached,
   * and each pass gets its own fresh RUN_TIMEOUT_MS budget.
   *
   * Stops early when a pass finishes clean, when a pass is skipped (another
   * process owns the run), or when a pass makes no progress — a pass that
   * aborts without processing anyone is not going to do better next time and
   * must not loop.
   */
  async runDailyROIWithContinuation(force = false, maxPasses = 4) {
    let result = await this.runDailyROI(force);
    let passes = 1;
    const passLog = [];

    while (
      !result.skipped &&
      result.aborted &&
      result.usersAbortedBeforeStart > 0 &&
      result.usersProcessed + result.usersSkipped + result.errors > 0 &&
      passes < maxPasses
    ) {
      passLog.push({ pass: passes, processed: result.usersProcessed, leftUnstarted: result.usersAbortedBeforeStart });
      console.warn(
        `[ROI] Pass ${passes} timed out with ${result.usersAbortedBeforeStart} user(s) never started. ` +
        `Starting continuation pass ${passes + 1}/${maxPasses}...`
      );
      // A continuation is never "forced": force would ignore hasRunToday, but
      // the run is PARTIAL, not COMPLETED, so the ordinary path already lets
      // it through — and it must stay that way so a COMPLETED day is never
      // re-run by accident from here.
      result = await this.runDailyROI(false);
      passes += 1;
    }

    if (passLog.length > 0) {
      result.continuationPasses = passLog;
      result.totalPasses = passes;
    }
    return result;
  }

  // Manual trigger for admin (can force re-run)
  async manualRun(force = false) {
    console.log(`[ROI] Manual run triggered (force=${force})`);
    return this.runDailyROIWithContinuation(force);
  }
}

module.exports = new ROIService();
