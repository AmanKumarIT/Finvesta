const prisma = require('../config/database');
const referralService = require('./ReferralService');
const teamTurnoverService = require('./TeamTurnoverService');
const commissionService = require('./CommissionService');

/**
 * CacheInvalidationService
 *
 * The referral-tree and team-turnover caches are 15s-TTL in-process Maps. The
 * TTL bounds worst-case staleness, but for a snappy UX we evict eagerly when a
 * relevant mutation happens.
 *
 * A change to one user's principal / active state / sponsorship affects the
 * cached view of that user AND every ancestor (their downline tree node and
 * their team-turnover totals). So invalidation walks the sponsor_id chain up to
 * MAX_LEVEL — mirroring the recursive CTE in CommissionService.distributeCommission.
 *
 * Callers should invoke this AFTER their transaction commits, fire-and-forget
 * (`.catch(() => {})`): eviction is an optimization, not a correctness
 * requirement, so it must never surface as a request error, and the TTL is the
 * safety net if a walk is skipped.
 */
class CacheInvalidationService {
  /** Evict the user themselves plus every ancestor up to MAX_LEVEL, in both caches. */
  async invalidateUplineChain(userId) {
    if (!userId) return;

    referralService.invalidateCache(userId);
    teamTurnoverService.invalidateCache(userId);

    const maxLevel = commissionService.constructor.MAX_LEVEL;
    try {
      const rows = await prisma.$queryRaw`
        WITH RECURSIVE upline AS (
          SELECT u.sponsor_id AS upline_id, 1 AS hop_level
          FROM "User" u
          WHERE u.id = ${userId} AND u.sponsor_id IS NOT NULL

          UNION ALL

          SELECT parent.sponsor_id, up.hop_level + 1
          FROM upline up
          INNER JOIN "User" parent ON parent.id = up.upline_id
          WHERE parent.sponsor_id IS NOT NULL AND up.hop_level < ${maxLevel}
        )
        SELECT upline_id FROM upline
      `;
      for (const row of rows) {
        if (!row.upline_id) continue;
        referralService.invalidateCache(row.upline_id);
        teamTurnoverService.invalidateCache(row.upline_id);
      }
    } catch (_err) {
      // If the walk fails, clear everything — correctness over precision.
      this.invalidateAll();
    }
  }

  /**
   * Clear both caches entirely. For bulk/cron paths that touch a large fraction
   * of the tree, this is far cheaper than thousands of overlapping upline walks.
   */
  invalidateAll() {
    referralService.invalidateCache();
    teamTurnoverService.invalidateCache();
  }
}

module.exports = new CacheInvalidationService();
