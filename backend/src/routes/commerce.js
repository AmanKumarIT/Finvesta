const express = require('express');
const router = express.Router();

const { verifyRequest } = require('../utils/commerceHmac');
const commerceInboxService = require('../services/CommerceInboxService');
const commerceLinkService = require('../services/CommerceLinkService');

// Server-to-server endpoints for TFG-E-commerce. HMAC-signed, raw-body,
// mounted in server.js BEFORE express.json() (same reason as /api/webhooks:
// the signature covers exact bytes).
//
// FAIL CLOSED: with COMMERCE_HMAC_KEYS unset every route answers 503 and
// nothing is ever accepted unauthenticated — deliberately the opposite of the
// Resend webhook's fail-open, because these payloads move qualification state
// that gates real money.
//
// Rate limiting: the global /api limiter applies (mounted earlier in
// server.js), which is plenty for one trusted producer; per-IP starvation is
// not a concern for signed traffic that fails cheaply on signature.

function rawBody() {
  return express.raw({ type: '*/*', limit: '1mb' });
}

function verified(req, res) {
  const verdict = verifyRequest(req, req.body);
  if (!verdict.ok) {
    if (verdict.status === 503) {
      console.warn('[COMMERCE] Request refused: COMMERCE_HMAC_KEYS not configured (fail closed).');
    } else {
      console.warn(`[COMMERCE] Request refused: ${verdict.code} ip=${req.ip}`);
    }
    res.status(verdict.status).json({ error: 'refused', code: verdict.code });
    return null;
  }
  return verdict;
}

function parseJson(req, res) {
  try {
    return JSON.parse(req.body.toString('utf8') || '{}');
  } catch {
    res.status(400).json({ error: 'invalid json', code: 'INVALID_JSON' });
    return null;
  }
}

// POST /api/commerce/events — the qualification-snapshot inbox.
router.post('/events', rawBody(), async (req, res, next) => {
  try {
    const verdict = verified(req, res);
    if (!verdict) return;
    const event = parseJson(req, res);
    if (!event) return;

    const result = await commerceInboxService.applyEvent(event, { headerEventId: verdict.eventId });
    return res.status(result.http).json(result.body);
  } catch (err) {
    // Schema violations are 400 (the Store logs and parks them); anything else
    // bubbles as 5xx so the Store outbox retries.
    next(err);
  }
});

// POST /api/commerce/link/exchange — one-time link-token exchange.
router.post('/link/exchange', rawBody(), async (req, res, next) => {
  try {
    const verdict = verified(req, res);
    if (!verdict) return;
    const body = parseJson(req, res);
    if (!body) return;

    const result = await commerceLinkService.exchange(body);
    return res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
