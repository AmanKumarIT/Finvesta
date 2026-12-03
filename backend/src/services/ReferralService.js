const prisma = require('../config/database');
const reportingRevision = require('../utils/reportingRevision');
const commissionService = require('./CommissionService');
const { isActivePrincipal } = require('../utils/activeStatus');
const { Decimal } = require('@prisma/client/runtime/library');
const demoClock = require('../utils/demoClock');
const {
  SHOPPING_REQUIRED_RUPEES,
  isGatedRegistration,
  activationEnforced,
} = require('../utils/activationPolicy');

/**
 * Is this downline row subject to the bill-activation gate at all?
 *
 * Includes the enforcement-off / demo short-circuit that
 * ActivationService.isMemberActivated applies first: with enforcement off the
 * backend pays every sponsor normally, so a badge that still said "ID
 * inactive — you earn nothing from this member" would be a false alarm.
 */
function isIdGated(row) {
  if (!activationEnforced() || demoClock.isDemo()) return false;
  return isGatedRegistration(row.created_at);
}

/**
 * The same decision ActivationService.isMemberActivated makes, evaluated from
 * columns the downline query already fetched. Kept in step with that function:
 * hold wins, then override, then approved bill total.
 */
function isIdActive(row) {
  if (!isIdGated(row)) return true;
  if (row.hold_kind === 'HOLD_ON') return false;
  if (row.override_kind === 'OVERRIDE_ON') return true;
  return new Decimal(row.approved_bill_total || 0).gte(SHOPPING_REQUIRED_RUPEES);
}

/**
 * ReferralService
 *
 * Downline traversal is performed in a single PostgreSQL recursive CTE
 * instead of one Prisma query per level. This collapses what was previously
 * O(MAX_LEVEL) round-trips into a single query and keeps memory proportional
 * to the number of returned nodes rather than the product of breadth and depth.
 *
 * The recursive CTE is bounded by `level < MAX_LEVEL`, so a malformed sponsor
 * chain cannot cause an unbounded walk — doubling as a lightweight
 * fraud-prevention guard.
 *
 * A short-lived per-root in-memory cache dampens repeated calls from the same
 * user on the dashboard. It never holds stale data beyond CACHE_TTL_MS and is
 * never persisted.
 */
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

class ReferralService {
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
    ReferralService.invalidateCache(userId);
  }

  async getDirectReferralCount(userId) {
    return prisma.user.count({ where: { sponsor_id: userId } });
  }

  async getDownlineTree(userId, maxDepth = commissionService.constructor.MAX_LEVEL, { includePrivate = false } = {}) {
    const cacheKey = `${userId}:${maxDepth}:${includePrivate}:${await reportingRevision()}`;
    const cached = readCache(cacheKey);
    if (cached) return cached;

    const rootDirectReferralCount = await prisma.user.count({ where: { sponsor_id: userId } });
    const rootUnlockedLevels = commissionService.constructor.getUnlockedLevels(rootDirectReferralCount);

    // Single recursive CTE: BFS over the sponsor chain with depth cap.
    // Joins Wallet for principal_balance and counts direct referrals per node
    // in the same round-trip.
    //
    // Previously direct_referral_count was a per-row correlated subquery,
    // O(n²) on a deep downline. The `ref_counts` CTE aggregates ONCE over
    // every user whose sponsor is in the downline set, then we LEFT JOIN
    // back — single sequential scan instead of one COUNT per node.
    const rows = await prisma.$queryRaw`
      WITH RECURSIVE downline AS (
        SELECT
          u.id,
          u.full_name,
          u.email,
          u.referral_code,
          u.sponsor_id,
          u.created_at,
          1 AS level
        FROM "User" u
        WHERE u.sponsor_id = ${userId}

        UNION ALL

        SELECT
          u.id,
          u.full_name,
          u.email,
          u.referral_code,
          u.sponsor_id,
          u.created_at,
          d.level + 1
        FROM "User" u
        INNER JOIN downline d ON u.sponsor_id = d.id
        WHERE d.level < ${maxDepth}
      ),
      ref_counts AS (
        SELECT sponsor_id, COUNT(*)::int AS cnt
        FROM "User"
        WHERE sponsor_id IN (SELECT id FROM downline)
        GROUP BY sponsor_id
      ),
      -- ID activation, for the whole downline in one pass. Aggregated CTEs
      -- rather than per-row subqueries: this walks up to MAX_LEVEL (21) levels and a
      -- correlated lookup per node would turn one query into thousands.
      bill_totals AS (
        SELECT b.user_id, SUM(b.verified_amount) AS approved
        FROM "ShoppingBill" b
        WHERE b.status = 'APPROVED' AND b.user_id IN (SELECT id FROM downline)
        GROUP BY b.user_id
      ),
      act_flags AS (
        SELECT DISTINCT ON (e.user_id, e.kind LIKE 'OVERRIDE%')
          e.user_id,
          e.kind LIKE 'OVERRIDE%' AS is_override,
          e.kind AS kind
        FROM "ActivationEvent" e
        WHERE e.user_id IN (SELECT id FROM downline)
          AND e.kind IN ('OVERRIDE_ON', 'OVERRIDE_OFF', 'HOLD_ON', 'HOLD_OFF')
        ORDER BY e.user_id, (e.kind LIKE 'OVERRIDE%'), e.created_at DESC
      )
      SELECT
        d.id,
        d.full_name,
        d.email,
        d.referral_code,
        d.sponsor_id,
        d.created_at,
        d.level,
        w.principal_balance,
        COALESCE(rc.cnt, 0) AS direct_referral_count,
        COALESCE(bt.approved, 0) AS approved_bill_total,
        ov.kind AS override_kind,
        hd.kind AS hold_kind
      FROM downline d
      LEFT JOIN "Wallet" w ON w.user_id = d.id
      LEFT JOIN ref_counts rc ON rc.sponsor_id = d.id
      LEFT JOIN bill_totals bt ON bt.user_id = d.id
      LEFT JOIN act_flags ov ON ov.user_id = d.id AND ov.is_override
      LEFT JOIN act_flags hd ON hd.user_id = d.id AND NOT hd.is_override
      WHERE (${includePrivate} OR d.id IN (SELECT id FROM "User" WHERE legacy_roi_override = false))
      ORDER BY d.level ASC, d.created_at ASC
    `;

    const levels = {};
    const counts = {};
    for (let i = 1; i <= maxDepth; i += 1) {
      levels[i] = [];
      counts[`level${i}`] = 0;
    }

    let totalDownline = 0;
    for (const row of rows) {
      const level = Number(row.level);
      if (!levels[level]) continue;

      const node = {
        id: row.id,
        full_name: row.full_name,
        email: row.email,
        referral_code: row.referral_code,
        sponsor_id: row.sponsor_id,
        created_at: row.created_at,
        wallet: { principal_balance: row.principal_balance ?? 0 },
        level,
        direct_referral_count: Number(row.direct_referral_count || 0),
        // This member's OWN earning status: active iff their live principal
        // meets the active minimum (>= MIN_ACTIVE_PRINCIPAL). Use this for the
        // per-member "Active/Locked" badge.
        is_active: isActivePrincipal(row.principal_balance),
        // ID ACTIVATION — a SECOND, independent condition
        // Since 2026-09-02 the viewer earns NOTHING from a member whose ID is
        // not active, however healthy that member's principal is. Without this
        // the tree badges someone "Active" while the sponsor quietly earns zero
        // from them, and nothing on screen explains why.
        id_gated: isIdGated(row),
        id_active: isIdActive(row),
        // Viewer-relative: whether the VIEWER is unlocked deep enough to earn
        // commission on this member's level. NOT the member's own status.
        viewer_earns_on_level: level <= rootUnlockedLevels,
        // Back-compat alias (deprecated — equals viewer_earns_on_level).
        isEligibleForIncome: level <= rootUnlockedLevels,
      };

      levels[level].push(node);
      counts[`level${level}`] += 1;
      totalDownline += 1;
    }

    const payload = {
      levels,
      level1: levels[1],
      level2: levels[2],
      level3: levels[3],
      counts: { ...counts, total: totalDownline },
      rootNodes: levels[1],
    };

    writeCache(cacheKey, payload);
    return payload;
  }
}

module.exports = new ReferralService();
