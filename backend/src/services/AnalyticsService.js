const prisma = require('../config/database');
const reportingRevision = require('../utils/reportingRevision');

// "Team turnover" counts a user's ENTIRE downline, to whatever depth it reaches
// — it measures business volume, not earnings, so it is deliberately not capped
// at the commission depth (CommissionService.MAX_LEVEL). This matches
// TeamTurnoverService, so the leaderboard reconciles with the per-user Team
// Turnover page. The closure below is kept finite by a path-array cycle guard
// rather than by a depth limit.

// Advisory-lock key so the scheduled cron and a manual admin "Refresh now" can
// never run the recompute concurrently (they'd both DELETE + re-INSERT the same
// table). Any stable 32-bit int works.
const LEADERBOARD_LOCK_KEY = 778802;

// The recompute is a single server-side INSERT..SELECT over a recursive CTE.
// Give it generous headroom — it only runs on a schedule, never on a request.
const RECOMPUTE_TIMEOUT_MS = 3 * 60 * 1000;

const SUMMARY_CACHE_TTL_MS = 20_000;

// IST is UTC+5:30. All "daily / weekly / monthly" windows below are calendar
// boundaries in IST (matching GraphService's ANALYTICS_TIMEZONE handling), then
// converted back to the UTC instants Postgres stores.
const IST_OFFSET_MS = 330 * 60 * 1000;

const MAX_LEADERBOARD_PAGE = 100;

class AnalyticsService {
  constructor() {
    this._summaryCache = null; // { data, expiresAt }
    this._recomputing = false; // in-process guard (per worker)
  }

  clearSummaryCache() {
    this._summaryCache = null;
  }

  // IST calendar helpers
  // Each returns a JS Date representing a UTC instant.

  /** IST midnight (start of day) for the IST calendar day containing `at`. */
  _istStartOfDay(at) {
    const shifted = new Date(at.getTime() + IST_OFFSET_MS);
    shifted.setUTCHours(0, 0, 0, 0);
    return new Date(shifted.getTime() - IST_OFFSET_MS);
  }

  /** Start of the IST calendar week (Monday 00:00 IST) containing `at`. */
  _istStartOfWeek(at) {
    const startOfDay = this._istStartOfDay(at);
    // Day-of-week in IST context: 0 = Sunday .. 6 = Saturday.
    const istDow = new Date(startOfDay.getTime() + IST_OFFSET_MS).getUTCDay();
    const daysFromMonday = (istDow + 6) % 7; // Mon → 0, Sun → 6
    return new Date(startOfDay.getTime() - daysFromMonday * 86400000);
  }

  /** Start of the IST calendar month (1st 00:00 IST) containing `at`. */
  _istStartOfMonth(at) {
    const shifted = new Date(at.getTime() + IST_OFFSET_MS);
    shifted.setUTCDate(1);
    shifted.setUTCHours(0, 0, 0, 0);
    return new Date(shifted.getTime() - IST_OFFSET_MS);
  }

  /** Start of the IST calendar month BEFORE the one containing `at`. */
  _istStartOfPrevMonth(at) {
    const shifted = new Date(at.getTime() + IST_OFFSET_MS);
    shifted.setUTCDate(1);
    shifted.setUTCHours(0, 0, 0, 0);
    shifted.setUTCMonth(shifted.getUTCMonth() - 1); // handles Jan → Dec rollover
    return new Date(shifted.getTime() - IST_OFFSET_MS);
  }

  /**
   * Build the six comparison windows. For each period the "previous" window is
   * the SAME elapsed span at the start of the previous calendar period
   * (period-to-date vs previous-period-to-date), which is the fair way to read
   * a trend early in a day/week/month.
   */
  _windows(now) {
    const dayFrom = this._istStartOfDay(now);
    const weekFrom = this._istStartOfWeek(now);
    const monthFrom = this._istStartOfMonth(now);

    const dayElapsed = now.getTime() - dayFrom.getTime();
    const weekElapsed = now.getTime() - weekFrom.getTime();
    const monthElapsed = now.getTime() - monthFrom.getTime();

    const dayPrevFrom = new Date(dayFrom.getTime() - 86400000);
    const weekPrevFrom = new Date(weekFrom.getTime() - 7 * 86400000);
    const monthPrevFrom = this._istStartOfPrevMonth(now);

    // Cap each previous window's END at the current period's start so it can
    // never overlap (and double-count) the current window. The day/week spans
    // are fixed length (24h / 7d — IST has no DST) so they never reach the
    // current start, but the previous MONTH can be shorter than the elapsed
    // month-to-date (e.g. now = Mar 31 → elapsed ≈ 30d, but Feb is 28d). Without
    // the cap, month.prevTo would spill into the current month and inflate the
    // month_prev baseline, flipping the trend arrow. When capped, the previous
    // window becomes the whole previous month — the fairest available baseline.
    const capPrevTo = (prevFrom, elapsed, from) =>
      new Date(Math.min(prevFrom.getTime() + elapsed, from.getTime()));

    return {
      day: { from: dayFrom, prevFrom: dayPrevFrom, prevTo: capPrevTo(dayPrevFrom, dayElapsed, dayFrom) },
      week: { from: weekFrom, prevFrom: weekPrevFrom, prevTo: capPrevTo(weekPrevFrom, weekElapsed, weekFrom) },
      month: { from: monthFrom, prevFrom: monthPrevFrom, prevTo: capPrevTo(monthPrevFrom, monthElapsed, monthFrom) },
    };
  }

  _num(value) {
    if (value === null || value === undefined) return 0;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }

  /**
   * One windowed aggregate over a (table, amount, timestamp, filter) shape.
   * Returns { day, day_prev, week, week_prev, month, month_prev } as numbers.
   * The subquery is lower-bounded at the earliest window so we never scan the
   * whole table for the period figures — only the all-time `total` (computed by
   * the caller) is unbounded.
   */
  async _windowedMetric({ table, amountExpr, tsExpr, filterSql }, w) {
    const earliest = new Date(
      Math.min(w.day.prevFrom.getTime(), w.week.prevFrom.getTime(), w.month.prevFrom.getTime())
    );

    // Identifiers (table/column expressions) are hard-coded per metric below —
    // never derived from user input — so string interpolation here is safe.
    const sql = `
      SELECT
        COALESCE(SUM(amt) FILTER (WHERE ts >= $2), 0)               AS day,
        COALESCE(SUM(amt) FILTER (WHERE ts >= $3 AND ts < $4), 0)   AS day_prev,
        COALESCE(SUM(amt) FILTER (WHERE ts >= $5), 0)               AS week,
        COALESCE(SUM(amt) FILTER (WHERE ts >= $6 AND ts < $7), 0)   AS week_prev,
        COALESCE(SUM(amt) FILTER (WHERE ts >= $8), 0)               AS month,
        COALESCE(SUM(amt) FILTER (WHERE ts >= $9 AND ts < $10), 0)  AS month_prev
      FROM (
        SELECT ${amountExpr} AS amt, ${tsExpr} AS ts
        FROM "${table}"
        WHERE ${tsExpr} >= $1 ${filterSql ? `AND ${filterSql}` : ''}
      ) sub
    `;

    const rows = await prisma.$queryRawUnsafe(
      sql,
      earliest,
      w.day.from, w.day.prevFrom, w.day.prevTo,
      w.week.from, w.week.prevFrom, w.week.prevTo,
      w.month.from, w.month.prevFrom, w.month.prevTo
    );
    const r = rows[0] || {};
    return {
      day: this._num(r.day),
      day_prev: this._num(r.day_prev),
      week: this._num(r.week),
      week_prev: this._num(r.week_prev),
      month: this._num(r.month),
      month_prev: this._num(r.month_prev),
    };
  }

  /**
   * Admin analytics headline metrics. All money figures in IST calendar
   * windows, each with its previous-period-to-date comparison value.
   *
   *  - roi          : daily ROI delivered (Transaction type='ROI' — this already
   *                   includes Special-ROI cycles, which also write type='ROI')
   *  - withdrawals  : APPROVED payouts (net_amount) bucketed by processed date,
   *                   matching the dashboard total + Cash Flow chart
   *  - turnover     : principal deposits (Deposit.amount) by created date
   */
  async getSummary() {
    const revision = await reportingRevision();
    if (this._summaryCache && this._summaryCache.revision === revision && this._summaryCache.expiresAt > Date.now()) {
      return this._summaryCache.data;
    }

    const now = new Date();
    const w = this._windows(now);

    const [roi, withdrawals, turnover, roiTotal, wdTotal, depTotal, meta] = await Promise.all([
      this._windowedMetric(
        {
          table: 'Transaction',
          amountExpr: 'COALESCE("corrected_amount", "amount")',
          tsExpr: '"created_at"',
          filterSql: `"type" = 'ROI'`,
        },
        w
      ),
      this._windowedMetric(
        {
          table: 'Withdrawal',
          amountExpr: '"net_amount"',
          tsExpr: 'COALESCE("processed_at", "created_at")',
          filterSql: `"status" = 'APPROVED'`,
        },
        w
      ),
      this._windowedMetric(
        {
          table: 'Deposit',
          amountExpr: '"amount"',
          tsExpr: '"created_at"',
          filterSql: `"user_id" IN (SELECT id FROM "User" WHERE legacy_roi_override = false)`,
        },
        w
      ),
      prisma.transaction.aggregate({ where: { type: 'ROI' }, _sum: { amount: true } }),
      prisma.withdrawal.aggregate({ where: { status: 'APPROVED' }, _sum: { net_amount: true } }),
      prisma.deposit.aggregate({ where: { user: { legacy_roi_override: false } }, _sum: { amount: true } }),
      this.getLeaderboardMeta(),
    ]);

    const data = {
      generated_at: now.toISOString(),
      windows: {
        day_from: w.day.from.toISOString(),
        week_from: w.week.from.toISOString(),
        month_from: w.month.from.toISOString(),
      },
      roi: { ...roi, total: this._num(roiTotal._sum.amount) },
      withdrawals: { ...withdrawals, total: this._num(wdTotal._sum.net_amount) },
      turnover: { ...turnover, total: this._num(depTotal._sum.amount) },
      leaderboard: meta,
    };

    this._summaryCache = { data, revision, expiresAt: Date.now() + SUMMARY_CACHE_TTL_MS };
    return data;
  }

  // Leaderboard

  /**
   * Recompute the WHOLE leaderboard in one atomic transaction: DELETE the old
   * snapshot, then INSERT one ranked row per non-admin user computed by a single
   * recursive CTE (no rows round-trip to JS). An advisory lock serialises this
   * against a concurrent cron/manual run; an in-process flag short-circuits a
   * same-worker overlap early.
   */
  async recomputeLeaderboard() {
    if (this._recomputing) {
      return { skipped: true, reason: 'already_running' };
    }
    this._recomputing = true;
    const startedAt = Date.now();

    try {
      const inserted = await prisma.$transaction(
        async (tx) => {
          // Serialise across workers/processes. If another run holds the lock we
          // wait for it rather than racing; the wait is bounded by the tx timeout.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LEADERBOARD_LOCK_KEY})`;

          await tx.$executeRawUnsafe('DELETE FROM "TeamTurnoverRank"');

          return tx.$executeRaw`
            INSERT INTO "TeamTurnoverRank"
              (user_id, rank, self_deposit, team_deposit, total_turnover, team_size, direct_count, computed_at)
            WITH RECURSIVE closure AS (
              SELECT
                u.id AS descendant_id,
                u.sponsor_id AS ancestor_id,
                1 AS depth,
                ARRAY[u.id, u.sponsor_id] AS path
              FROM "User" u
              WHERE u.sponsor_id IS NOT NULL

              UNION ALL

              SELECT c.descendant_id, p.sponsor_id, c.depth + 1, c.path || p.sponsor_id
              FROM closure c
              INNER JOIN "User" p ON p.id = c.ancestor_id
              WHERE p.sponsor_id IS NOT NULL
                AND NOT p.sponsor_id = ANY(c.path)
            ),
            dep AS (
              SELECT user_id, SUM(amount) AS amt
              FROM "Deposit"
              WHERE user_id IN (SELECT id FROM "User" WHERE legacy_roi_override = false)
              GROUP BY user_id
            ),
            team AS (
              SELECT c.ancestor_id AS uid,
                     COUNT(*)::int AS team_size,
                     (COUNT(*) FILTER (WHERE c.depth = 1))::int AS direct_count,
                     COALESCE(SUM(d.amt), 0) AS team_deposit
              FROM closure c
              LEFT JOIN dep d ON d.user_id = c.descendant_id
              GROUP BY c.ancestor_id
            ),
            combined AS (
              SELECT u.id AS user_id,
                     COALESCE(sd.amt, 0) AS self_deposit,
                     COALESCE(t.team_deposit, 0) AS team_deposit,
                     COALESCE(sd.amt, 0) + COALESCE(t.team_deposit, 0) AS total_turnover,
                     COALESCE(t.team_size, 0) AS team_size,
                     COALESCE(t.direct_count, 0) AS direct_count
              FROM "User" u
              LEFT JOIN dep sd ON sd.user_id = u.id
              LEFT JOIN team t ON t.uid = u.id
              WHERE u.role = 'user' AND u.legacy_roi_override = false
            )
            SELECT
              user_id,
              (ROW_NUMBER() OVER (
                ORDER BY total_turnover DESC, team_size DESC, self_deposit DESC, user_id ASC
              ))::int AS rank,
              self_deposit,
              team_deposit,
              total_turnover,
              team_size,
              direct_count,
              NOW() AS computed_at
            FROM combined
          `;
        },
        { timeout: RECOMPUTE_TIMEOUT_MS }
      );

      // Turnover totals feed the summary "leaderboard" block — bust its cache.
      this.clearSummaryCache();

      return {
        success: true,
        users_ranked: Number(inserted) || 0,
        duration_ms: Date.now() - startedAt,
      };
    } finally {
      this._recomputing = false;
    }
  }

  /** { generated_at, user_count } describing the current materialized snapshot. */
  async getLeaderboardMeta() {
    const agg = await prisma.teamTurnoverRank.aggregate({
      where: { user: { legacy_roi_override: false } },
      _count: { _all: true },
      _max: { computed_at: true },
    });
    return {
      generated_at: agg._max.computed_at ? agg._max.computed_at.toISOString() : null,
      user_count: agg._count._all || 0,
    };
  }

  /**
   * Paginated leaderboard read. Rows keep their GLOBAL rank even when a search
   * filter is applied, so a searched user shows their true standing.
   */
  async getLeaderboard({ page = 1, limit = 50, search = '' } = {}) {
    // Also reject snapshots made by the old deployment, which included
    // override members and their deposits in every ancestor's total.
    const [snapshotCount, privateRow] = await Promise.all([
      prisma.teamTurnoverRank.count(),
      prisma.teamTurnoverRank.findFirst({
        where: { user: { legacy_roi_override: true } }, select: { user_id: true },
      }),
    ]);
    if (snapshotCount === 0 || privateRow) {
      const refresh = await this.recomputeLeaderboard();
      if (refresh.skipped) {
        throw Object.assign(new Error('Leaderboard is refreshing. Please try again shortly.'), { status: 503 });
      }
    }
    const currentPage = Number.isFinite(Number(page)) && Number(page) > 0 ? Math.floor(Number(page)) : 1;
    const take = Math.min(
      Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 50,
      MAX_LEADERBOARD_PAGE
    );
    const trimmed = String(search || '').trim();

    const where = trimmed
      ? {
          user: {
            is: {
              legacy_roi_override: false,
              OR: [
                { full_name: { contains: trimmed, mode: 'insensitive' } },
                { email: { contains: trimmed, mode: 'insensitive' } },
                { referral_code: { contains: trimmed, mode: 'insensitive' } },
              ],
            },
          },
        }
      : { user: { is: { legacy_roi_override: false } } };

    const [rows, total, meta] = await Promise.all([
      prisma.teamTurnoverRank.findMany({
        where,
        orderBy: { rank: 'asc' },
        skip: (currentPage - 1) * take,
        take,
        select: {
          rank: true,
          self_deposit: true,
          team_deposit: true,
          total_turnover: true,
          team_size: true,
          direct_count: true,
          computed_at: true,
          user: {
            select: { id: true, full_name: true, email: true, referral_code: true },
          },
        },
      }),
      prisma.teamTurnoverRank.count({ where }),
      this.getLeaderboardMeta(),
    ]);

    return {
      entries: rows.map((r) => ({
        rank: r.rank,
        user_id: r.user.id,
        full_name: r.user.full_name,
        email: r.user.email,
        referral_code: r.user.referral_code,
        self_deposit: this._num(r.self_deposit),
        team_deposit: this._num(r.team_deposit),
        total_turnover: this._num(r.total_turnover),
        team_size: r.team_size,
        direct_count: r.direct_count,
      })),
      pagination: {
        page: currentPage,
        limit: take,
        total,
        pages: Math.ceil(total / take),
        hasMore: currentPage * take < total,
      },
      generated_at: meta.generated_at,
      total_users: meta.user_count,
    };
  }
}

module.exports = new AnalyticsService();
