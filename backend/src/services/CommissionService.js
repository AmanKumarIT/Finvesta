const { Decimal } = require('@prisma/client/runtime/library');
const { isActivePrincipal } = require('../utils/activeStatus');
const { DIRECT_BONUS_TYPES } = require('../utils/activationPolicy');
const activationService = require('./ActivationService');

// Level income (owner decision, 2026-10-01 — supersedes the 11-level table)
// Depth 21 for EVERY member, old and new, from the next ROI run. Nothing is
// recalculated backwards: past L1–L11 rows stand as paid.
//
//   % of the downline member's ROI:  L1 25% · L2–L16 4% each · L17–L21 3% each
//   (was 25, 5, 3, 3, then 2% for L5–L11)
//
//   Levels unlocked by direct-referral count d (counted exactly as before):
//     d = 0      ->  0
//     d = 1..4   ->  2d               (2, 4, 6, 8 — unchanged)
//     d = 5      -> 11                (unchanged)
//     d >= 5     -> min(21, 11 + 2(d - 5))   6->13, 7->15, 8->17, 9->19, 10+->21
//
// Everything sized to the depth — the upline CTE below, the referral tree,
// team turnover, cache invalidation, chart buckets, the frontend ladder —
// reads MAX_LEVEL or the API's max_level. Do not hard-code 21 anywhere else.
const MAX_LEVEL = 21;

const levelPercent = Object.freeze(
  Array.from({ length: MAX_LEVEL }, (_, index) => index + 1).reduce((acc, level) => {
    if (level === 1) acc[level] = new Decimal('0.25');
    else if (level <= 16) acc[level] = new Decimal('0.04');
    else acc[level] = new Decimal('0.03');
    return acc;
  }, {})
);


const LEVEL_TYPES = Object.freeze(Array.from({ length: MAX_LEVEL }, (_, index) => `L${index + 1}_COMMISSION`));

// EVERY transaction type that credits a sponsor or upline. Charts, exports and
// the admin financials panel all read this one list.
//
// It exists because they used to each keep their own: GraphService listed
// `[...levels, 'DIRECT_BONUS']` in five places, ExportService listed only
// DIRECT_BONUS + L1–L3, and none of them knew about SHOPPING_ACTIVATION_BONUS —
// so the 10% activation commission was real money that appeared in no chart and
// no spreadsheet. Add a new sponsor-income type here and it shows up
// everywhere; add it anywhere else and it silently will not.
//
// DIRECT_BONUS_TYPES is DIRECT_BONUS plus, since 2026-10-01, DIRECT_BONUS_L2 /
// DIRECT_BONUS_L3 — the 2% and 1% hops of the split direct bonus paid on
// deposits funded from 2 Oct 2026 (utils/activationPolicy.js).
const SPONSOR_INCOME_TYPES = Object.freeze([
  ...LEVEL_TYPES,
  ...DIRECT_BONUS_TYPES,
  'SHOPPING_ACTIVATION_BONUS',
]);

class CommissionService {
  static MAX_LEVEL = MAX_LEVEL;
  static LEVEL_PERCENT = levelPercent;
  static LEVEL_TYPES = LEVEL_TYPES;
  static SPONSOR_INCOME_TYPES = SPONSOR_INCOME_TYPES;
  static DIRECT_BONUS_TYPES = DIRECT_BONUS_TYPES;

  // Instance mirrors of the static members
  // The module exports an INSTANCE (`module.exports = new CommissionService()`),
  // so external callers reach these through the instance. Static class members
  // are NOT visible on instances, so without these mirrors `instance.MAX_LEVEL`
  // and `instance.getLevelPercent(...)` are `undefined` — a silent footgun that
  // previously disabled a backfill's entire level-commission pass.
  get MAX_LEVEL() { return MAX_LEVEL; }
  get LEVEL_PERCENT() { return levelPercent; }
  get LEVEL_TYPES() { return LEVEL_TYPES; }
  get SPONSOR_INCOME_TYPES() { return SPONSOR_INCOME_TYPES; }
  get DIRECT_BONUS_TYPES() { return DIRECT_BONUS_TYPES; }
  getSponsorIncomeTypes() { return SPONSOR_INCOME_TYPES; }
  getDirectBonusTypes() { return DIRECT_BONUS_TYPES; }
  getDirectsNeededForLevel(level) { return CommissionService.getDirectsNeededForLevel(level); }
  getCommissionType(level) { return CommissionService.getCommissionType(level); }
  getCommissionDescription(level) { return CommissionService.getCommissionDescription(level); }
  getLevelPercent(level) { return CommissionService.getLevelPercent(level); }

  static getUnlockedLevels(directReferralCount) {
    const d = Math.floor(Number(directReferralCount));
    if (!Number.isFinite(d) || d <= 0) return 0;
    if (d < 5) return d * 2;
    return Math.min(MAX_LEVEL, 11 + 2 * (d - 5));
  }

  /**
   * Fewest direct referrals that unlock `level`, derived from getUnlockedLevels
   * so the two can never disagree (the referral page's "directs needed" ladder
   * used to hard-code a search up to 5). Null for a level beyond MAX_LEVEL.
   */
  static getDirectsNeededForLevel(level) {
    const L = Number(level);
    if (!Number.isFinite(L) || L > MAX_LEVEL) return null;
    if (L <= 0) return 0;
    // getUnlockedLevels grows by at least 2 per direct, so MAX_LEVEL is always
    // reached well inside this bound; the bound only stops a broken rule from
    // looping forever.
    for (let d = 0; d <= MAX_LEVEL; d += 1) {
      if (CommissionService.getUnlockedLevels(d) >= L) return d;
    }
    return null;
  }

  getUnlockedLevels(directReferralCount) {
    return CommissionService.getUnlockedLevels(directReferralCount);
  }

  static getCommissionType(level) {
    return `L${level}_COMMISSION`;
  }

  static getCommissionDescription(level) {
    return `L${level} commission (${CommissionService.LEVEL_PERCENT[level].mul(100)}%) on downline ROI`;
  }

  static getAllCommissionTypes() {
    return CommissionService.LEVEL_TYPES;
  }

  getAllCommissionTypes() {
    return CommissionService.getAllCommissionTypes();
  }

  static getLevelPercent(level) {
    return CommissionService.LEVEL_PERCENT[level] || new Decimal('0');
  }

  /**
   * Does this member currently hold ANY active investment?
   *
   * This is the only thing level income depends on from the member's side —
   * NOT the 200-day principal lock. The lock (Deposit.lock_start/lock_end)
   * governs when a LEGACY member may withdraw their principal; it says nothing
   * about whether their uplines earn on their ROI. README: "is_active stays
   * true and the principal is untouched, so referral income keeps flowing",
   * and a 3X tranche runs 600 days (at 0.5%) with no principal lock at all.
   *
   * Until 2026-09-05 this method read the member's single OLDEST active
   * deposit and returned `now < lock_end` (inferring lock_start + 200 days when
   * lock_end was null — which every real creation path leaves it). Lock expiry
   * never flips is_active, so the oldest row was permanently "the" row it
   * looked at; the day a member's first deposit turned 200 days old, their
   * whole upline stopped earning L1–L11 from them forever, while the member
   * kept earning ROI and kept topping up. That was the largest single cause of
   * "my referral income stopped". Do not reintroduce a date here.
   */
  async _hasActiveInvestment(tx, userId) {
    const activeDeposit = await tx.deposit.findFirst({
      where: { user_id: userId, is_active: true },
      select: { id: true },
    });
    return !!activeDeposit;
  }

  async getUserLevel(tx, userId) {
    let level = 1;
    let currentId = userId;
    while (true) {
      const user = await tx.user.findUnique({
        where: { id: currentId },
        select: { sponsor_id: true },
      });
      if (!user || !user.sponsor_id) break;
      level++;
      currentId = user.sponsor_id;
    }
    return level;
  }

  async distributeCommission(tx, userId, roiAmount, referenceId) {
    // Verify the originating user still holds an active investment. In the
    // daily ROI path this is always true (ROI was just paid on those deposits);
    // it matters for the other callers (special ROI, backfills).
    const userHasActive = await this._hasActiveInvestment(tx, userId);
    if (!userHasActive) {
      return; // No referral commission if the downline user has no active investment
    }

    // ID-ACTIVATION GATE (owner decision, 2026-09-02)
    // An upline earns nothing from a member whose ID is not active. The member
    // still receives their own ROI — that is credited before this call and is
    // not affected — but until an admin has approved their shopping bill, the
    // whole chain above them earns nothing from it.
    //
    // Placed HERE, before the upline walk, because it is one decision about the
    // MEMBER, not one decision per level about their uplines. Withheld LEVEL income
    // is forfeited, not accrued: nothing records it and nothing pays it later,
    // so once the member activates their uplines earn from that day forward
    // only. (The DIRECT bonus is the exception — ActivationService settles
    // it on the member's deposits at activation. Not this path.)
    //
    // isMemberActivated is a single round-trip on purpose. getState() costs
    // five, and this runs inside the daily ROI transaction for every paying
    // member. It returns true — never withholds — for pre-cutoff members,
    // admins, when enforcement is off, and in the demo deployment.
    if (!(await activationService.isMemberActivated(tx, userId))) {
      return;
    }

    // Pull the entire upline chain (up to MAX_LEVEL hops) and each upline's
    // direct-referral count in a single recursive CTE. Previously we issued
    // one findUnique per hop = up to MAX_LEVEL (now 21) round-trips per ROI credit; across
    // hundreds of users daily this dominated cron latency.
    //
    // The recursive CTE is hop-bounded (`hop_level < MAX_LEVEL`), so a
    // malformed sponsor chain cannot cause an unbounded walk.
    const maxLevel = CommissionService.MAX_LEVEL;
    const uplineRows = await tx.$queryRaw`
      WITH RECURSIVE upline AS (
        SELECT
          u.sponsor_id AS upline_id,
          1 AS hop_level
        FROM "User" u
        WHERE u.id = ${userId}
          AND u.sponsor_id IS NOT NULL

        UNION ALL

        SELECT
          parent.sponsor_id,
          up.hop_level + 1
        FROM upline up
        INNER JOIN "User" parent ON parent.id = up.upline_id
        WHERE parent.sponsor_id IS NOT NULL
          AND up.hop_level < ${maxLevel}
      ),
      referral_counts AS (
        SELECT sponsor_id, COUNT(*)::int AS cnt
        FROM "User"
        WHERE sponsor_id IN (SELECT upline_id FROM upline)
        GROUP BY sponsor_id
      )
      SELECT
        up.hop_level,
        up.upline_id,
        COALESCE(rc.cnt, 0) AS direct_referral_count,
        COALESCE(w.principal_balance, 0) AS principal_balance
      FROM upline up
      LEFT JOIN referral_counts rc ON rc.sponsor_id = up.upline_id
      LEFT JOIN "Wallet" w ON w.user_id = up.upline_id
      ORDER BY up.hop_level ASC
    `;

    for (const row of uplineRows) {
      const hopLevel = Number(row.hop_level);
      const uplineId = row.upline_id;
      if (!uplineId) break;

      const directRefCount = Number(row.direct_referral_count);
      const unlockedLevels = CommissionService.getUnlockedLevels(directRefCount);
      const isEligibleForIncome = hopLevel <= unlockedLevels;

      if (!isEligibleForIncome) continue;

      // ACTIVE-MEMBER GATE
      // An upline earns level/referral commission only while their OWN wallet
      // principal is at least the active minimum. Inactive uplines earn
      // nothing, but the walk continues so active ancestors above an inactive
      // one still receive their share.
      if (!isActivePrincipal(row.principal_balance)) continue;

      const commission = new Decimal(roiAmount).mul(CommissionService.getLevelPercent(hopLevel));
      if (!commission.gt(0)) continue;

      await tx.wallet.update({
        where: { user_id: uplineId },
        data: {
          referral_balance: { increment: commission },
        },
      });

      await tx.transaction.create({
        data: {
          user_id: uplineId,
          wallet_type: 'REFERRAL',
          type: CommissionService.getCommissionType(hopLevel),
          reference_id: referenceId,
          amount: commission,
          description: CommissionService.getCommissionDescription(hopLevel),
        },
      });
    }
  }
}

module.exports = new CommissionService();
