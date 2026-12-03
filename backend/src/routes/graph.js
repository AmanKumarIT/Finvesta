const express = require('express');
const router = express.Router();
const graphService = require('../services/GraphService');
const { authMiddleware, adminMiddleware } = require('../middleware/auth');

// ══════════════════════════════════════════════════════════════
//  USER GRAPH ROUTES (requires auth)
// ══════════════════════════════════════════════════════════════

// Earnings growth line chart data
router.get('/user/earnings-growth', authMiddleware, async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getUserEarningsGrowth(req.user.id, period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Earnings breakdown (ROI, L1, L2, L3, Direct) stacked area data
router.get('/user/earnings-breakdown', authMiddleware, async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getUserEarningsBreakdown(req.user.id, period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Wallet distribution pie chart data
router.get('/user/wallet-distribution', authMiddleware, async (req, res, next) => {
  try {
    const data = await graphService.getUserWalletDistribution(req.user.id);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Investment vs Returns comparison data
router.get('/user/investment-vs-returns', authMiddleware, async (req, res, next) => {
  try {
    const data = await graphService.getUserInvestmentVsReturns(req.user.id);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Referral income over time
router.get('/user/referral-income', authMiddleware, async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getUserReferralIncome(req.user.id, period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// ══════════════════════════════════════════════════════════════
//  ADMIN GRAPH ROUTES (requires auth + admin)
// ══════════════════════════════════════════════════════════════

router.use('/admin', authMiddleware, adminMiddleware);

// Platform growth (new users + revenue per day)
router.get('/admin/platform-growth', async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getAdminPlatformGrowth(period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Deposits vs Withdrawals cash flow
router.get('/admin/deposits-vs-withdrawals', async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getAdminDepositsVsWithdrawals(period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// ROI distribution over time
router.get('/admin/roi-distribution', async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getAdminRoiDistribution(period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// Commission breakdown by level over time
router.get('/admin/commission-overview', async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getAdminCommissionOverview(period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// User growth (cumulative)
router.get('/admin/user-growth', async (req, res, next) => {
  try {
    const { period } = req.query;
    const data = await graphService.getAdminUserGrowth(period || '30d');
    res.json(data);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
