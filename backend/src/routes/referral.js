const express = require('express');
const router = express.Router();
const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const { authMiddleware } = require('../middleware/auth');
const commissionService = require('../services/CommissionService');
const referralService = require('../services/ReferralService');
const teamTurnoverService = require('../services/TeamTurnoverService');
const { MIN_ACTIVE_PRINCIPAL } = require('../utils/activeStatus');
const {
  LEGACY_DIRECT_BONUS_SPLIT,
  SPLIT_DIRECT_BONUS_SPLIT,
  REFERRAL_SPLIT_CUTOFF_UTC,
} = require('../utils/activationPolicy');

router.get('/tree', authMiddleware, async (req, res, next) => {
  try {
    const userId = req.user.id;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { referral_code: true },
    });

    const directReferralCount = await referralService.getDirectReferralCount(userId);
    const C = commissionService.constructor;
    const unlockedLevels = C.getUnlockedLevels(directReferralCount);
    const downline = await referralService.getDownlineTree(userId);

    // "Total Earnings" on the Referrals page is EVERY rupee the viewer has
    // earned from their network — L1–L21 level income, the direct bonus on
    // deposits (5%, or 3%/2%/1% across three levels for members registered
    // from 2 Oct 2026), and the 10% activation commission. Until
    // 2026-09-05 this summed the level types only, so a sponsor who had been
    // correctly paid a direct or activation bonus saw "Total Earnings: ₹0.00"
    // and reported their referral income as missing. Read the one central
    // list rather than spelling the types out again here.
    //
    // COALESCE(corrected_amount, amount) semantics, in two aggregates because
    // Prisma cannot COALESCE: a row an admin corrected counts at its corrected
    // figure, so a bonus nullified to 0 (e.g. on a reversed admin top-up)
    // stops counting — matching the wallet, and the history list, which hides
    // such rows.
    const incomeTypes = [...commissionService.getSponsorIncomeTypes()];
    const [plainEarnings, correctedEarnings] = await Promise.all([
      prisma.transaction.aggregate({
        where: { user_id: userId, type: { in: incomeTypes }, corrected_amount: null },
        _sum: { amount: true },
      }),
      prisma.transaction.aggregate({
        where: { user_id: userId, type: { in: incomeTypes }, corrected_amount: { not: null } },
        _sum: { corrected_amount: true },
      }),
    ]);
    const totalEarnings = new Decimal(String(plainEarnings._sum.amount ?? 0))
      .add(new Decimal(String(correctedEarnings._sum.corrected_amount ?? 0)));

    // Commission/ROI config so the frontend insights can show real figures
    // (commission %s, directs needed per level, current ROI rate) without
    // hardcoding business rules.
    const levelPercents = [];
    const directsForLevel = [];
    // directs_for_level is derived from the unlock rule itself — level 21
    // needs 10 directs today — rather than searched up to a hard-coded count.
    for (let L = 1; L <= C.MAX_LEVEL; L += 1) {
      levelPercents.push(C.getLevelPercent(L).toNumber());
      directsForLevel.push(C.getDirectsNeededForLevel(L));
    }
    const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const dailyRoiPercent = Number(settings?.daily_roi_percentage ?? 0.5);

    res.json({
      referral_code: user?.referral_code || '',
      direct_referral_count: directReferralCount,
      unlocked_levels: unlockedLevels,
      total_earnings: totalEarnings,
      levels: downline.levels,
      counts: downline.counts,
      level1: downline.level1,
      level2: downline.level2,
      level3: downline.level3,
      config: {
        max_level: C.MAX_LEVEL,
        level_percents: levelPercents,
        directs_for_level: directsForLevel,
        daily_roi_percent: dailyRoiPercent,
        active_threshold: Number(MIN_ACTIVE_PRINCIPAL),
        // Direct-bonus rule, so the UI never hard-codes "5%" again: money
        // FUNDED before the cutoff paid the legacy rate to the sponsor; every
        // deposit from the cutoff pays these percents to uplines 1..3,
        // whatever the depositor's registration date (owner, 6 Oct 2026).
        direct_bonus_legacy_percents: LEGACY_DIRECT_BONUS_SPLIT.map((e) => e.rate.mul(100).toNumber()),
        direct_bonus_split_percents: SPLIT_DIRECT_BONUS_SPLIT.map((e) => e.rate.mul(100).toNumber()),
        direct_bonus_split_cutoff: REFERRAL_SPLIT_CUTOFF_UTC.toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
});

router.get('/team-turnover', authMiddleware, async (req, res, next) => {
  try {
    const data = await teamTurnoverService.getTeamTurnover(req.user.id);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
