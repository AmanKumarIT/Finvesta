const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const bcrypt = require('bcrypt');
const commissionService = require('./CommissionService');
const referralService = require('./ReferralService');
const capService = require('./CapService');

// Reconciled historical principal is stamped with an instant that is provably
// before the 3X cutoff, so capPolicy classifies it LEGACY. A literal rather
// than "the member's created_at": this must not read the user at all.
const LEGACY_BACKFILL_AT = new Date('2000-01-01T00:00:00.000Z');
const { assertMinTopup, DIRECT_BONUS_TYPES } = require('../utils/activationPolicy');
const directBonusService = require('./DirectBonusService');
const cacheInvalidationService = require('./CacheInvalidationService');
const { DEPOSIT_FILTER_TYPES, WITHDRAWAL_PRINCIPAL_FILTER_TYPES } = require('./WalletService');
const { CAP_MULTIPLIER, cycleBaseOf, maxEligibleFor } = require('../utils/capPolicy');
const { isActivePrincipal, MIN_ACTIVE_PRINCIPAL } = require('../utils/activeStatus');

const ZERO = new Decimal(0);
// How the wallet editor reads a principal change — see updateUserWallet.
const PRINCIPAL_MODES = ['TOPUP', 'CORRECTION', 'RECALCULATE'];

// Admin-facing wording for wallet-editor messages
// Money as the admin reads it elsewhere in the panel: ₹ and Indian digit
// grouping, paisa shown only when there are any (₹1,00,000 / ₹1,234.50).
function rupees(value) {
  const n = Number(new Decimal(String(value ?? 0)).toFixed(2));
  const whole = Number.isInteger(n);
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "12 Sep 2026" — the calendar day in IST (UTC+05:30, no DST). */
function istDay(value) {
  const ist = new Date(new Date(value).getTime() + 330 * 60 * 1000);
  return `${String(ist.getUTCDate()).padStart(2, '0')} ${MONTHS[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
}

/**
 * Name a 3X cycle the way an admin recognises it — by the money that came in
 * and when — never by its database id: "the ₹15,000 cycle started 12 Sep 2026".
 */
function cycleName(row) {
  const started = row.created_at ? ` started ${istDay(row.created_at)}` : '';
  return `the ${rupees(row.amount)} cycle${started}`;
}

/**
 * Split a member's 3X rows into running and finished cycles, and work out the
 * legacy part of their wallet the same way CapService.legacyPrincipal does
 * (wallet minus every 3X cycle principal, floored at 0).
 *
 * A cycle is OPEN while it is not capped and has received less than its
 * ceiling; everything else is finished. Pure: reads only the rows it is given.
 *
 * @param {object[]} rows   3X Deposit rows (max_eligible not null), oldest first
 * @param {Decimal|string|number} walletPrincipal
 */
function threeXBreakdown(rows, walletPrincipal) {
  const open = [];
  const finished = [];
  let sumAll = ZERO;
  let openBase = ZERO;
  let finishedBase = ZERO;
  let openReceived = ZERO;
  for (const d of rows) {
    const cyc = cycleBaseOf(d);
    const received = new Decimal(String(d.total_received ?? 0));
    const max = new Decimal(String(d.max_eligible ?? 0));
    sumAll = sumAll.add(cyc);
    if (!d.is_capped && received.lt(max)) {
      open.push({ row: d, cyc, received, max });
      openBase = openBase.add(cyc);
      openReceived = openReceived.add(received);
    } else {
      finished.push({ row: d, cyc, received, max });
      finishedBase = finishedBase.add(cyc);
    }
  }
  const wallet = new Decimal(String(walletPrincipal ?? 0));
  return {
    open,
    finished,
    sumAll,
    openBase,
    finishedBase,
    openReceived,
    wallet,
    legacyPart: Decimal.max(wallet.sub(sumAll), ZERO),
    // How far the wallet sits below its 3X cycles (0 normally).
    shortfall: Decimal.max(sumAll.sub(wallet), ZERO),
  };
}

/**
 * Plan a "Recalculate 3X cycle" edit (owner decisions, 8 Oct 2026). Pure, so
 * the arithmetic is testable on its own; updateUserWallet applies the result.
 *
 * The new TOTAL wallet principal is kept as: the legacy part (untouched) +
 * every finished cycle's principal (untouched) + the running cycles. A cut
 * comes out of the running cycles NEWEST FIRST (19 Oct 2026, owner): the
 * latest cycle is reduced, down to 0 if the cut is that large, and only the
 * rest comes out of the cycle before it, and so on. Cycles 10,000 + 15,000,
 * cut 15,000 -> 10,000 + 0; cut 20,000 -> 5,000 + 0. (Until then the cut was
 * shared in proportion to each cycle's principal.) Should the running part
 * ever need to grow, the newest cycle takes it. The parts add back to the
 * target exactly and none is ever negative.
 *
 * Each running cycle gets ceiling 3 x its new principal; ROI already paid
 * (total_received) is kept and counts toward it. A cycle whose new ceiling is
 * at or below what it has already received closes QUIETLY: its ceiling
 * becomes exactly what it received and it is stamped renewed by itself, so it
 * is not a renewal slot and freezes nothing.
 *
 * @returns {{breakdown, cycles: Array<{row, oldCyc, newCyc, oldMax, newMax, received, closed}>}}
 */
function planCycleRecalc(rows, walletPrincipal, newPrincipal) {
  const breakdown = threeXBreakdown(rows, walletPrincipal);
  const target = new Decimal(String(newPrincipal));

  if (breakdown.open.length === 0) {
    throw Object.assign(
      new Error(
        'This member has no running 3X cycle to recalculate. Use Top-up to start a new cycle, or Correction.'
      ),
      { status: 400 }
    );
  }

  const floor = breakdown.legacyPart.add(breakdown.finishedBase);
  const openTarget = target.sub(floor);
  if (openTarget.lt(0)) {
    throw Object.assign(
      new Error(
        `The principal cannot go below ${rupees(floor)} in this mode: ` +
        `${rupees(breakdown.legacyPart)} is legacy principal and ${rupees(breakdown.finishedBase)} ` +
        'belongs to finished 3X cycles, and only running cycles are recalculated. ' +
        'Enter a total of at least that amount, or use Correction.'
      ),
      { status: 400 }
    );
  }

  // Newest first: by start date, ties (or rows without one) by row order.
  const newestFirst = breakdown.open
    .map((c, i) => ({ c, i, at: c.row.created_at ? new Date(c.row.created_at).getTime() : -Infinity }))
    .sort((x, y) => (y.at - x.at) || (y.i - x.i));
  const newCycs = breakdown.open.map((c) => c.cyc);
  let toCut = breakdown.openBase.sub(openTarget);
  if (toCut.lt(0)) {
    newCycs[newestFirst[0].i] = newCycs[newestFirst[0].i].add(toCut.neg());
  } else {
    for (const { c, i } of newestFirst) {
      if (toCut.lte(0)) break;
      const take = Decimal.min(c.cyc, toCut);
      newCycs[i] = c.cyc.sub(take);
      toCut = toCut.sub(take);
    }
  }

  const cycles = breakdown.open.map((c, i) => {
    const newCyc = newCycs[i];
    const changed = !newCyc.eq(c.cyc);
    // An untouched cycle keeps its own ceiling (and is not written).
    const newMax = changed ? maxEligibleFor(newCyc, CAP_MULTIPLIER) : c.max;
    const closed = changed && newMax.lte(c.received);
    return {
      row: c.row,
      oldCyc: c.cyc,
      newCyc,
      oldMax: c.max,
      newMax: closed ? c.received : newMax,
      received: c.received,
      closed,
      changed,
    };
  });

  return { breakdown, cycles };
}

const WITHDRAWAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'];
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

function normalizeStatusCounts(rows, statuses) {
  const counts = statuses.reduce((acc, status) => {
    acc[status] = 0;
    return acc;
  }, {});
  for (const row of rows) {
    counts[row.status] = row._count?._all || 0;
  }
  return counts;
}

class AdminService {
  async getDashboardStats() {
    // Fold totalROIPaid + recentUsers into the same Promise.all as the rest.
    // Previously these two ran sequentially AFTER the parallel batch, so the
    // admin dashboard cost ~3 round-trips of latency instead of 1.
    const [
      totalUsers,
      totalDeposits,
      totalWithdrawals,
      pendingWithdrawals,
      pendingPayments,
      settings,
      totalROIPaid,
      recentUsers,
      withdrawalStatusCounts,
      paymentStatusCounts,
    ] = await Promise.all([
      prisma.user.count({ where: { role: 'user' } }),
      prisma.deposit.aggregate({ where: { user: { legacy_roi_override: false } }, _sum: { amount: true } }),
      prisma.withdrawal.aggregate({
        where: { status: 'APPROVED' },
        _sum: { net_amount: true },
      }),
      prisma.withdrawal.count({ where: { status: 'PENDING' } }),
      prisma.investmentPayment.count({ where: { status: 'pending' } }),
      prisma.systemSetting.findUnique({ where: { id: 1 } }),
      prisma.transaction.aggregate({
        where: { type: 'ROI' },
        _sum: { amount: true },
      }),
      prisma.user.findMany({
        where: { role: 'user' },
        orderBy: { created_at: 'desc' },
        take: 5,
        select: { id: true, full_name: true, email: true, created_at: true },
      }),
      prisma.withdrawal.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      prisma.investmentPayment.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
    ]);

    const withdrawalCounts = normalizeStatusCounts(withdrawalStatusCounts, WITHDRAWAL_STATUSES);
    const paymentCounts = normalizeStatusCounts(paymentStatusCounts, ['pending', 'approved', 'rejected']);

    return {
      total_users: totalUsers,
      total_investments: totalDeposits._sum.amount || 0,
      total_withdrawals: totalWithdrawals._sum.net_amount || 0,
      pending_withdrawals: pendingWithdrawals,
      pending_payments: pendingPayments,
      total_roi_paid: totalROIPaid._sum.amount || 0,
      roi_rate: settings?.daily_roi_percentage || 0.5,
      recent_users: recentUsers,
      request_counts: {
        withdrawals: {
          pending: withdrawalCounts.PENDING,
          approved: withdrawalCounts.APPROVED,
          rejected: withdrawalCounts.REJECTED,
        },
        investments: {
          pending: paymentCounts.pending,
          approved: paymentCounts.approved,
          rejected: paymentCounts.rejected,
        },
      },
    };
  }

  async getUsers({ page = 1, limit = 20, search = '' }) {
    const term = String(search || '').trim();

    // Phones are stored exactly as typed at registration ("+91 98765-43210",
    // "9876543210", ...), so a plain substring match misses bare digits
    // against a formatted number. Compare digits-to-digits instead. The ≥4
    // floor keeps a 1–3 digit term from matching nearly every phone.
    const digits = term.replace(/\D/g, '');
    let phoneMatchIds = [];
    if (digits.length >= 4) {
      const rows = await prisma.$queryRaw`
        SELECT id FROM "User"
        WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE ${`%${digits}%`}
      `;
      phoneMatchIds = rows.map((r) => r.id);
    }

    const where = {
      role: 'user',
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

    const skip = (page - 1) * limit;

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        include: {
          wallet: true,
          _count: { select: { referrals: true } },
          specialRoiCycles: {
            where: { status: 'ACTIVE' },
            orderBy: { created_at: 'desc' },
            take: 1,
          },
        },
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    return {
      users: users.map((u) => ({
        id: u.id,
        full_name: u.full_name,
        email: u.email,
        phone: u.phone,
        referral_code: u.referral_code,
        is_core_member: u.is_core_member,
        core_member_since: u.core_member_since,
        is_special_roi: u.is_special_roi,
        special_roi_cycle: u.specialRoiCycles?.[0] || null,
        legacy_roi_override: u.legacy_roi_override,
        created_at: u.created_at,
        wallet: u.wallet,
        referralCount: u._count.referrals,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }

  async getAllWithdrawals({
    status,
    page = 1,
    limit = 20,
    search = '',
    dateFrom,
    dateTo,
    cursor,
    includeSummary = false,
    includeStatusCounts = false,
    sort,
  }) {
    const normalizedStatus = status && status !== 'ALL' ? String(status).toUpperCase() : null;
    if (normalizedStatus && !WITHDRAWAL_STATUSES.includes(normalizedStatus)) {
      throw Object.assign(new Error('Invalid withdrawal status'), { status: 400 });
    }
    // Newest first unless the admin asks for the oldest requests first.
    const direction = String(sort || '').toLowerCase() === 'oldest' ? 'asc' : 'desc';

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
              { upi_id: { contains: trimmedSearch, mode: 'insensitive' } },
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
        wallet_type: true,
        requested_amount: true,
        admin_charge: true,
        net_amount: true,
        upi_id: true,
        status: true,
        reject_reason: true,
        // 'ADMIN' = a wallet-editor principal cut, already APPROVED, no UPI.
        source: true,
        created_at: true,
        processed_at: true,
        user: {
          select: { id: true, full_name: true, email: true, upi_qr_url: true },
        },
      },
      orderBy: [{ created_at: direction }, { id: direction }],
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : { skip: (currentPage - 1) * take }),
    };

    const [withdrawals, total, pendingCount, pendingVolume, statusCounts] = await Promise.all([
      prisma.withdrawal.findMany(findArgs),
      prisma.withdrawal.count({ where }),
      includeSummary ? prisma.withdrawal.count({ where: { status: 'PENDING' } }) : Promise.resolve(null),
      includeSummary
        ? prisma.withdrawal.aggregate({
            where: { status: 'PENDING' },
            _sum: { requested_amount: true },
          })
        : Promise.resolve(null),
      includeStatusCounts
        ? prisma.withdrawal.groupBy({
            by: ['status'],
            _count: { _all: true },
          })
        : Promise.resolve(null),
    ]);

    const nextCursor = withdrawals.length === take ? withdrawals[withdrawals.length - 1]?.id : null;

    return {
      withdrawals,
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
              pending_volume: pendingVolume?._sum?.requested_amount || 0,
            },
          }
        : {}),
      ...(includeStatusCounts
        ? {
            status_counts: normalizeStatusCounts(statusCounts || [], WITHDRAWAL_STATUSES),
          }
        : {}),
    };
  }

  async updateROIPercentage(percentage) {
    if (percentage <= 0 || percentage > 100) {
      throw Object.assign(new Error('ROI percentage must be between 0 and 100'), { status: 400 });
    }

    const settings = await prisma.systemSetting.upsert({
      where: { id: 1 },
      update: { daily_roi_percentage: new Decimal(percentage) },
      create: { id: 1, daily_roi_percentage: new Decimal(percentage) },
    });

    return settings;
  }

  async getAllTransactions({ page = 1, limit = 50, type }) {
    // "Deposit" includes admin top-ups and their reversals, and "Withdrawal
    // Principal" includes admin principal cuts — see WalletService.
    const where = !type ? {}
      : type === 'DEPOSIT' ? { type: { in: DEPOSIT_FILTER_TYPES } }
      : type === 'WITHDRAWAL_PRINCIPAL' ? { type: { in: WITHDRAWAL_PRINCIPAL_FILTER_TYPES } }
      : { type };
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      prisma.transaction.findMany({
        where,
        include: {
          user: { select: { id: true, full_name: true, email: true } },
        },
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      prisma.transaction.count({ where }),
    ]);

    return {
      transactions,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  async getUserReferralTree(userId) {
    return referralService.getDownlineTree(userId, undefined, { includePrivate: true });
  }

  async getUserById(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        wallet: true,
        sponsor: { select: { id: true, full_name: true, referral_code: true } },
        _count: { select: { referrals: true, deposits: true, withdrawals: true } },
        specialRoiCycles: {
          where: { status: 'ACTIVE' },
          orderBy: { created_at: 'desc' },
          take: 1,
        },
      },
    });

    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    // The wallet editor's view of this member's 3X cycles: whether
    // "Recalculate 3X cycle" applies (open_cycles > 0; it lowers or re-syncs
    // only — Top-up is the editor's default mode) and how the current
    // principal splits.
    const threeXRows = await prisma.deposit.findMany({
      where: { user_id: userId, max_eligible: { not: null } },
      select: {
        id: true, amount: true, cycle_amount: true, policy_version: true,
        max_eligible: true, total_received: true, is_capped: true,
      },
      orderBy: { created_at: 'asc' },
    });
    const breakdown = threeXBreakdown(threeXRows || [], user.wallet?.principal_balance ?? 0);

    return {
      id: user.id,
      full_name: user.full_name,
      email: user.email,
      phone: user.phone,
      referral_code: user.referral_code,
      role: user.role,
      is_core_member: user.is_core_member,
      core_member_since: user.core_member_since,
      is_special_roi: user.is_special_roi,
      special_roi_rate: user.special_roi_rate,
      special_roi_duration_days: user.special_roi_duration_days,
      special_roi_cycle: user.specialRoiCycles?.[0] || null,
      legacy_roi_override: user.legacy_roi_override,
      created_at: user.created_at,
      wallet: user.wallet,
      sponsor: user.sponsor,
      stats: {
        referrals: user._count.referrals,
        deposits: user._count.deposits,
        withdrawals: user._count.withdrawals,
      },
      three_x_cycle: {
        open_cycles: breakdown.open.length,
        open_cycle_principal: breakdown.openBase.toFixed(2),
        finished_cycle_principal: breakdown.finishedBase.toFixed(2),
        legacy_principal: breakdown.legacyPart.toFixed(2),
        open_total_received: breakdown.openReceived.toFixed(2),
        // How far the wallet sits BELOW its 3X cycles (an earlier Correction
        // or cap-override cut). Normally '0.00'. When positive, saving the
        // unchanged principal in RECALCULATE re-syncs the running cycle to
        // the wallet.
        wallet_principal: breakdown.wallet.toFixed(2),
        cycles_principal: breakdown.sumAll.toFixed(2),
        shortfall: breakdown.shortfall.toFixed(2),
      },
    };
  }

  async toggleCoreMember(userId, promote) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        is_core_member: promote,
        core_member_since: promote ? new Date() : null,
        core_congratulated: promote ? false : false,
      },
    });

    return {
      message: promote
        ? `${updated.full_name} promoted to Core Member`
        : `${updated.full_name} removed from Core Members`,
      is_core_member: updated.is_core_member,
      core_member_since: updated.core_member_since,
    };
  }

  async updateUser(userId, data) {
    const { full_name, email, phone, role } = data;
    
    const user = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(full_name && { full_name }),
        ...(email && { email: email.toLowerCase() }),
        ...(phone && { phone }),
        ...(role && { role }),
      },
    });

    return user;
  }

  async resetUserPassword(userId, newPassword) {
    if (!newPassword || newPassword.length < 6) {
      throw Object.assign(new Error('Password must be at least 6 characters'), { status: 400 });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    const password_hash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({
      where: { id: userId },
      data: { password_hash },
    });

    return { message: `Password reset successfully for ${user.full_name}` };
  }

  async updateUserWallet(userId, walletData) {
    const {
      principal_balance, roi_balance, referral_balance, reason, override_cap,
      principal_mode, expected,
    } = walletData;

    // Accept the flag from JSON (true) or a form-encoded client ('true') only —
    // never a bare truthy value, so a stray non-empty string can't waive the cap.
    const overrideCap = override_cap === true || override_cap === 'true';

    // An explicit cap bypass is a compliance event and may not be anonymous:
    // the ADMIN_CAP_OVERRIDE row written below is the only surviving record
    // that it happened, and it is worthless without a stated justification.
    // Checked before anything is read so a malformed request never reaches the
    // wallet. Required ONLY when override_cap is sent — `reason` stays optional
    // for ordinary adjustments, so every existing caller is unaffected.
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (overrideCap && !trimmedReason) {
      throw Object.assign(
        new Error('A reason is required when overriding the 3X payout cap'),
        { status: 400 }
      );
    }

    // What a principal change MEANS (owner decisions, 15 Oct 2026)
    // A RAISE is always an investment, whatever the mode: only TOPUP (the
    //   default) accepts one. The FULL raise becomes a Deposit, treated exactly
    //   like an approved payment — 3X stamp, ₹10,000 minimum, renewal,
    //   referral bonus up the chain, and it counts as the Future Nova
    //   reactivation top-up. A raise after an earlier admin cut is new money
    //   too (like a member who withdraws and re-deposits); nothing is "put
    //   back" for free any more. CORRECTION and RECALCULATE refuse a raise.
    // A CUT is always booked as a principal WITHDRAWAL as well: an APPROVED
    //   Withdrawal row (source 'ADMIN', no UPI, no charge) and an
    //   ADMIN_PRINCIPAL_WITHDRAWAL ledger row, which the member sees as a
    //   plain principal withdrawal. A cut never touches anyone's referral
    //   bonus. How the cut is accounted for depends on the mode:
    //   TOPUP: principal leaves the wallet; admin_principal_adjustment records
    //     it. A 3X member's cut is saved as RECALCULATE / CORRECTION unless
    //     the cap is overridden on the record (19 Oct 2026, see below).
    //   CORRECTION: the admin is fixing a balance (a mistake, nobody paid).
    //     Same adjustment, no 3X refusal. A reason is mandatory.
    //   RECALCULATE (8 Oct 2026, "Recalculate 3X cycle"): the new total
    //     principal is followed by the member's RUNNING 3X cycles. Each one's
    //     cycle principal and 3X ceiling are rebased; ROI already paid is kept
    //     and counts toward the new ceiling; from the next nightly run the
    //     engine pays the daily rate on the new cycle principal. Saving the
    //     principal UNCHANGED re-syncs a cycle the wallet sits below. Reason
    //     optional. See planCycleRecalc for the arithmetic.
    // `let`: a TOPUP-mode cut on a 3X member is re-routed inside the
    // transaction (see "TOPUP-mode cut on a 3X member" below).
    let mode = principal_mode === undefined || principal_mode === null || principal_mode === ''
      ? 'TOPUP'
      : String(principal_mode).trim().toUpperCase();
    if (!PRINCIPAL_MODES.includes(mode)) {
      throw Object.assign(
        new Error(`principal_mode must be one of ${PRINCIPAL_MODES.join(', ')}`),
        { status: 400 }
      );
    }
    let isCorrection = mode === 'CORRECTION';
    let isRecalc = mode === 'RECALCULATE';
    let rerouted = null;
    if (isCorrection && principal_balance !== undefined && !trimmedReason) {
      throw Object.assign(
        new Error('A reason is required for a principal correction'),
        { status: 400 }
      );
    }

    // Validate the three amounts BEFORE anything reads them
    // The wallet is written with new Decimal(...), and Decimal reads strings
    // parseFloat does not (it accepts 0x/0b/0o prefixes: '0x5F5E100' is
    // 100000000 to Decimal and 0 to parseFloat). Requiring a plain decimal
    // numeral keeps any second parser from disagreeing with the one that
    // writes. Rejected input never reaches the wallet.
    const toAmount = (value, field) => {
      const ok = typeof value === 'number'
        ? Number.isFinite(value)
        : typeof value === 'string' && /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(value.trim());
      if (!ok) {
        throw Object.assign(new Error(`${field} must be a decimal number`), { status: 400 });
      }
      return new Decimal(typeof value === 'string' ? value.trim() : value);
    };

    const nextPrincipal = principal_balance !== undefined ? toAmount(principal_balance, 'principal_balance') : null;
    const nextRoi = roi_balance !== undefined ? toAmount(roi_balance, 'roi_balance') : null;
    const nextReferral = referral_balance !== undefined ? toAmount(referral_balance, 'referral_balance') : null;

    if (nextPrincipal !== null && nextPrincipal.lt(0)) {
      throw Object.assign(new Error('principal_balance cannot be negative'), { status: 400 });
    }

    // The balances the admin was LOOKING AT (optional)
    // The editor sends absolute balances. Without this, a form opened before a
    // withdrawal was approved — or before the night's ROI or a commission
    // landed — puts the old figure straight back on Save: an ROI payout is paid
    // twice, or income credited in the meantime is erased, logged only as an
    // "Admin adjustment". With it:
    //   - a field still equal to what the admin saw is NOT part of this edit and
    //     is left alone, whatever it is now;
    //   - a field the admin changed, whose live value has moved since, is a
    //     conflict (409) — the admin decided on a figure that no longer exists.
    // Callers that omit it (the offline diagnostics) keep the plain absolute
    // semantics. Exponent form is accepted here because these are echoed back
    // from the API's own Decimal serialisation (1e-7 for a tiny balance), and
    // nothing is written from them — they are only compared.
    const expectedIn = expected && typeof expected === 'object' ? expected : {};
    const toExpected = (value, field) => {
      if (value === undefined || value === null) return null;
      const ok = typeof value === 'number'
        ? Number.isFinite(value)
        : typeof value === 'string' && /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(value.trim());
      if (!ok) {
        throw Object.assign(new Error(`expected.${field} must be a decimal number`), { status: 400 });
      }
      return new Decimal(typeof value === 'string' ? value.trim() : value);
    };
    const expPrincipal = toExpected(expectedIn.principal_balance, 'principal_balance');
    const expRoi = toExpected(expectedIn.roi_balance, 'roi_balance');
    const expReferral = toExpected(expectedIn.referral_balance, 'referral_balance');

    const result = await prisma.$transaction(async (tx) => {
      // Lock order: the per-member 3X lock FIRST, then the wallet row
      // The same order reverseAdminTopup and the nightly ROI engine use (the
      // engine takes this advisory lock, then writes the wallet). Taking the
      // wallet row first and the advisory lock second could deadlock against
      // tonight's credit; taking only the wallet row let an edit interleave
      // with it. Taken for every mode, not just RECALCULATE.
      await capService._acquireUserLock(tx, userId);

      // Read the wallet UNDER A ROW LOCK, inside this transaction
      // Every diff below comes from this read. It used to happen before the
      // transaction with no lock, so two saves in flight (a double-clicked
      // Save, a retried request) both saw the same old balance, both computed
      // "+X", and both created a Deposit and paid the referral bonus — while
      // the wallet, being SET to an absolute figure, only rose once. Now the
      // second save waits here, then reads the first one's result.
      const lockedRows = await tx.$queryRaw`
        SELECT principal_balance, roi_balance, referral_balance, admin_principal_adjustment
          FROM "Wallet"
         WHERE user_id = ${userId}
           FOR UPDATE
      `;
      const row = lockedRows && lockedRows[0];
      if (!row) {
        throw Object.assign(new Error('Wallet not found'), { status: 404 });
      }
      const current = {
        principal: new Decimal(String(row.principal_balance ?? 0)),
        roi: new Decimal(String(row.roi_balance ?? 0)),
        referral: new Decimal(String(row.referral_balance ?? 0)),
        adjustment: new Decimal(String(row.admin_principal_adjustment ?? 0)),
      };

      const resolve = (next, exp, cur, label) => {
        if (next === null) return null;
        if (exp !== null) {
          if (next.eq(exp)) return null; // untouched in the form — not part of this edit
          if (!cur.eq(exp)) {
            throw Object.assign(
              new Error(
                `${label} balance changed from ${exp.toFixed(2)} to ${cur.toFixed(2)} after this form ` +
                'was opened. Nothing was saved — reload the member and enter the change again.'
              ),
              { status: 409, code: 'WALLET_CHANGED' }
            );
          }
        }
        return next.eq(cur) ? null : next;
      };
      // A RECALCULATE save that sends the principal UNCHANGED (principal ==
      // expected) is the editor's re-sync request, not an untouched field:
      // it still gets the stale check, so a wallet that moved after the form
      // was opened is a 409, never a silent "3X cycle unchanged".
      if (isRecalc && nextPrincipal !== null && expPrincipal !== null
        && nextPrincipal.eq(expPrincipal) && !current.principal.eq(expPrincipal)) {
        throw Object.assign(
          new Error(
            `Principal balance changed from ${expPrincipal.toFixed(2)} to ${current.principal.toFixed(2)} after this form ` +
            'was opened. Nothing was saved — reload the member and enter the change again.'
          ),
          { status: 409, code: 'WALLET_CHANGED' }
        );
      }
      const newPrincipal = resolve(nextPrincipal, expPrincipal, current.principal, 'Principal');
      const newRoi = resolve(nextRoi, expRoi, current.roi, 'ROI');
      const newReferral = resolve(nextReferral, expReferral, current.referral, 'Referral');

      const principalDiff = newPrincipal ? newPrincipal.sub(current.principal) : ZERO;
      const roiDiff = newRoi ? newRoi.sub(current.roi) : ZERO;
      const referralDiff = newReferral ? newReferral.sub(current.referral) : ZERO;

      // A raise is an investment, never a correction or a recalculation
      // Refused before anything is written. A RECALCULATE save with the
      // principal unchanged (the re-sync) has no diff and is not affected.
      if (principalDiff.gt(0) && mode !== 'TOPUP') {
        throw Object.assign(
          new Error('An increase in principal is always an investment (deposit + referral bonus) — choose Top-up.'),
          { status: 400, code: 'PRINCIPAL_RAISE_NEEDS_TOPUP' }
        );
      }
      const cut = principalDiff.lt(0) ? principalDiff.abs() : ZERO;

      // TOPUP-mode cut on a 3X member (19 Oct 2026)
      // This used to be refused (400: capital paid out past the cap), and the
      // refusal threw away the whole save — ROI and referral edits included —
      // so admins read it as "cannot edit this member at all". The cut is now
      // saved the way that keeps the member inside 3X: with a running cycle it
      // is a RECALCULATE cut (the cycle is rebased to the new principal), with
      // every cycle finished a CORRECTION (nothing is paid out). Either way it
      // is booked as a principal withdrawal like any other cut. Paying it out
      // past the cap still needs 'Override the 3X payout cap' and a reason.
      if (mode === 'TOPUP' && cut.gt(0) && !overrideCap
        && (await capService.getHeadroom(userId, tx)) !== null) {
        const threeXRows = await tx.deposit.findMany({
          where: { user_id: userId, max_eligible: { not: null } },
          select: {
            id: true, amount: true, cycle_amount: true, policy_version: true,
            max_eligible: true, total_received: true, is_capped: true,
          },
        });
        const hasOpenCycle = threeXBreakdown(threeXRows || [], current.principal).open.length > 0;
        mode = hasOpenCycle ? 'RECALCULATE' : 'CORRECTION';
        isRecalc = hasOpenCycle;
        isCorrection = !hasOpenCycle;
        rerouted = mode;
      }

      // RECALCULATE: rebase the running 3X cycles to the new principal
      // Done before the ROI-wallet headroom guard below so that guard reads
      // the recalculated ceilings. Every refusal here throws before any write.
      // Writes only cycle_amount / max_eligible / cycle_rebased_at (and, for a
      // quietly closed cycle, the capped + self-renewed stamps). Never amount,
      // total_received, created_at, last_roi_at or CapCredit rows.
      //
      // RE-SYNC: the admin saves the principal UNCHANGED (it equals the live
      // wallet, so it passed the stale check above) while the wallet sits
      // below its 3X cycles — an earlier Correction or cap-override cut
      // lowered the wallet but left the cycle paying on the old figure. The
      // running cycle is then rebased to the current wallet. With no
      // shortfall an unchanged principal stays a no-op, as before. Only when
      // the save edits nothing else: an ROI or referral edit must never rebase
      // (or quietly close) the running cycle as a side effect.
      let recalc = null;
      const recalcAt = new Date();
      const unchangedPrincipal = nextPrincipal !== null && newPrincipal === null
        && nextPrincipal.eq(current.principal) && newRoi === null && newReferral === null;
      if (isRecalc && (newPrincipal !== null || unchangedPrincipal)) {
        const rows = await tx.deposit.findMany({
          where: { user_id: userId, max_eligible: { not: null } },
          select: {
            id: true, amount: true, cycle_amount: true, policy_version: true,
            max_eligible: true, total_received: true, is_capped: true, created_at: true,
          },
          orderBy: { created_at: 'asc' },
        });
        const resync = newPrincipal === null;
        if (!resync || threeXBreakdown(rows, current.principal).shortfall.gt(0)) {
          recalc = { target: resync ? current.principal : newPrincipal, resync, rows };
        }
      }
      if (recalc) {
        const { rows, target } = recalc;
        const plan = planCycleRecalc(rows, current.principal, target);

        for (const c of plan.cycles) {
          if (!c.changed) continue; // the cut never reached this cycle
          await tx.deposit.update({
            where: { id: c.row.id },
            data: c.closed
              ? {
                cycle_amount: c.newCyc,
                max_eligible: c.received,
                is_capped: true,
                capped_at: recalcAt,
                renewed_by_deposit_id: c.row.id,
                renewed_at: recalcAt,
                cycle_rebased_at: recalcAt,
              }
              : {
                cycle_amount: c.newCyc,
                max_eligible: c.newMax,
                cycle_rebased_at: recalcAt,
              },
          });
        }

        // Keep the untracked-principal sweep (processRetroactiveAdjustments)
        // exactly where it was. That sweep reads
        //   wallet + principal withdrawals - Σ deposit base - adjustment,
        // and this edit moves the wallet and Σ cycle principal together, so in
        // the normal case the two cancel and the adjustment is left alone.
        // They differ only when the wallet was ALREADY below the 3X principal
        // (an earlier correction or cap-override cut): the legacy part is then
        // 0 and the recalculation re-absorbs that shortfall. The difference
        // goes into the adjustment, or the sweep would later mint it back as
        // a bonus-paying LEGACY deposit.
        const newSum = plan.cycles.reduce((acc, c) => acc.add(c.newCyc), plan.breakdown.finishedBase);
        const sweepShift = principalDiff.sub(newSum.sub(plan.breakdown.sumAll));
        recalc = { ...recalc, plan, sweepShift };
      }

      // 3X cap bypass guard
      // This method SETS wallet balances to ABSOLUTE values, so it is a door
      // that can push a capped member past their 3X ceiling without any engine
      // noticing: no Deposit is charged, no CapCredit row is written, and the
      // daily ROI job keeps paying afterwards because headroom is derived from
      // the deposits, not from the wallet. Refuse a raise that would exceed the
      // headroom unless an admin overrides it on the record.
      //
      // getHeadroom returns null for LEGACY members, so their update proceeds
      // exactly as before. referral_balance is deliberately NOT guarded:
      // commission income sits outside the cap by product decision, and only
      // daily ROI consumes headroom.
      //
      // Since the 3X became the TOTAL payout (capital included), LOWERING the
      // principal wallet as a TOP-UP-mode edit is a second door: it reads as
      // capital paid to the member outside the daily stream, which takes them
      // past 3X. A CORRECTION says the opposite — the money was never real and
      // nobody is paid — so it is not a payout and is not guarded; the ROI
      // engine already scales a 3X member's yield down to the principal
      // actually in the wallet.
      const capHeadroom = (roiDiff.gt(0) || (principalDiff.lt(0) && !isCorrection && !isRecalc))
        ? await capService.getHeadroom(userId, tx)
        : null;

      let capOverride = null;
      let principalCapOverride = null;

      if (principalDiff.lt(0) && !isCorrection && !isRecalc && capHeadroom !== null) {
        const drop = principalDiff.abs();
        if (!overrideCap) {
          // Point at Recalculate only when it can work: a member whose cycles
          // are all finished would just get "no running 3X cycle" from it.
          const threeXRows = await tx.deposit.findMany({
            where: { user_id: userId, max_eligible: { not: null } },
            select: {
              id: true, amount: true, cycle_amount: true, policy_version: true,
              max_eligible: true, total_received: true, is_capped: true,
            },
          });
          const hasOpenCycle = threeXBreakdown(threeXRows || [], current.principal).open.length > 0;
          throw Object.assign(
            new Error(
              `This member is under the 3X payout cap, where invested capital is returned ` +
              `inside the daily payout stream rather than held as a withdrawable balance. ` +
              `Lowering the principal wallet by ${rupees(drop)} releases money the 3X ` +
              `stream is already scheduled to pay, taking the member past their cap. ` +
              `If this fixes a mistake rather than paying the member, save it as a Correction` +
              (hasOpenCycle ? ', or use Recalculate 3X cycle to rebase the running cycle to the new principal. ' : '. ') +
              `To pay it out anyway, tick 'Override the 3X payout cap' and enter a reason.`
            ),
            { status: 400 }
          );
        }
        principalCapOverride = { drop };
      }

      if (roiDiff.gt(0)) {
        const headroom = capHeadroom;
        const raise = roiDiff;
        if (headroom !== null && raise.gt(headroom)) {
          if (!overrideCap) {
            throw Object.assign(
              new Error(
                `This member is under the 3X payout cap with ${headroom.toFixed(2)} of headroom remaining; ` +
                `raising the ROI wallet by ${raise.toFixed(2)} would exceed it. ` +
                `Resend with override_cap=true and a reason to proceed anyway.`
              ),
              { status: 400 }
            );
          }
          capOverride = { headroom, raise, excess: raise.sub(headroom) };
        }
      }

      // Where a principal change lands in the books
      // `adjustment` is Wallet.admin_principal_adjustment: principal an admin
      // removed (or, before 15 Oct 2026, added) with no Deposit change behind
      // it. processRetroactiveAdjustments relies on
      //   principal = Σ deposit base − Σ WITHDRAWAL_PRINCIPAL + adjustment,
      // so every cut must land in exactly one of: the adjustment (TOPUP and
      // CORRECTION cuts, the cap-override cut included) or the cycles
      // (RECALCULATE). The ADMIN_PRINCIPAL_WITHDRAWAL row a cut also gets is a
      // DIFFERENT type from WITHDRAWAL_PRINCIPAL precisely so the sweep does
      // not count the same cut a second time.
      //
      // A raise never touches the adjustment: the whole raise is a Deposit.
      // (Until 15 Oct 2026 a raise first "put back" earlier admin cuts with no
      // deposit and no bonus. The owner retired that: a cut is a withdrawal,
      // and money coming back after a withdrawal is a new investment.)
      let adjustment = current.adjustment;
      const invest = principalDiff.gt(0) ? principalDiff : ZERO;

      if (isRecalc) {
        // A recalculation is not new money: the cycles moved with the wallet
        // (see above).
        if (recalc && !recalc.sweepShift.isZero()) adjustment = adjustment.add(recalc.sweepShift);
      } else if (cut.gt(0)) {
        adjustment = adjustment.sub(cut);
      }

      // ₹10,000 minimum top-up
      // The admin door is a principal-creation path like any other: a
      // post-cutoff tranche below the minimum may not exist no matter who types
      // it. Applied to the whole raise, before any write.
      const adminFundedAt = new Date();
      if (invest.gt(0)) {
        assertMinTopup(invest, adminFundedAt, 'admin principal addition');
      }

      const updatedWallet = await tx.wallet.update({
        where: { user_id: userId },
        data: {
          ...(newPrincipal !== null && { principal_balance: newPrincipal }),
          ...(newRoi !== null && { roi_balance: newRoi }),
          ...(newReferral !== null && { referral_balance: newReferral }),
          ...(!adjustment.eq(current.adjustment) && { admin_principal_adjustment: adjustment }),
        },
      });

      const warnings = [];
      if (rerouted) {
        warnings.push(
          rerouted === 'RECALCULATE'
            ? 'This member is under the 3X payout cap, so the cut was saved as Recalculate 3X cycle: the running cycle now pays on the new principal.'
            : 'This member is under the 3X payout cap with every cycle finished, so the cut was saved as a Correction (nothing paid out).'
        );
      }
      if (recalc) {
        if (!isActivePrincipal(recalc.target)) {
          warnings.push(
            `The new principal ${rupees(recalc.target)} is below the ${rupees(MIN_ACTIVE_PRINCIPAL)} active ` +
            'minimum: this member earns no daily ROI and their uplines earn no level income on them until it is raised.'
          );
        }
        // (A "principal up, running cycle down" warning used to live here. It
        // needed a RECALCULATE raise on a wallet sitting below its cycles, and
        // RECALCULATE refuses raises since 15 Oct 2026; a cut can never move
        // the running cycle up.)
        for (const c of recalc.plan.cycles) {
          if (c.closed) {
            const name = cycleName(c.row);
            warnings.push(
              `${name.charAt(0).toUpperCase()}${name.slice(1)} has already received ${rupees(c.received)}, which is ` +
              `at or above 3X of its new principal ${rupees(c.newCyc)}. It was closed as completed ` +
              '(no renewal needed, withdrawals not paused).'
            );
          }
        }
      }

      const skippedUnchanged = [
        nextPrincipal !== null && newPrincipal === null && !recalc?.resync && 'principal_balance',
        nextRoi !== null && newRoi === null && 'roi_balance',
        nextReferral !== null && newReferral === null && 'referral_balance',
      ].filter(Boolean);

      // `restored` is always '0.00' since 15 Oct 2026 (a raise no longer puts
      // back earlier cuts); kept so existing clients reading it do not break.
      // `withdrawn` / `withdrawal_id`: the principal withdrawal a cut was
      // booked as (see below).
      const summary = isRecalc ? {
        mode,
        principal_diff: principalDiff.toFixed(2),
        invested: '0.00',
        restored: '0.00',
        corrected: '0.00',
        reduced: '0.00',
        withdrawn: cut.toFixed(2),
        withdrawal_id: null,
        removed_outstanding: Decimal.max(adjustment.neg(), ZERO).toFixed(2),
        deposit_id: null,
        bonus_paid: '0.00',
        bonus_deferred: false,
        skipped_unchanged: skippedUnchanged,
        rerouted_from_topup: rerouted,
        cycles: recalc
          ? recalc.plan.cycles.map((c) => ({
            deposit_id: c.row.id,
            old_cycle_amount: c.oldCyc.toFixed(2),
            new_cycle_amount: c.newCyc.toFixed(2),
            old_max_eligible: c.oldMax.toFixed(2),
            new_max_eligible: c.newMax.toFixed(2),
            total_received: c.received.toFixed(2),
            remaining: Decimal.max(c.newMax.sub(c.received), ZERO).toFixed(2),
            closed: c.closed,
          }))
          : [],
        warnings,
      } : {
        mode,
        principal_diff: principalDiff.toFixed(2),
        invested: invest.toFixed(2),
        restored: '0.00',
        corrected: isCorrection ? principalDiff.toFixed(2) : '0.00',
        reduced: !isCorrection ? cut.toFixed(2) : '0.00',
        withdrawn: cut.toFixed(2),
        withdrawal_id: null,
        removed_outstanding: Decimal.max(adjustment.neg(), ZERO).toFixed(2),
        deposit_id: null,
        bonus_paid: '0.00',
        bonus_deferred: false,
        skipped_unchanged: skippedUnchanged,
        rerouted_from_topup: rerouted,
        warnings,
      };

      const txOps = [];
      const why = reason || 'Manual wallet update';

      if (invest.gt(0)) {
        // Admin is ADDING new money — create a Deposit so the user earns daily ROI
        const deposit = await tx.deposit.create({
          data: {
            user_id: userId,
            amount: invest,
            source: 'ADMIN',
            funds_received_at: adminFundedAt,
            // Admin-minted principal is an investment like any other: it opens
            // its own independent 3X window against its own amount, inheriting
            // nothing from earlier deposits — and nothing from the member, whose
            // registration date decides nothing. Funded now, so it is a 3X
            // tranche exactly like a member's own top-up.
            ...(await capService.depositCapFields(tx, userId, invest, adminFundedAt)),
          },
        });
        summary.deposit_id = deposit.id;

        // Admin-added principal counts as a renewal too: it is real money in,
        // so it clears an exhausted slot exactly like a member's own top-up.
        // Without this an admin crediting a frozen member would leave them
        // frozen with no way for support to explain why.
        //
        // One case where it deliberately does NOT clear a slot: a member
        // holding legacy_roi_override, whose credit is stamped uncapped and so
        // replaces no budget. Support should expect that member to stay frozen
        // after an admin credit, and to need a genuine 3X top-up to clear it —
        // revoking the override first is what makes their next deposit one.
        await capService.linkRenewal(tx, userId, deposit.id, invest);

        // Log the addition
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            type: 'ADMIN_PRINCIPAL_ADD',
            amount: invest,
            wallet_type: 'PRINCIPAL',
            reference_id: deposit.id,
            description: `Admin added principal: ${why}`,
          },
        }));

        // Direct referral bonus, same as a regular deposit: 3%/2%/1% up three
        // uplines (5% to the sponsor only for money funded before 2 Oct 2026,
        // i.e. never on a new top-up) — and only if this member's own ID is
        // active (owner rule, 2026-09-02: nobody earns from a member whose
        // shopping bill is not yet approved; ActivationService pays the
        // deferred bonus on this deposit when the ID activates, owner rule
        // 2026-09-03).
        const bonus = await directBonusService.payForNewDeposit(tx, {
          memberId: userId,
          depositId: deposit.id,
          amount: invest,
          // No note: the bonus row is the UPLINE's statement line and must
          // read like any other deposit's bonus (owner rule, 8 Oct 2026: no
          // admin wording reaches members).
          fundedAt: adminFundedAt,
        });
        summary.bonus_deferred = Boolean(bonus?.deferred);
        summary.bonus_paid = (bonus?.paid || [])
          .reduce((acc, p) => acc.add(new Decimal(p.amount)), ZERO)
          .toFixed(2);
      }

      if (cut.gt(0)) {
        // Every cut is ALSO a principal withdrawal (owner, 15 Oct 2026)
        // An already-APPROVED Withdrawal row, so the cut counts wherever
        // withdrawals are reported (dashboard and per-member totals, graphs,
        // exports, the member's withdrawal history). It never reaches the
        // approval path — approve/reject refuse anything not PENDING — so the
        // wallet is debited once, by the update above. No UPI (nothing was
        // sent anywhere) and no charge. `source` is admin-only.
        // WITHDRAWAL_APPROVAL_FREEZE does not apply: the freeze holds MEMBER
        // requests at the approval step; this row records a deduction the
        // admin is making deliberately, with the member in front of them.
        const withdrawal = await tx.withdrawal.create({
          data: {
            user_id: userId,
            wallet_type: 'PRINCIPAL',
            requested_amount: cut,
            admin_charge: ZERO,
            net_amount: cut,
            upi_id: null,
            status: 'APPROVED',
            processed_at: adminFundedAt,
            source: 'ADMIN',
          },
        });
        summary.withdrawal_id = withdrawal.id;

        // Its ledger row. The member sees it as a plain principal withdrawal
        // (WalletService maps the type, never sends the description). NOT
        // WITHDRAWAL_PRINCIPAL: the untracked-principal sweep subtracts those,
        // and this cut is already in the adjustment or the cycles.
        const how = isRecalc
          ? '3X cycle recalculated'
          : isCorrection ? 'correction' : principalCapOverride ? '3X cap override' : 'top-up mode';
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            type: 'ADMIN_PRINCIPAL_WITHDRAWAL',
            amount: cut,
            wallet_type: 'PRINCIPAL',
            reference_id: withdrawal.id,
            description: `Admin deducted principal (${how}), recorded as a principal withdrawal: ${trimmedReason || why}`,
          },
        }));
      }

      if (recalc) {
        // One audit row for the whole recalculation. Admin-only: the member
        // history hides ADMIN_CYCLE_RECALC (WalletService), and nothing else
        // tells the member (owner rule, 8 Oct 2026).
        const perCycle = recalc.plan.cycles.map((c) =>
          `cycle ${c.row.id}: principal ${c.oldCyc.toFixed(2)} -> ${c.newCyc.toFixed(2)}, ` +
          `3X ${c.oldMax.toFixed(2)} -> ${c.newMax.toFixed(2)}, received ${c.received.toFixed(2)}` +
          (c.closed ? ' (closed: already at or past its new 3X)' : '')
        ).join('; ');
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            type: 'ADMIN_CYCLE_RECALC',
            amount: principalDiff.abs(),
            wallet_type: 'PRINCIPAL',
            description:
              `Admin recalculated 3X cycle: principal ${current.principal.toFixed(2)} -> ${recalc.target.toFixed(2)}` +
              (recalc.resync ? ' (unchanged; running cycle re-synced to the wallet)' : '') + '; ' +
              perCycle +
              (recalc.sweepShift.isZero() ? '' : `; untracked-principal adjustment ${recalc.sweepShift.toFixed(2)}`) +
              (trimmedReason ? `. Reason: ${trimmedReason}` : ''),
          },
        }));
      } else if (principalCapOverride) {
        // A capped member's TOPUP-mode cut is a cap bypass and keeps its own
        // audit row, next to the ADMIN_PRINCIPAL_WITHDRAWAL above: this is
        // the row a later "how did this member get paid past 3X?" audit goes
        // looking for. (Plain TOPUP and CORRECTION cuts, which used to write
        // ADMIN_ADJUSTMENT / ADMIN_PRINCIPAL_CORRECTION_SUB here, are fully
        // described by the withdrawal row since 15 Oct 2026.)
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            type: 'ADMIN_CAP_OVERRIDE',
            amount: principalCapOverride.drop,
            wallet_type: 'PRINCIPAL',
            description:
              `3X cap override: principal wallet lowered by ${principalCapOverride.drop.toFixed(2)}, `
              + `releasing capital the 3X stream is already scheduled to pay. `
              + `Reason: ${trimmedReason}`,
          },
        }));
      }

      if (!roiDiff.isZero()) {
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            // A cap bypass gets its OWN type. ADMIN_ADJUSTMENT stores the
            // absolute diff, so a +50,000 and a -50,000 are indistinguishable
            // once written — which is exactly the property you cannot afford on
            // the one row a later audit of "how did this member get paid past
            // 3X?" will go looking for. ADMIN_CAP_OVERRIDE keeps the signed
            // (always positive here — only a raise can breach the cap) amount
            // and records the headroom it blew through.
            type: capOverride ? 'ADMIN_CAP_OVERRIDE' : 'ADMIN_ADJUSTMENT',
            amount: capOverride ? capOverride.raise : roiDiff.abs(),
            wallet_type: 'ROI',
            description: capOverride
              ? `3X cap override: ROI wallet raised by ${capOverride.raise.toFixed(2)} against `
                + `${capOverride.headroom.toFixed(2)} remaining headroom `
                + `(${capOverride.excess.toFixed(2)} beyond the cap). Reason: ${trimmedReason}`
              : `Admin adjustment: ${why}`,
          },
        }));
      }
      if (!referralDiff.isZero()) {
        txOps.push(tx.transaction.create({
          data: {
            user_id: userId,
            type: 'ADMIN_ADJUSTMENT',
            amount: referralDiff.abs(),
            wallet_type: 'REFERRAL',
            description: `Admin adjustment: ${why}`,
          },
        }));
      }

      await Promise.all(txOps);
      return { wallet: updatedWallet, summary };
    });

    // Admin changed this user's balances — refresh their upline caches.
    cacheInvalidationService.invalidateUplineChain(userId).catch(() => {});

    return { ...result.wallet, principal_change: result.summary };
  }

  /**
   * Undo an admin top-up that was entered in error ("₹1,00,000 instead of
   * ₹10,000"), as if it had never been made:
   *
   *   - the principal comes back out of the wallet;
   *   - the Deposit row is removed, so it stops earning ROI, stops counting as
   *     an active investment, as the Future Nova ₹10,000 reactivation top-up,
   *     as invested business, and as an unpaid deferred bonus at activation;
   *   - any exhausted 3X slot it renewed is reopened.
   *
   * NOT undone: the referral bonus uplines were paid on it (owner, 15 Oct
   * 2026: taking principal out never affects direct income — their rows and
   * referral wallets are not touched), ROI already paid on the deposit, and
   * the level income uplines earned on that ROI. The last two are reported
   * back so the admin can decide.
   *
   * Not booked as a principal withdrawal either (unlike a wallet-editor cut):
   * it undoes an entry that should never have existed, so the deposit and
   * the reversal both stay invisible to the member.
   *
   * Only `source: 'ADMIN'` deposits qualify — member payments are reversed
   * through the payment flow, and the historical ADMIN_RETROACTIVE backfill is
   * not "entered in error". Deleting the row (rather than flagging it) is
   * deliberate: nothing in the codebase has ever deactivated a deposit, and
   * many readers sum deposits without an is_active filter. The ledger keeps
   * the full story: ADMIN_PRINCIPAL_ADD and ADMIN_PRINCIPAL_REVERSAL both
   * carry the deposit id as reference_id.
   */
  async reverseAdminTopup(depositId, { reason, actorId } = {}) {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      throw Object.assign(new Error('A reason is required to reverse a top-up'), { status: 400 });
    }

    const notFound = () =>
      Object.assign(new Error('Deposit not found — it may already have been reversed'), { status: 404 });
    const notAdmin = () =>
      Object.assign(new Error('Only a top-up an admin added from the wallet editor can be reversed here'), { status: 400 });

    const outcome = await prisma.$transaction(async (tx) => {
      // Only the owner is read before the lock: everything the reversal
      // computes from (cycle_amount above all, which a concurrent
      // "Recalculate 3X cycle" rewrites) is re-read once the lock is held.
      const owner = await tx.deposit.findUnique({ where: { id: depositId }, select: { user_id: true } });
      if (!owner) throw notFound();
      const userId = owner.user_id;

      // Same per-member lock the ROI engine and the wallet editor take before
      // touching 3X budgets, so a reversal can never interleave with tonight's
      // credit for this member (whose CapCredit insert would otherwise
      // reference a deleted deposit) or with a recalculation of this cycle.
      await capService._acquireUserLock(tx, userId);

      const deposit = await tx.deposit.findUnique({
        where: { id: depositId },
        select: {
          id: true, user_id: true, amount: true, source: true,
          max_eligible: true, total_received: true, last_roi_at: true,
          cycle_amount: true, policy_version: true, renewed_by_deposit_id: true,
        },
      });
      // Gone now: a reversal that was in flight on the same deposit won.
      if (!deposit) throw notFound();
      if (deposit.source !== 'ADMIN') throw notAdmin();
      // What came in (and what the referral bonus was paid on) ...
      const deposited = new Decimal(deposit.amount);
      // ... versus what this deposit holds in the wallet now. They differ only
      // when an admin recalculated this 3X cycle: the wallet moved with
      // cycle_amount, so taking `amount` back out would remove principal
      // that belongs to other money. Undo exactly what the wallet holds.
      const amount = cycleBaseOf(deposit);
      // A cycle a recalculation closed is stamped renewed by itself; that is
      // not a renewal this deposit performed, so it is not counted as reopened.
      const selfRenewed = deposit.renewed_by_deposit_id === depositId;

      // Then the wallet row lock the wallet editor takes.
      const lockedRows = await tx.$queryRaw`
        SELECT principal_balance FROM "Wallet" WHERE user_id = ${userId} FOR UPDATE
      `;
      if (!lockedRows || !lockedRows[0]) {
        throw Object.assign(new Error('Wallet not found'), { status: 404 });
      }
      const principal = new Decimal(String(lockedRows[0].principal_balance ?? 0));
      if (principal.lt(amount)) {
        throw Object.assign(
          new Error(
            `The member's principal is ${principal.toFixed(2)}, less than this ${amount.toFixed(2)} top-up, ` +
            'so it cannot be taken back out in full. Adjust the principal with a Correction instead.'
          ),
          { status: 400 }
        );
      }

      // The referral bonus paid on this deposit stays with the uplines (owner,
      // 15 Oct 2026): no DIRECT_BONUS* row and no referral wallet is written
      // here. The rows are only read, so the audit row below states what was
      // actually kept — nothing at all when the bonus was still deferred (ID
      // not active yet; deleting the deposit means it is never paid) or the
      // member has no sponsor.
      const bonusRows = await tx.transaction.findMany({
        where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: depositId },
        select: { amount: true, corrected_amount: true },
      });
      const bonusKept = bonusRows.reduce(
        (sum, r) => sum.add(new Decimal(String(r.corrected_amount ?? r.amount))),
        new Decimal(0)
      );

      // Reopen any exhausted 3X slot this deposit renewed.
      const reopened = await tx.deposit.updateMany({
        where: { renewed_by_deposit_id: depositId },
        data: { renewed_by_deposit_id: null, renewed_at: null },
      });

      await tx.wallet.update({
        where: { user_id: userId },
        data: { principal_balance: { decrement: amount } },
      });

      await tx.transaction.create({
        data: {
          user_id: userId,
          type: 'ADMIN_PRINCIPAL_REVERSAL',
          amount,
          wallet_type: 'PRINCIPAL',
          reference_id: depositId,
          description:
            `Admin top-up of ₹${deposited.toFixed(2)} reversed (entered in error): ${trimmedReason}` +
            (amount.eq(deposited) ? '' : ` — ₹${amount.toFixed(2)} taken out of principal (its recalculated 3X cycle principal)`) +
            (bonusRows.length
              ? ` — referral bonus of ₹${bonusKept.toFixed(2)} kept by the uplines`
              : ' — no referral bonus had been paid on it (deferred or no sponsor)'),
        },
      });

      // CapCredit rows cascade with the deposit.
      await tx.deposit.delete({ where: { id: depositId } });

      return {
        deposit_id: depositId,
        user_id: userId,
        // Principal taken out of the wallet (the cycle principal it held).
        amount: amount.toFixed(2),
        // The top-up as originally entered; differs from `amount` only after
        // an admin cycle recalculation.
        deposit_amount: deposited.toFixed(2),
        // Always empty / '0.00' since 15 Oct 2026 (the uplines keep the
        // bonus); kept so existing clients reading them do not break.
        bonus_reversed: [],
        bonus_reversed_total: '0.00',
        // Referral bonus already paid on this deposit, which the uplines keep.
        bonus_kept_total: bonusKept.toFixed(2),
        renewals_reopened: Math.max(0, reopened.count - (selfRenewed ? 1 : 0)),
        roi_already_paid: Boolean(deposit.last_roi_at),
        roi_paid_on_deposit: deposit.max_eligible !== null
          ? new Decimal(String(deposit.total_received ?? 0)).toFixed(2)
          : null,
      };
    });

    console.warn(
      `[ADMIN] Top-up reversed deposit=${depositId} user=${outcome.user_id} amount=${outcome.amount} ` +
      `actor=${actorId || 'unknown'}`
    );

    // Principal and business volume moved up the chain.
    cacheInvalidationService.invalidateUplineChain(outcome.user_id).catch(() => {});

    return outcome;
  }

  /**
   * Retroactively process any past admin principal additions that never got a
   * Deposit record (so those users start earning ROI and their sponsors receive
   * the direct bonus they missed — 5%, or the 3/2/1 split for deposits
   * funded from 2 Oct 2026).
   *
   * Safe to run multiple times — idempotent by design:
   *   untracked = principal_balance - sum(deposit base) + sum(approved principal withdrawals)
   *               - admin_principal_adjustment
   * where a deposit's base is what it holds in the wallet: its 3X CYCLE
   * principal (cycle_amount ?? amount) for a 3X row, `amount` otherwise. An
   * admin "Recalculate 3X cycle" moves the wallet and cycle_amount together,
   * so it never shows up here as untracked principal (raise or cut).
   * After creating the deposit, sum(deposits) increases so untracked → 0.
   *
   * admin_principal_adjustment is principal an admin deliberately changed
   * WITHOUT a deposit (a wallet-editor cut; before 15 Oct 2026 also a
   * Correction raise). It is not "missed" principal, and sweeping it here
   * would turn a correction back into a bonus-paying deposit.
   *
   * Only WITHDRAWAL_PRINCIPAL is summed, never ADMIN_PRINCIPAL_WITHDRAWAL: a
   * wallet-editor cut is booked as that row AND counted in the adjustment (or
   * in the recalculated cycles), so adding it back here as well would count
   * the same cut twice and mint it as a deposit.
   */
  async processRetroactiveAdjustments() {
    const users = await prisma.user.findMany({
      where: { role: 'user' },
      select: {
        id: true,
        sponsor_id: true,
        wallet: { select: { principal_balance: true, admin_principal_adjustment: true } },
        deposits: { select: { amount: true, cycle_amount: true, policy_version: true, max_eligible: true } },
      },
    });

    let processedCount = 0;
    let totalAmount = new Decimal(0);
    const errors = [];

    for (const user of users) {
      if (!user.wallet) continue;

      // Sum what every existing deposit holds in the wallet (cycle principal
      // for a 3X row — see the doc comment above)
      const sumDeposits = user.deposits.reduce(
        (acc, d) => acc.add(cycleBaseOf(d)),
        new Decimal(0)
      );

      // Sum approved principal withdrawals (these reduced principal_balance).
      // Member withdrawals only — see the doc comment above.
      const withdrawalAgg = await prisma.transaction.aggregate({
        where: { user_id: user.id, type: 'WITHDRAWAL_PRINCIPAL' },
        _sum: { amount: true },
      });
      const sumWithdrawals = new Decimal(withdrawalAgg._sum.amount || 0);

      // untracked = current_principal + withdrawals_taken_out - deposits_tracked
      //             - principal an admin changed on purpose with no deposit
      const principalBalance = new Decimal(user.wallet.principal_balance);
      const adminAdjustment = new Decimal(user.wallet.admin_principal_adjustment || 0);
      const untracked = principalBalance.add(sumWithdrawals).sub(sumDeposits).sub(adminAdjustment);

      if (untracked.lte(0)) continue;

      try {
        const minted = await prisma.$transaction(async (tx) => {
          // Recompute under the member's locks before minting anything
          // The figure above came from unlocked reads (the wallet and the
          // deposits even arrive as separate SELECTs), so a wallet edit, a
          // "Recalculate 3X cycle", a top-up reversal or a payment approval
          // committing in between could make principal look untracked that
          // is not — and this pass would mint a bonus-paying deposit for it.
          // Same lock order as the wallet editor: advisory lock, then wallet.
          await capService._acquireUserLock(tx, user.id);
          const lockedRows = await tx.$queryRaw`
            SELECT principal_balance, admin_principal_adjustment
              FROM "Wallet"
             WHERE user_id = ${user.id}
               FOR UPDATE
          `;
          const locked = lockedRows && lockedRows[0];
          if (!locked) return null;
          const lockedDeposits = await tx.deposit.findMany({
            where: { user_id: user.id },
            select: { amount: true, cycle_amount: true, policy_version: true, max_eligible: true },
          });
          const lockedWithdrawals = await tx.transaction.aggregate({
            where: { user_id: user.id, type: 'WITHDRAWAL_PRINCIPAL' },
            _sum: { amount: true },
          });
          const untracked = new Decimal(String(locked.principal_balance ?? 0))
            .add(new Decimal(String(lockedWithdrawals._sum.amount ?? 0)))
            .sub(lockedDeposits.reduce((acc, d) => acc.add(cycleBaseOf(d)), new Decimal(0)))
            .sub(new Decimal(String(locked.admin_principal_adjustment ?? 0)));
          if (untracked.lte(0)) return null; // settled by whatever committed in between

          // Create deposit so user earns future ROI
          const deposit = await tx.deposit.create({
            data: {
              user_id: user.id,
              amount: untracked,
              source: 'ADMIN_RETROACTIVE',
              // Deliberately stamped LEGACY
              // This pass reconciles principal the member ALREADY held: money
              // that was credited to their wallet in the past without a matching
              // Deposit row. It is not new money arriving now, so classifying it
              // by "now" would sweep historical pre-cutoff principal into the 3X
              // engine and cap a legacy member retroactively — exactly what must
              // never happen. The deposit still exists to make that principal
              // ROI-eligible; it simply carries the engine the money was always
              // under. For the same reason the ₹10,000 minimum does NOT apply:
              // assertMinTopup exempts money whose FUNDING INSTANT is before
              // the cutoff, and LEGACY_BACKFILL_AT is the year 2000.
              //
              // Note the exemption turns on that instant, NOT on the LEGACY
              // stamp this row ends up with. Those are no longer the same
              // thing — an override member's post-cutoff top-up is stamped
              // LEGACY and is still held to the ₹10,000 floor. If this
              // backfill ever stopped using a historical funds_received_at,
              // the minimum would start applying here. See assertMinTopup.
              funds_received_at: LEGACY_BACKFILL_AT,
              ...(await capService.depositCapFields(tx, user.id, untracked, LEGACY_BACKFILL_AT)),
            },
          });

          // Renewal matching, same as every other creation site — though this
          // one can never match: the row is stamped pre-cutoff LEGACY, and
          // reconstructing historical principal does not discharge a renewal
          // obligation that a post-cutoff tranche created. Kept so every
          // creation path reads identically, and so it starts working if this
          // backfill ever stops stamping LEGACY_BACKFILL_AT.
          await capService.linkRenewal(tx, user.id, deposit.id, untracked);

          // Audit transaction
          await tx.transaction.create({
            data: {
              user_id: user.id,
              wallet_type: 'PRINCIPAL',
              type: 'ADMIN_PRINCIPAL_RETROACTIVE',
              reference_id: deposit.id,
              amount: untracked,
              description: 'Retroactive: admin-added principal converted to deposit for ROI eligibility',
            },
          });

          // Direct referral bonus (5% legacy, or the 3/2/1 split for deposits
          // funded from 2 Oct 2026) — each recipient only while ACTIVE, and
          // only if this member's own ID is active (owner rule, 2026-09-02).
          //
          // sponsor_id is tested FIRST: this runs inside a per-user transaction
          // over the whole book, and a sponsorless member (the top of every
          // tree) should not pay for an activation round-trip whose answer is
          // thrown away. payForNewDeposit re-reads the member (it needs
          // created_at for the split), so this pre-test is purely a shortcut.
          if (user.sponsor_id) {
            await directBonusService.payForNewDeposit(tx, {
              memberId: user.id,
              depositId: deposit.id,
              amount: untracked,
              // No note: no admin wording on an upline's statement line (see
              // updateUserWallet).
              fundedAt: LEGACY_BACKFILL_AT,
            });
          }
          return untracked;
        });
        if (!minted) continue;

        processedCount++;
        totalAmount = totalAmount.add(minted);
      } catch (err) {
        errors.push({ userId: user.id, error: err.message });
      }
    }

    // Bulk principal/bonus changes across many uplines — clear both caches once.
    if (processedCount > 0) cacheInvalidationService.invalidateAll();

    return {
      processed: processedCount,
      total_amount: totalAmount.toFixed(2),
      errors,
      message: `Created deposits for ${processedCount} user(s) covering ₹${totalAmount.toFixed(2)} in previously untracked admin-added principal.`,
    };
  }

  async deleteUser(userId) {
    // Check if user exists and is not admin
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }
    if (user.role === 'admin') {
      throw Object.assign(new Error('Cannot delete admin user'), { status: 400 });
    }

    // A deleted user's referrals must NEVER be orphaned: sponsor_id = null
    // drops the whole branch out of the commission walk, silently cutting
    // upline income from every descendant (this is how the 2026-06-08
    // deletion orphaned TFG62117). Splice referrals to the deleted user's
    // own sponsor instead; if the deleted user had none, fall back to the
    // platform root (admin), mirroring the registration default.
    let newSponsorId = user.sponsor_id;
    if (!newSponsorId) {
      const root = await prisma.user.findFirst({
        where: { role: 'admin' },
        orderBy: { created_at: 'asc' },
        select: { id: true },
      });
      newSponsorId = root?.id ?? null;
    }

    // Delete user and all related data
    const reattached = await prisma.$transaction(async (tx) => {
      await tx.transaction.deleteMany({ where: { user_id: userId } });
      await tx.withdrawal.deleteMany({ where: { user_id: userId } });
      await tx.deposit.deleteMany({ where: { user_id: userId } });
      await tx.investmentPayment.deleteMany({ where: { user_id: userId } });
      // No futureStake.deleteMany: the retired programme's tables are no longer
      // in the Prisma schema. Its foreign key was switched to ON DELETE CASCADE
      // in migration 20260902120000 so the database cleans up those rows itself.
      await tx.specialRoiCycle.deleteMany({ where: { user_id: userId } });
      await tx.principalBalanceSnapshot.deleteMany({ where: { user_id: userId } });
      await tx.wallet.delete({ where: { user_id: userId } });
      // Splice referrals up to the deleted user's sponsor (never null)
      const moved = await tx.user.updateMany({
        where: { sponsor_id: userId },
        data: { sponsor_id: newSponsorId },
      });
      await tx.user.delete({ where: { id: userId } });
      return moved.count;
    });

    // Removed node + respliced referrals ripple up the tree — clear both caches.
    cacheInvalidationService.invalidateAll();

    return {
      success: true,
      reattached_referrals: reattached,
      new_sponsor_id: reattached > 0 ? newSponsorId : null,
    };
  }

  /**
   * Get comprehensive financial details for a user (admin view).
   * Includes investments, withdrawals, ROI history and referral income.
   */
  async getUserFinancialDetails(userId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      // cap_multiplier + created_at come along so the cohort is visible on the
      // payload itself: created_at is what actually decides it (the column is
      // only a denormalized stamp), and support needs to see both to explain a
      // capped member's numbers.
      select: { id: true, full_name: true, cap_multiplier: true, created_at: true },
    });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    // Run all queries in parallel for performance
    const [
      wallet,
      deposits,
      withdrawals,
      roiTransactions,
      referralTransactions,
      totalInvested,
      totalWithdrawn,
      capStatus,
    ] = await Promise.all([
      // Wallet balances
      prisma.wallet.findUnique({ where: { user_id: userId } }),

      // All deposits with lock info
      prisma.deposit.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          amount: true,
          source: true,
          is_active: true,
          lock_start: true,
          lock_end: true,
          created_at: true,
          // Admin-only: the 3X cycle principal and when an admin last
          // recalculated it (null for legacy rows / never recalculated).
          cycle_amount: true,
          cycle_rebased_at: true,
        },
      }),

      // All withdrawals
      prisma.withdrawal.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          wallet_type: true,
          requested_amount: true,
          admin_charge: true,
          net_amount: true,
          status: true,
          // 'ADMIN' = a wallet-editor principal cut (counted in the total below).
          source: true,
          created_at: true,
          processed_at: true,
        },
      }),

      // ROI earning history
      prisma.transaction.findMany({
        where: { user_id: userId, type: 'ROI' },
        orderBy: { created_at: 'desc' },
        take: 100,
        select: { id: true, amount: true, description: true, created_at: true },
      }),


      // Referral income history (all commission types)
      prisma.transaction.findMany({
        where: {
          user_id: userId,
          type: { in: commissionService.getSponsorIncomeTypes() },
        },
        orderBy: { created_at: 'desc' },
        take: 100,
        select: { id: true, type: true, amount: true, corrected_amount: true, description: true, created_at: true },
      }),

      // Total invested
      prisma.deposit.aggregate({
        where: { user_id: userId, is_active: true },
        _sum: { amount: true },
      }),

      // Total withdrawn (approved)
      prisma.withdrawal.aggregate({
        where: { user_id: userId, status: 'APPROVED' },
        _sum: { net_amount: true },
      }),

      // 3X status: the same payload the member sees on their own panel, so
      // support answers "why did my ROI stop?" from the identical numbers.
      // Short-circuits to `{ enabled: false }` after a single lookup for legacy
      // members, and rides along in this batch rather than adding a round-trip.
      capService.getUserCapStatus(userId, { admin: true }),
    ]);

    // Calculate lock period remaining
    const firstActiveDeposit = deposits.find(d => d.is_active && d.lock_end);
    let lockInfo = null;
    if (firstActiveDeposit?.lock_end) {
      const now = new Date();
      const lockEnd = new Date(firstActiveDeposit.lock_end);
      const daysRemaining = Math.max(0, Math.ceil((lockEnd - now) / (1000 * 60 * 60 * 24)));
      lockInfo = {
        lock_start: firstActiveDeposit.lock_start,
        lock_end: firstActiveDeposit.lock_end,
        days_remaining: daysRemaining,
        is_locked: now < lockEnd,
      };
    }

    return {
      user: {
        id: user.id,
        full_name: user.full_name,
        cap_multiplier: user.cap_multiplier,
        created_at: user.created_at,
      },
      cap: capStatus,
      wallet,
      investment: {
        total_invested: totalInvested._sum.amount || 0,
        deposits,
        lock_info: lockInfo,
      },
      withdrawals: {
        total_withdrawn: totalWithdrawn._sum.net_amount || 0,
        list: withdrawals,
      },
      activity: {
        roi_history: roiTransactions,
        referral_income: referralTransactions,
      },
    };
  }
}

module.exports = new AdminService();

// The pure Recalculate arithmetic, for tests.
module.exports.planCycleRecalc = planCycleRecalc;
