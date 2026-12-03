const express = require('express');
const router = express.Router();
const investmentService = require('../services/InvestmentService');
const specialRoiService = require('../services/SpecialRoiService');
const capService = require('../services/CapService');
const paymentService = require('../services/PaymentService');
const upload = require('../middleware/upload');
const { authMiddleware } = require('../middleware/auth');

// There is deliberately NO POST /deposit route. Principal can only be created
// by a member through POST /submit-payment below, which files a `pending`
// InvestmentPayment and credits nothing — an admin approving it via
// POST /api/admin/investments/:id/approve is what actually moves the money.
// A self-serve deposit endpoint let any authenticated member mint principal for
// free and then earn ROI, direct bonus and upline commission on it forever, so
// do not reintroduce one: any new credit path belongs behind adminMiddleware.

router.get('/deposits', authMiddleware, async (req, res, next) => {
  try {
    const deposits = await investmentService.getDeposits(req.user.id);
    res.json(deposits);
  } catch (error) {
    next(error);
  }
});

// Lock status for current user's investment
router.get('/lock-status', authMiddleware, async (req, res, next) => {
  try {
    const lockStatus = await investmentService.getLockStatus(req.user.id);
    res.json(lockStatus || { is_locked: false, days_remaining: 0 });
  } catch (error) {
    next(error);
  }
});

// Special ROI program status + cycle progress for the current user
router.get('/special-roi', authMiddleware, async (req, res, next) => {
  try {
    const data = await specialRoiService.getUserStatus(req.user.id);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// 3X lifetime payout cap panel for the current user. Answers for legacy members
// too — the payload carries `enabled: false` rather than a 404, so the frontend
// asks unconditionally and simply skips rendering the panel.
router.get('/cap-status', authMiddleware, async (req, res, next) => {
  try {
    const data = await capService.getUserCapStatus(req.user.id);
    res.json(data);
  } catch (error) {
    next(error);
  }
});

// UPI / Manual Payment endpoints

// Public: fetch payment settings (UPI ID, QR, bank details)
router.get('/payment-settings', async (req, res, next) => {
  try {
    const settings = await paymentService.getPaymentSettings();
    res.json(settings);
  } catch (error) {
    next(error);
  }
});

// Auth: submit a manual payment with screenshot
router.post('/submit-payment', authMiddleware, upload.single('screenshot'), async (req, res, next) => {
  try {
    const { amount } = req.body;
    if (!req.file) {
      return res.status(400).json({ error: 'Screenshot is required' });
    }
    // Cloudinary returns full URL in path, local storage uses filename
    const screenshotUrl = req.file.path || `/uploads/${req.file.filename}`;
    const payment = await paymentService.submitPayment(req.user.id, parseFloat(amount), screenshotUrl);
    res.status(201).json(payment);
  } catch (error) {
    next(error);
  }
});

// Auth: get current user's payment history
router.get('/payments', authMiddleware, async (req, res, next) => {
  try {
    const payments = await paymentService.getUserPayments(req.user.id);
    res.json(payments);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
