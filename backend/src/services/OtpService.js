const crypto = require('crypto');
const bcrypt = require('bcrypt');
const prisma = require('../config/database');
const emailService = require('./EmailService');
const AppError = require('../utils/AppError');

const OTP_LENGTH = 6;
const OTP_TTL_MINUTES = 5;
const OTP_BCRYPT_ROUNDS = 10;
const MAX_ATTEMPTS = 3;
// Send-rate policy: a short 5-second cooldown between consecutive sends, with
// a hard cap of 5 sends per rolling 30-second window. After 5 are spent the
// user must wait until the oldest of those 5 ages out (≤30 s).
//
// Worst-case email volume per user: ~1 send / 6 s sustained = ~600/hour.
// This is well under Resend's per-second API limit (2/s free, 10/s paid) at
// the platform level for one user, but bear in mind Resend's daily quota
// (100/day on free tier) — a single abusive account can drain it quickly.
// The DB-level check below is authoritative across cluster workers; the
// in-memory express-rate-limit in otpRateLimiter.js is per-worker and only
// serves as an early speed-bump.
const RATE_LIMIT_WINDOW_MS = 30 * 1000;
const RATE_LIMIT_MAX_SENDS = 5;
const RESEND_COOLDOWN_SECONDS = 5;

const STATUS = {
  PENDING: 'PENDING',
  VERIFIED: 'VERIFIED',
  EXPIRED: 'EXPIRED',
  LOCKED: 'LOCKED',
  CONSUMED: 'CONSUMED',
  SUPERSEDED: 'SUPERSEDED',
};

function audit(userId, action, metadata, ip) {
  // Lightweight structured log; real audit table can replace this later.
  try {
    console.log(
      `[OTP_AUDIT] ${new Date().toISOString()} action=${action} user=${userId || '-'} ip=${ip || '-'} meta=${JSON.stringify(metadata || {})}`
    );
  } catch (_) {
    // Never let audit logging crash a request.
  }
}

class OtpService {
  generateSecureOtp() {
    const max = Math.pow(10, OTP_LENGTH);
    const raw = crypto.randomInt(0, max);
    return raw.toString().padStart(OTP_LENGTH, '0');
  }

  async enforceRateLimit(userId, type) {
    const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MS);
    const recent = await prisma.otp.findMany({
      where: { user_id: userId, type, created_at: { gte: windowStart } },
      orderBy: { created_at: 'asc' },
      take: RATE_LIMIT_MAX_SENDS,
      select: { created_at: true },
    });
    if (recent.length >= RATE_LIMIT_MAX_SENDS) {
      // The oldest of the 5 ages out first — that's when a slot frees up.
      const oldest = recent[0].created_at;
      const freeAt = oldest.getTime() + RATE_LIMIT_WINDOW_MS;
      const waitMs = Math.max(0, freeAt - Date.now());
      const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
      throw new AppError(
        `You have used all ${RATE_LIMIT_MAX_SENDS} OTP requests. Please try again in ${waitSec} second${waitSec === 1 ? '' : 's'}.`,
        429
      );
    }
  }

  async enforceResendCooldown(userId, type) {
    const cooldownStart = new Date(
      Date.now() - RESEND_COOLDOWN_SECONDS * 1000
    );
    const recentOtp = await prisma.otp.findFirst({
      where: { user_id: userId, type, created_at: { gte: cooldownStart } },
      orderBy: { created_at: 'desc' },
    });
    if (recentOtp) {
      const waitMs =
        recentOtp.created_at.getTime() +
        RESEND_COOLDOWN_SECONDS * 1000 -
        Date.now();
      const waitSec = Math.max(1, Math.ceil(waitMs / 1000));
      throw new AppError(
        `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting a new OTP.`,
        429
      );
    }
  }

  async lockOtp(otpId, userId, type, ip) {
    await prisma.otp.update({
      where: { id: otpId },
      data: { status: STATUS.LOCKED },
    });
    audit(userId, 'OTP_LOCKED', { otpId, type }, ip);
  }

  async sendOtp({ userId, userEmail, type, ip, payload, emailDetails }) {
    // Fail fast while the email provider is known-down. Without this the
    // request would still burn a bcrypt hash, an OTP INSERT and a DELETE
    // (see the rollback below) before discovering the send is impossible —
    // and because that rollback erases the row, the two DB-backed caps above
    // would let the user retry instantly, forever. See the breaker notes in
    // EmailService.
    emailService.assertCanSend();

    await this.enforceRateLimit(userId, type);
    await this.enforceResendCooldown(userId, type);

    // Supersede any pending OTPs of same type for this user
    await prisma.otp.updateMany({
      where: { user_id: userId, type, status: STATUS.PENDING },
      data: { status: STATUS.SUPERSEDED },
    });

    const plainOtp = this.generateSecureOtp();
    const hashedOtp = await bcrypt.hash(plainOtp, OTP_BCRYPT_ROUNDS);

    const otp = await prisma.otp.create({
      data: {
        user_id: userId,
        type,
        hashed_otp: hashedOtp,
        payload: payload || null,
        expires_at: new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000),
        max_attempts: MAX_ATTEMPTS,
        request_ip: ip || null,
        status: STATUS.PENDING,
      },
    });

    // Build a referenceId visible in email + frontend (uses real OTP id suffix)
    const referenceId = '#WD-' + otp.id.replace(/-/g, '').slice(0, 8).toUpperCase();
    const fullDetails = emailDetails
      ? { ...emailDetails, referenceId }
      : { referenceId };

    try {
      await emailService.sendOtpEmail(userEmail, plainOtp, type, fullDetails);
    } catch (sendErr) {
      // Email send failed — roll back the OTP row so it doesn't count against
      // the user's 5-per-30-seconds budget. The user can retry immediately
      // (subject to the 5s cooldown, which is reset by the row deletion).
      try {
        await prisma.otp.delete({ where: { id: otp.id } });
      } catch (delErr) {
        console.error('Failed to roll back OTP row after email failure:', delErr.message);
      }
      throw sendErr;
    }

    audit(userId, 'OTP_SENT', { otpId: otp.id, type }, ip);

    return {
      otpId: otp.id,
      expiresAt: otp.expires_at,
      ttlSeconds: OTP_TTL_MINUTES * 60,
      resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
    };
  }

  async verifyOtp({ userId, type, plainOtp, ip }) {
    const otp = await prisma.otp.findFirst({
      where: { user_id: userId, type, status: STATUS.PENDING },
      orderBy: { created_at: 'desc' },
    });

    if (!otp) {
      audit(userId, 'OTP_VERIFY_NO_ACTIVE', { type }, ip);
      throw new AppError(
        'No active OTP found. Please request a new one.',
        400
      );
    }

    // Expiry check FIRST — never burn an attempt on an expired OTP
    if (new Date() > otp.expires_at) {
      await prisma.otp.update({
        where: { id: otp.id },
        data: { status: STATUS.EXPIRED },
      });
      audit(userId, 'OTP_EXPIRED', { otpId: otp.id, type }, ip);
      throw new AppError(
        'OTP has expired. Please request a new one.',
        410
      );
    }

    if (otp.attempts >= otp.max_attempts) {
      await this.lockOtp(otp.id, userId, type, ip);
      throw new AppError(
        'OTP locked due to too many failed attempts. Please request a new one.',
        429
      );
    }

    const isValid = await bcrypt.compare(plainOtp, otp.hashed_otp);

    if (!isValid) {
      // Atomic increment — safe under concurrent wrong-code submissions.
      // Without `increment`, two parallel verifies would each read attempts=N
      // and both write N+1, undercounting failures by 1.
      const updated = await prisma.otp.update({
        where: { id: otp.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true, max_attempts: true, status: true },
      });
      const willLock = updated.attempts >= updated.max_attempts;
      if (willLock && updated.status !== STATUS.LOCKED) {
        await prisma.otp.update({
          where: { id: otp.id },
          data: { status: STATUS.LOCKED },
        });
      }
      audit(
        userId,
        willLock ? 'OTP_LOCKED' : 'OTP_FAILED_ATTEMPT',
        { otpId: otp.id, attempts: updated.attempts, type },
        ip
      );
      if (willLock) {
        throw new AppError(
          `OTP locked after ${MAX_ATTEMPTS} failed attempts. Please request a new one.`,
          429
        );
      }
      const remaining = Math.max(0, updated.max_attempts - updated.attempts);
      throw new AppError(
        `Invalid OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
        401
      );
    }

    const updated = await prisma.otp.update({
      where: { id: otp.id },
      data: { status: STATUS.VERIFIED },
    });

    audit(userId, 'OTP_VERIFIED', { otpId: otp.id, type }, ip);
    return updated;
  }

  /**
   * Inside a Prisma interactive transaction, mark a VERIFIED otp as CONSUMED
   * with a row-level lock. The provided callback receives the OTP record and
   * the transaction client, and returns the result that will be returned to
   * the caller. The OTP and the callback's writes commit atomically.
   */
  async consumeWithCallback({ userId, otpId, type, callback }) {
    try {
      return await prisma.$transaction(async (tx) => {
        // Row-level lock — concurrent attempts to consume the same OTP block here
        const rows = await tx.$queryRaw`
          SELECT * FROM otps
          WHERE id = ${otpId}
            AND user_id = ${userId}
            AND type = ${type}
            AND status = 'VERIFIED'
          FOR UPDATE NOWAIT
        `;

        if (!rows || rows.length === 0) {
          throw new AppError(
            'OTP is invalid or has already been used. Please re-verify.',
            409
          );
        }

        // Mark CONSUMED — terminal state
        await tx.otp.update({
          where: { id: otpId },
          data: { status: STATUS.CONSUMED },
        });

        const otpRecord = rows[0];
        return callback(tx, otpRecord);
      }, {
        timeout: 15000,
        isolationLevel: 'Serializable',
      });
    } catch (err) {
      // FOR UPDATE NOWAIT raises Postgres SQLSTATE 55P03 (lock_not_available)
      // when a parallel consume already holds the row. Prisma surfaces it as
      // P2010 with the original code in `meta.code`. Translate to a clean 409
      // instead of letting it bubble as 500.
      const meta = err && err.meta ? err.meta : {};
      const msg = err && err.message ? err.message : '';
      const isLockFail =
        (err && err.code === 'P2010' && meta.code === '55P03') ||
        /could not obtain lock/i.test(msg);
      if (isLockFail) {
        throw new AppError(
          'This withdrawal is already being processed. Please wait a moment.',
          409
        );
      }
      throw err;
    }
  }
}

module.exports = new OtpService();
module.exports.STATUS = STATUS;
