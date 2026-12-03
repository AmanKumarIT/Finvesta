const prisma = require('../config/database');
const reportingRevision = require('../utils/reportingRevision');
const demoClock = require('../utils/demoClock');
const { Prisma } = require('@prisma/client');
const commissionService = require('./CommissionService');
const { Decimal } = require('@prisma/client/runtime/library');
const { CAP_MULTIPLIER, cycleBaseOf } = require('../utils/capPolicy');

const ANALYTICS_TIMEZONE = 'Asia/Kolkata';
const ADMIN_CHART_CACHE_TTL_MS = 15_000;
const IST_OFFSET_MS = 330 * 60 * 1000;

// Hard ceiling on rows pulled into JS for chart aggregation. Every chart
// endpoint already filters by a from..to window AND aggregates by day, so
// the ceiling acts as a DoS bound for power users (e.g. someone with
// thousands of L21 commissions in a month). When the cap is hit, we
// truncate the OLDEST records first (orderBy desc) so the chart's right
// edge — the part the user actually sees — stays accurate.
const CHART_ROW_CAP = 500;

class GraphService {
  constructor() {
    this.adminCache = new Map();
  }

  clearAdminCache() {
    this.adminCache.clear();
  }

  async _cachedAdmin(key, loader) {
    const revision = await reportingRevision();
    const cached = this.adminCache.get(key);
    if (cached && cached.revision === revision && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const data = await loader();
    this.adminCache.set(key, {
      data,
      revision,
      expiresAt: Date.now() + ADMIN_CHART_CACHE_TTL_MS,
    });
    return data;
  }

  // Helper: build date range filter
  _startOfAnalyticsDay(daysAgo = 0) {
    const localDate = new Date(demoClock.now().getTime() + IST_OFFSET_MS);
    localDate.setUTCHours(0, 0, 0, 0);
    localDate.setUTCDate(localDate.getUTCDate() - daysAgo);
    return new Date(localDate.getTime() - IST_OFFSET_MS);
  }

  _getDateRange(period) {
    const now = demoClock.now();
    let from;
    switch (period) {
      case '7d':
        from = this._startOfAnalyticsDay(6);
        break;
      case '30d':
        from = this._startOfAnalyticsDay(29);
        break;
      case '90d':
        from = this._startOfAnalyticsDay(89);
        break;
      case 'all':
      default:
        from = new Date('2020-01-01');
        break;
    }
    return { from, to: now };
  }

  _toNumber(val) {
    if (val === null || val === undefined) return 0;
    return parseFloat(val.toString());
  }

  _getTransactionAmount(tx) {
    return this._toNumber(tx.corrected_amount ?? tx.amount);
  }

  _roundMoney(value) {
    return Math.round(this._toNumber(value) * 100) / 100;
  }

  _createAdminBucket(defaults) {
    return { ...defaults };
  }

  _createEarningsBucket() {
    const bucket = { roi: 0, direct: 0 };
    commissionService.getAllCommissionTypes().forEach((type) => {
      const match = type.match(/^L(\d+)_COMMISSION$/);
      if (match) {
        bucket[`l${match[1]}`] = 0;
      }
    });
    return bucket;
  }

  _addTransactionToBucket(bucket, tx) {
    const amount = this._getTransactionAmount(tx);
    if (tx.type === 'ROI') {
      bucket.roi += amount;
      return;
    }
    // DIRECT_BONUS_L2 / _L3 (the 2% and 1% hops of the split direct bonus, on
    // deposits funded from 2 Oct 2026) are direct-bonus money too, not level income.
    if (commissionService.getDirectBonusTypes().includes(tx.type) || tx.type === 'SHOPPING_ACTIVATION_BONUS') {
      bucket.direct += amount;
      return;
    }
    const match = tx.type.match(/^L(\d+)_COMMISSION$/);
    if (match) {
      const key = `l${match[1]}`;
      if (bucket[key] !== undefined) {
        bucket[key] += amount;
      }
    }
  }

  // ══════════════════════════════════════════════════════════════
  //  USER GRAPH ENDPOINTS
  // ══════════════════════════════════════════════════════════════

  /**
   * GET /api/graphs/user/earnings-growth
   * Daily total earnings over time for a single user.
   * Source: Transaction table (ROI + all commissions + direct bonus)
   */
  async getUserEarningsGrowth(userId, period = '30d') {
    const { from, to } = this._getDateRange(period);

    const transactions = await prisma.transaction.findMany({
      where: {
        user_id: userId,
        type: { in: ['ROI', ...commissionService.getSponsorIncomeTypes()] },
        created_at: { gte: from, lte: to },
      },
      select: { amount: true, corrected_amount: true, created_at: true, type: true },
      orderBy: { created_at: 'desc' },
      take: CHART_ROW_CAP,
    });

    // Group by date (YYYY-MM-DD)
    const dailyMap = {};
    for (const tx of transactions) {
      const date = tx.created_at.toISOString().split('T')[0];
      if (!dailyMap[date]) dailyMap[date] = 0;
      dailyMap[date] += this._getTransactionAmount(tx);
    }

    return Object.entries(dailyMap)
      .map(([date, earnings]) => ({ date, earnings: Math.round(earnings * 100) / 100 }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * GET /api/graphs/user/earnings-breakdown
   * Daily breakdown by type: ROI, L1, L2, L3, Direct Bonus
   * Source: Transaction table
   */
  async getUserEarningsBreakdown(userId, period = '30d') {
    const { from, to } = this._getDateRange(period);

    const transactions = await prisma.transaction.findMany({
      where: {
        user_id: userId,
        type: { in: ['ROI', ...commissionService.getSponsorIncomeTypes()] },
        created_at: { gte: from, lte: to },
      },
      select: { amount: true, corrected_amount: true, type: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: CHART_ROW_CAP,
    });

    const dailyMap = {};
    for (const tx of transactions) {
      const date = tx.created_at.toISOString().split('T')[0];
      if (!dailyMap[date]) dailyMap[date] = this._createEarningsBucket();
      this._addTransactionToBucket(dailyMap[date], tx);
    }

    return Object.entries(dailyMap)
      .map(([date, vals]) => ({
        date,
        ...vals,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * GET /api/graphs/user/wallet-distribution
   * Current wallet balance split
   * Source: Wallet
   */
  async getUserWalletDistribution(userId) {
    const wallet = await prisma.wallet.findUnique({
      where: { user_id: userId },
    });

    if (!wallet) {
      return { principal: 0, roi: 0, referral: 0 };
    }

    return {
      principal: this._toNumber(wallet.principal_balance),
      roi: this._toNumber(wallet.roi_balance),
      referral: this._toNumber(wallet.referral_balance),
    };
  }

  /**
   * GET /api/graphs/user/investment-vs-returns
   * Total invested vs total earned
   * Source: Wallet (deposits sum) and Transaction (earnings sum)
   */
  async getUserInvestmentVsReturns(userId) {
    const [deposits, earningsTransactions] = await Promise.all([
      // Per deposit, the principal the member's 3X panel shows for it
      // (CapService.getUserCapStatus): a 3X row's cycle principal
      // (cycle_amount ?? amount, which an admin recalculation may have moved),
      // a legacy row's amount. Summing Deposit.amount here would disagree
      // with that panel after a recalculation.
      prisma.deposit.findMany({
        where: { user_id: userId },
        select: {
          id: true, amount: true, cycle_amount: true, policy_version: true,
          max_eligible: true, renewed_by_deposit_id: true,
        },
      }),
      prisma.transaction.findMany({
        where: {
          user_id: userId,
          type: { in: ['ROI', ...commissionService.getSponsorIncomeTypes()] },
        },
        select: { amount: true, corrected_amount: true },
      }),
    ]);

    const totalEarned = earningsTransactions.reduce((sum, tx) => sum + this._getTransactionAmount(tx), 0);

    const totalInvested = deposits.reduce((sum, d) => {
      // A cycle a recalculation closed (stamped renewed by itself) is shown on
      // the panel as an ordinary finished 3X cycle: ceiling / 3.
      const closedByRecalc = Boolean(d.renewed_by_deposit_id) && d.renewed_by_deposit_id === d.id
        && d.max_eligible !== null && d.max_eligible !== undefined;
      const base = closedByRecalc
        ? new Decimal(d.max_eligible).div(CAP_MULTIPLIER).toDecimalPlaces(2)
        : cycleBaseOf(d);
      return sum.add(base);
    }, new Decimal(0));

    return {
      total_invested: this._toNumber(totalInvested),
      total_earned: Math.round(totalEarned * 100) / 100,
    };
  }

  /**
   * GET /api/graphs/user/referral-income
   * Commission income grouped by level over time
   * Source: Transaction
   */
  async getUserReferralIncome(userId, period = '30d') {
    const { from, to } = this._getDateRange(period);

    const transactions = await prisma.transaction.findMany({
      where: {
        user_id: userId,
        type: { in: commissionService.getSponsorIncomeTypes() },
        created_at: { gte: from, lte: to },
      },
      select: { amount: true, corrected_amount: true, type: true, created_at: true },
      orderBy: { created_at: 'desc' },
      take: CHART_ROW_CAP,
    });

    const dailyMap = {};
    for (const tx of transactions) {
      const date = tx.created_at.toISOString().split('T')[0];
      if (!dailyMap[date]) dailyMap[date] = this._createEarningsBucket();
      this._addTransactionToBucket(dailyMap[date], tx);
    }

    return Object.entries(dailyMap)
      .map(([date, vals]) => ({
        date,
        ...vals,
        total: Math.round(Object.values(vals).reduce((sum, value) => sum + value, 0) * 100) / 100,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  // ══════════════════════════════════════════════════════════════
  //  ADMIN GRAPH ENDPOINTS
  // ══════════════════════════════════════════════════════════════

  /**
   * GET /api/graphs/admin/platform-growth
   * Daily new users and deposit revenue
   * Source: User + Deposit
   */
  async getAdminPlatformGrowth(period = '30d') {
    return this._cachedAdmin(`platform-growth:${period}`, async () => {
      const { from, to } = this._getDateRange(period);

      const [userRows, depositRows] = await Promise.all([
        prisma.$queryRaw`
          SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
                 COUNT(*)::int AS users
          FROM "User"
          WHERE "role" = 'user'
            AND "created_at" >= ${from}
            AND "created_at" <= ${to}
          GROUP BY 1
          ORDER BY 1 ASC
        `,
        prisma.$queryRaw`
          SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
                 COALESCE(SUM("amount"), 0) AS revenue
          FROM "Deposit"
          WHERE "created_at" >= ${from}
            AND "user_id" IN (SELECT id FROM "User" WHERE legacy_roi_override = false)
            AND "created_at" <= ${to}
          GROUP BY 1
          ORDER BY 1 ASC
        `,
      ]);

      const dailyMap = {};
      for (const row of userRows) {
        dailyMap[row.date] = this._createAdminBucket({ users: row.users || 0, revenue: 0 });
      }
      for (const row of depositRows) {
        if (!dailyMap[row.date]) dailyMap[row.date] = this._createAdminBucket({ users: 0, revenue: 0 });
        dailyMap[row.date].revenue = this._roundMoney(row.revenue);
      }

      return Object.entries(dailyMap)
        .map(([date, vals]) => ({ date, users: vals.users, revenue: vals.revenue }))
        .sort((a, b) => a.date.localeCompare(b.date));
    });
  }

  /**
   * GET /api/graphs/admin/deposits-vs-withdrawals
   * Daily deposits vs approved withdrawals
   * Source: Deposit + Withdrawal (APPROVED)
   */
  async getAdminDepositsVsWithdrawals(period = '30d') {
    return this._cachedAdmin(`deposits-vs-withdrawals:${period}`, async () => {
      const { from, to } = this._getDateRange(period);

      const [depositRows, withdrawalRows] = await Promise.all([
        prisma.$queryRaw`
          SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
                 COALESCE(SUM("amount"), 0) AS deposits
          FROM "Deposit"
          WHERE "created_at" >= ${from}
            AND "user_id" IN (SELECT id FROM "User" WHERE legacy_roi_override = false)
            AND "created_at" <= ${to}
          GROUP BY 1
          ORDER BY 1 ASC
        `,
        prisma.$queryRaw`
          SELECT ((COALESCE("processed_at", "created_at") AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
                 COALESCE(SUM("net_amount"), 0) AS withdrawals
          FROM "Withdrawal"
          WHERE "status" = 'APPROVED'
            AND COALESCE("processed_at", "created_at") >= ${from}
            AND COALESCE("processed_at", "created_at") <= ${to}
          GROUP BY 1
          ORDER BY 1 ASC
        `,
      ]);

      const dailyMap = {};
      for (const row of depositRows) {
        dailyMap[row.date] = this._createAdminBucket({ deposits: this._roundMoney(row.deposits), withdrawals: 0 });
      }
      for (const row of withdrawalRows) {
        if (!dailyMap[row.date]) dailyMap[row.date] = this._createAdminBucket({ deposits: 0, withdrawals: 0 });
        dailyMap[row.date].withdrawals = this._roundMoney(row.withdrawals);
      }

      return Object.entries(dailyMap)
        .map(([date, vals]) => ({ date, deposits: vals.deposits, withdrawals: vals.withdrawals }))
        .sort((a, b) => a.date.localeCompare(b.date));
    });
  }

  /**
   * GET /api/graphs/admin/roi-distribution
   * Daily total ROI paid out
   * Source: Transaction (type = ROI)
   */
  async getAdminRoiDistribution(period = '30d') {
    return this._cachedAdmin(`roi-distribution:${period}`, async () => {
      const { from, to } = this._getDateRange(period);

      const rows = await prisma.$queryRaw`
        SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
               COALESCE(SUM(COALESCE("corrected_amount", "amount")), 0) AS roi_paid
        FROM "Transaction"
        WHERE "type" = 'ROI'
          AND "created_at" >= ${from}
          AND "created_at" <= ${to}
        GROUP BY 1
        ORDER BY 1 ASC
      `;

      return rows.map((row) => ({
        date: row.date,
        roi_paid: this._roundMoney(row.roi_paid),
      }));
    });
  }

  /**
   * GET /api/graphs/admin/commission-overview
   * Daily commissions broken down by level
   * Source: Transaction
   */
  async getAdminCommissionOverview(period = '30d') {
    return this._cachedAdmin(`commission-overview:${period}`, async () => {
      const { from, to } = this._getDateRange(period);
      const commissionTypes = commissionService.getSponsorIncomeTypes();

      const rows = await prisma.$queryRaw`
        SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
               "type",
               COALESCE(SUM(COALESCE("corrected_amount", "amount")), 0) AS amount
        FROM "Transaction"
        WHERE "type" IN (${Prisma.join(commissionTypes)})
          AND "created_at" >= ${from}
          AND "created_at" <= ${to}
        GROUP BY 1, 2
        ORDER BY 1 ASC
      `;

      const dailyMap = {};
      for (const row of rows) {
        if (!dailyMap[row.date]) dailyMap[row.date] = this._createEarningsBucket();
        this._addTransactionToBucket(dailyMap[row.date], { type: row.type, amount: row.amount });
      }

      return Object.entries(dailyMap)
        .map(([date, vals]) => ({
          date,
          ...vals,
          total: this._roundMoney(Object.values(vals).reduce((sum, value) => sum + value, 0)),
        }))
        .sort((a, b) => a.date.localeCompare(b.date));
    });
  }

  /**
   * GET /api/graphs/admin/user-growth
   * Cumulative user count over time
   * Source: User
   */
  async getAdminUserGrowth(period = '30d') {
    return this._cachedAdmin(`user-growth:${period}`, async () => {
      const { from, to } = this._getDateRange(period);

      const [rows, usersBeforePeriod] = await Promise.all([
        prisma.$queryRaw`
          SELECT (("created_at" AT TIME ZONE 'UTC' AT TIME ZONE ${ANALYTICS_TIMEZONE})::date)::text AS date,
                 COUNT(*)::int AS new_users
          FROM "User"
          WHERE "role" = 'user'
            AND "created_at" >= ${from}
            AND "created_at" <= ${to}
          GROUP BY 1
          ORDER BY 1 ASC
        `,
        prisma.user.count({
          where: { role: 'user', created_at: { lt: from } },
        }),
      ]);

      let cumulative = usersBeforePeriod;
      return rows.map((row) => {
        const newUsers = row.new_users || 0;
        cumulative += newUsers;
        return { date: row.date, new_users: newUsers, total_users: cumulative };
      });
    });
  }
}

module.exports = new GraphService();
