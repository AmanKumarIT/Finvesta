const { Resend } = require('resend');
const AppError = require('../utils/AppError');

// Provider-outage circuit breaker
// Resend enforces a per-account DAILY send quota. Once exhausted, every
// subsequent call fails identically until the quota resets — but nothing in
// this stack applied backpressure for that case:
//
//   1. OtpService.sendOtp DELETES the OTP row when the send fails, so the
//      authoritative caps that read that table (5 sends / 30 s, and the 5 s
//      resend cooldown) both saw *no history* and allowed an instant retry.
//   2. otpSendLimiter sets skipFailedRequests:true, so the express limiter
//      did not count the failure either.
//
// Net effect: a user hitting the quota wall could retry infinitely with zero
// delay. Production logs confirmed it — one address retried 11 times, another
// looped every ~20 s. Worse, that storm would drain the fresh quota within
// minutes of it resetting, making the outage self-perpetuating.
//
// The breaker fails fast in memory instead: after a quota rejection we stop
// calling Resend (and stop doing the bcrypt hash + OTP INSERT + DELETE that
// preceded it) until a probe window elapses. It is HALF-OPEN by design — one
// request per window is allowed through as a probe, so service resumes on its
// own within ~2 minutes of the quota resetting or the plan being upgraded, with
// no redeploy needed.
//
// NOTE: server.js runs a Node cluster, so this state is PER WORKER. Each worker
// independently discovers the wall once and then holds it closed; the storm is
// bounded at one probe per window per worker rather than being unbounded.
// Making it global would need shared state (Postgres/Redis) for little gain.
const QUOTA_ERROR_RE = /sending\s+quota|quota\s+(exceeded|reached)|daily\s+limit/i;
const THROTTLE_ERROR_RE = /rate[\s_-]?limit|too\s+many\s+requests/i;

const QUOTA_PROBE_MS =
  Number(process.env.EMAIL_QUOTA_PROBE_SECONDS || 120) * 1000;
const THROTTLE_BLOCK_MS =
  Number(process.env.EMAIL_THROTTLE_BLOCK_SECONDS || 10) * 1000;

class EmailService {
  constructor() {
    this.client = null;
    // Circuit-breaker state (per worker process).
    this._blockedUntil = 0; // epoch ms; 0 = breaker closed
    this._blockReason = null; // 'QUOTA' | 'THROTTLE'
    this._probeInFlight = false;
  }

  /**
   * Classify a provider rejection. Quota exhaustion and throttling are
   * account-wide and retrying immediately is pointless; everything else
   * (network blips, 5xx) stays retryable so we don't over-trip the breaker.
   */
  _classifyProviderError(message, name) {
    const probe = `${name || ''} ${message || ''}`;
    if (QUOTA_ERROR_RE.test(probe)) return 'QUOTA';
    if (THROTTLE_ERROR_RE.test(probe)) return 'THROTTLE';
    return null;
  }

  _openBreaker(reason, detail) {
    const blockMs = reason === 'QUOTA' ? QUOTA_PROBE_MS : THROTTLE_BLOCK_MS;
    this._blockedUntil = Date.now() + blockMs;
    this._blockReason = reason;
    // Distinct, greppable, alertable. The old generic "Resend send error" line
    // buried an account-wide outage among ordinary per-request noise.
    console.error(
      `[EMAIL_BREAKER_OPEN] reason=${reason} blocked_for=${Math.round(blockMs / 1000)}s detail="${detail || ''}"`
    );
  }

  _closeBreaker() {
    if (this._blockedUntil) {
      console.log(`[EMAIL_BREAKER_CLOSED] previous_reason=${this._blockReason}`);
    }
    this._blockedUntil = 0;
    this._blockReason = null;
  }

  /** Seconds left on the breaker, or 0 when sends are allowed. */
  blockedSecondsRemaining() {
    if (!this._blockedUntil) return 0;
    const ms = this._blockedUntil - Date.now();
    return ms > 0 ? Math.ceil(ms / 1000) : 0;
  }

  _breakerError(waitSeconds) {
    const message =
      this._blockReason === 'QUOTA'
        ? 'Email delivery is temporarily unavailable — our email provider’s send limit has been reached. Please try again shortly.'
        : 'Email delivery is briefly rate-limited. Please try again in a few seconds.';
    return new AppError(message, 503, {
      code: 'EMAIL_PROVIDER_UNAVAILABLE',
      retryAfterSeconds: waitSeconds,
    });
  }

  /**
   * Fail fast *before* the caller does any expensive or side-effecting work
   * (bcrypt hash, OTP row INSERT). Call this at the top of a send flow.
   */
  assertCanSend() {
    const wait = this.blockedSecondsRemaining();
    if (wait <= 0) return;
    throw this._breakerError(wait);
  }

  _ensureClient() {
    if (this.client) return this.client;

    if (!process.env.RESEND_API_KEY) {
      throw new AppError(
        'Email service is not configured. Set RESEND_API_KEY in the backend environment.',
        503
      );
    }

    this.client = new Resend(process.env.RESEND_API_KEY);
    return this.client;
  }

  _fromEmailAddress() {
    return process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';
  }

  _fromAddress() {
    const fromEmail = this._fromEmailAddress();
    if (fromEmail.includes('<')) return fromEmail;

    const fromName = (process.env.EMAIL_FROM_NAME || 'Security Team').replace(/"/g, '\\"');
    return `"${fromName}" <${fromEmail}>`;
  }

  _supportEmail() {
    if (process.env.SUPPORT_EMAIL) return process.env.SUPPORT_EMAIL;

    const match = this._fromEmailAddress().match(/@([^>\s"]+)/);
    const domain = match ? match[1] : 'thefuturegrowth.com';
    return `support@${domain}`;
  }

  async verifyConnection() {
    try {
      this._ensureClient();
      console.log('[EmailService] Resend email service configured');
    } catch (err) {
      console.error('[EmailService] Resend configuration failed:', err.message);
      console.error('   OTP emails will fail until RESEND_API_KEY is configured.');
    }
  }

  async sendOtpEmail(to, otp, type, withdrawalDetails) {
    const subject = this._subjectFor(type, withdrawalDetails);
    const html = this._buildOtpHtml(otp, type, withdrawalDetails);
    const text = this._buildOtpText(otp, type, withdrawalDetails);
    const referenceId =
      (withdrawalDetails && withdrawalDetails.referenceId) || `MSG-${Date.now()}`;

    // Breaker gate
    // Still inside the block window → fail fast, no HTTP call.
    const wait = this.blockedSecondsRemaining();
    if (wait > 0) throw this._breakerError(wait);

    // Window elapsed but the breaker was open → this call becomes the single
    // half-open probe. Concurrent callers are held back so a queued storm does
    // not all rush the provider at once.
    let isProbe = false;
    if (this._blockedUntil) {
      if (this._probeInFlight) throw this._breakerError(1);
      this._probeInFlight = true;
      isProbe = true;
    }

    try {
      const client = this._ensureClient();
      const payload = {
        from: this._fromAddress(),
        to,
        subject,
        html,
        text,
        // Gmail-recommended transactional headers — these signal "not bulk
        // marketing, not auto-reply-eligible" and improve inbox placement.
        // X-Entity-Ref-ID is unique per OTP so threading/dedup doesn't collapse
        // repeated sends into a single buried thread.
        headers: {
          'X-Entity-Ref-ID': referenceId,
          'Precedence': 'transactional',
          'Auto-Submitted': 'auto-generated',
        },
      };

      if (process.env.RESEND_REPLY_TO) {
        payload.replyTo = process.env.RESEND_REPLY_TO;
      }

      const { data, error } = await client.emails.send(payload);

      if (error) {
        const wrapped = new Error(error.message || JSON.stringify(error));
        wrapped.providerName = error.name;
        throw wrapped;
      }

      // A real delivery proves the account is healthy again.
      this._closeBreaker();
      return data;
    } catch (err) {
      // A breaker rejection is already user-safe. Other AppErrors (e.g. the
      // "RESEND_API_KEY not configured" one from _ensureClient) fall through to
      // the generic message below so internal config detail is not exposed on a
      // public endpoint — it is already logged loudly at boot by
      // verifyConnection().
      if (err instanceof AppError && err.code === 'EMAIL_PROVIDER_UNAVAILABLE') {
        throw err;
      }

      console.error(`Resend send error to=${to} ref=${referenceId}:`, err.message);

      const reason = this._classifyProviderError(err.message, err.providerName);
      if (reason) {
        this._openBreaker(reason, err.message);
        throw this._breakerError(this.blockedSecondsRemaining());
      }

      throw new AppError(
        'Failed to send OTP email. Please try again later.',
        503
      );
    } finally {
      if (isProbe) this._probeInFlight = false;
    }
  }

  _subjectFor(type, details) {
    // Append the reference ID to make every subject unique per OTP.
    // Gmail otherwise collapses repeated identical-subject sends to the same
    // recipient into a single thread (often routed to Updates/Promotions),
    // which is why users reported "I never got it" after multiple resends.
    const refSuffix =
      details && details.referenceId ? ` [${details.referenceId}]` : '';

    if (type === 'WITHDRAWAL' && details && details.amount) {
      return `Withdrawal verification code (${details.amount})${refSuffix}`;
    }
    const labels = {
      WITHDRAWAL: 'Your withdrawal verification code',
      LOGIN: 'Your login verification code',
      EMAIL_CHANGE: 'Confirm your email change',
    };
    return `${labels[type] || 'Your verification code'}${refSuffix}`;
  }

  _labelFor(type) {
    const labels = {
      WITHDRAWAL: 'Withdrawal',
      LOGIN: 'Login',
      EMAIL_CHANGE: 'Email Change',
    };
    return labels[type] || 'Verification';
  }

  _buildOtpText(otp, type, details) {
    if (type === 'WITHDRAWAL' && details) {
      return `
WITHDRAWAL REQUEST VERIFICATION
================================

Hello ${details.userName || 'Valued Member'},

You have requested a withdrawal from your ${details.walletType || 'wallet'}.
Please verify it with the code below.

WITHDRAWAL DETAILS
------------------
Amount:           ${details.amount || '—'}
Reference ID:     ${details.referenceId || '—'}
Wallet Type:      ${details.walletType || '—'}
Requested At:     ${details.requestedAt || '—'}
Processing Time:  1–3 business days
Admin Charge:     ${details.adminCharge || '—'}
Net Receivable:   ${details.netAmount || '—'}
------------------

YOUR VERIFICATION CODE: ${otp}

This code expires in 5 minutes.
Maximum 3 attempts — the code locks after 3 wrong entries.

SECURITY NOTICE
---------------
- Never share this code with anyone, including support staff.
- If you did NOT request this withdrawal, contact support immediately.
- This code is single-use and invalid once verified.

© ${new Date().getFullYear()} ${process.env.APP_NAME || 'The Future Growth'}
`.trim();
    }
    const label = this._labelFor(type);
    return `Your ${label} verification code is: ${otp}\n\nThis code expires in 5 minutes.`;
  }

  _copyCodeHtml(otp) {
    return `
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0"
                         style="margin:0 auto 18px auto;">
                    <tr>
                      <td style="background:#fafafa;border:1px dashed #c4b5fd;border-radius:10px;
                                 mso-border-radius:10px;padding:10px 18px;text-align:center;">
                        <p style="margin:0 0 4px 0;font-size:11px;color:#6b7280;font-weight:700;
                                  text-transform:uppercase;letter-spacing:1px;font-family:Arial,sans-serif;">
                          Copy code
                        </p>
                        <p style="margin:0;font-size:24px;line-height:1.2;color:#4c1d95;
                                  font-weight:900;letter-spacing:3px;font-family:'Courier New',Courier,monospace;">
                          ${otp}
                        </p>
                      </td>
                    </tr>
                  </table>`;
  }

  _buildOtpHtml(otp, type, details) {
    const appName = process.env.APP_NAME || 'The Future Growth';
    const currentYear = new Date().getFullYear();
    const supportEmail = this._supportEmail();

    if (type !== 'WITHDRAWAL' || !details) {
      return this._buildSimpleOtpHtml(otp, this._labelFor(type), appName, currentYear);
    }

    // Plain transactional layout — single column, neutral colors, no gradients,
    // no badges, no emoji in body. Gmail's Promotions classifier weights visual
    // cues (gradients, large hero blocks, marketing chrome), so a clean
    // bank-statement-style email is more likely to land in Primary.
    const userName = details.userName || 'Valued Member';
    const amount = details.amount || '—';
    const referenceId = details.referenceId || '—';
    const walletType = details.walletType || '—';
    const requestedAt = details.requestedAt || '—';
    const adminCharge = details.adminCharge || '—';
    const netAmount = details.netAmount || '—';

    const detailRow = (label, value) => `
      <tr>
        <td style="padding:8px 0;font-size:13px;color:#6b7280;font-family:Arial,sans-serif;width:140px;">${label}</td>
        <td style="padding:8px 0;font-size:13px;color:#111827;font-family:Arial,sans-serif;font-weight:600;">${value}</td>
      </tr>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Withdrawal verification code</title>
</head>
<body style="margin:0;padding:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#111827;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;padding:24px 0;">
  <tr>
    <td align="center">
      <table role="presentation" width="520" cellpadding="0" cellspacing="0" border="0" style="max-width:520px;width:100%;">

        <tr>
          <td style="padding:8px 24px 24px 24px;font-size:14px;color:#6b7280;font-family:Arial,sans-serif;">
            ${appName}
          </td>
        </tr>

        <tr>
          <td style="padding:0 24px 16px 24px;font-size:15px;color:#111827;font-family:Arial,sans-serif;line-height:1.5;">
            Hi ${userName},<br/><br/>
            Use the verification code below to authorize your withdrawal of <strong>${amount}</strong> from your ${walletType}. This code expires in 5 minutes.
          </td>
        </tr>

        <tr>
          <td style="padding:8px 24px 24px 24px;">
            <div style="font-family:'Courier New',Courier,monospace;font-size:32px;font-weight:700;letter-spacing:8px;color:#111827;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:6px;padding:16px 20px;text-align:center;">
              ${otp}
            </div>
          </td>
        </tr>

        <tr>
          <td style="padding:0 24px 24px 24px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #e5e7eb;border-bottom:1px solid #e5e7eb;">
              ${detailRow('Reference', referenceId)}
              ${detailRow('Amount', amount)}
              ${detailRow('Wallet', walletType)}
              ${detailRow('Requested at', requestedAt)}
              ${detailRow('Admin charge', adminCharge)}
              ${detailRow('Net receivable', netAmount)}
            </table>
          </td>
        </tr>

        <tr>
          <td style="padding:0 24px 16px 24px;font-size:13px;color:#6b7280;font-family:Arial,sans-serif;line-height:1.6;">
            If you didn't request this withdrawal, do not share this code with anyone and contact <a href="mailto:${supportEmail}" style="color:#2563eb;text-decoration:none;">${supportEmail}</a>.
          </td>
        </tr>

        <tr>
          <td style="padding:16px 24px 0 24px;border-top:1px solid #e5e7eb;font-size:12px;color:#9ca3af;font-family:Arial,sans-serif;line-height:1.5;">
            © ${currentYear} ${appName}. This is an automated message — please do not reply.
          </td>
        </tr>

      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
  }

  _buildSimpleOtpHtml(otp, label, appName, currentYear) {
    const digits = otp
      .split('')
      .map(
        (d) =>
          `<td width="52" height="64" style="width:52px;height:64px;border:2px solid #6d28d9;border-radius:12px;background:#f5f3ff;text-align:center;vertical-align:middle;font-size:30px;font-weight:900;color:#4c1d95;font-family:'Courier New',Courier,monospace;">${d}</td>`
      )
      .join('<td width="8"></td>');

    return `<!DOCTYPE html><html><head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f1f5f9;padding:40px 0;">
  <tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;overflow:hidden;">
      <tr><td style="background:#16213e;padding:32px;text-align:center;">
        <h1 style="margin:0;color:#fff;font-size:24px;">${label} Verification</h1>
      </td></tr>
      <tr><td style="padding:32px;text-align:center;">
        <p style="font-size:14px;color:#374151;margin:0 0 20px 0;">Use the verification code below.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 auto;"><tr>${digits}</tr></table>
        ${this._copyCodeHtml(otp)}
        <p style="font-size:13px;color:#92400e;margin-top:20px;">⏱ Expires in 5 minutes.</p>
        <p style="font-size:12px;color:#b91c1c;margin-top:16px;">🚨 Never share this code with anyone.</p>
      </td></tr>
      <tr><td style="background:#f8fafc;padding:16px;text-align:center;font-size:12px;color:#9ca3af;">
        © ${currentYear} ${appName}.
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
  }
}

module.exports = new EmailService();
