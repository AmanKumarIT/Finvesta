const prisma = require('../config/database');
const reportingRevision = require('../utils/reportingRevision');
const commissionService = require('./CommissionService');

// Turnover counts the ENTIRE downline, to whatever depth it actually reaches —
// it is a measure of business volume, not of earnings. Commission still stops at
// CommissionService.MAX_LEVEL; the two are deliberately decoupled, and the
// payload carries the commission depth so the UI can mark the levels below it as
// non-earning without hard-coding the number.
//
// Nothing bounds the recursion by depth any more, so the walk is kept finite by a
// path-array cycle guard instead. sponsor_id cannot form a loop today (a new user
// has no downline, and the delete-splice only moves children upward), but an
// unbounded recursive CTE over corrupt data would hang a worker rather than
// return a wrong number, so the guard is not optional.
const COMMISSION_MAX_LEVEL = commissionService.constructor.MAX_LEVEL;

// The breakdown always renders at least this many level rows, so a shallow team
// still shows the full commission ladder (with zeros) exactly as it used to.
const MIN_LEVELS_SHOWN = COMMISSION_MAX_LEVEL;
// How many IST calendar months of history the payload carries (including the
// current, partial month). Bounded so the response stays small regardless of
// how old the account is.
const MONTHS_WINDOW = 12;

// Every month boundary below shifts by `interval '330 minutes'` — IST is
// UTC+5:30 with no DST. It is written literally in the SQL rather than held in
// a constant because Prisma's tagged template parameterises interpolations
// (a bound parameter cannot stand in for an interval literal).
//
// The shift, not `AT TIME ZONE 'Asia/Kolkata'`, is the correct conversion here:
// `Deposit.created_at` / `User.created_at` are TIMESTAMP(3) — timestamp WITHOUT
// time zone — holding UTC instants, which AT TIME ZONE would misread and push
// every boundary 5h30m the wrong way. This matches the IST_OFFSET_MS arithmetic
// AnalyticsService already uses.

const CACHE_TTL_MS = 15_000;
const CACHE_MAX_ENTRIES = 1000;
const cache = new Map();

function readCache(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.payload;
}

function writeCache(key, payload) {
  cache.set(key, { ts: Date.now(), payload });
  if (cache.size > CACHE_MAX_ENTRIES) {
    const firstKey = cache.keys().next().value;
    cache.delete(firstKey);
  }
}

/** Postgres hands back BigInt for COUNT and Decimal for SUM; both coerce cleanly. */
function num(value) {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

class TeamTurnoverService {
  static invalidateCache(userId) {
    if (!userId) {
      cache.clear();
      return;
    }
    for (const key of cache.keys()) {
      if (key.startsWith(`${userId}:`)) cache.delete(key);
    }
  }

  invalidateCache(userId) {
    TeamTurnoverService.invalidateCache(userId);
  }

  /**
   * Turnover for a user's own deposits plus their downline to MAX_DEPTH, for
   * all time AND for each of the last MONTHS_WINDOW IST calendar months.
   *
   * One recursive walk serves every window. The walk is the expensive part of
   * this query (though it rides User.sponsor_id's index), so bucketing by month
   * costs one extra GROUP BY dimension over rows we already scan — far cheaper
   * than re-walking the tree per period, and it lets the client switch periods
   * with no further requests.
   *
   * The `months` field is purely additive: the all-time fields keep their exact
   * previous meaning, so the admin team-turnover view that shares this method is
   * unaffected.
   */
  async getTeamTurnover(userId) {
    const cacheKey = `${userId}:${await reportingRevision()}`;
    const cached = readCache(cacheKey);
    if (cached) return cached;

    const rows = await prisma.$queryRaw`
      WITH RECURSIVE downline AS (
        SELECT
          u.id,
          u.sponsor_id,
          1 AS level,
          u.created_at,
          -- Seeded with the root so a descendant that somehow sponsors the root
          -- cannot re-enter the walk either.
          ARRAY[${userId}, u.id] AS path
        FROM "User" u
        WHERE u.sponsor_id = ${userId}

        UNION ALL

        SELECT
          u.id,
          u.sponsor_id,
          d.level + 1,
          u.created_at,
          d.path || u.id
        FROM "User" u
        INNER JOIN downline d ON u.sponsor_id = d.id
        WHERE NOT u.id = ANY(d.path)
      ),
      -- How many level rows to emit: the real depth, floored at the commission
      -- ladder so a shallow team still shows all of L1..L(MAX_LEVEL).
      depth AS (
        SELECT GREATEST(COALESCE(MAX(level), 0), ${MIN_LEVELS_SHOWN}) AS max_level
        FROM downline
      ),
      -- Start of the current IST calendar month, as an IST wall-clock timestamp.
      -- now() is cast to a plain timestamp first so the server's TimeZone
      -- setting can never shift the boundary.
      months AS (
        SELECT generate_series(
          date_trunc('month', (now() AT TIME ZONE 'UTC') + interval '330 minutes')
            - (${MONTHS_WINDOW - 1} * interval '1 month'),
          date_trunc('month', (now() AT TIME ZONE 'UTC') + interval '330 minutes'),
          interval '1 month'
        ) AS ist_month
      ),
      -- 'all' carries a NULL month, which every filter below reads as "no
      -- month restriction", so one expression serves both kinds of bucket.
      buckets AS (
        SELECT 'all'::text AS bucket, NULL::timestamp AS ist_month
        UNION ALL
        SELECT to_char(ist_month, 'YYYY-MM'), ist_month FROM months
      ),
      dep AS (
        SELECT
          d.user_id,
          d.amount,
          date_trunc('month', d.created_at + interval '330 minutes') AS ist_month
        FROM "Deposit" d
        INNER JOIN "User" owner ON owner.id = d.user_id
        WHERE owner.legacy_roi_override = false
          AND (d.user_id = ${userId}
           OR d.user_id IN (SELECT id FROM downline))
      ),
      self_dep AS (
        SELECT ist_month, SUM(amount) AS amount
        FROM dep
        WHERE user_id = ${userId}
        GROUP BY ist_month
      ),
      team_dep AS (
        SELECT dl.level, dp.ist_month, SUM(dp.amount) AS amount
        FROM dep dp
        INNER JOIN downline dl ON dl.id = dp.user_id
        GROUP BY dl.level, dp.ist_month
      ),
      mem AS (
        SELECT
          level,
          date_trunc('month', created_at + interval '330 minutes') AS ist_month,
          COUNT(*) AS cnt
        FROM downline
        GROUP BY level, date_trunc('month', created_at + interval '330 minutes')
      )
      SELECT
        b.bucket,
        CASE WHEN b.ist_month IS NULL THEN NULL
             ELSE b.ist_month - interval '330 minutes' END AS starts_at,
        lv.level,
        COALESCE((
          SELECT SUM(m.cnt) FROM mem m
          WHERE m.level = lv.level
            AND (b.ist_month IS NULL OR m.ist_month = b.ist_month)
        ), 0) AS member_count,
        COALESCE((
          SELECT SUM(t.amount) FROM team_dep t
          WHERE t.level = lv.level
            AND (b.ist_month IS NULL OR t.ist_month = b.ist_month)
        ), 0) AS total_deposit,
        COALESCE((
          SELECT SUM(s.amount) FROM self_dep s
          WHERE (b.ist_month IS NULL OR s.ist_month = b.ist_month)
        ), 0) AS self_deposit,
        COALESCE((
          SELECT SUM(t.amount) FROM team_dep t
          WHERE (b.ist_month IS NULL OR t.ist_month = b.ist_month)
        ), 0) AS team_deposit,
        COALESCE((
          SELECT SUM(m.cnt) FROM mem m
          WHERE (b.ist_month IS NULL OR m.ist_month = b.ist_month)
        ), 0) AS total_member_count
      FROM buckets b
      CROSS JOIN generate_series(1, (SELECT max_level FROM depth)) AS lv(level)
      ORDER BY (b.ist_month IS NULL) DESC, b.ist_month DESC, lv.level ASC
    `;

    // Rows arrive grouped by bucket ('all' first, then months newest-first) and
    // ordered by level, so a single pass rebuilds the payload in order.
    const buckets = new Map();
    for (const row of rows) {
      let entry = buckets.get(row.bucket);
      if (!entry) {
        const selfDeposit = num(row.self_deposit);
        const teamDeposit = num(row.team_deposit);
        entry = {
          startsAt: row.starts_at ? new Date(row.starts_at).toISOString() : null,
          selfDeposit,
          teamDeposit,
          totalTurnover: selfDeposit + teamDeposit,
          memberCount: num(row.total_member_count),
          levelBreakdown: [],
        };
        buckets.set(row.bucket, entry);
      }
      entry.levelBreakdown.push({
        level: Number(row.level),
        memberCount: num(row.member_count),
        totalDeposit: num(row.total_deposit),
      });
    }

    const allTime = buckets.get('all') || {
      selfDeposit: 0,
      teamDeposit: 0,
      totalTurnover: 0,
      memberCount: 0,
      levelBreakdown: [],
    };

    const months = [];
    for (const [bucket, entry] of buckets) {
      if (bucket === 'all') continue;
      months.push({
        month: bucket,
        startsAt: entry.startsAt,
        selfDeposit: entry.selfDeposit,
        teamDeposit: entry.teamDeposit,
        totalTurnover: entry.totalTurnover,
        // Downline members who joined in this month. Named separately from the
        // all-time `memberCount` because it answers a different question.
        newMembers: entry.memberCount,
        levelBreakdown: entry.levelBreakdown,
      });
    }

    const result = {
      selfDeposit: allTime.selfDeposit,
      teamDeposit: allTime.teamDeposit,
      totalTurnover: allTime.totalTurnover,
      memberCount: allTime.memberCount,
      levelBreakdown: allTime.levelBreakdown,
      months,
      // Depth at which commission stops. Turnover above intentionally ignores
      // it; the UI uses this to mark the deeper levels as non-earning rather
      // than hard-coding the depth (now 21) in two more places.
      commissionMaxLevel: COMMISSION_MAX_LEVEL,
    };

    writeCache(cacheKey, result);
    return result;
  }
}

module.exports = new TeamTurnoverService();
