const crypto = require('crypto');

// HMAC protocol for TFG ↔ TFG-E-commerce server-to-server calls
// Both directions (Store→TFG events/link-exchange, TFG→Store reconciliation)
// sign the same canonical representation:
//
//   canonical = METHOD \n PATH \n TIMESTAMP_MS \n EVENT_ID \n sha256hex(rawBody)
//   signature = hex( HMAC-SHA256( canonical, secret[keyId] ) )
//
// carried in headers:
//   x-tfg-key-id, x-tfg-timestamp (unix ms), x-tfg-event-id, x-tfg-signature
//
// Rules, all deliberate:
//   * FAIL CLOSED — no configured keys means every signed endpoint refuses
//     (503), the opposite of the Resend webhook's fail-open. Money-bearing
//     events may never be accepted unauthenticated.
//   * raw-body hash — the signature is computed over exact bytes BEFORE any
//     JSON parsing, so the routes must be mounted ahead of express.json().
//   * ±5 minute freshness window on the timestamp.
//   * constant-time comparison (crypto.timingSafeEqual).
//   * key ring "id:secret[,id2:secret2]" in COMMERCE_HMAC_KEYS supports
//     rotation: keep the old key in the ring while the peer moves to the new
//     one, then drop it. Separate values per environment, Railway-managed.
//   * replay protection is NOT here — it is the CommerceInboxEvent primary
//     key (event id), which survives restarts. This layer only proves origin
//     and integrity.
//
// The MIRROR of this file lives in the Store repo (backend/src/lib/tfgHmac.ts)
// and must produce byte-identical canonicals. Change them together or not at
// all.

const FRESHNESS_WINDOW_MS = 5 * 60 * 1000;

/** Parse COMMERCE_HMAC_KEYS into { keyId: secret }. Empty object when unset. */
function keyRing() {
  const raw = String(process.env.COMMERCE_HMAC_KEYS || '').trim();
  if (!raw) return {};
  const ring = {};
  for (const pair of raw.split(',')) {
    const idx = pair.indexOf(':');
    if (idx <= 0) continue;
    const id = pair.slice(0, idx).trim();
    const secret = pair.slice(idx + 1).trim();
    if (id && secret.length >= 16) ring[id] = secret;
  }
  return ring;
}

function isConfigured() {
  return Object.keys(keyRing()).length > 0;
}

function canonical(method, path, timestampMs, eventId, rawBody) {
  const bodyHash = crypto
    .createHash('sha256')
    .update(rawBody || Buffer.alloc(0))
    .digest('hex');
  return [String(method).toUpperCase(), path, String(timestampMs), eventId, bodyHash].join('\n');
}

/**
 * Sign an outbound request (used by the reconciliation client).
 * @returns {{ 'x-tfg-key-id', 'x-tfg-timestamp', 'x-tfg-event-id', 'x-tfg-signature' }}
 */
function signRequest(method, path, rawBody, eventId = crypto.randomUUID()) {
  const ring = keyRing();
  const keyId = Object.keys(ring)[0];
  if (!keyId) {
    const err = new Error('COMMERCE_HMAC_KEYS is not configured');
    err.status = 503;
    err.code = 'COMMERCE_HMAC_UNCONFIGURED';
    throw err;
  }
  const ts = Date.now();
  const sig = crypto
    .createHmac('sha256', ring[keyId])
    .update(canonical(method, path, ts, eventId, rawBody))
    .digest('hex');
  return {
    'x-tfg-key-id': keyId,
    'x-tfg-timestamp': String(ts),
    'x-tfg-event-id': eventId,
    'x-tfg-signature': sig,
  };
}

/**
 * Verify an inbound signed request. Never throws — returns a verdict the route
 * turns into 503/401 without leaking which check failed beyond the code.
 *
 * @param {import('express').Request} req  (mounted with express.raw)
 * @param {Buffer} rawBody
 * @returns {{ok: true, eventId: string} | {ok: false, status: number, code: string}}
 */
function verifyRequest(req, rawBody) {
  const ring = keyRing();
  if (Object.keys(ring).length === 0) {
    return { ok: false, status: 503, code: 'COMMERCE_HMAC_UNCONFIGURED' };
  }

  const keyId = String(req.headers['x-tfg-key-id'] || '');
  const tsRaw = String(req.headers['x-tfg-timestamp'] || '');
  const eventId = String(req.headers['x-tfg-event-id'] || '');
  const sigHex = String(req.headers['x-tfg-signature'] || '');

  if (!keyId || !tsRaw || !eventId || !sigHex) {
    return { ok: false, status: 401, code: 'SIGNATURE_HEADERS_MISSING' };
  }

  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > FRESHNESS_WINDOW_MS) {
    return { ok: false, status: 401, code: 'SIGNATURE_STALE' };
  }

  const secret = ring[keyId];
  if (!secret) {
    return { ok: false, status: 401, code: 'SIGNATURE_UNKNOWN_KEY' };
  }

  // Path without query string, exactly what the sender signed.
  const path = (req.originalUrl || req.url || '').split('?')[0];
  const expected = crypto
    .createHmac('sha256', secret)
    .update(canonical(req.method, path, ts, eventId, rawBody))
    .digest('hex');

  let sigBuf;
  let expBuf;
  try {
    sigBuf = Buffer.from(sigHex, 'hex');
    expBuf = Buffer.from(expected, 'hex');
  } catch {
    return { ok: false, status: 401, code: 'SIGNATURE_INVALID' };
  }
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, status: 401, code: 'SIGNATURE_INVALID' };
  }

  return { ok: true, eventId };
}

module.exports = { keyRing, isConfigured, canonical, signRequest, verifyRequest, FRESHNESS_WINDOW_MS };
