const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const cacheInvalidationService = require('./CacheInvalidationService');
const capService = require('./CapService');
const directBonusService = require('./DirectBonusService');
const demoClock = require('../utils/demoClock');
const { assertMinTopup } = require('../utils/activationPolicy');

const PAYMENT_STATUSES = ['pending', 'approved', 'rejected'];
const MAX_REQUEST_PAGE_LIMIT = 100;

function clampPage(value, fallback = 1) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clampLimit(value, fallback = 20) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, MAX_REQUEST_PAGE_LIMIT);
}

function parseDateParam(value, fieldName) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw Object.assign(new Error(`Invalid ${fieldName}`), { status: 400 });
  }
  return date;
}

function normalizeStatusCounts(rows) {
  const counts = PAYMENT_STATUSES.reduce((acc, status) => {
    acc[status] = 0;
    return acc;
  }, {});
  for (const row of rows) {
    counts[row.status] = row._count?._all || 0;
  }
  return counts;
}

class PaymentService {
  // User Methods

  async submitPayment(userId, amountEntered, screenshotUrl) {
    if (!amountEntered || amountEntered < 100) {
      throw Object.assign(new Error('Minimum amount is ₹100'), { status: 400 });
    }
    // ₹10,000 minimum top-up (post-cutoff policy)
    // Checked here for user experience — the member finds out before making a
    // transfer, not after. The AUTHORITATIVE check runs again at approval on
    // the amount actually credited; this one alone would be frontend-adjacent
    // theatre. Every submission is now post-cutoff, so this fires for all new
    // requests while the flag is on.
    assertMinTopup(amountEntered, demoClock.now(), 'payment request');
    if (!screenshotUrl) {
      throw Object.assign(new Error('Payment screenshot is required'), { status: 400 });
    }

    return prisma.investmentPayment.create({
      data: {
        user_id: userId,
        amount_entered: new Decimal(amountEntered),
        screenshot_url: screenshotUrl,
        status: 'pending',
      },
    });
  }

  async getUserPayments(userId) {
    return prisma.investmentPayment.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
    });
  }

  async getPaymentSettings() {
    let settings = await prisma.paymentSetting.findUnique({ where: { id: 1 } });
    if (!settings) {
      settings = await prisma.paymentSetting.create({ data: { id: 1 } });
    }
    // USDT BEP20 was removed. The column is retained in the DB for data
    // retention but is no longer exposed through the API.
    if (settings && 'usdt_bep20_address' in settings) {
      const { usdt_bep20_address, ...rest } = settings;
      return rest;
    }
    return settings;
  }

  // Admin Methods

  async getAllPayments({
    status,
    page = 1,
    limit = 20,
    search = '',
    dateFrom,
    dateTo,
    cursor,
    includeSummary = false,
    includeStatusCounts = false,
  }) {
    const normalizedStatus = status && status !== 'all' ? String(status).toLowerCase() : null;
    if (normalizedStatus && !PAYMENT_STATUSES.includes(normalizedStatus)) {
      throw Object.assign(new Error('Invalid payment status'), { status: 400 });
    }

    const currentPage = clampPage(page);
    const take = clampLimit(limit);
    const from = parseDateParam(dateFrom, 'dateFrom');
    const to = parseDateParam(dateTo, 'dateTo');
    const trimmedSearch = String(search || '').trim();

    const where = {
      ...(normalizedStatus ? { status: normalizedStatus } : {}),
      ...((from || to)
        ? {
            created_at: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lte: to } : {}),
            },
          }
        : {}),
      ...(trimmedSearch
        ? {
            OR: [
              { id: { contains: trimmedSearch, mode: 'insensitive' } },
              { admin_note: { contains: trimmedSearch, mode: 'insensitive' } },
              {
                user: {
                  is: {
                    full_name: { contains: trimmedSearch, mode: 'insensitive' },
                  },
                },
              },
              {
                user: {
                  is: {
                    email: { contains: trimmedSearch, mode: 'insensitive' },
                  },
                },
              },
            ],
          }
        : {}),
    };

    const findArgs = {
      where,
      select: {
        id: true,
        amount_entered: true,
        amount_credited: true,
        screenshot_url: true,
        status: true,
        admin_note: true,
        created_at: true,
        updated_at: true,
        user: { select: { id: true, full_name: true, email: true } },
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : { skip: (currentPage - 1) * take }),
    };

    const [payments, total, pendingCount, pendingVolume, statusCounts] = await Promise.all([
      prisma.investmentPayment.findMany(findArgs),
      prisma.investmentPayment.count({ where }),
      includeSummary ? prisma.investmentPayment.count({ where: { status: 'pending' } }) : Promise.resolve(null),
      includeSummary
        ? prisma.investmentPayment.aggregate({
            where: { status: 'pending' },
            _sum: { amount_entered: true },
          })
        : Promise.resolve(null),
      includeStatusCounts
        ? prisma.investmentPayment.groupBy({
            by: ['status'],
            _count: { _all: true },
          })
        : Promise.resolve(null),
    ]);

    const nextCursor = payments.length === take ? payments[payments.length - 1]?.id : null;

    return {
      payments,
      total,
      page: currentPage,
      totalPages: Math.ceil(total / take),
      pagination: {
        page: currentPage,
        limit: take,
        total,
        pages: Math.ceil(total / take),
        hasMore: Boolean(nextCursor),
        nextCursor,
      },
      ...(includeSummary
        ? {
            summary: {
              pending_count: pendingCount || 0,
              pending_volume: pendingVolume?._sum?.amount_entered || 0,
            },
          }
        : {}),
      ...(includeStatusCounts
        ? {
            status_counts: normalizeStatusCounts(statusCounts || []),
          }
        : {}),
    };
  }

  async approvePayment(paymentId, amountToCredit, adminNote) {
    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.investmentPayment.findUnique({ where: { id: paymentId } });

      if (!payment) {
        throw Object.assign(new Error('Payment not found'), { status: 404 });
      }
      if (payment.status !== 'pending') {
        throw Object.assign(new Error(`Payment already ${payment.status}`), { status: 400 });
      }

      const creditAmount = new Decimal(amountToCredit || payment.amount_entered);

      // ₹10,000 minimum, at the authoritative moment
      // Keyed to creditAmount, the money actually credited — so an admin
      // partially approving a ₹12,000 request down to ₹9,999 is refused here
      // even though the member's submission passed. Runs BEFORE any write in
      // this transaction; a refused approval leaves the payment pending.
      const approvedAt = demoClock.now();
      assertMinTopup(creditAmount, approvedAt, 'approval');

      // Update payment record
      const updated = await tx.investmentPayment.update({
        where: { id: paymentId },
        data: {
          status: 'approved',
          amount_credited: creditAmount,
          admin_note: adminNote || null,
          // Explicit approval evidence — updated_at is overwritten by any
          // later write, this is not.
          approved_at: approvedAt,
        },
      });

      // Credit the user's principal wallet
      await tx.wallet.update({
        where: { user_id: payment.user_id },
        data: { principal_balance: { increment: creditAmount } },
      });

      // 3X stamp, keyed to creditAmount — an admin may approve less than
      // amount_entered, and the ceiling has to follow the money actually
      // credited, not what the member typed. This investment opens its OWN
      // independent 3X window; nothing is inherited from an earlier deposit the
      // way the unified 200-day lock is.
      //
      // FUNDING TIME. The engine is chosen from `fundedAt`, and this path passes
      // the approval instant because that is the strongest evidence the system
      // currently holds: TFG has no payment-provider webhook, money arrives as a
      // manual UPI transfer and nothing records when it actually landed. The
      // member's own submission time is a CLAIM, not a receipt, so it is
      // deliberately NOT used — it would let a pre-cutoff screenshot mint an
      // uncapped post-cutoff deposit.
      const fundedAt = approvedAt;
      const capFields = await capService.depositCapFields(tx, payment.user_id, creditAmount, fundedAt);

      // Create a deposit record (same as direct deposit)
      const deposit = await tx.deposit.create({
        data: {
          ...demoClock.stamp(),
          user_id: payment.user_id,
          amount: creditAmount,
          // The same instant the policy decision above used — persisted so the
          // classification stays auditable against its own evidence.
          funds_received_at: fundedAt,
          ...capFields,
        },
      });

      // Renewal gate — clears one exhausted slot when the approved amount
      // covers it. Keyed to creditAmount for the same reason the ceiling is:
      // a partially approved payment renews only what it actually paid for.
      await capService.linkRenewal(tx, payment.user_id, deposit.id, creditAmount);

      // Create DEPOSIT transaction
      await tx.transaction.create({
        data: {
          user_id: payment.user_id,
          wallet_type: 'PRINCIPAL',
          type: 'DEPOSIT',
          reference_id: deposit.id,
          amount: creditAmount,
        },
      });

      // Direct referral bonus — 5% to the sponsor for deposits funded
      // before 2 Oct 2026, 3%/2%/1% up three uplines for deposits funded
      // from then (owner rule, 2026-10-01). Each recipient must be ACTIVE, and
      // the member's own ID must be ACTIVE.
      //
      // The second test is the 2026-09-02 owner rule: a sponsor earns nothing
      // from a member until an admin has approved that member's shopping bill.
      // A deposit approved before the bill pays no direct bonus HERE; it is
      // paid the moment the member's ID activates, by
      // ActivationService._payDirectBonusOnPriorDeposits, which settles every
      // hop of every deposit that has no row of that hop's type yet (owner
      // rule, 2026-09-03). The rule and the walk live in DirectBonusService.
      await directBonusService.payForNewDeposit(tx, {
        memberId: payment.user_id,
        depositId: deposit.id,
        amount: creditAmount,
        fundedAt,
      });

      return updated;
    });

    // Manual payment approved (principal credited, maybe sponsor bonus) — refresh upline.
    cacheInvalidationService.invalidateUplineChain(result.user_id).catch(() => {});

    return result;
  }

  async rejectPayment(paymentId, adminNote) {
    const payment = await prisma.investmentPayment.findUnique({ where: { id: paymentId } });

    if (!payment) {
      throw Object.assign(new Error('Payment not found'), { status: 404 });
    }
    if (payment.status !== 'pending') {
      throw Object.assign(new Error(`Payment already ${payment.status}`), { status: 400 });
    }

    return prisma.investmentPayment.update({
      where: { id: paymentId },
      data: {
        status: 'rejected',
        admin_note: adminNote || null,
      },
    });
  }

  async updatePaymentSettings(data) {
    return prisma.paymentSetting.upsert({
      where: { id: 1 },
      create: { id: 1, ...data },
      update: data,
    });
  }
}

module.exports = new PaymentService();
