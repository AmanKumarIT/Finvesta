const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const prisma = require('../config/database');
const withdrawalService = require('../services/WithdrawalService');
const otpService = require('../services/OtpService');
const capService = require('../services/CapService');
const activationService = require('../services/ActivationService');
const withdrawalReactivationService = require('../services/WithdrawalReactivationService');
const investmentService = require('../services/InvestmentService');
const { authMiddleware } = require('../middleware/auth');
const { otpSendLimiter, otpVerifyLimiter } = require('../middleware/otpRateLimiter');
const AppError = require('../utils/AppError');
const { adminChargeFor } = require('../utils/withdrawalFee');

const OTP_TYPE_WITHDRAWAL = 'WITHDRAWAL';
const WITHDRAWAL_TOKEN_TTL_SECONDS = 3 * 60;

// Hash the bearer token with sha-256 before storing. Short-lived (3 min) so
// bcrypt is overkill; sha-256 keeps lookups fast and DB leaks safe.
function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// helpers
function getIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') return forwarded.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return email || '';
  const [local, domain] = email.split('@');
  const visible = local.slice(0, 1);
  const masked = '*'.repeat(Math.max(local.length - 1, 3));
  return `${visible}${masked}@${domain}`;
}

function fmtINR(value) {
  const n = Number(value || 0);
  return '₹ ' + n.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function initialsOf(name) {
  const parts = String(name || 'User').trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return parts[0].slice(0, 2).toUpperCase();
}

function validateAmount(value, fieldName, { allowZero = false } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new AppError(`${fieldName} must be a valid number`, 400);
  }
  if (allowZero ? n < 0 : n <= 0) {
    throw new AppError(`${fieldName} must be ${allowZero ? 'non-negative' : 'positive'}`, 400);
  }
  if (n > 100000000) {
    throw new AppError(`${fieldName} exceeds maximum allowed (10 crore)`, 400);
  }
  return n;
}

function buildEmailDetailsForSingle({ user, walletType, amount }) {
  const walletLabels = {
    PRINCIPAL: 'Principal Wallet',
    ROI: 'ROI Wallet',
    REFERRAL: 'Referral Wallet',
  };
  const { admin_charge: adminCharge, net_amount: netAmount } = adminChargeFor(walletType, amount);
  return {
    amount: fmtINR(amount),
    walletType: walletLabels[walletType] || walletType,
    requestedAt: new Date().toLocaleString('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
    userName: user.full_name || 'Valued Member',
    userInitials: initialsOf(user.full_name),
    adminCharge: fmtINR(adminCharge),
    netAmount: fmtINR(netAmount),
  };
}

function buildEmailDetailsForCombined({ user, roiAmount, referralAmount }) {
  const total = roiAmount + referralAmount;
  // Both legs are income, so the charge on the total equals the two per-leg charges.
  const { admin_charge: adminCharge, net_amount: net } = adminChargeFor('ROI', total);
  return {
    amount: fmtINR(total),
    walletType: 'ROI + Referral (Combined)',
    requestedAt: new Date().toLocaleString('en-IN', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }),
    userName: user.full_name || 'Valued Member',
    userInitials: initialsOf(user.full_name),
    adminCharge: fmtINR(adminCharge),
    netAmount: fmtINR(net),
  };
}

// ROUTES

router.get('/reactivation-status', authMiddleware, async (req, res, next) => {
  try {
    // Member view: no `exempt` flag (an admin exemption reads as plain allowed).
    res.json(await withdrawalReactivationService.getMemberStatus(prisma, req.user.id));
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/withdrawals/send-otp
 * Body: either single { wallet_type, amount, upi_id }
 *       or combined  { roi_amount, referral_amount, upi_id, mode: 'COMBINED' }
 * Sends OTP to user's email, stores requested payload in OTP record.
 */
router.post('/send-otp', authMiddleware, otpSendLimiter, async (req, res, next) => {
  try {
    const ip = getIp(req);

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, email: true, full_name: true },
    });
    if (!user) throw new AppError('User not found', 404);

    // RENEWAL GATE, checked BEFORE the OTP is sent
    // WithdrawalService enforces this again inside the creating transaction,
    // which is where it is authoritative. Repeating it here is purely about
    // not making a frozen member sit through an email round-trip and an OTP
    // entry only to be refused at the last step. Structurally a no-op for the
    // legacy cohort, who can never hold an exhausted investment.
    const body = req.body || {};
    const isCombined = body.mode === 'COMBINED';
    const preWalletType = isCombined ? 'ROI' : String(body.wallet_type || '').trim();

    await capService.assertWithdrawalsUnfrozen(prisma, req.user.id, preWalletType);

    // FUTURE NOVA ₹10,000 GATE (income only), checked BEFORE the OTP is sent
    // Enforced again inside the creating transaction and at approval.
    await withdrawalReactivationService.assertAllowed(
      prisma, req.user.id, isCombined ? 'COMBINED' : preWalletType
    );

    // SHOPPING ACTIVATION GATE, checked BEFORE the OTP is sent
    // Same courtesy as the renewal gate above: a gated member should learn
    // they need to link/shop before sitting through an email round-trip, not
    // after. Authoritative enforcement lives in WithdrawalService (request AND
    // approval). Structurally a no-op for pre-cutoff registrations.
    await activationService.assertWithdrawalAllowed(prisma, req.user.id);

    // Same fail-fast courtesy for the principal rule: a member under the 3X cap
    // has no separate capital to withdraw (it is returned inside their daily
    // payout), so refuse before spending an OTP on a request the service will
    // reject anyway. Authoritative enforcement stays in WithdrawalService, both
    // at request time and again at approval. No-op for the legacy cohort.
    if (!isCombined && preWalletType === 'PRINCIPAL') {
      // No amount passed: this is only asking "is ANY principal withdrawable?",
      // so a mixed member with legacy principal gets their OTP and the exact
      // amount is enforced authoritatively inside the request transaction.
      await capService.assertPrincipalNotWithdrawable(prisma, req.user.id);
      // 200-day lock, before the OTP is spent. Enforced again at request and
      // at approval.
      await investmentService.assertPrincipalUnlocked(prisma, req.user.id);
    }

    let payload;
    let emailDetails;

    if (isCombined) {
      const upi_id = String(body.upi_id || '').trim();
      if (!upi_id) throw new AppError('UPI ID is required', 400);

      const roi_amount = body.roi_amount == null ? 0 : validateAmount(body.roi_amount, 'roi_amount', { allowZero: true });
      const referral_amount = body.referral_amount == null ? 0 : validateAmount(body.referral_amount, 'referral_amount', { allowZero: true });

      if (roi_amount === 0 && referral_amount === 0) {
        throw new AppError('At least one amount must be greater than 0', 400);
      }
      const total = roi_amount + referral_amount;
      if (total < 1000) {
        throw new AppError('Minimum combined withdrawal is ₹ 1,000', 400);
      }

      payload = {
        mode: 'COMBINED',
        roi_amount,
        referral_amount,
        upi_id,
      };
      emailDetails = buildEmailDetailsForCombined({
        user,
        roiAmount: roi_amount,
        referralAmount: referral_amount,
      });
    } else {
      const wallet_type = String(body.wallet_type || '').trim();
      const validTypes = ['PRINCIPAL', 'ROI', 'REFERRAL'];
      if (!validTypes.includes(wallet_type)) {
        throw new AppError('Invalid wallet type', 400);
      }
      const amount = validateAmount(body.amount, 'amount');
      const upi_id = String(body.upi_id || '').trim();
      if (!upi_id) throw new AppError('UPI ID is required', 400);
      if (amount < 1000) {
        throw new AppError('Minimum withdrawal is ₹ 1,000', 400);
      }

      payload = {
        mode: 'SINGLE',
        wallet_type,
        amount,
        upi_id,
      };
      emailDetails = buildEmailDetailsForSingle({
        user,
        walletType: wallet_type,
        amount,
      });
    }

    const result = await otpService.sendOtp({
      userId: user.id,
      userEmail: user.email,
      type: OTP_TYPE_WITHDRAWAL,
      ip,
      payload,
      emailDetails,
    });

    return res.json({
      success: true,
      message: `A 6-digit OTP has been sent to ${maskEmail(user.email)}. It expires in 5 minutes.`,
      masked_email: maskEmail(user.email),
      expires_in_seconds: result.ttlSeconds,
      resend_after_seconds: result.resendAfterSeconds,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/withdrawals/verify-otp
 * Body: { otp }
 * Verifies the OTP and returns a short-lived withdrawal_token bound to the OTP.
 */
router.post('/verify-otp', authMiddleware, otpVerifyLimiter, async (req, res, next) => {
  try {
    const ip = getIp(req);
    const otp = String(req.body?.otp || '').trim();

    if (!/^\d{6}$/.test(otp)) {
      throw new AppError('OTP must be exactly 6 digits', 400);
    }

    const verified = await otpService.verifyOtp({
      userId: req.user.id,
      type: OTP_TYPE_WITHDRAWAL,
      plainOtp: otp,
      ip,
    });

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + WITHDRAWAL_TOKEN_TTL_SECONDS * 1000);
    await prisma.otp.update({
      where: { id: verified.id },
      data: {
        verified_token_hash: hashToken(token),
        verified_token_expires_at: expiresAt,
      },
    });

    return res.json({
      success: true,
      message: 'OTP verified successfully. You may now submit your withdrawal.',
      withdrawal_token: token,
      expires_in_seconds: WITHDRAWAL_TOKEN_TTL_SECONDS,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/withdrawals
 * Body: { withdrawal_token }
 * Consumes the OTP and creates the withdrawal using the payload that was
 * stored at /send-otp time. The token is single-use.
 */
router.post('/', authMiddleware, async (req, res, next) => {
  try {
    const ip = getIp(req);
    const token = String(req.body?.withdrawal_token || '');
    if (!token) {
      throw new AppError(
        'OTP verification required. Please verify your OTP before submitting.',
        401
      );
    }

    const otpRow = await prisma.otp.findFirst({
      where: {
        verified_token_hash: hashToken(token),
        user_id: req.user.id,
        type: OTP_TYPE_WITHDRAWAL,
        status: 'VERIFIED',
      },
      select: { id: true, verified_token_expires_at: true },
    });

    if (!otpRow) {
      throw new AppError(
        'Invalid or expired withdrawal token. Please verify your OTP again.',
        401
      );
    }
    if (!otpRow.verified_token_expires_at || otpRow.verified_token_expires_at < new Date()) {
      throw new AppError(
        'Withdrawal token has expired. Please verify your OTP again.',
        401
      );
    }

    // Consume the OTP (FOR UPDATE NOWAIT) and run the withdrawal-create logic
    // inside the same transaction. Status transition VERIFIED -> CONSUMED
    // prevents reuse of the token, so we don't need a separate delete step.
    const result = await otpService.consumeWithCallback({
      userId: req.user.id,
      otpId: otpRow.id,
      type: OTP_TYPE_WITHDRAWAL,
      callback: async (tx, otpRecord) => {
        const payload = otpRecord.payload || {};

        if (payload.mode === 'COMBINED') {
          const result = await withdrawalService.requestCombinedWithdrawalTx(tx, req.user.id, {
            roi_amount: Number(payload.roi_amount || 0),
            referral_amount: Number(payload.referral_amount || 0),
            upi_id: String(payload.upi_id || ''),
          });
          // Link first created withdrawal to the OTP for audit trail
          if (result && result.length > 0) {
            await tx.withdrawal.update({
              where: { id: result[0].id },
              data: { otp_id: otpRecord.id },
            });
          }
          return result;
        }

        if (payload.mode === 'SINGLE') {
          const w = await withdrawalService.requestWithdrawalTx(tx, req.user.id, {
            wallet_type: String(payload.wallet_type || ''),
            amount: Number(payload.amount || 0),
            upi_id: String(payload.upi_id || ''),
          });
          await tx.withdrawal.update({
            where: { id: w.id },
            data: { otp_id: otpRecord.id },
          });
          return w;
        }

        throw new AppError(
          'Withdrawal payload was not stored properly. Please restart the request.',
          400
        );
      },
    });

    console.log(
      `[OTP_AUDIT] ${new Date().toISOString()} action=WITHDRAWAL_CREATED user=${req.user.id} ip=${ip} meta=${JSON.stringify({ resultType: Array.isArray(result) ? 'COMBINED' : 'SINGLE' })}`
    );

    // Never the admin-only `source` column (see toMemberWithdrawal).
    return res.status(201).json(
      Array.isArray(result) ? result.map(withdrawalService.toMemberWithdrawal) : withdrawalService.toMemberWithdrawal(result)
    );
  } catch (err) {
    next(err);
  }
});

/**
 * Legacy /combined endpoint — now disabled; kept so old clients get a clear
 * error pointing them at the new OTP flow.
 */
router.post('/combined', authMiddleware, (_req, res) => {
  return res.status(410).json({
    error:
      'Direct combined withdrawal is no longer supported. Use the OTP flow: POST /send-otp then POST /verify-otp then POST / with the withdrawal_token.',
  });
});

router.get('/', authMiddleware, async (req, res, next) => {
  try {
    const withdrawals = await withdrawalService.getUserWithdrawals(req.user.id);
    res.json(withdrawals);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
