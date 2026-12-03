/**
 * @file Pure display + validation helpers for the shopping-bill activation gate.
 *
 * The member shops anywhere, photographs the bill (it carries their member ID)
 * and uploads it. An admin reads the document, types the amount they can
 * actually see on it, and approves. Once APPROVED bills total the required
 * amount the ID is ACTIVE — withdrawals open and the sponsor starts earning.
 *
 * Everything here is a pure function of what the API already sent, so the copy
 * the member reads, the bar width and the error text are all unit-testable and
 * live in exactly one place. Money arrives from the API as rupee STRINGS
 * ("2000.00"); Number() here only ever feeds a label or a bar width, never a
 * balance.
 */
import Rs from '../../../lib/rupee';

// Hard ceiling for what we will even attempt to POST — the same number, and
// the same reason, as the deposit screen: Vercel's proxy 502s above roughly
// 7 MB before the request ever reaches the backend, and a photo of a paper
// bill is exactly the 4-12 MB case. See lib/compressImage.
export const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

export const BILL_STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REVOKED: 'REVOKED',
});

/** The sponsor's cut of an approved bill — shown to the admin, never computed for money here. */
export const SPONSOR_BONUS_RATE = 0.1;

/** Rupee string/number → grouped label ("2000.00" → "2,000", "212.4" → "212.40"). Display only. */
export function fmtAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  // Whole rupees stay bare ("2,000"); any paise show exactly two places ("212.40").
  const whole = Number.isInteger(Math.round(n * 100) / 100);
  return n.toLocaleString('en-IN', whole
    ? { maximumFractionDigits: 0 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** "₱VX of ₱V2,000" — the one phrasing every surface quotes progress in. */
export function progressLabel(approved, required) {
  return `${Rs}${fmtAmount(approved)} of ${Rs}${fmtAmount(required)}`;
}

/** Bar width only — display math, not money math. */
export function progressPercent(approved, required) {
  const total = Number(required);
  if (!Number.isFinite(total) || total <= 0) return 0;
  const done = Number(approved);
  if (!Number.isFinite(done)) return 0;
  return Math.min(100, Math.max(0, (done / total) * 100));
}

/**
 * 10% of ONE amount, as a display label. The server computes the real figure.
 *
 * NOT what approving a bill pays — that is 10% of the member's cumulative
 * approved total, and only on their first activation. Use sponsorBonusPreview()
 * anywhere an admin is about to authorise a payout.
 */
export function sponsorBonusLabel(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return `${Rs}0`;
  return `${Rs}${fmtAmount(n * SPONSOR_BONUS_RATE)}`;
}

/**
 * What approving ONE bill actually pays the member's sponsor.
 *
 * The server does NOT pay 10% of the amount in the approve modal. It pays 10%
 * of SUM(verified_amount) across every APPROVED bill, once, at the moment the
 * member FIRST crosses the requirement (ActivationService.logTransition →
 * _payActivationSponsorBonus). Three consequences the admin has to see:
 *
 *   • a member with an earlier approved bill is paid MORE than this bill alone,
 *   • a member already past the requirement is paid NOTHING more, ever,
 *   • an approval that leaves them short pays nothing yet.
 *
 * So this quotes a figure only when the member's cumulative approved total is
 * known. Without it we state the rule and quote nothing — a confidently wrong
 * number here is a wrong payout the admin authorised believing otherwise.
 *
 * @param {string|number} verifiedAmount what the admin is typing in the modal
 * @param {{ gated?: boolean, approved_bill_total?: string, required_amount?: string,
 *           shopping_satisfied?: boolean, ever_activated?: boolean }|null} memberState
 *        the member's activation state (GET /admin/users/:id/activation), or
 *        null when it could not be loaded.
 * @returns {{ kind: 'unknown'|'exempt'|'already'|'short'|'pays', amount: string|null, total: string|null, message: string }}
 */
export function sponsorBonusPreview(verifiedAmount, memberState) {
  const unknown = {
    kind: 'unknown',
    amount: null,
    total: null,
    message:
      'Approving pays the sponsor 10% of this member’s TOTAL approved shopping — every approved bill, not this one alone — and only the first time they cross the requirement. Their approved total could not be loaded, so no figure is quoted here.',
  };

  if (!memberState) return unknown;

  // Not gated = active by construction (pre-cutoff account, or an admin).
  // logTransition refuses to record an activation for them, so no bonus.
  if (memberState.gated === false) {
    return {
      kind: 'exempt',
      amount: null,
      total: null,
      message:
        'This account is not gated — it is active by construction, so approving this bill pays the sponsor nothing.',
    };
  }

  // A missing total is UNKNOWN, never zero: Number(null) is 0, and quoting a
  // bonus off an assumed-empty history is exactly the wrong number this
  // function exists to stop.
  const rawApproved = memberState.approved_bill_total;
  const approved = rawApproved == null || rawApproved === '' ? NaN : Number(rawApproved);
  const required = Number(memberState.required_amount ?? 2000);
  if (!Number.isFinite(approved) || !Number.isFinite(required) || required <= 0) return unknown;

  if (memberState.ever_activated || memberState.shopping_satisfied) {
    return {
      kind: 'already',
      amount: null,
      total: `${Rs}${fmtAmount(approved)}`,
      message:
        'This member has already crossed the requirement, and the sponsor’s 10% is paid once only. Approving adds to their approved shopping but pays no bonus.',
    };
  }

  const typed = Number(verifiedAmount);
  const projected = approved + (Number.isFinite(typed) && typed > 0 ? typed : 0);

  if (projected < required) {
    return {
      kind: 'short',
      amount: null,
      total: `${Rs}${fmtAmount(projected)}`,
      message:
        `This takes their approved shopping to ${Rs}${fmtAmount(projected)} of ${Rs}${fmtAmount(required)} — still short, so it does not activate the ID and pays no sponsor bonus yet. ` +
        `${Rs}${fmtAmount(required - projected)} to go.`,
    };
  }

  return {
    kind: 'pays',
    amount: `${Rs}${fmtAmount(projected * SPONSOR_BONUS_RATE)}`,
    total: `${Rs}${fmtAmount(projected)}`,
    message:
      `This activates the ID and pays the sponsor 10% of their whole approved total of ${Rs}${fmtAmount(projected)} — earlier approved bills included, not this bill alone.`,
  };
}

/**
 * The upload cap, phrased BEFORE it is hit.
 *
 * The server refuses a 6th PENDING bill with a 400 (BILL_PENDING_LIMIT); this
 * is what stops a member compressing and uploading a photo to find that out.
 * An unknown cap never blocks anything — the server is the real boundary.
 *
 * @param {number} pendingCount bills of theirs currently PENDING
 * @param {number} maxPending `max_pending_bills` from GET /activation/bills
 * @returns {{ reached: boolean, message: string|null }}
 */
export function pendingLimitCopy(pendingCount, maxPending) {
  const max = Number(maxPending);
  const pending = Number(pendingCount) || 0;
  if (!Number.isFinite(max) || max <= 0 || pending < max) {
    return { reached: false, message: null };
  }
  return {
    reached: true,
    message:
      `You already have ${pending} ${pending === 1 ? 'bill' : 'bills'} waiting for approval, which is the most we can hold at once (${max}). ` +
      `Our team will review ${pending === 1 ? 'it' : 'them'} shortly — you can upload again as soon as one has been reviewed.`,
  };
}

/** "412 KB" / "1.8 MB" for the picked photo. */
export function fileSizeLabel(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : `${Math.round(n / 1024)} KB`;
}

// What being inactive actually costs. This replaces the old "your income keeps
// growing while inactive" reassurance, which is no longer true: an inactive ID
// earns its SPONSOR nothing — no direct bonus, no level income. Level income
// is forfeited; the referral bonus on the member's deposits is paid the moment
// the ID activates (owner rule, 2026-09-03). That bonus is 3% / 2% / 1% to the
// sponsor and the next two uplines on money invested from 2 Oct 2026, whatever
// the join date (owner, 6 Oct 2026); money invested before then pays 5% to the
// sponsor.
export const CONSEQUENCE_LINE =
  'Until your ID is active you cannot withdraw from any wallet, and your sponsor earns nothing from your account. Once it is active, the referral bonus on what you have invested is paid — 3% to your sponsor plus 2% and 1% to the next two members above them on everything you invested from 2 Oct 2026 (5% to your sponsor on anything invested before then).';

export const BILL_ID_HINT =
  'Make sure your member ID is visible on the bill — the team checks it against your account before approving.';

/**
 * Member-facing copy for one activation status.
 *
 * ACTIVE_OVERRIDE deliberately reads as ACTIVE to the member; only the admin
 * panel shows the difference. NOT_APPLICABLE never reaches here — an exempt
 * member sees no activation UI at all.
 *
 * @param {string} status
 * @param {{ required_amount?: string, remaining_amount?: string, approved_bill_total?: string, pending_bill_count?: number }} state
 * @returns {{ chip: string, tone: 'amber'|'emerald'|'rose'|'sky', icon: string, title: string, body: string, cta: string|null }}
 */
export function statusCopy(status, state = {}) {
  const required = `${Rs}${fmtAmount(state.required_amount ?? 2000)}`;
  const remaining = `${Rs}${fmtAmount(state.remaining_amount ?? 0)}`;
  const pending = Number(state.pending_bill_count || 0);

  switch (status) {
    case 'ACTIVE':
    case 'ACTIVE_OVERRIDE':
      return {
        chip: 'ID Active',
        tone: 'emerald',
        icon: 'verified',
        title: 'Your ID is active',
        body: 'Withdrawals are open and your sponsor earns from your account. Nothing further is needed.',
        cta: null,
      };

    case 'PENDING_BILL_REVIEW':
      return {
        chip: 'ID Inactive',
        tone: 'sky',
        icon: 'hourglass_top',
        title: pending === 1 ? 'Your bill is with our team' : `Your ${pending} bills are with our team`,
        body: 'Your ID is still inactive, but no action is needed right now — it activates as soon as our team approves the amount on your bill.',
        cta: 'View my bills',
      };

    case 'HOLD_RECONCILIATION':
      return {
        chip: 'ID On Hold',
        tone: 'rose',
        icon: 'pause_circle',
        title: 'Your ID is on hold — contact support',
        body: 'We are reviewing your account. Your balance is safe — reach out to support and we will sort it quickly.',
        cta: null,
      };

    case 'SUSPENDED_BILL_REVOKED':
      return {
        chip: 'ID Inactive',
        tone: 'rose',
        icon: 'receipt_long',
        title: 'Your ID is inactive — an approved bill was withdrawn',
        body: `A bill that had been approved was taken back, so your approved shopping is under ${required} again. Upload a new bill of ${remaining} to reactivate your ID.`,
        cta: 'Upload a new bill',
      };

    case 'PENDING_SHOPPING_BILL':
    default:
      return {
        chip: 'ID Inactive',
        tone: 'amber',
        icon: 'receipt_long',
        title: `Your ID is inactive — upload a ${required} shopping bill to activate it`,
        body: `Shop anywhere, photograph the bill and upload it here. ${remaining} of approved shopping still to go.`,
        cta: 'Upload my bill',
      };
  }
}

/** Chip styling + label for one bill row, member and admin side alike. */
export const BILL_STATUS_META = Object.freeze({
  PENDING: {
    label: 'In review',
    icon: 'hourglass_top',
    // chip: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
    chip: 'bg-amber-500/10 text-amber-700 border-amber-500/30',     
  },
  APPROVED: {
    label: 'Approved',
    icon: 'check_circle',
    // chip: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
    chip: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/30', 
  },
  REJECTED: {
    label: 'Rejected',
    icon: 'cancel',
    // chip: 'bg-rose-500/10 text-rose-300 border-rose-500/25',
    chip: 'bg-rose-500/10 text-rose-700 border-rose-500/30',        
  },
  REVOKED: {
    label: 'Revoked',
    icon: 'undo',
    // chip: 'bg-slate-500/10 text-slate-400 border-slate-500/25',
    chip: 'bg-slate-500/10 text-slate-600 border-slate-500/30',     
  },
});

export function billStatusMeta(status) {
  return BILL_STATUS_META[status] || BILL_STATUS_META.PENDING;
}

/** The default fallback — the upload path, which is the only caller that omits one. */
export const UPLOAD_FALLBACK = 'Could not upload your bill. Please try again.';

// Server text that is never worth showing. errorHandler emits a body on EVERY
// failure, so `data.error` is always truthy — on a 500 in production it is the
// literal string below, and Prisma's own wording is no better. Treating these
// as "the server said nothing useful" is what gives each caller's fallback its
// meaning back.
const OPAQUE_SERVER_MESSAGE = /^(internal server error|record not found|request failed)/i;

// Two admins approving the same queue at the same moment is EXPECTED — the
// approval runs Serializable, so Postgres aborts one of them. The backend maps
// Prisma's P2034 to 409 with code 'WRITE_CONFLICT'; the raw code and the text
// match are kept as a belt-and-braces fallback for any path that surfaces the
// error before that mapping. It is a retry, not a bug, and must read like one.
const WRITE_CONFLICT_CODES = new Set(['P2034', 'WRITE_CONFLICT', 'TRANSACTION_CONFLICT']);
const WRITE_CONFLICT_TEXT = /write conflict|deadlock|could not serialize|serialization failure|P2034/i;

/**
 * Turn an axios failure from the bill endpoints into something the caller can
 * act on. The server writes member-safe 4xx ("You already have 5 bills
 * waiting…", "The bill date cannot be in the future.") and those are passed
 * straight through; the cases the server CANNOT phrase — a payload the proxy
 * killed, a dead storage backend, a lost write race, no network at all — get
 * written here.
 *
 * Shared by five call sites, only ONE of which involves a photo, so the
 * upload-specific advice is behind `opts.upload` and everything else falls
 * back to the caller's own words.
 *
 * @param {any} err an axios error
 * @param {string} fallback what the CALLER was trying to do, used whenever the
 *        server's own text is generic or absent
 * @param {{ upload?: boolean }} [opts] `upload: true` only on POST /activation/bill
 */
export function billErrorMessage(err, fallback = UPLOAD_FALLBACK, { upload = false } = {}) {
  const res = err?.response;

  if (!res) {
    // No response at all: offline, DNS, or the edge dropped an oversized body.
    // Only the upload path can be an oversized body, so only it says so.
    return upload
      ? 'Upload failed — check your connection and try again. If the photo is very large, retake it in lower resolution.'
      : `${fallback} — check your connection and try again.`;
  }

  const status = Number(res.status) || 0;
  const data = res.data || {};
  const code = typeof data.code === 'string' ? data.code : null;
  const raw = typeof data.error === 'string' && data.error.trim() ? data.error.trim() : null;
  // A generic body is worth exactly as much as no body at all.
  const serverMessage = raw && !OPAQUE_SERVER_MESSAGE.test(raw) ? raw : null;

  if (WRITE_CONFLICT_CODES.has(code) || (raw && WRITE_CONFLICT_TEXT.test(raw))) {
    return 'Someone else is working on this bill right now. Nothing was changed — please try again in a moment.';
  }
  if (code === 'BILL_STORAGE_UNAVAILABLE' || status === 503) {
    return serverMessage || 'Bill uploads are temporarily unavailable. Please try again shortly.';
  }
  if (status === 413) {
    return 'That photo is too large to upload. Please retake it in lower resolution, or crop it to just the bill.';
  }
  if (status === 429) {
    return serverMessage || 'Too many uploads from this account. Please wait a while and try again.';
  }
  if (status === 415) {
    return 'That file type is not supported. Please upload a JPEG, PNG or WebP photo of the bill.';
  }
  if (code === 'BILL_PENDING_LIMIT') {
    return serverMessage || 'You already have the maximum number of bills waiting for approval. Please wait for our team to review them before uploading another.';
  }

  // Operational 4xx are the only server text written for a human to read. A
  // 5xx, or a shape we do not recognise, gets the caller's fallback instead.
  if (status >= 400 && status < 500 && serverMessage) return serverMessage;
  return fallback;
}

/**
 * Client-side guard for the upload form. The server validates independently —
 * this exists so the member is told before a slow mobile upload, not after.
 *
 * @param {{ file: File|null, amount: string, billDate?: string }} draft
 * @returns {string|null} error message, or null when the draft is submittable
 */
export function validateBillDraft({ file, amount, billDate } = {}) {
  if (!file) return 'Please attach a photo of your shopping bill.';
  if (file.size > MAX_UPLOAD_BYTES) {
    return `That photo is ${fileSizeLabel(file.size)}, which is too large to upload. Please retake it or crop it to just the bill.`;
  }
  const value = Number(amount);
  if (!amount || !Number.isFinite(value) || value <= 0) {
    return 'Enter the total amount printed on the bill.';
  }
  if (billDate) {
    const parsed = new Date(billDate);
    if (Number.isNaN(parsed.getTime())) return 'The bill date is not a valid date.';
    // One day of slack, matching the server, so a timezone edge is not an error.
    if (parsed.getTime() > Date.now() + 24 * 3600 * 1000) {
      return 'The bill date cannot be in the future.';
    }
  }
  return null;
}

/** Admin side: a rejection/revocation without a reason is not sendable. */
export function validateAdminNote(note, action = 'reject') {
  if (!note || !note.trim()) {
    return action === 'revoke'
      ? 'A reason is required — it is recorded on the member’s account.'
      : 'A reason is required — the member sees this note and it is the only way they learn what to fix.';
  }
  return null;
}

/** Admin side: the verified amount is what pays the sponsor, so guard it hard. */
export function validateVerifiedAmount(amount) {
  const value = Number(amount);
  if (!amount || !Number.isFinite(value) || value <= 0) {
    return 'Type the amount you can read on the bill.';
  }
  return null;
}

/** "02 Sep 2026" — bill dates and submission dates read the same everywhere. */
export function fmtDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

/** Same, with the time — the admin queue needs to see order of arrival. */
export function fmtDateTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
