const crypto = require('crypto');
const prisma = require('../config/database');

// Account linking: TFG (JWT identity) ↔ TFG-E-commerce (Firebase identity)
// The two platforms share no user identifier, and email/phone matching is
// forbidden (it proves nothing and silently merges strangers). Control of BOTH
// accounts is proven instead:
//
//   1. The signed-in TFG member asks for a link token here. Only its sha-256
//      hash is stored; the raw token rides a deep link to the Store.
//   2. The member opens that link signed in with Firebase on the Store.
//   3. The Store backend calls TFG server-to-server (HMAC, raw body) with the
//      token + its own immutable user id.
//   4. `exchange` claims the token atomically and writes the one-to-one
//      EcommerceLink. The unique constraints ARE the anti-abuse rule: one
//      Store account can never activate a second TFG account, and vice versa.
//
// A token is 10 minutes, single-use, and issuing a new one voids any unused
// predecessors, so a member always holds at most one live token.

const TOKEN_TTL_MS = 10 * 60 * 1000;

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

class CommerceLinkService {
  /**
   * Mint a fresh link token for a member. Returns the raw token exactly once —
   * it is never stored or logged.
   */
  async issueToken(userId) {
    const raw = crypto.randomBytes(32).toString('base64url');
    const correlationId = crypto.randomUUID();

    await prisma.$transaction(async (tx) => {
      const existing = await tx.ecommerceLink.findUnique({
        where: { user_id: userId },
        select: { status: true },
      });
      if (existing?.status === 'ACTIVE') {
        throw Object.assign(
          new Error('This account is already linked to a Store account.'),
          { status: 409, code: 'ALREADY_LINKED', isOperational: true }
        );
      }
      // Void unused predecessors rather than deleting them — the row is the
      // audit that a token was issued.
      await tx.linkToken.updateMany({
        where: { user_id: userId, used_at: null },
        data: { used_at: new Date(0) }, // epoch = "voided, never exchanged"
      });
      await tx.linkToken.create({
        data: {
          token_hash: hashToken(raw),
          user_id: userId,
          correlation_id: correlationId,
          expires_at: new Date(Date.now() + TOKEN_TTL_MS),
        },
      });
    });

    const storeUrl = (process.env.STORE_FRONTEND_URL || 'https://thefuturegrow.shop').replace(/\/$/, '');
    return {
      url: `${storeUrl}/link-tfg?token=${raw}`,
      expires_in_seconds: TOKEN_TTL_MS / 1000,
      correlation_id: correlationId,
    };
  }

  /**
   * Server-to-server exchange, called by the Store backend (HMAC-verified in
   * the route). Claims the token atomically, writes the link, and returns what
   * the Store needs for its confirmation screen.
   *
   * It deliberately returns NO shopping progress any more: shopping no longer
   * activates anything, so there is no progress for the Store to render.
   */
  async exchange({ token, ecom_user_id, ecom_firebase_uid, correlation_id }) {
    const rawToken = String(token || '');
    const ecomUserId = String(ecom_user_id || '').trim();
    if (!rawToken || !ecomUserId) {
      throw Object.assign(new Error('token and ecom_user_id are required'), { status: 400 });
    }

    return prisma.$transaction(async (tx) => {
      // Atomic claim: exactly one concurrent exchange can flip used_at.
      const now = new Date();
      const tokenRow = await tx.linkToken.findUnique({
        where: { token_hash: hashToken(rawToken) },
        select: { id: true, user_id: true, correlation_id: true },
      });
      const claimed = tokenRow
        ? await tx.linkToken.updateMany({
            where: { id: tokenRow.id, used_at: null, expires_at: { gt: now } },
            data: { used_at: now },
          })
        : { count: 0 };

      if (claimed.count !== 1) {
        throw Object.assign(
          new Error('This linking token is invalid, expired, or already used. Ask the member to generate a fresh link.'),
          { status: 410, code: 'LINK_TOKEN_INVALID', isOperational: true }
        );
      }

      let link;
      try {
        link = await tx.ecommerceLink.create({
          data: {
            user_id: tokenRow.user_id,
            ecom_user_id: ecomUserId,
            ecom_firebase_uid: ecom_firebase_uid ? String(ecom_firebase_uid) : null,
            correlation_id: correlation_id || tokenRow.correlation_id,
          },
        });
      } catch (e) {
        if (e.code === 'P2002') {
          // One of the two unique constraints fired: either this TFG account or
          // this Store account is already linked. A conflict is a support case,
          // never a silent merge.
          throw Object.assign(
            new Error('One of these accounts is already linked. Contact support to review the existing link.'),
            { status: 409, code: 'LINK_CONFLICT', isOperational: true }
          );
        }
        throw e;
      }

      await tx.activationEvent.create({
        data: {
          user_id: tokenRow.user_id,
          kind: 'LINK_CREATED',
          correlation_id: link.correlation_id,
          meta: { ecom_user_id: ecomUserId },
        },
      });

      const member = await tx.user.findUnique({
        where: { id: tokenRow.user_id },
        select: { id: true, full_name: true, referral_code: true },
      });

      console.log(
        `[COMMERCE_LINK] Linked tfg_user=${tokenRow.user_id} ecom_user=${ecomUserId} corr=${link.correlation_id}`
      );

      return {
        tfg_user_id: member.id,
        member_name: member.full_name,
        referral_code: member.referral_code,
        correlation_id: link.correlation_id,
      };
    });
  }

  /** Admin: revoke a link (support workflow). Keeps the row for audit. */
  async revoke(userId, { reason, actorId }) {
    const trimmed = String(reason || '').trim();
    if (!trimmed) {
      throw Object.assign(new Error('A reason is required to revoke a link'), { status: 400 });
    }
    return prisma.$transaction(async (tx) => {
      const link = await tx.ecommerceLink.findUnique({ where: { user_id: userId } });
      if (!link || link.status !== 'ACTIVE') {
        throw Object.assign(new Error('No active link to revoke'), { status: 404 });
      }
      const updated = await tx.ecommerceLink.update({
        where: { user_id: userId },
        data: { status: 'REVOKED', revoked_at: new Date(), revoked_by: actorId, revoke_reason: trimmed },
      });
      await tx.activationEvent.create({
        data: {
          user_id: userId,
          kind: 'LINK_REVOKED',
          reason: trimmed,
          actor_id: actorId,
          meta: { ecom_user_id: link.ecom_user_id },
        },
      });
      return updated;
    });
  }
}

module.exports = new CommerceLinkService();
