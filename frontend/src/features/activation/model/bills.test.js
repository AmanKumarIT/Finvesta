import { describe, it, expect } from 'vitest';
import {
  fmtAmount,
  progressLabel,
  progressPercent,
  sponsorBonusLabel,
  sponsorBonusPreview,
  pendingLimitCopy,
  statusCopy,
  billStatusMeta,
  billErrorMessage,
  validateBillDraft,
  validateAdminNote,
  validateVerifiedAmount,
  MAX_UPLOAD_BYTES,
} from './bills';

/** A stand-in for a picked File — only `size` matters to the validator. */
const file = (size = 300 * 1024) => ({ size, name: 'bill.jpg', type: 'image/jpeg' });

/** Axios-shaped failure. */
const axiosError = (status, data) => ({ response: { status, data } });

describe('amount formatting', () => {
  it('groups the rupee strings the API sends', () => {
    expect(fmtAmount('2000.00')).toBe('2,000');
    expect(fmtAmount('1499.50')).toBe('1,499.50');
    expect(fmtAmount(212.4)).toBe('212.40');
    expect(fmtAmount('9999999.9')).toBe('99,99,999.90');
    expect(fmtAmount('0.00')).toBe('0');
  });

  it('never renders NaN', () => {
    expect(fmtAmount(null)).toBe('0');
    expect(fmtAmount(undefined)).toBe('0');
    expect(fmtAmount('not a number')).toBe('0');
  });

  it('quotes progress as "X of Y"', () => {
    expect(progressLabel('500.00', '2000.00')).toContain('500 of ');
    expect(progressLabel('500.00', '2000.00')).toContain('2,000');
  });

  it('shows the sponsor 10% of the verified amount', () => {
    expect(sponsorBonusLabel('2000.00')).toContain('200');
    expect(sponsorBonusLabel(0)).toContain('0');
    expect(sponsorBonusLabel('')).toContain('0');
  });
});

describe('progressPercent', () => {
  it('is a ratio clamped to 0-100', () => {
    expect(progressPercent('0.00', '2000.00')).toBe(0);
    expect(progressPercent('1000.00', '2000.00')).toBe(50);
    expect(progressPercent('5000.00', '2000.00')).toBe(100);
    expect(progressPercent('-10.00', '2000.00')).toBe(0);
  });

  it('returns 0 rather than dividing by a missing requirement', () => {
    expect(progressPercent('1000.00', null)).toBe(0);
    expect(progressPercent('1000.00', '0')).toBe(0);
    expect(progressPercent(null, '2000.00')).toBe(0);
  });
});

describe('statusCopy', () => {
  const state = { required_amount: '2000.00', remaining_amount: '1500.00', pending_bill_count: 0 };

  it('pushes an upload when nothing has been submitted', () => {
    const copy = statusCopy('PENDING_SHOPPING_BILL', state);
    expect(copy.tone).toBe('amber');
    expect(copy.cta).toBeTruthy();
    expect(copy.body).toContain('1,500');
  });

  it('does NOT nag while a bill is under review', () => {
    const copy = statusCopy('PENDING_BILL_REVIEW', { ...state, pending_bill_count: 1 });
    expect(copy.tone).toBe('sky');
    expect(copy.title).toMatch(/with our team/i);
    // Intent, not exact wording: it must not ask for another upload...
    expect(copy.body).toMatch(/no action is needed|No action needed/i);
    expect(copy.body).not.toMatch(/upload/i);
    // ...while still stating plainly that the ID is not active yet.
    expect(copy.body).toMatch(/still inactive/i);
    expect(copy.chip).toBe('ID Inactive');
  });

  it('pluralises the review copy', () => {
    expect(statusCopy('PENDING_BILL_REVIEW', { ...state, pending_bill_count: 3 }).title).toContain('3 bills');
  });

  it('reads ACTIVE_OVERRIDE exactly like ACTIVE to the member', () => {
    const active = statusCopy('ACTIVE', state);
    const override = statusCopy('ACTIVE_OVERRIDE', state);
    expect(override).toEqual(active);
    expect(active.cta).toBeNull();
  });

  it('sends a held account to support rather than to the upload form', () => {
    const copy = statusCopy('HOLD_RECONCILIATION', state);
    expect(copy.cta).toBeNull();
    expect(copy.body).toMatch(/support/i);
  });

  it('explains a revoked approval and asks for a new bill', () => {
    const copy = statusCopy('SUSPENDED_BILL_REVOKED', state);
    expect(copy.title).toMatch(/withdrawn/i);
    expect(copy.cta).toBeTruthy();
  });

  it('falls back to the upload prompt for an unknown status', () => {
    expect(statusCopy('SOMETHING_NEW', state).cta).toBeTruthy();
  });
});

describe('billStatusMeta', () => {
  it('has a chip for every bill status', () => {
    for (const s of ['PENDING', 'APPROVED', 'REJECTED', 'REVOKED']) {
      expect(billStatusMeta(s).chip).toBeTruthy();
    }
  });

  it('degrades to the pending chip for anything unexpected', () => {
    expect(billStatusMeta('WAT')).toEqual(billStatusMeta('PENDING'));
  });
});

describe('sponsorBonusPreview', () => {
  // A member with ₹1,500 already approved and nothing else going on.
  const member = {
    gated: true,
    approved_bill_total: '1500.00',
    required_amount: '2000.00',
    shopping_satisfied: false,
    ever_activated: false,
  };

  it('quotes 10% of the CUMULATIVE total, not of the bill in the modal', () => {
    const preview = sponsorBonusPreview('800', member);
    // 1500 already approved + 800 now = 2300 → the sponsor is paid ₹230,
    // not the ₹80 that 10% of this bill alone would suggest.
    expect(preview.kind).toBe('pays');
    expect(preview.amount).toContain('230');
    expect(preview.total).toContain('2,300');
    expect(preview.message).toMatch(/2,300/);
  });

  it('says an approval that stays short pays nothing yet', () => {
    const preview = sponsorBonusPreview('100', member);
    expect(preview.kind).toBe('short');
    expect(preview.amount).toBeNull();
    expect(preview.message).toMatch(/no sponsor bonus/i);
    expect(preview.message).toMatch(/400 to go/);
  });

  it('says an already-activated member earns their sponsor nothing more', () => {
    const preview = sponsorBonusPreview('5000', { ...member, ever_activated: true });
    expect(preview.kind).toBe('already');
    expect(preview.amount).toBeNull();
    expect(preview.message).toMatch(/paid once only/i);
  });

  it('treats a member already past the requirement the same way', () => {
    const preview = sponsorBonusPreview('500', {
      ...member,
      approved_bill_total: '2500.00',
      shopping_satisfied: true,
    });
    expect(preview.kind).toBe('already');
  });

  it('pays nothing for an account the gate does not apply to', () => {
    expect(sponsorBonusPreview('2000', { ...member, gated: false }).kind).toBe('exempt');
  });

  it('quotes NO figure when the approved total could not be loaded', () => {
    for (const state of [null, {}, { gated: true, approved_bill_total: null }]) {
      const preview = sponsorBonusPreview('2000', state);
      expect(preview.kind).toBe('unknown');
      expect(preview.amount).toBeNull();
      expect(preview.message).toMatch(/TOTAL approved shopping/);
    }
  });

  it('describes the state of the queue before an amount is typed', () => {
    // Empty field: the modal opens with nothing pre-filled, so the preview
    // has to read off the member's existing total alone.
    const preview = sponsorBonusPreview('', member);
    expect(preview.kind).toBe('short');
    expect(preview.total).toContain('1,500');
  });
});

describe('pendingLimitCopy', () => {
  it('blocks an upload once the member holds the cap', () => {
    const copy = pendingLimitCopy(5, 5);
    expect(copy.reached).toBe(true);
    expect(copy.message).toMatch(/5 bills waiting/);
  });

  it('lets an upload through below the cap', () => {
    expect(pendingLimitCopy(4, 5).reached).toBe(false);
    expect(pendingLimitCopy(0, 5).message).toBeNull();
  });

  it('never blocks on an unknown cap — the server is the real boundary', () => {
    expect(pendingLimitCopy(9, null).reached).toBe(false);
    expect(pendingLimitCopy(9, undefined).reached).toBe(false);
    expect(pendingLimitCopy(9, 0).reached).toBe(false);
  });
});

describe('billErrorMessage', () => {
  it('passes the server 400 straight through — it is already member-safe', () => {
    const msg = billErrorMessage(axiosError(400, { error: 'You already have 5 bills waiting for approval.' }));
    expect(msg).toBe('You already have 5 bills waiting for approval.');
  });

  it('explains a 413 as a photo-size problem, not a failure', () => {
    expect(billErrorMessage(axiosError(413, {}))).toMatch(/too large/i);
  });

  it('turns the storage outage into "try again shortly"', () => {
    const msg = billErrorMessage(axiosError(503, { code: 'BILL_STORAGE_UNAVAILABLE', error: 'Bill uploads are temporarily unavailable. Please try again shortly.' }));
    expect(msg).toMatch(/try again shortly/i);
  });

  it('handles a 503 with no body', () => {
    expect(billErrorMessage(axiosError(503, null))).toMatch(/temporarily unavailable/i);
  });

  it('names the rate limit', () => {
    expect(billErrorMessage(axiosError(429, {}))).toMatch(/too many/i);
  });

  it('gives the upload path photo advice when the request never got a response', () => {
    const msg = billErrorMessage({ message: 'Network Error' }, 'Could not upload your bill.', { upload: true });
    expect(msg).toMatch(/connection/i);
    expect(msg).toMatch(/lower resolution/i);
  });

  it('does NOT talk about photos to callers that never touch one', () => {
    // The admin queue, the approve/reject/revoke buttons and the override
    // control all share this function and none of them has a photo.
    const msg = billErrorMessage({ message: 'Network Error' }, 'Failed to load the bill queue');
    expect(msg).toMatch(/^Failed to load the bill queue/);
    expect(msg).toMatch(/connection/i);
    expect(msg).not.toMatch(/photo|resolution/i);
  });

  it('uses the caller fallback when the server said nothing useful', () => {
    expect(billErrorMessage(axiosError(500, {}), 'Approval failed')).toBe('Approval failed');
  });

  it('never shows the errorHandler generic 500 body — the fallback wins', () => {
    // The backend answers EVERY failure with a body, so the old
    // `serverMessage || fallback` made every caller's fallback dead code.
    expect(billErrorMessage(axiosError(500, { error: 'Internal server error' }), 'Approval failed'))
      .toBe('Approval failed');
    expect(billErrorMessage(axiosError(404, { error: 'Record not found' }), 'Revoke failed'))
      .toBe('Revoke failed');
  });

  it('prefers the fallback over any 5xx text, even a specific one', () => {
    expect(billErrorMessage(axiosError(500, { error: 'Cannot read properties of undefined' }), 'Approval failed'))
      .toBe('Approval failed');
  });

  it('reads a Prisma write conflict as "someone else is on this bill"', () => {
    // Two admins approving at once is expected: the approval runs Serializable
    // and Postgres aborts one of them. It reaches the browser as a bare 500.
    const conflict = 'Transaction failed due to a write conflict or a deadlock. Please retry your transaction';
    expect(billErrorMessage(axiosError(500, { error: conflict }), 'Approval failed'))
      .toMatch(/someone else is working on this bill/i);
    expect(billErrorMessage(axiosError(500, { code: 'P2034', error: 'Internal server error' }), 'Approval failed'))
      .toMatch(/try again/i);
  });

  it('handles the pending-bill cap by its code as well as its text', () => {
    const msg = billErrorMessage(axiosError(400, { code: 'BILL_PENDING_LIMIT' }), 'Upload failed');
    expect(msg).toMatch(/waiting for approval/i);
  });
});

describe('validateBillDraft', () => {
  it('accepts a normal submission', () => {
    expect(validateBillDraft({ file: file(), amount: '2000' })).toBeNull();
  });

  it('requires the photo', () => {
    expect(validateBillDraft({ file: null, amount: '2000' })).toMatch(/photo/i);
  });

  it('refuses anything the proxy would kill', () => {
    expect(validateBillDraft({ file: file(MAX_UPLOAD_BYTES + 1), amount: '2000' })).toMatch(/too large/i);
  });

  it('requires a positive amount', () => {
    expect(validateBillDraft({ file: file(), amount: '' })).toMatch(/amount/i);
    expect(validateBillDraft({ file: file(), amount: '0' })).toMatch(/amount/i);
    expect(validateBillDraft({ file: file(), amount: '-5' })).toMatch(/amount/i);
    expect(validateBillDraft({ file: file(), amount: 'abc' })).toMatch(/amount/i);
  });

  it('refuses a future bill date but allows today', () => {
    const tomorrowPlus = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString().slice(0, 10);
    expect(validateBillDraft({ file: file(), amount: '2000', billDate: tomorrowPlus })).toMatch(/future/i);
    const today = new Date().toISOString().slice(0, 10);
    expect(validateBillDraft({ file: file(), amount: '2000', billDate: today })).toBeNull();
  });

  it('rejects an unparseable bill date', () => {
    expect(validateBillDraft({ file: file(), amount: '2000', billDate: 'yesterday' })).toMatch(/valid date/i);
  });
});

describe('admin guards', () => {
  it('will not send a rejection without a reason', () => {
    expect(validateAdminNote('')).toBeTruthy();
    expect(validateAdminNote('   ')).toBeTruthy();
    expect(validateAdminNote('Amount on the bill is 500, not 2000')).toBeNull();
  });

  it('says a revocation reason is recorded on the account', () => {
    expect(validateAdminNote('', 'revoke')).toMatch(/recorded/i);
  });

  it('will not approve for a missing or non-positive amount', () => {
    expect(validateVerifiedAmount('')).toBeTruthy();
    expect(validateVerifiedAmount('0')).toBeTruthy();
    expect(validateVerifiedAmount('-100')).toBeTruthy();
    expect(validateVerifiedAmount('1999.99')).toBeNull();
  });
});
