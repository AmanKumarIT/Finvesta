const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const cacheInvalidationService = require('./CacheInvalidationService');
const capService = require('./CapService');
const activationService = require('./ActivationService');
const withdrawalReactivationService = require('./WithdrawalReactivationService');
const investmentService = require('./InvestmentService');
const { assertApprovalAllowed, freezeState } = require('../utils/withdrawalFreeze');
const { adminChargeFor } = require('../utils/withdrawalFee');

// The member-facing shape of a withdrawal row. `source` is admin-only: 'ADMIN'
// marks a principal cut made in the admin wallet editor, which the member sees
// as an ordinary approved principal withdrawal (owner rule, 8 Oct 2026: no
// admin wording reaches members).
function toMemberWithdrawal(row) {
  if (!row || typeof row !== 'object') return row;
  const { source, ...rest } = row;
  return rest;
}

class WithdrawalService {
  static MIN_WITHDRAWAL = 1000;
  static REJECT_REASON_MAX = 300;

  async requestWithdrawal(userId, { wallet_type, amount, upi_id }) {
    return prisma.$transaction(async (tx) => {
      return this.requestWithdrawalTx(tx, userId, { wallet_type, amount, upi_id });
    });
  }

  /**
   * Same logic as requestWithdrawal but reuses an existing tx so callers can
   * compose it with other writes (e.g. OTP consumption).
   */
  async requestWithdrawalTx(tx, userId, { wallet_type, amount, upi_id }) {
    // Future Nova ₹10,000 gate — a no-op for PRINCIPAL, income only.
    await withdrawalReactivationService.assertAllowed(tx, userId, wallet_type);
    if (amount < WithdrawalService.MIN_WITHDRAWAL) {
      throw Object.assign(
        new Error(`Minimum withdrawal is ${WithdrawalService.MIN_WITHDRAWAL}`),
        { status: 400 }
      );
    }

    // FUTURE_STAKE is gone: the programme is retired and nothing may be
    // requested from it again. Historical rows keep their wallet_type string —
    // see the guard in approveWithdrawal.
    const validTypes = ['PRINCIPAL', 'ROI', 'REFERRAL'];
    if (!validTypes.includes(wallet_type)) {
      throw Object.assign(new Error('Invalid wallet type'), { status: 400 });
    }

    if (!upi_id || !upi_id.trim()) {
      throw Object.assign(new Error('UPI ID is required'), { status: 400 });
    }

    // RENEWAL GATE
    // A 3X tranche that has paid out its full budget freezes the member's ROI
    // and referral withdrawals until they top up again with at least that
    // tranche's amount. It does NOT freeze legacy principal — that
    // money belongs to the pre-cutoff engine and a new-engine rule may not
    // reach into it. See CapService.assertWithdrawalsUnfrozen for the scope and
    // its one documented limitation. Applies IN ADDITION to the ₹10,000
    // reactivation gate above (owner decision, 29 Sept: keep both).
    //
    // Checked inside the transaction so the freeze and the balance debit cannot
    // straddle a concurrent renewing deposit.
    await capService.assertWithdrawalsUnfrozen(tx, userId, wallet_type);

    // SHOPPING ACTIVATION GATE
    // Accounts registered at/after the 3X cutoff cannot withdraw ANYTHING
    // until they link a Store account and hold ₹2,000 of net delivered
    // shopping. Income keeps accruing — only the exit is gated. Structurally a
    // no-op for members registered before the cutoff, so legacy withdrawals
    // can never be blocked by this. See ActivationService.
    await activationService.assertWithdrawalAllowed(tx, userId);

    if (wallet_type === 'PRINCIPAL') {
      // 3X capital is never separately withdrawable
      // It comes back inside the daily ROI stream — 3X in total is 1X capital +
      // 2X profit — so releasing the principal as well would pay 4X. Only the
      // 3X SHARE is blocked: a member who also holds pre-cutoff deposits keeps
      // withdrawing their legacy principal in full, which is what makes a mixed
      // account work. Runs BEFORE the lock check on purpose: lock_end is
      // nullable and three of the four deposit-creation paths never stamp it,
      // so the lock cannot be trusted to protect capital.
      await capService.assertPrincipalNotWithdrawable(tx, userId, amount);

      // Legacy 200-day lock. Previously read only deposits with a stamped
      // lock_end, which no live path writes, so it never fired.
      await investmentService.assertPrincipalUnlocked(tx, userId);
    }

    // Admin charge — nothing on principal. Rate lives in utils/withdrawalFee.
    const { admin_charge, net_amount } = adminChargeFor(wallet_type, amount);

    const wallet = await tx.wallet.findUnique({ where: { user_id: userId } });
    if (!wallet) {
      throw Object.assign(new Error('Wallet not found'), { status: 404 });
    }

    const balanceField =
      wallet_type === 'PRINCIPAL'
        ? 'principal_balance'
        : wallet_type === 'ROI'
        ? 'roi_balance'
        : 'referral_balance';

    // Sum already-pending withdrawals for this wallet type
    const pendingSum = await tx.withdrawal.aggregate({
      where: {
        user_id: userId,
        wallet_type,
        status: 'PENDING',
      },
      _sum: { requested_amount: true },
    });

    const alreadyPending = new Decimal(pendingSum._sum.requested_amount || 0);
    const available = new Decimal(wallet[balanceField]).sub(alreadyPending);

    if (available.lt(new Decimal(amount))) {
      throw Object.assign(new Error('Insufficient available balance (includes pending withdrawals)'), { status: 400 });
    }

    const createdWithdrawal = await tx.withdrawal.create({
      data: {
        user_id: userId,
        wallet_type,
        requested_amount: new Decimal(amount),
        admin_charge,
        net_amount,
        upi_id: upi_id.trim(),
      },
    });

    // Save UPI ID to user profile for next time
    await tx.user.update({
      where: { id: userId },
      data: { saved_upi_id: upi_id.trim() },
    });

    return createdWithdrawal;
  }

  async requestCombinedWithdrawal(userId, { roi_amount, referral_amount, upi_id }) {
    return prisma.$transaction(async (tx) => {
      return this.requestCombinedWithdrawalTx(tx, userId, { roi_amount, referral_amount, upi_id });
    });
  }

  async requestCombinedWithdrawalTx(tx, userId, { roi_amount, referral_amount, upi_id }) {
    // Future Nova ₹10,000 gate — both legs are income.
    await withdrawalReactivationService.assertAllowed(tx, userId, 'COMBINED');
    if (!upi_id || !upi_id.trim()) {
      throw Object.assign(new Error('UPI ID is required'), { status: 400 });
    }

    const totalAmount = roi_amount + referral_amount;
    if (totalAmount < WithdrawalService.MIN_WITHDRAWAL) {
      throw Object.assign(
        new Error(`Minimum combined withdrawal is ${WithdrawalService.MIN_WITHDRAWAL}`),
        { status: 400 }
      );
    }

    // RENEWAL GATE
    // An investment that has paid out its full 3X payout budget freezes EVERY
    // withdrawal — ROI, principal, level income and referral bonus alike —
    // until the member tops up again with at least that investment's amount.
    // Checked inside the transaction so the freeze and the balance debit
    // cannot straddle a concurrent renewing deposit.
    //
    // Combined withdrawals draw from ROI + REFERRAL, both of which the freeze
    // covers. No wallet type is passed because neither leg is legacy principal.
    await capService.assertWithdrawalsUnfrozen(tx, userId);

    // ── SHOPPING ACTIVATION GATE ── (see requestWithdrawalTx)
    await activationService.assertWithdrawalAllowed(tx, userId);

    const wallet = await tx.wallet.findUnique({ where: { user_id: userId } });
    if (!wallet) {
      throw Object.assign(new Error('Wallet not found'), { status: 404 });
    }

    const withdrawals = [];

    // Check and create ROI withdrawal
    if (roi_amount > 0) {
      const roiPendingSum = await tx.withdrawal.aggregate({
        where: { user_id: userId, wallet_type: 'ROI', status: 'PENDING' },
        _sum: { requested_amount: true },
      });
      const roiPending = new Decimal(roiPendingSum._sum.requested_amount || 0);
      const roiAvailable = new Decimal(wallet.roi_balance).sub(roiPending);

      if (roiAvailable.lt(new Decimal(roi_amount))) {
        throw Object.assign(new Error('Insufficient ROI balance (includes pending withdrawals)'), { status: 400 });
      }

      const { admin_charge: roiCharge, net_amount: roiNet } = adminChargeFor('ROI', roi_amount);

      withdrawals.push(await tx.withdrawal.create({
        data: {
          user_id: userId,
          wallet_type: 'ROI',
          requested_amount: new Decimal(roi_amount),
          admin_charge: roiCharge,
          net_amount: roiNet,
          upi_id: upi_id.trim(),
        },
      }));
    }

    // Check and create REFERRAL withdrawal
    if (referral_amount > 0) {
      const refPendingSum = await tx.withdrawal.aggregate({
        where: { user_id: userId, wallet_type: 'REFERRAL', status: 'PENDING' },
        _sum: { requested_amount: true },
      });
      const refPending = new Decimal(refPendingSum._sum.requested_amount || 0);
      const refAvailable = new Decimal(wallet.referral_balance).sub(refPending);

      if (refAvailable.lt(new Decimal(referral_amount))) {
        throw Object.assign(new Error('Insufficient Referral balance (includes pending withdrawals)'), { status: 400 });
      }

      const { admin_charge: refCharge, net_amount: refNet } = adminChargeFor('REFERRAL', referral_amount);

      withdrawals.push(await tx.withdrawal.create({
        data: {
          user_id: userId,
          wallet_type: 'REFERRAL',
          requested_amount: new Decimal(referral_amount),
          admin_charge: refCharge,
          net_amount: refNet,
          upi_id: upi_id.trim(),
        },
      }));
    }

    // Save UPI ID
    await tx.user.update({
      where: { id: userId },
      data: { saved_upi_id: upi_id.trim() },
    });

    return withdrawals;
  }

  // Includes admin principal cuts (APPROVED, no UPI), shown as ordinary
  // principal withdrawals.
  async getUserWithdrawals(userId) {
    const rows = await prisma.withdrawal.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });
    return rows.map(toMemberWithdrawal);
  }

  /**
   * Assert that a capped-cohort member's lifetime payouts have not already
   * overrun their 3X ceiling, before an ROI approval turns wallet balance
   * into cash.
   *
   * This is an ASSERTION, not the cap. The cap is enforced at CREDIT time:
   * ROIService and SpecialRoiService clamp each day's gross accrual to the
   * remaining headroom before a single rupee reaches roi_balance, so a
   * withdrawal can never by itself carry anyone past 3X — the balance cannot
   * contain over-cap money in the first place. What this catches is the case
   * where that upstream invariant has already been broken: a hand-edited
   * wallet row, a restored backup, a future credit path that forgets to ask
   * CapService. It refuses the payout outright rather than silently clamping
   * the amount, because an over-cap balance is a bug to investigate, not a
   * figure to quietly rewrite behind the approving admin's back.
   *
   * Legacy members leave at the cohort check — date-derived, exactly as in
   * capPolicy — so no deposit aggregate and no comparison ever runs for a
   * pre-cutoff account and their approvals behave exactly as they always did.
   *
   * Both reads go through `tx`. This runs inside the Serializable approval
   * transaction, and reaching for the module-level client here (as
   * capService.getHeadroom does) would check out a second pooled connection
   * while the first is still held.
   */
  async _assertRoiWithinCap(tx, userId) {
    // No cohort test. Whether this member is bounded is a fact about their
    // DEPOSITS, and the aggregate below answers it directly: a member holding no
    // 3X tranche sums to a zero ceiling and returns immediately, which is the
    // same no-op the user-level check used to provide — without asking the user.
    //
    // Deliberately not capService.getHeadroom: it floors the difference at
    // zero, and zero is the one reading this check must be able to see past —
    // a healthy fully-capped account and an actual overrun both report it.
    const agg = await tx.deposit.aggregate({
      where: { user_id: userId, max_eligible: { not: null } },
      _sum: { max_eligible: true, total_received: true },
    });

    const ceiling = new Decimal(agg._sum.max_eligible || 0);
    if (ceiling.lte(0)) return; // no 3X tranche — nothing to bound

    // total_received holds every payout credit ever charged against these
    // tranches. Since the 3X is the TOTAL (capital returned inside the same
    // stream), that IS the quantity max_eligible bounds. 3X principal cannot
    // leave by any other route: assertPrincipalNotWithdrawable blocks the only
    // door, so this comparison stays complete.
    const received = new Decimal(agg._sum.total_received || 0);

    if (received.gt(ceiling)) {
      throw Object.assign(
        new Error(
          `Withdrawal blocked: lifetime payouts (${received.toFixed(2)}) already exceed this member's 3X limit (${ceiling.toFixed(2)}). This should not be possible — investigate before approving.`
        ),
        { status: 400 }
      );
    }
  }

  async approveWithdrawal(withdrawalId) {
    // Everything inside Serializable transaction to prevent race conditions
    // (e.g. two concurrent approvals or a new withdrawal request during approval)
    const result = await prisma.$transaction(async (tx) => {
      // Re-fetch withdrawal inside transaction for atomicity
      const withdrawal = await tx.withdrawal.findUnique({
        where: { id: withdrawalId },
      });

      if (!withdrawal) {
        throw Object.assign(new Error('Withdrawal not found'), { status: 404 });
      }

      // Only a PENDING request can be approved. This is also what keeps an
      // admin principal cut (source 'ADMIN', created APPROVED and already
      // debited by the wallet editor) from ever being debited a second time.
      if (withdrawal.status !== 'PENDING') {
        throw Object.assign(new Error('Withdrawal already processed'), { status: 400 });
      }

      // Future Nova ₹10,000 gate at approval. Requests filed before the
      // cutover approve as normal; income requests filed after it need the
      // top-up. Principal passes through.
      await withdrawalReactivationService.assertApprovalAllowed(tx, withdrawal);

      // OPERATIONAL FREEZE
      // Checked before any balance is read or written, so a frozen approval
      // cannot partially apply. The row stays PENDING and is approvable the
      // moment the freeze is lifted — nothing is rejected or lost. Controlled by
      // WITHDRAWAL_APPROVAL_FREEZE in the environment and fails OPEN, so a
      // missing or misspelt value never strands payouts. See utils/withdrawalFreeze.
      assertApprovalAllowed(withdrawal.wallet_type, {
        withdrawalId: withdrawal.id,
        userId: withdrawal.user_id,
      });

      const wallet = await tx.wallet.findUnique({
        where: { user_id: withdrawal.user_id },
      });

      if (!wallet) {
        throw Object.assign(new Error('User wallet not found'), { status: 404 });
      }

      // EXPLICIT MAP, NO DEFAULT BRANCH. Withdrawal.wallet_type is a bare
      // String with no enum and no CHECK constraint, and request-time
      // validation is not the only way a row gets created (diagnostics and
      // future code paths bypass it). A ternary chain ending in
      // 'referral_balance' meant ANY unrecognised value silently debited the
      // referral wallet — the exact failure this method exists to prevent, and
      // the retired Future Stake rows were only one instance of it.
      const BALANCE_FIELD = {
        PRINCIPAL: 'principal_balance',
        ROI: 'roi_balance',
        REFERRAL: 'referral_balance',
      };
      const balanceField = BALANCE_FIELD[withdrawal.wallet_type];
      if (!balanceField) {
        const retired = withdrawal.wallet_type === 'FUTURE_STAKE';
        throw Object.assign(
          new Error(
            retired
              ? 'This request is against the retired Future Stake programme and cannot be approved. Reject it instead.'
              : `Unsupported wallet type "${withdrawal.wallet_type}" — this request cannot be approved. Reject it instead.`
          ),
          { status: 400, isOperational: true }
        );
      }

      if (new Decimal(wallet[balanceField]).lt(new Decimal(withdrawal.requested_amount))) {
        throw Object.assign(new Error('Insufficient balance for withdrawal'), { status: 400 });
      }

      // Defence in depth for the 3X cap — see _assertRoiWithinCap. Only the ROI
      // wallet is checked because only daily ROI consumes budget; referral,
      // level and principal money is outside the cap by design. A no-op for
      // legacy members.
      if (withdrawal.wallet_type === 'ROI') {
        await this._assertRoiWithinCap(tx, withdrawal.user_id);
      }

      // The same principal rule, re-checked at approval rather than trusted
      // from request time. This is the only place a MEMBER's principal
      // withdrawal debits principal_balance (an admin wallet-editor cut debits
      // it directly and is booked as an already-APPROVED row that never comes
      // through here), so a PRINCIPAL request that was queued before this rule
      // shipped — or by any path that bypassed request validation — dies here.
      if (withdrawal.wallet_type === 'PRINCIPAL') {
        await capService.assertPrincipalNotWithdrawable(
          tx,
          withdrawal.user_id,
          withdrawal.requested_amount
        );
        // 200-day lock, re-checked at approval: this is where a member's
        // principal withdrawal is debited, so a request filed inside the lock
        // (including ones queued while the lock was unenforced) stops here.
        await investmentService.assertPrincipalUnlocked(tx, withdrawal.user_id);
      }

      // The renewal gate is re-checked here rather than trusted from request
      // time: a request made while healthy can sit in the queue until the
      // member's last tranche exhausts. The admin sees why, and the withdrawal
      // stays PENDING for approval after renewal. Scoped by wallet type, so a
      // legacy principal payout is not held hostage by a 3X tranche.
      await capService.assertWithdrawalsUnfrozen(tx, withdrawal.user_id, withdrawal.wallet_type);

      // SHOPPING ACTIVATION GATE, re-checked at approval
      // A withdrawal requested while the member was activated can be approved
      // AFTER a settled refund dropped their net shopping below ₹2,000. The
      // gate is authoritative here for the same reason the renewal freeze is:
      // this transaction is where money actually leaves. The row stays PENDING
      // and becomes approvable again the moment the member re-qualifies.
      await activationService.assertWithdrawalAllowed(tx, withdrawal.user_id);

      // Deduct from wallet
      await tx.wallet.update({
        where: { user_id: withdrawal.user_id },
        data: {
          [balanceField]: { decrement: new Decimal(withdrawal.requested_amount) },
        },
      });

      // Withdrawal transaction type
      // Same reasoning as balanceField above: derived from the validated map,
      // never from a chain with a silent default.
      const txType = `WITHDRAWAL_${withdrawal.wallet_type}`;

      // Record withdrawal transaction
      await tx.transaction.create({
        data: {
          user_id: withdrawal.user_id,
          wallet_type: withdrawal.wallet_type,
          type: txType,
          reference_id: withdrawal.id,
          amount: new Decimal(withdrawal.requested_amount),
        },
      });

      // Record admin charge if applicable
      if (new Decimal(withdrawal.admin_charge).gt(0)) {
        await tx.transaction.create({
          data: {
            user_id: withdrawal.user_id,
            wallet_type: withdrawal.wallet_type,
            type: 'ADMIN_CHARGE',
            reference_id: withdrawal.id,
            amount: new Decimal(withdrawal.admin_charge),
          },
        });
      }

      // Update withdrawal status
      const updated = await tx.withdrawal.update({
        where: { id: withdrawalId },
        data: {
          status: 'APPROVED',
          processed_at: new Date(),
        },
      });

      return updated;
    }, {
      timeout: 15000,
      isolationLevel: 'Serializable',
    });

    // A principal withdrawal lowers principal_balance (affects is_active + tree/turnover).
    if (result.wallet_type === 'PRINCIPAL') {
      cacheInvalidationService.invalidateUplineChain(result.user_id).catch(() => {});
    }

    return result;
  }

  /**
   * The current approval-freeze state, for the admin dashboard. Read-only.
   */
  getFreezeState() {
    return freezeState();
  }

  /**
   * `reason` is optional and shown to the member in their withdrawal history.
   * A rejection moves no money — the balance was never debited.
   */
  async rejectWithdrawal(withdrawalId, reason) {
    const reject_reason = String(reason || '').trim().slice(0, WithdrawalService.REJECT_REASON_MAX) || null;
    // Use transaction to prevent race with concurrent approval
    return prisma.$transaction(async (tx) => {
      const withdrawal = await tx.withdrawal.findUnique({
        where: { id: withdrawalId },
      });

      if (!withdrawal) {
        throw Object.assign(new Error('Withdrawal not found'), { status: 404 });
      }

      if (withdrawal.status !== 'PENDING') {
        throw Object.assign(new Error('Withdrawal already processed'), { status: 400 });
      }

      return tx.withdrawal.update({
        where: { id: withdrawalId },
        data: {
          status: 'REJECTED',
          processed_at: new Date(),
          reject_reason,
        },
      });
    }, {
      timeout: 10000,
      isolationLevel: 'Serializable',
    });
  }
}

module.exports = new WithdrawalService();
module.exports.toMemberWithdrawal = toMemberWithdrawal;
