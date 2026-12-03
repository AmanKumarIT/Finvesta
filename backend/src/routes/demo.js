// Demo control panel API — mounted ONLY when DEMO_MODE=true.
// server.js does not even require this file outside the demo deployment, and
// every service method behind it calls assertDemo() as a second, independent
// gate. These endpoints mint money, so they get two locks and a key, not one.

const express = require('express');
const demoService = require('../services/DemoService');
const demoClock = require('../utils/demoClock');

const router = express.Router();

// Shared secret for the control panel. Set DEMO_KEY in the demo environment;
// if it is unset every mutating call is refused rather than left open, so a
// misconfigured deploy fails closed.
const DEMO_KEY = process.env.DEMO_KEY || '';

function requireKey(req, res, next) {
  if (!demoClock.isDemo()) {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  if (!DEMO_KEY) {
    return res.status(503).json({
      success: false,
      message: 'DEMO_KEY is not configured on this deployment.',
    });
  }
  // Header only. A key in the query string ends up in access logs, browser
  // history and referrers — and this key mints money.
  const given = req.get('x-demo-key') || '';
  if (given !== DEMO_KEY) {
    return res.status(401).json({ success: false, message: 'Invalid demo key' });
  }
  return next();
}

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (err) {
    next(err);
  }
};

// Clock + account + live 3X status. Everything the panel renders.
router.get('/state', requireKey, wrap(() => demoService.state()));

// Create the demo member if it does not exist yet.
router.post('/account', requireKey, wrap(async () => {
  await demoService.ensureAccount();
  return demoService.state();
}));

// Add demo money as a real investment.
// body: { amount, age_days? }  age_days back-dates the top-up and replays the
// ROI it would have earned, so any point of a 300-day cycle can be shown.
router.post('/topup', requireKey, wrap((req) => demoService.topUp(
  Number(req.body?.amount),
  // Capped at 365: ageing further would date the deposit before the
  // 2026-09-01 cap cutoff that DEMO_EPOCH sits one year after, and the account
  // would have to be back-dated across it into the LEGACY cohort.
  Math.max(0, Math.min(365, Number(req.body?.age_days) || 0))
)));

// Run a payout cycle now rather than waiting for the next tick.
router.post('/tick', requireKey, wrap(() => demoService.tick()));

// Wipe the demo account and start clean.
router.post('/reset', requireKey, wrap(() => demoService.reset()));

module.exports = router;
