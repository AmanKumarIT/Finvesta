const { Decimal } = require('@prisma/client/runtime/library');
const {
  directBonusSplitFor,
  isSplitReferralRegistration,
  depositFundedAt,
} = require('../utils/activationPolicy');

// Bonus rates depend on when the deposit was funded. Deposits funded before
// 2 Oct 2026 IST pay 5% to the sponsor. Later deposits pay 3%, 2% and 1%
// to the first three uplines.
//
// Each hop uses its own transaction type and the deposit ID as its reference.
// The existence check prevents duplicate payouts on a retry. Callers must
// serialize concurrent settlements for the same deposit (ENHANCEMENT_PLAN.md R3).
// A legacy 5% payment settles the full deposit, even after the split takes effect.
//
// The caller checks whether the depositor is active. An upline without a wallet
// is skipped and their share stays with that hop.

// Between the split hop-1 rate (3%) and the legacy rate (5%), so paise
// rounding on either side can never flip the reading.
const LEGACY_HOP1_THRESHOLD = new Decimal('0.04');

/**
 * True when an existing hop-1 (DIRECT_BONUS) row on a split member's deposit
 * was paid at the legacy 5% — i.e. it already settled the whole deposit.
 */
function isLegacyRateHop1(rowAmount, depositAmount) {
  const principal = new Decimal(depositAmount || 0);
  if (!principal.gt(0) || rowAmount === null || rowAmount === undefined) return false;
  return new Decimal(rowAmount).gte(principal.mul(LEGACY_HOP1_THRESHOLD));
}

function rateLabel(rate) {
  // Decimal('0.03') -> "3"; Decimal('0.025') -> "2.5". Never a float.
  return new Decimal(rate).mul(100).toString();
}

function describeBonus(entry, amount, memberName, note) {
  const who = memberName || (entry.hop === 1 ? 'your direct' : 'a member of your team');
  return (
    `${entry.label} (${rateLabel(entry.rate)}%) on ₹${amount.toFixed(2)} deposit by ${who}` +
    (note ? ` (${note})` : '')
  );
}

class DirectBonusService {
  /**
   * Pay every hop of the direct bonus on ONE deposit. No member-activation
   * check — see payForNewDeposit for the door version.
   *
   * @param {object} tx         an open Prisma transaction client
   * @param {object} opts
   * @param {string} opts.memberId   the DEPOSITING member
   * @param {string} opts.depositId  Deposit.id — the reference_id of every row
   * @param {Decimal|string|number} opts.amount  the money actually credited
   * @param {string} [opts.note]     appended to the description, e.g. which door
   * @param {object} [opts.member]   { sponsor_id, full_name, created_at } if the
   *                                 caller already read it (saves a round-trip)
   * @param {Date|string} [opts.fundedAt] the deposit's funding instant, if the
   *                                 caller already knows it; otherwise it is
   *                                 read from the Deposit row. It picks the scheme.
   * @returns {Promise<{ scheme: 'LEGACY'|'SPLIT', paid: object[], skipped: object[] }>}
   */
  async payForDeposit(tx, { memberId, depositId, amount, note, member, fundedAt } = {}) {
    const result = { scheme: 'LEGACY', paid: [], skipped: [] };

    const buyer = member || (await tx.user.findUnique({
      where: { id: memberId },
      select: { sponsor_id: true, full_name: true, created_at: true },
    }));
    if (!buyer?.sponsor_id) return result;

    const principal = new Decimal(amount || 0);
    if (!principal.gt(0)) return result;

    const funded = await this._fundedAt(tx, depositId, fundedAt);
    const split = directBonusSplitFor(funded);
    result.scheme = isSplitReferralRegistration(funded) ? 'SPLIT' : 'LEGACY';

    if (result.scheme === 'SPLIT') {
      const hop1 = await tx.transaction.findFirst({
        where: { type: split[0].type, reference_id: depositId },
        select: { amount: true },
      });
      if (hop1 && isLegacyRateHop1(hop1.amount, principal)) {
        for (const entry of split) {
          result.skipped.push({ hop: entry.hop, type: entry.type, recipient_id: null, reason: 'SETTLED_AT_LEGACY_RATE' });
        }
        return result;
      }
    }

    // Cycle guard: a corrupt sponsor loop must never route a bonus back to the
    // depositor or pay one person twice for one deposit.
    const seen = new Set([memberId]);
    let recipientId = buyer.sponsor_id;

    for (let i = 0; i < split.length; i += 1) {
      const entry = split[i];
      if (!recipientId || seen.has(recipientId)) break;
      seen.add(recipientId);

      const already = await tx.transaction.findFirst({
        where: { type: entry.type, reference_id: depositId },
        select: { id: true },
      });

      if (already) {
        result.skipped.push({ hop: entry.hop, type: entry.type, recipient_id: recipientId, reason: 'ALREADY_PAID' });
      } else {
        const wallet = await tx.wallet.findUnique({
          where: { user_id: recipientId },
          select: { principal_balance: true },
        });
        const bonus = principal.mul(entry.rate);
        if (!wallet) {
          result.skipped.push({ hop: entry.hop, type: entry.type, recipient_id: recipientId, reason: 'NO_WALLET' });
        } else if (bonus.gt(0)) {
          await tx.wallet.update({
            where: { user_id: recipientId },
            data: { referral_balance: { increment: bonus } },
          });
          await tx.transaction.create({
            data: {
              user_id: recipientId,
              wallet_type: 'REFERRAL',
              type: entry.type,
              reference_id: depositId,
              amount: bonus,
              description: describeBonus(entry, principal, buyer.full_name, note),
            },
          });
          result.paid.push({ hop: entry.hop, type: entry.type, recipient_id: recipientId, amount: bonus });
        }
      }

      // Next upline — only read when there is a further hop to pay.
      if (i + 1 < split.length) {
        const up = await tx.user.findUnique({
          where: { id: recipientId },
          select: { sponsor_id: true },
        });
        recipientId = up?.sponsor_id || null;
      }
    }

    if (result.skipped.some((s) => s.reason === 'NO_WALLET')) {
      console.log(
        `[DIRECT_BONUS] member=${memberId} deposit=${depositId} scheme=${result.scheme} ` +
        `skipped hop(s) with no wallet: ${result.skipped.filter((s) => s.reason === 'NO_WALLET').map((s) => `${s.hop}:${s.recipient_id}`).join(', ')}`
      );
    }
    return result;
  }

  /**
   * The commission-door version: pays only when the depositing member's ID is
   * active (owner rule, 2026-09-02). Otherwise nothing is written and the
   * whole bonus is DEFERRED — ActivationService settles it, per hop, the moment
   * the ID activates (owner rule, 2026-09-03).
   *
   * sponsor_id is tested before the activation round-trip: a sponsorless
   * member (the top of every tree) has nothing to pay or defer.
   *
   * @returns {Promise<{ scheme, paid, skipped, deferred: boolean }>}
   */
  async payForNewDeposit(tx, { memberId, depositId, amount, note, fundedAt } = {}) {
    const buyer = await tx.user.findUnique({
      where: { id: memberId },
      select: { sponsor_id: true, full_name: true, created_at: true },
    });
    if (!buyer?.sponsor_id) return { scheme: 'LEGACY', paid: [], skipped: [], deferred: false };

    // Required lazily: ActivationService itself requires this module.
    const activationService = require('./ActivationService');
    if (!(await activationService.isMemberActivated(tx, memberId))) {
      console.log(`[DIRECT_BONUS] Skipped: member=${memberId} ID not active yet (deposit=${depositId})`);
      const funded = await this._fundedAt(tx, depositId, fundedAt);
      return { scheme: isSplitReferralRegistration(funded) ? 'SPLIT' : 'LEGACY', paid: [], skipped: [], deferred: true };
    }

    const result = await this.payForDeposit(tx, { memberId, depositId, amount, note, member: buyer, fundedAt });
    return { ...result, deferred: false };
  }

  /**
   * The funding instant that selects a deposit's scheme: the caller's value
   * when given, else the Deposit row's funds_received_at / created_at.
   * Unknown (no row) => null, which reads as LEGACY.
   */
  async _fundedAt(tx, depositId, fundedAt) {
    if (fundedAt !== undefined && fundedAt !== null) return fundedAt;
    const deposit = await tx.deposit.findUnique({
      where: { id: depositId },
      select: { funds_received_at: true, created_at: true },
    });
    return depositFundedAt(deposit);
  }
}

module.exports = new DirectBonusService();
module.exports.DirectBonusService = DirectBonusService;
module.exports.isLegacyRateHop1 = isLegacyRateHop1;
