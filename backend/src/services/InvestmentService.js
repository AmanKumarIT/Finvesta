const prisma = require('../config/database');
const demoClock = require('../utils/demoClock');
const { Decimal } = require('@prisma/client/runtime/library');
const cacheInvalidationService = require('./CacheInvalidationService');
const capService = require('./CapService');
const directBonusService = require('./DirectBonusService');

const LOCK_PERIOD_DAYS = 200;

class InvestmentService {
  // Calculate lock end date (200 days from now)
  _getLockEndDate(startDate) {
    const lockEnd = new Date(startDate);
    lockEnd.setDate(lockEnd.getDate() + LOCK_PERIOD_DAYS);
    return lockEnd;
  }

  // Get user's current lock status
  async getLockStatus(userId, client = prisma) {
    // Find earliest active deposit (determines unified lock start)
    const firstDeposit = await client.deposit.findFirst({
      where: { user_id: userId, is_active: true },
      orderBy: { lock_start: 'asc' },
    });

    if (!firstDeposit) return null;

    const lockEnd = firstDeposit.lock_end || this._getLockEndDate(firstDeposit.lock_start);
    const now = new Date();
    const daysRemaining = Math.max(0, Math.ceil((lockEnd - now) / (1000 * 60 * 60 * 24)));
    const isLocked = now < lockEnd;

    return {
      lock_start: firstDeposit.lock_start,
      lock_end: lockEnd,
      days_remaining: daysRemaining,
      is_locked: isLocked,
    };
  }

  /**
   * The 200-day principal lock, enforced. Uses exactly the date getLockStatus
   * shows the member (earliest active deposit's lock_end, else lock_start +
   * 200 days). Enforcement used to read only deposits with a non-null
   * lock_end, and no live creation path stamps lock_end — on 30 Sept not one
   * of 1,899 legacy deposits had it, so the lock protected nobody.
   * Principal only: ROI, referral and level income are never locked.
   */
  async assertPrincipalUnlocked(client, userId) {
    const lock = await this.getLockStatus(userId, client);
    if (lock && lock.is_locked) {
      throw Object.assign(
        new Error(`Principal is locked for ${lock.days_remaining} more days (until ${lock.lock_end.toISOString().slice(0, 10)}). You can only top-up during the lock period.`),
        { status: 400, code: 'PRINCIPAL_LOCKED', isOperational: true }
      );
    }
  }

  // NOT an API path
  // This credits principal outright, with no payment and no approval, so it is
  // reachable ONLY from the offline diagnostics harness
  // (diagnostics/verify-three-x-cap-integration.js), which needs to seed
  // investments through the exact same cap/lock/bonus logic the real flow uses.
  // The HTTP route that used to call this was removed: a member's money enters
  // through PaymentService.submitPayment -> approvePayment, admin-gated. Never
  // wire this back up to a router.
  async deposit(userId, amount) {
    if (amount < 100) {
      throw Object.assign(new Error('Minimum deposit is 100'), { status: 400 });
    }
    // Unrouted, but guarded anyway: a hidden or resurrected caller may not
    // create a post-cutoff tranche below the ₹10,000 minimum either.
    require('../utils/activationPolicy').assertMinTopup(amount, new Date(), 'deposit');

    const result = await prisma.$transaction(async (tx) => {
      // Get wallet
      const wallet = await tx.wallet.findUnique({ where: { user_id: userId } });

      if (!wallet) {
        throw Object.assign(new Error('Wallet not found'), { status: 404 });
      }

      const decimalAmount = new Decimal(amount);

      // Check if user has existing active deposits (this is a top-up)
      const existingDeposit = await tx.deposit.findFirst({
        where: { user_id: userId, is_active: true },
        orderBy: { lock_start: 'asc' },
      });

      const now = new Date();
      // Unified lock: use existing lock_start if top-up, else new lock period
      const lockStart = existingDeposit ? existingDeposit.lock_start : now;
      const lockEnd = existingDeposit ? existingDeposit.lock_end : this._getLockEndDate(now);

      // Update principal balance
      await tx.wallet.update({
        where: { user_id: userId },
        data: {
          principal_balance: { increment: decimalAmount },
        },
      });

      // 3X stamp. Note the deliberate asymmetry with the unified lock resolved
      // above: a top-up INHERITS the first deposit's lock window, but it opens
      // its OWN independent 3X ROI window against its own amount, earning the daily
      // rate (0.5%) on that amount for its own 600 days. Nothing is carried over from
      // existingDeposit — and nothing is carried over from the MEMBER either:
      // the engine comes from this deposit's funding time alone.
      const capFields = await capService.depositCapFields(tx, userId, decimalAmount, now);

      // Create deposit record with lock dates
      const deposit = await tx.deposit.create({
        data: {
          ...demoClock.stamp(),
          user_id: userId,
          amount: decimalAmount,
          lock_start: lockStart,
          lock_end: lockEnd,
          funds_received_at: now,
          ...capFields,
        },
      });

      // Renewal gate: if an earlier investment has exhausted its 3X budget and
      // is freezing this member's withdrawals, a top-up of at least that amount
      // clears one slot — provided the top-up carries a 3X budget of its own,
      // which is what a renewal replaces the exhausted one with. No-op when
      // nothing is outstanding, and a member holding only legacy deposits can
      // never have a slot to clear in the first place.
      await capService.linkRenewal(tx, userId, deposit.id, decimalAmount, now);

      // Create DEPOSIT transaction
      await tx.transaction.create({
        data: {
          user_id: userId,
          wallet_type: 'PRINCIPAL',
          type: 'DEPOSIT',
          reference_id: deposit.id,
          amount: decimalAmount,
          description: existingDeposit ? `Top-up investment (unified lock until ${lockEnd.toISOString().split('T')[0]})` : `Initial investment (locked for ${LOCK_PERIOD_DAYS} days)`,
        },
      });

      // Direct referral bonus — 5% to the sponsor (legacy members) or 3%/2%/1%
      // up three uplines (money funded from 2 Oct 2026). Each recipient
      // must be ACTIVE, and the member's own ID must be ACTIVE.
      // Inactive recipients (wallet principal below the minimum) earn nothing,
      // and nobody earns from a member who has not yet had a shopping bill
      // approved (owner rule, 2026-09-02). In the latter case the bonus is
      // deferred, not lost: ActivationService pays it when the ID activates,
      // keyed on this deposit's id (owner rule, 2026-09-03).
      await directBonusService.payForNewDeposit(tx, {
        memberId: userId,
        depositId: deposit.id,
        amount: decimalAmount,
        fundedAt: now,
      });

      return deposit;
    });

    // Principal changed (and maybe a sponsor bonus) — refresh upline caches.
    cacheInvalidationService.invalidateUplineChain(userId).catch(() => {});

    return result;
  }

  // Member-facing list. An explicit select so admin-only columns never reach
  // the member: `source` ('ADMIN' / 'ADMIN_RETROACTIVE'), the admin cycle
  // recalculation fields (cycle_amount, cycle_rebased_at) and the renewal
  // pairing (renewed_by_deposit_id points at the row itself when an admin
  // recalculation closed a cycle). The 3X progress a member sees comes from
  // /investments/cap-status instead.
  async getDeposits(userId) {
    return prisma.deposit.findMany({
      where: { user_id: userId },
      select: {
        id: true,
        amount: true,
        is_active: true,
        last_roi_at: true,
        lock_start: true,
        lock_end: true,
        created_at: true,
        policy_version: true,
        is_capped: true,
      },
      orderBy: { created_at: 'desc' },
    });
  }
}

module.exports = new InvestmentService();
