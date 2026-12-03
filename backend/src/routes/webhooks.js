const express = require('express');
const crypto = require('crypto');
const prisma = require('../config/database');

const router = express.Router();

const FIVE_MINUTES_MS = 5 * 60 * 1000;

// Resend uses Svix for webhook signing. Verification:
//   signedPayload = `${svix-id}.${svix-timestamp}.${rawBody}`
//   expected      = base64( HMAC-SHA256( signedPayload, secret_bytes ) )
// secret is `whsec_<base64>`; we strip the prefix then base64-decode to get the
// key bytes. The header may carry multiple signatures (e.g. "v1,sigA v1,sigB"),
// any one matching is fine — that's how Svix supports secret rotation.
function verifySvixSignature(rawBody, headers, secret) {
  const svixId = headers['svix-id'];
  const svixTs = headers['svix-timestamp'];
  const svixSigHeader = headers['svix-signature'];

  if (!svixId || !svixTs || !svixSigHeader) return false;

  const tsSec = parseInt(svixTs, 10);
  if (!Number.isFinite(tsSec)) return false;
  if (Math.abs(Date.now() - tsSec * 1000) > FIVE_MINUTES_MS) return false;

  let secretBytes;
  try {
    const b64 = secret.startsWith('whsec_') ? secret.slice(6) : secret;
    secretBytes = Buffer.from(b64, 'base64');
  } catch {
    return false;
  }

  const signedPayload = `${svixId}.${svixTs}.${rawBody.toString('utf8')}`;
  const expected = crypto
    .createHmac('sha256', secretBytes)
    .update(signedPayload, 'utf8')
    .digest('base64');
  const expectedBuf = Buffer.from(expected, 'base64');

  const candidates = svixSigHeader.split(' ');
  for (const c of candidates) {
    const [version, sig] = c.split(',');
    if (version !== 'v1' || !sig) continue;
    try {
      const sigBuf = Buffer.from(sig, 'base64');
      if (sigBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(sigBuf, expectedBuf)) {
        return true;
      }
    } catch {
      // fall through to next candidate
    }
  }
  return false;
}

// Map Resend event types to our short event_type column values.
function normalizeEventType(t) {
  if (!t) return 'unknown';
  // Examples: "email.sent", "email.delivered", "email.opened",
  // "email.clicked", "email.bounced", "email.complained", "email.delivery_delayed"
  return String(t).replace(/^email\./, '');
}

router.post(
  '/resend',
  // express.raw at the route level — we need the unparsed body to verify the
  // HMAC signature. The global express.json() middleware is mounted AFTER this
  // route in server.js, so JSON parsing won't have eaten the body yet.
  express.raw({ type: '*/*', limit: '1mb' }),
  async (req, res) => {
    try {
      const rawBody = req.body; // Buffer thanks to express.raw
      const secret = process.env.RESEND_WEBHOOK_SECRET;

      if (secret) {
        const ok = verifySvixSignature(rawBody, req.headers, secret);
        if (!ok) {
          console.warn(
            `[RESEND_WEBHOOK] signature verification failed from ip=${req.ip}`
          );
          return res.status(401).json({ error: 'invalid signature' });
        }
      } else {
        console.warn(
          '[RESEND_WEBHOOK] RESEND_WEBHOOK_SECRET not set — accepting event without verification. Set the secret to enable signing.'
        );
      }

      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch (e) {
        return res.status(400).json({ error: 'invalid json' });
      }

      const eventType = normalizeEventType(event.type);
      const data = event.data || {};

      // Recipient is usually `data.to` (array or string). Take the first.
      let recipient = '';
      if (Array.isArray(data.to)) recipient = data.to[0] || '';
      else if (typeof data.to === 'string') recipient = data.to;
      else if (typeof data.email === 'string') recipient = data.email;

      const headerObj = data.headers || {};
      // Resend includes our custom headers (e.g. X-Entity-Ref-ID) back in
      // event payloads when available. Look in a couple of shapes since the
      // exact field varies by event type.
      let referenceId = null;
      if (Array.isArray(headerObj)) {
        const h = headerObj.find(
          (x) => String(x.name).toLowerCase() === 'x-entity-ref-id'
        );
        if (h) referenceId = h.value;
      } else if (headerObj && typeof headerObj === 'object') {
        referenceId =
          headerObj['x-entity-ref-id'] ||
          headerObj['X-Entity-Ref-ID'] ||
          null;
      }

      const occurredAt = event.created_at
        ? new Date(event.created_at)
        : new Date();

      await prisma.emailEvent.create({
        data: {
          email_id: data.email_id || data.id || null,
          event_type: eventType,
          recipient: recipient || 'unknown',
          subject: data.subject || null,
          reference_id: referenceId,
          bounce_type: data.bounce?.type || null,
          reason: data.bounce?.message || data.reason || null,
          raw: event,
          occurred_at: Number.isFinite(occurredAt.getTime()) ? occurredAt : new Date(),
        },
      });

      console.log(
        `[RESEND_WEBHOOK] event=${eventType} to=${recipient} ref=${referenceId || '-'}`
      );

      return res.status(200).json({ ok: true });
    } catch (err) {
      // Never 500 to Resend — they'll retry indefinitely. Log and ack.
      console.error('[RESEND_WEBHOOK] handler error:', err.message);
      return res.status(200).json({ ok: false, error: 'logged' });
    }
  }
);

module.exports = router;
