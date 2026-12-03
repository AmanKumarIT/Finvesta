const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const { CAP_CUTOFF_UTC, CAP_CUTOFF_IST } = require('../utils/capPolicy');

// ROI balance reset — a ONE-TIME policy event at 2026-09-01 00:00 IST
// Every member holding a ROI wallet balance of at least RESET_THRESHOLD has that
// balance set to zero. Balances strictly BELOW the threshold are left exactly as
// they are.
//
// This is a deliberate business decision, not a correction of an error, so it is
// recorded rather than quietly applied. Three records are written for every
// affected member, in one transaction with the balance change:
//
//   RoiResetEntry — the immutable audit row: what they held, what was removed,
//                   what remained, and how many pending withdrawals it voided.
//                   This is the permanent answer to "who had how much".
//   Transaction   — a ROI_RESET row in the member's OWN ledger, so the drop is
//                   explained in their statement instead of appearing as an
//                   unexplained overnight loss.
//   RoiResetRun   — the run: when it was due, when it ran, the threshold, totals.
//
// IDEMPOTENCY, three ways over. `RoiResetRun.run_key` is unique and
// RESET_RUN_KEY is a constant, so a second invocation finds the completed run
// and does nothing. `RoiResetEntry` is unique per (run, user), so a member can
// never be recorded twice. And the selection predicate is self-clearing: a
// zeroed balance no longer matches it. An interrupted run can simply be run
// again and will finish the job without touching anyone twice.
//
// PENDING WITHDRAWALS. A withdrawal is only debited at APPROVAL — requesting one
// reserves nothing. So a member with a PENDING ROI withdrawal has no money
// behind it once the balance is removed, and the approval step would refuse it
// forever with "Insufficient balance". Those rows are therefore REJECTED in the
// same transaction that zeroes the balance, and the count and amount are
// recorded on the audit entry. Leaving them PENDING would be strictly worse: an
// unpayable request that never resolves and that support cannot explain.
//
// SCOPE. This touches `roi_balance` and nothing else. Principal and referral
// balances, deposits, 3X budgets, CapCredit history and every historical
// Transaction row are untouched, and no investment changes behaviour because of
// it.

// Balances at or above this are zeroed. Strictly below is left alone.
const RESET_THRESHOLD = new Decimal('1000');

// The policy instant the reset enforces. Imported rather than re-declared so it
// can never drift from the boundary it belongs to.
const RESET_EFFECTIVE_AT = CAP_CUTOFF_UTC;

// The idempotency key. Constant on purpose: this event happens once, ever.
const RESET_RUN_KEY = 'ROI_RESET_2026_09_01_IST';

// Members per batch. Small enough that each transaction is short and a crash
// loses almost no work; large enough that the whole book clears quickly.
const BATCH_SIZE = 200;

// Only a genuinely finished run blocks a re-run. COMPLETED_WITH_ERRORS and
// INCOMPLETE deliberately do NOT: both mean members were left unprocessed, and
// treating them as terminal would strand those members with no way to finish
// through the normal path. Re-running is safe — every per-member guard holds.
const TERMINAL_STATUSES = ['COMPLETED'];

class RoiResetService {
  get THRESHOLD() { return RESET_THRESHOLD; }
  get EFFECTIVE_AT() { return RESET_EFFECTIVE_AT; }
  get EFFECTIVE_AT_IST() { return CAP_CUTOFF_IST; }
  get RUN_KEY() { return RESET_RUN_KEY; }

  /** True once the policy instant has passed. */
  isDue(now) {
    return (now || new Date()).getTime() >= RESET_EFFECTIVE_AT.getTime();
  }

  /** The finished run, or null. */
  async completedRun() {
    return prisma.roiResetRun.findFirst({
      where: { run_key: RESET_RUN_KEY, status: { in: TERMINAL_STATUSES } },
    });
  }

  /**
   * Preview the reset without changing anything.
   *
   * Uses the exact selection predicate the live pass uses, so the figures it
   * reports are the figures that would actually move. Writes nothing at all —
   * not even a run row — and is safe to call at any time.
   */
  async preview() {
    const [affected, agg, walletsTotal, done] = await Promise.all([
      prisma.wallet.count({ where: { roi_balance: { gte: RESET_THRESHOLD } } }),
      prisma.wallet.aggregate({
        where: { roi_balance: { gte: RESET_THRESHOLD } },
        _sum: { roi_balance: true },
      }),
      prisma.wallet.count(),
      this.completedRun(),
    ]);

    const pending = await prisma.withdrawal.aggregate({
      where: { status: 'PENDING', wallet_type: 'ROI' },
      _sum: { requested_amount: true },
      _count: { _all: true },
    });

    // What survives: balances below the threshold are untouched, and this is the
    // figure that proves the reset is not simply "zero everything".
    const belowAgg = await prisma.wallet.aggregate({
      where: { roi_balance: { gt: 0, lt: RESET_THRESHOLD } },
      _sum: { roi_balance: true },
      _count: { _all: true },
    });

    return {
      due: this.isDue(),
      already_run: Boolean(done),
      effective_at: RESET_EFFECTIVE_AT.toISOString(),
      effective_at_ist: CAP_CUTOFF_IST,
      threshold: RESET_THRESHOLD.toFixed(2),
      wallets_total: walletsTotal,
      wallets_affected: affected,
      total_to_zero: new Decimal(agg._sum.roi_balance || 0).toFixed(2),
      wallets_below_threshold: belowAgg._count._all || 0,
      total_left_untouched: new Decimal(belowAgg._sum.roi_balance || 0).toFixed(2),
      pending_roi_withdrawals: pending._count._all || 0,
      pending_roi_amount: new Decimal(pending._sum.requested_amount || 0).toFixed(2),
    };
  }

  /**
   * Execute the reset.
   *
   * @param {object}  [opts]
   * @param {boolean} [opts.dryRun] report what would happen, write nothing.
   * @param {boolean} [opts.force]  run even before the policy instant. For the
   *        test harness against a disposable database only.
   */
  /**
   * Re-derive a run's summary from its audit rows. Safe to call any time; it
   * only ever corrects the summary, never member data.
   */
  async refreshRunTotals(runId) {
    const roll = await prisma.roiResetEntry.aggregate({
      where: { run_id: runId },
      _sum: { amount_zeroed: true, withdrawals_rejected: true },
      _count: { _all: true },
    });
    const stillOver = await prisma.wallet.count({
      where: { roi_balance: { gte: RESET_THRESHOLD } },
    });
    return prisma.roiResetRun.update({
      where: { id: runId },
      data: {
        users_reset: roll._count._all,
        total_zeroed: roll._sum.amount_zeroed || new Decimal(0),
        withdrawals_rejected: roll._sum.withdrawals_rejected || 0,
        status: stillOver > 0 ? 'INCOMPLETE' : 'COMPLETED',
        note: stillOver > 0 ? `${stillOver} wallet(s) still at or above the threshold` : null,
      },
    });
  }

  async run({ dryRun = false, force = false } = {}) {
    const now = new Date();

    if (dryRun) {
      const preview = await this.preview();
      return { skipped: true, reason: 'dry_run', ...preview };
    }

    if (!force && !this.isDue(now)) {
      return { skipped: true, reason: 'not_due', effective_at_ist: CAP_CUTOFF_IST };
    }

    const existing = await this.completedRun();
    if (existing) {
      return {
        skipped: true,
        reason: 'already_completed',
        run_id: existing.id,
        executed_at: existing.executed_at,
        users_reset: existing.users_reset,
        total_zeroed: new Decimal(existing.total_zeroed).toFixed(2),
      };
    }

    // Claim the run. The unique index on run_key is what makes two concurrent
    // invocations safe: the loser gets P2002 and reports the winner's run rather
    // than starting a second pass over the same wallets.
    let run;
    try {
      run = await prisma.roiResetRun.create({
        data: {
          run_key: RESET_RUN_KEY,
          effective_at: RESET_EFFECTIVE_AT,
          threshold: RESET_THRESHOLD,
          status: 'RUNNING',
        },
      });
    } catch (err) {
      if (err.code === 'P2002') {
        const claimed = await prisma.roiResetRun.findUnique({ where: { run_key: RESET_RUN_KEY } });
        // A RUNNING row means a previous attempt died mid-pass. Resume into it
        // rather than refusing: the per-member guards make that safe, and the
        // alternative is a half-reset book nobody can finish.
        if (claimed && !TERMINAL_STATUSES.includes(claimed.status)) {
          run = claimed;
          console.log(`[ROI_RESET] Resuming interrupted run ${run.id}`);
        } else {
          return { skipped: true, reason: 'already_completed', run_id: claimed ? claimed.id : null };
        }
      } else {
        throw err;
      }
    }

    console.log(
      `[ROI_RESET] Starting. threshold=${RESET_THRESHOLD.toFixed(2)} ` +
      `effective=${CAP_CUTOFF_IST} IST run_id=${run.id}`
    );

    let usersScanned = 0;
    let usersReset = 0;
    let withdrawalsRejected = 0;
    let totalZeroed = new Decimal(0);
    const errors = [];

    // Always re-read from the top: a zeroed wallet drops out of the predicate,
    // so the "next page" is simply whatever still qualifies. No cursor to get
    // wrong, and a retry after a crash resumes naturally.
    for (;;) {
      const batch = await prisma.wallet.findMany({
        where: { roi_balance: { gte: RESET_THRESHOLD } },
        select: { user_id: true },
        take: BATCH_SIZE,
        orderBy: { user_id: 'asc' },
      });

      if (batch.length === 0) break;

      let progressed = 0;
      for (const row of batch) {
        usersScanned += 1;
        try {
          const outcome = await this._resetOneUser(run.id, row.user_id, now);
          // Either it was zeroed, or it fell below the threshold under the lock.
          // Both remove it from the predicate, so both are progress.
          progressed += 1;
          if (outcome.reset) {
            usersReset += 1;
            totalZeroed = totalZeroed.add(outcome.amount);
            withdrawalsRejected += outcome.withdrawalsRejected;
          }
        } catch (err) {
          errors.push({ userId: row.user_id, message: err.message });
          console.error(`[ROI_RESET] user ${row.user_id} failed: ${err.message}`);
        }
      }

      // Nothing in this batch changed state, so the same page would come back
      // forever. Stop rather than spin.
      if (progressed === 0) {
        console.error('[ROI_RESET] No progress in a full batch — stopping to avoid a loop.');
        break;
      }
    }

    // Finalize from the DATABASE, never from the in-memory counters
    // Those counters only know what THIS pass did. They are wrong for a resumed
    // run (which inherits earlier work) and catastrophically wrong if a second
    // process is running concurrently: whichever finishes last would stamp its
    // own partial figure over the true total, and the summary would disagree
    // with the audit rows it claims to summarise.
    //
    // RoiResetEntry is the source of truth — one row per member, unique on
    // (run, user) — so re-deriving from it is correct under resumption,
    // concurrency and interruption alike.
    const roll = await prisma.roiResetEntry.aggregate({
      where: { run_id: run.id },
      _sum: { amount_zeroed: true, withdrawals_rejected: true },
      _count: { _all: true },
    });

    // Anything still above the threshold means the pass did NOT finish, whatever
    // this process thinks it did. Say so in the status rather than reporting a
    // clean completion over an incomplete book.
    const stillOver = await prisma.wallet.count({
      where: { roi_balance: { gte: RESET_THRESHOLD } },
    });

    const finalStatus = stillOver > 0
      ? 'INCOMPLETE'
      : (errors.length ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED');

    const notes = [];
    if (errors.length) notes.push(`${errors.length} transient failure(s) this pass`);
    if (stillOver > 0) notes.push(`${stillOver} wallet(s) still at or above the threshold — re-run to finish`);

    const finished = await prisma.roiResetRun.update({
      where: { id: run.id },
      data: {
        users_scanned: usersScanned,
        users_reset: roll._count._all,
        total_zeroed: roll._sum.amount_zeroed || new Decimal(0),
        withdrawals_rejected: roll._sum.withdrawals_rejected || 0,
        status: finalStatus,
        note: notes.length ? notes.join('; ') : null,
      },
    });

    console.log(
      `[ROI_RESET] Done. scanned=${usersScanned} reset=${usersReset} ` +
      `zeroed=${totalZeroed.toFixed(2)} withdrawals_rejected=${withdrawalsRejected} ` +
      `errors=${errors.length}`
    );

    return {
      run_id: finished.id,
      status: finished.status,
      users_scanned: usersScanned,
      users_reset: usersReset,
      total_zeroed: totalZeroed.toFixed(2),
      withdrawals_rejected: withdrawalsRejected,
      errors: errors.length,
    };
  }

  /**
   * Zero one member's ROI balance, atomically with its audit trail.
   *
   * The balance is re-read INSIDE the transaction under a row lock rather than
   * trusted from the batch query, so a credit that landed in between (a
   * concurrent ROI run) is seen and recorded. `roi_before` is therefore always
   * exactly the balance that was removed — the audit cannot drift from the money.
   */
  async _resetOneUser(runId, userId, now) {
    return prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw`
        SELECT roi_balance FROM "Wallet" WHERE user_id = ${userId} FOR UPDATE
      `;
      if (!rows || rows.length === 0) return { reset: false, reason: 'no_wallet' };

      const before = new Decimal(rows[0].roi_balance);

      // Re-check under the lock. A withdrawal approved between the batch read
      // and here may have taken the member below the threshold, and they must
      // not be zeroed on the strength of a stale number.
      if (before.lt(RESET_THRESHOLD)) {
        return { reset: false, reason: 'below_threshold' };
      }

      // Already recorded by an earlier, interrupted attempt. Nothing to do, and
      // nothing to double-count.
      const already = await tx.roiResetEntry.findUnique({
        where: { run_id_user_id: { run_id: runId, user_id: userId } },
        select: { id: true },
      });
      if (already) return { reset: false, reason: 'already_recorded' };

      await tx.wallet.update({
        where: { user_id: userId },
        data: { roi_balance: new Decimal(0) },
      });

      // Pending ROI withdrawals have nothing behind them any more — see the
      // header. Rejected here, in the same transaction, so a member is never
      // left holding a request that can never be paid.
      const pending = await tx.withdrawal.findMany({
        where: { user_id: userId, wallet_type: 'ROI', status: 'PENDING' },
        select: { id: true, requested_amount: true },
      });

      let pendingAmount = new Decimal(0);
      for (const w of pending) pendingAmount = pendingAmount.add(new Decimal(w.requested_amount));

      if (pending.length > 0) {
        await tx.withdrawal.updateMany({
          where: { id: { in: pending.map((w) => w.id) } },
          data: { status: 'REJECTED', processed_at: now },
        });
      }

      // The member's own statement entry, so the drop is never unexplained.
      await tx.transaction.create({
        data: {
          user_id: userId,
          wallet_type: 'ROI',
          type: 'ROI_RESET',
          reference_id: runId,
          amount: before,
          description:
            `ROI balance reset to 0 under the policy effective ${CAP_CUTOFF_IST} IST ` +
            `(balances of ₹${RESET_THRESHOLD.toFixed(2)} and above)`,
        },
      });

      await tx.roiResetEntry.create({
        data: {
          run_id: runId,
          user_id: userId,
          roi_before: before,
          amount_zeroed: before,
          roi_after: new Decimal(0),
          pending_roi_amount: pendingAmount,
          withdrawals_rejected: pending.length,
        },
      });

      return { reset: true, amount: before, withdrawalsRejected: pending.length };
    }, { timeout: 15000 });
  }

  /**
   * The audit report: run totals plus every affected member, largest first.
   * This is the permanent record of who held what and how much was removed.
   */
  async report({ limit = 500, offset = 0 } = {}) {
    const run = await prisma.roiResetRun.findUnique({ where: { run_key: RESET_RUN_KEY } });
    if (!run) return { has_run: false, effective_at_ist: CAP_CUTOFF_IST };

    const [entries, count] = await Promise.all([
      prisma.roiResetEntry.findMany({
        where: { run_id: run.id },
        orderBy: { amount_zeroed: 'desc' },
        take: Math.min(Number(limit) || 500, 2000),
        skip: Number(offset) || 0,
        include: {
          user: { select: { id: true, full_name: true, email: true, referral_code: true } },
        },
      }),
      prisma.roiResetEntry.count({ where: { run_id: run.id } }),
    ]);

    return {
      has_run: true,
      run: {
        id: run.id,
        effective_at: run.effective_at,
        effective_at_ist: CAP_CUTOFF_IST,
        executed_at: run.executed_at,
        threshold: new Decimal(run.threshold).toFixed(2),
        status: run.status,
        users_scanned: run.users_scanned,
        users_reset: run.users_reset,
        total_zeroed: new Decimal(run.total_zeroed).toFixed(2),
        withdrawals_rejected: run.withdrawals_rejected,
        note: run.note,
      },
      total_entries: count,
      returned: entries.length,
      entries: entries.map((e) => ({
        user_id: e.user_id,
        full_name: e.user ? e.user.full_name : null,
        email: e.user ? e.user.email : null,
        referral_code: e.user ? e.user.referral_code : null,
        roi_before: new Decimal(e.roi_before).toFixed(2),
        amount_zeroed: new Decimal(e.amount_zeroed).toFixed(2),
        roi_after: new Decimal(e.roi_after).toFixed(2),
        pending_roi_amount: new Decimal(e.pending_roi_amount).toFixed(2),
        withdrawals_rejected: e.withdrawals_rejected,
        at: e.created_at,
      })),
    };
  }
}

module.exports = new RoiResetService();
module.exports.RESET_THRESHOLD = RESET_THRESHOLD;
module.exports.RESET_RUN_KEY = RESET_RUN_KEY;
