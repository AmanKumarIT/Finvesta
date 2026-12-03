const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const activationService = require('./ActivationService');
const { SHOPPING_REQUIRED_RUPEES } = require('../utils/activationPolicy');

// Only the verified amount counts toward activation and the sponsor bonus.
// Approval re-reads the bill in a serializable transaction so concurrent
// reviews cannot pay the bonus twice. Rejections and revocations retain
// the bill and decision note. Resubmissions create a new record.
//
// The per-member pending limit keeps the review queue manageable.
const MAX_PENDING_BILLS = 5;

// Guards against a fat finger in the admin's amount field turning into a
// commission. This figure is multiplied by 10% and credited straight to a
// withdrawable wallet, and revoke deliberately does NOT claw that back — so the
// ceiling is the blast radius of one mistyped approval. ₹5 lakh is already 250x
// the ₹2,000 activation bar; a genuine shopping bill does not reach it.
const MAX_BILL_AMOUNT = new Decimal('500000');

const STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  REVOKED: 'REVOKED',
});

function badRequest(message, code) {
  const err = new Error(message);
  err.status = 400;
  err.isOperational = true;
  if (code) err.code = code;
  return err;
}

/** Parse and sanity-check a rupee amount coming from a request body. */
function toAmount(value, label) {
  let amount;
  try {
    amount = new Decimal(value);
  } catch {
    throw badRequest(`${label} must be a number.`);
  }
  if (!amount.isFinite() || amount.lte(0)) {
    throw badRequest(`${label} must be greater than zero.`);
  }
  if (amount.gt(MAX_BILL_AMOUNT)) {
    throw badRequest(`${label} looks wrong — it is above ₹${MAX_BILL_AMOUNT.toFixed(0)}.`);
  }
  return amount;
}

class ShoppingBillService {
  get REQUIRED_AMOUNT() { return SHOPPING_REQUIRED_RUPEES; }
  get MAX_PENDING_BILLS() { return MAX_PENDING_BILLS; }

  /**
   * Member submits a bill. Creates a PENDING row and activates nothing — an
   * upload is a claim, not an achievement.
   */
  async submitBill(userId, { billUrl, claimedAmount, billNumber, shopName, billDate }) {
    if (!billUrl) throw badRequest('A photo of the bill is required.');

    // Only members the gate applies to may submit. An exempt member (registered
    // before the cutoff, or an admin) is already active and has nothing to
    // activate — and approving their bill would pay their sponsor 10% for an
    // activation that never happened. The React page hides the form from them,
    // but the API is the real boundary and a direct POST must be refused here.
    if (!(await activationService._isGatedMember(prisma, userId))) {
      throw badRequest(
        'Your ID is already active — no shopping bill is needed for your account.',
        'BILL_NOT_REQUIRED'
      );
    }

    const amount = toAmount(claimedAmount, 'Bill amount');

    let parsedDate = null;
    if (billDate) {
      parsedDate = new Date(billDate);
      if (Number.isNaN(parsedDate.getTime())) throw badRequest('The bill date is not a valid date.');
      // A bill from the future is a typo, and dating one forward would let a
      // member pre-date evidence. Allow a day's slack for timezone drift.
      if (parsedDate.getTime() > Date.now() + 24 * 3600 * 1000) {
        throw badRequest('The bill date cannot be in the future.');
      }
    }

    // Count and insert in ONE transaction behind a lock on the member's own
    // User row. As a bare count-then-create the cap was advisory: concurrent
    // uploads all read the same pre-insert count and all passed, so a retrying
    // mobile client could hold far more than MAX_PENDING_BILLS unreviewed bills
    // — exactly the queue flooding the cap exists to prevent.
    const bill = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;

      const pending = await tx.shoppingBill.count({
        where: { user_id: userId, status: STATUS.PENDING },
      });
      if (pending >= MAX_PENDING_BILLS) {
        throw badRequest(
          `You already have ${pending} bills waiting for approval. ` +
          'Please wait for our team to review them before uploading another.',
          'BILL_PENDING_LIMIT'
        );
      }

      return tx.shoppingBill.create({
        data: {
          user_id: userId,
          bill_url: billUrl,
          claimed_amount: amount,
          bill_number: billNumber ? String(billNumber).trim().slice(0, 120) || null : null,
          shop_name: shopName ? String(shopName).trim().slice(0, 200) || null : null,
          bill_date: parsedDate,
          status: STATUS.PENDING,
        },
      });
    });

    console.log(
      `[BILL] Submitted bill=${bill.id} user=${userId} claimed=₹${amount.toFixed(2)}`
    );
    return bill;
  }

  /**
   * A member's own bills, newest first.
   *
   * Explicitly SELECTed, because the row carries two things the member must not
   * see: `reviewed_by` (the reviewing admin's internal user id) and
   * `correlation_id` (an internal support-ticket reference). Neither is
   * rendered by the member UI; returning the whole row handed every member a
   * stable identifier for a specific staff account.
   */
  async getMemberBills(userId) {
    return prisma.shoppingBill.findMany({
      where: { user_id: userId },
      orderBy: { created_at: 'desc' },
      take: 50,
      select: {
        id: true,
        bill_url: true,
        bill_number: true,
        shop_name: true,
        bill_date: true,
        claimed_amount: true,
        verified_amount: true,
        status: true,
        admin_note: true,
        reviewed_at: true,
        created_at: true,
      },
    });
  }

  /** The admin review queue. */
  async listBills({ status, search, limit = 50, offset = 0 } = {}) {
    // Prisma's take/skip are Int. A fractional or out-of-range value reaches
    // the driver as a validation error and surfaces to the admin as a bare 500,
    // so coerce to a sane integer here rather than reporting a crash.
    const take = Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), 200);
    const skip = Math.min(Math.max(Math.trunc(Number(offset)) || 0, 0), Number.MAX_SAFE_INTEGER);

    const q = search ? String(search).trim() : '';
    const userWhere = q
      ? {
          OR: [
            { full_name: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
            { referral_code: { contains: q, mode: 'insensitive' } },
            { phone: { contains: q } },
          ],
        }
      : null;

    const where = {};
    // hasOwnProperty, not `STATUS[status]`: a bare lookup walks the prototype
    // chain, so 'constructor' and 'toString' passed this allow-list and were
    // written straight into the query, returning an empty page whose badges
    // still counted the whole book.
    if (status && Object.prototype.hasOwnProperty.call(STATUS, status)) where.status = status;
    if (userWhere) where.user = userWhere;

    // The per-status counts drive the tab badges, so they must span every
    // status — but they must still respect the SEARCH, or a filtered list sits
    // under badges counting the whole book and the two visibly disagree.
    const countWhere = userWhere ? { user: userWhere } : {};

    const [bills, total, statusCounts] = await Promise.all([
      prisma.shoppingBill.findMany({
        where,
        orderBy: { created_at: 'desc' },
        take,
        skip,
        include: {
          user: {
            select: { id: true, full_name: true, email: true, phone: true, referral_code: true, created_at: true },
          },
        },
      }),
      prisma.shoppingBill.count({ where }),
      prisma.shoppingBill.groupBy({ by: ['status'], where: countWhere, _count: { _all: true } }),
    ]);

    return {
      bills,
      total,
      limit: take,
      offset: skip,
      status_counts: statusCounts.reduce((acc, r) => ({ ...acc, [r.status]: r._count._all }), {}),
      required_amount: SHOPPING_REQUIRED_RUPEES.toFixed(2),
    };
  }

  /**
   * Approve a bill for the amount the admin verified on it.
   *
   * Serializable, because this transaction can credit a sponsor 10% and switch
   * on every future commission from this member. The row is re-read inside the
   * transaction and refused unless it is still PENDING — that guard, not the
   * admin's browser state, is what stops a double approval paying twice.
   */
  async approveBill(billId, { verifiedAmount, adminNote, actorId, correlationId }) {
    const amount = toAmount(verifiedAmount, 'Verified amount');
    const note = adminNote ? String(adminNote).trim().slice(0, 500) : null;

    const result = await prisma.$transaction(
      async (tx) => {
        const bill = await tx.shoppingBill.findUnique({ where: { id: billId } });
        if (!bill) throw Object.assign(new Error('Bill not found'), { status: 404 });
        if (bill.status !== STATUS.PENDING) {
          throw badRequest(`This bill has already been ${bill.status.toLowerCase()}.`);
        }

        // A reconciliation hold means "nothing may move for this member". Every
        // REVERSIBLE consequence of activation already respects it, but the one
        // IRREVERSIBLE consequence — the sponsor's 10%, which is never clawed
        // back — would not: qualificationSnapshot deliberately ignores hold, so
        // approving here would pay out AND burn the once-per-member bonus, so
        // the legitimate activation later would pay nothing. Refuse instead.
        if (await activationService.isOnHold(tx, bill.user_id)) {
          throw badRequest(
            'This member is under a reconciliation hold. Lift the hold before approving their bill.',
            'ACTIVATION_HOLD'
          );
        }

        // Snapshot BEFORE the write, so logTransition can tell whether this
        // approval is what crossed the line.
        const before = await activationService.qualificationSnapshot(tx, bill.user_id);

        const updated = await tx.shoppingBill.update({
          where: { id: billId },
          data: {
            status: STATUS.APPROVED,
            verified_amount: amount,
            admin_note: note,
            reviewed_by: actorId || null,
            reviewed_at: new Date(),
            correlation_id: correlationId || null,
          },
        });

        const after = await activationService.qualificationSnapshot(tx, bill.user_id);

        // Appends ACTIVATED when this approval crossed ₹2,000, and pays the
        // sponsor's 10% on the FIRST such crossing only.
        await activationService.logTransition(tx, bill.user_id, before, after, {
          actorId,
          correlationId,
          extra: { bill_id: billId, verified_amount: amount.toFixed(2) },
        });

        return { bill: updated, before, after };
      },
      { timeout: 15000, isolationLevel: 'Serializable' }
    );

    console.log(
      `[BILL] Approved bill=${billId} user=${result.bill.user_id} ` +
      `verified=₹${amount.toFixed(2)} actor=${actorId} ` +
      `qualified=${result.before.qualified}->${result.after.qualified}`
    );
    return {
      bill: result.bill,
      activated: !result.before.qualified && result.after.qualified,
      state: await activationService.getState(prisma, result.bill.user_id),
    };
  }

  /** Reject a pending bill. Reason is mandatory — the member is owed one. */
  async rejectBill(billId, { adminNote, actorId, correlationId }) {
    const note = String(adminNote || '').trim();
    if (!note) throw badRequest('A reason is required so the member knows what to fix.');

    // Serializable and conditional, matching approve/revoke. As a Read
    // Committed read-then-`update({where:{id}})` this could LOSE A RACE with a
    // concurrent approval: the update blocked, re-evaluated its WHERE against
    // the newly-APPROVED row, still matched on id, and overwrote it — flipping
    // an activated member back to inactive with no SUSPENDED event and the
    // sponsor's 10% already paid. The status is now part of the WHERE, so a
    // bill that stopped being PENDING matches nothing.
    const bill = await prisma.$transaction(
      async (tx) => {
        const found = await tx.shoppingBill.findUnique({ where: { id: billId } });
        if (!found) throw Object.assign(new Error('Bill not found'), { status: 404 });
        if (found.status !== STATUS.PENDING) {
          throw badRequest(`This bill has already been ${found.status.toLowerCase()}.`);
        }

        const written = await tx.shoppingBill.updateMany({
          where: { id: billId, status: STATUS.PENDING },
          data: {
            status: STATUS.REJECTED,
            admin_note: note.slice(0, 500),
            reviewed_by: actorId || null,
            reviewed_at: new Date(),
            correlation_id: correlationId || null,
          },
        });
        if (written.count === 0) {
          throw badRequest('This bill was just reviewed by someone else. Reload the queue.');
        }
        return tx.shoppingBill.findUnique({ where: { id: billId } });
      },
      { timeout: 15000, isolationLevel: 'Serializable' }
    );

    console.log(`[BILL] Rejected bill=${billId} user=${bill.user_id} actor=${actorId}`);
    return bill;
  }

  /**
   * Undo an approval that should not have been given.
   *
   * The member's approved total drops, and if that takes them back under
   * ₹2,000 logTransition appends SUSPENDED and their ID goes inactive again —
   * withdrawals close and their sponsor stops earning from them.
   *
   * The sponsor's 10% is deliberately NOT clawed back. It is paid once per
   * member ever, on first activation, and reversing a credit that has since
   * been spent or withdrawn creates a negative balance the member cannot act
   * on. If a bonus was paid on a fraudulent bill, reverse it deliberately
   * through the admin wallet adjustment, where it is recorded as such.
   */
  async revokeBill(billId, { adminNote, actorId, correlationId }) {
    const note = String(adminNote || '').trim();
    if (!note) throw badRequest('A reason is required to revoke an approved bill.');

    const result = await prisma.$transaction(
      async (tx) => {
        const bill = await tx.shoppingBill.findUnique({ where: { id: billId } });
        if (!bill) throw Object.assign(new Error('Bill not found'), { status: 404 });
        if (bill.status !== STATUS.APPROVED) {
          throw badRequest('Only an approved bill can be revoked.');
        }

        const before = await activationService.qualificationSnapshot(tx, bill.user_id);

        const updated = await tx.shoppingBill.update({
          where: { id: billId },
          data: {
            status: STATUS.REVOKED,
            admin_note: note.slice(0, 500),
            reviewed_by: actorId || null,
            reviewed_at: new Date(),
            correlation_id: correlationId || null,
          },
        });

        const after = await activationService.qualificationSnapshot(tx, bill.user_id);
        await activationService.logTransition(tx, bill.user_id, before, after, {
          actorId,
          correlationId,
          extra: { bill_id: billId, revoked: true },
        });

        return { bill: updated, before, after };
      },
      { timeout: 15000, isolationLevel: 'Serializable' }
    );

    console.warn(
      `[BILL] REVOKED bill=${billId} user=${result.bill.user_id} actor=${actorId} ` +
      `qualified=${result.before.qualified}->${result.after.qualified} reason="${note}"`
    );
    return {
      bill: result.bill,
      suspended: result.before.qualified && !result.after.qualified,
      state: await activationService.getState(prisma, result.bill.user_id),
    };
  }
}

module.exports = new ShoppingBillService();
module.exports.STATUS = STATUS;
