const express = require('express');
const router = express.Router();
const promotionService = require('../services/PromotionService');
const { authMiddleware } = require('../middleware/auth');

router.use(authMiddleware);

router.get('/today', async (req, res, next) => {
  try {
    const promo = await promotionService.getTodayForUser(req.user.id);
    res.json({ success: true, data: promo });
  } catch (error) {
    next(error);
  }
});

router.post('/:id/dismiss', async (req, res, next) => {
  try {
    await promotionService.dismissForToday(req.user.id, req.params.id);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.post('/:id/hide-forever', async (req, res, next) => {
  try {
    await promotionService.hideForever(req.user.id, req.params.id);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
