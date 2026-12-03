const { Decimal } = require('@prisma/client/runtime/library');

const REQUIRED_AMOUNT = new Decimal(10000);
const MESSAGE = 'The Future Growth is merging with Future Nova. Under the new guidelines, every member must make an investment or deposit of ₹10,000 to restart their income withdrawals.';

// Future Nova merger pause: only INCOME leaves are gated — ROI, referral and
// the combined ROI+referral request. Principal withdrawals are untouched.
const INCOME_WALLET_TYPES = new Set(['ROI', 'REFERRAL', 'COMBINED']);

class WithdrawalReactivationService {
  appliesTo(walletType) {
    return INCOME_WALLET_TYPES.has(String(walletType || '').toUpperCase());
  }

  async getStatus(db, userId, { includePending = true } = {}) {
    const settings = await db.systemSetting.findUnique({
      where: { id: 1 },
      select: { withdrawal_reactivation_at: true },
    });
    if (!settings) {
      throw Object.assign(new Error('Withdrawal policy is unavailable. Please try again later.'), { status: 503 });
    }

    const cutover = settings.withdrawal_reactivation_at;

    // Admin exemption (User.income_withdrawal_exempt): the owner has decided
    // this member does not need the top-up. Short-circuits the whole check.
    // The 3X renewal freeze is a separate gate and is NOT lifted here.
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { income_withdrawal_exempt: true },
    });
    if (user?.income_withdrawal_exempt) {
      return {
        allowed: true,
        exempt: true,
        pending_topup: false,
        required_amount: REQUIRED_AMOUNT.toNumber(),
        applies_to: [...INCOME_WALLET_TYPES],
        message: MESSAGE,
      };
    }

    // A member top-up qualifies only when the payment was SUBMITTED after the
    // cutover and has since been approved for at least ₹10,000. Keyed to the
    // submission time, not the approval time, so a screenshot that was already
    // pending when the policy went live does not reopen withdrawals (owner
    // decision, 29 Sept). Applies from the deploy that adds the column, with
    // no grace period. amount_credited, not amount_entered: an admin may
    // approve less than the member typed.
    const qualifyingPayment = await db.investmentPayment.findFirst({
      where: {
        user_id: userId,
        status: 'approved',
        created_at: { gte: cutover },
        amount_credited: { gte: REQUIRED_AMOUNT },
      },
      select: { id: true },
    });

    // Admin-added principal has no payment row; it counts when it was minted
    // after the cutover. The retroactive backfill (ADMIN_RETROACTIVE) is
    // stamped in 2000 and so never qualifies.
    const qualifyingAdminDeposit = qualifyingPayment ? null : await db.deposit.findFirst({
      where: {
        user_id: userId,
        source: 'ADMIN',
        amount: { gte: REQUIRED_AMOUNT },
        funds_received_at: { gte: cutover },
      },
      select: { id: true },
    });

    const allowed = Boolean(qualifyingPayment || qualifyingAdminDeposit);

    // Purely informational, for the login popup: the member has already sent
    // a qualifying top-up and is waiting on admin approval. Approval alone
    // reopens income withdrawals — nothing else has to happen.
    const pendingPayment = (allowed || !includePending) ? null : await db.investmentPayment.findFirst({
      where: {
        user_id: userId,
        status: 'pending',
        created_at: { gte: cutover },
        amount_entered: { gte: REQUIRED_AMOUNT },
      },
      select: { id: true },
    });

    return {
      allowed,
      exempt: false,
      pending_topup: Boolean(pendingPayment),
      required_amount: REQUIRED_AMOUNT.toNumber(),
      applies_to: [...INCOME_WALLET_TYPES],
      message: MESSAGE,
    };
  }

  // Admin exemption management
  // Lists members for the admin "Withdrawal Exemptions" page: same search
  // rules as the users list (name / email / referral code / phone), with the
  // exempt flag on each row. `onlyExempt` narrows to members already exempted.
  async listForAdmin(db, { page = 1, limit = 20, search = '', onlyExempt = false } = {}) {
    const term = String(search || '').trim();
    const digits = term.replace(/\D/g, '');
    let phoneMatchIds = [];
    if (digits.length >= 4) {
      const rows = await db.$queryRaw`
        SELECT id FROM "User"
        WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE ${`%${digits}%`}
      `;
      phoneMatchIds = rows.map((r) => r.id);
    }
    const where = {
      role: 'user',
      ...(onlyExempt ? { income_withdrawal_exempt: true } : {}),
      ...(term
        ? {
            OR: [
              { full_name: { contains: term, mode: 'insensitive' } },
              { email: { contains: term, mode: 'insensitive' } },
              { referral_code: { contains: term, mode: 'insensitive' } },
              { phone: { contains: term } },
              ...(phoneMatchIds.length ? [{ id: { in: phoneMatchIds } }] : []),
            ],
          }
        : {}),
    };
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const safePage = Math.max(Number(page) || 1, 1);
    const [users, total, exemptCount] = await Promise.all([
      db.user.findMany({
        where,
        select: {
          id: true,
          full_name: true,
          email: true,
          phone: true,
          referral_code: true,
          income_withdrawal_exempt: true,
          created_at: true,
        },
        orderBy: [{ income_withdrawal_exempt: 'desc' }, { created_at: 'desc' }],
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      db.user.count({ where }),
      db.user.count({ where: { role: 'user', income_withdrawal_exempt: true } }),
    ]);
    return {
      users,
      exempt_count: exemptCount,
      pagination: { page: safePage, limit: safeLimit, total, pages: Math.max(1, Math.ceil(total / safeLimit)) },
    };
  }

  // Grant or revoke the exemption for one member. Audited on ActivationEvent
  // (INCOME_EXEMPT_ON / INCOME_EXEMPT_OFF) with the acting admin. Idempotent:
  // re-granting an already-exempt member writes nothing.
  async setExemption(db, userId, { enable, actorId, reason = null }) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, income_withdrawal_exempt: true },
    });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });
    if (user.role !== 'user') throw Object.assign(new Error('Only members can be exempted'), { status: 400 });
    const next = enable === true;
    if (user.income_withdrawal_exempt !== next) {
      const trimmed = reason == null ? '' : String(reason).trim();
      await db.$transaction([
        db.user.update({ where: { id: userId }, data: { income_withdrawal_exempt: next } }),
        db.activationEvent.create({
          data: {
            user_id: userId,
            kind: next ? 'INCOME_EXEMPT_ON' : 'INCOME_EXEMPT_OFF',
            reason: trimmed || null,
            actor_id: actorId || null,
          },
        }),
      ]);
      console.warn(`[NOVA] Income-withdrawal exemption ${next ? 'GRANTED' : 'REVOKED'} user=${userId} actor=${actorId}`);
    }
    return { user_id: userId, income_withdrawal_exempt: next };
  }

  // Admin approval of an already-filed request. A request filed BEFORE the
  // cutover was made under the old rules and is approvable as-is (owner
  // decision, 30 Sept); only requests filed after it need the ₹10,000 top-up.
  async assertApprovalAllowed(db, withdrawal) {
    if (!this.appliesTo(withdrawal.wallet_type)) return;
    const settings = await db.systemSetting.findUnique({
      where: { id: 1 },
      select: { withdrawal_reactivation_at: true },
    });
    if (settings && withdrawal.created_at < settings.withdrawal_reactivation_at) return;
    await this.assertAllowed(db, withdrawal.user_id, withdrawal.wallet_type);
  }

  // The member-facing view of getStatus (GET /withdrawals/reactivation-status
  // and the 403 payload below). An admin exemption is an admin action and
  // leaves no trace for the member (owner, 8 Oct 2026): `exempt` is dropped,
  // and an exempted member simply reads as allowed. getStatus keeps the flag
  // for internal callers and tests.
  toMemberStatus(status) {
    if (!status) return status;
    // eslint-disable-next-line no-unused-vars
    const { exempt, ...rest } = status;
    return rest;
  }

  async getMemberStatus(db, userId) {
    return this.toMemberStatus(await this.getStatus(db, userId));
  }

  async assertAllowed(db, userId, walletType) {
    if (!this.appliesTo(walletType)) return;
    // The pending-top-up lookup only feeds the popup; skip it on money paths.
    const status = await this.getStatus(db, userId, { includePending: false });
    if (!status.allowed) {
      throw Object.assign(new Error(status.message), {
        status: 403,
        code: 'WITHDRAWAL_REACTIVATION_REQUIRED',
        details_payload: this.toMemberStatus(status),
        isOperational: true,
      });
    }
  }
}

module.exports = new WithdrawalReactivationService();
