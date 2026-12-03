const prisma = require('../config/database');

// What a MEMBER may see of their own ledger
//
// Owner rule (8 Oct 2026): when an admin makes any kind of adjustment the
// member must not get a notification or any other sign of it. The admin views
// (AdminService.getAllTransactions, the per-user financials page, exports)
// keep every row and description; only this member-facing reader filters.
//
//   - Every ADMIN_* type is hidden EXCEPT:
//       ADMIN_CHARGE        — the withdrawal fee; member-facing by design.
//       ADMIN_PRINCIPAL_ADD — an admin top-up is real new money, so it is
//                             shown, but as a plain "DEPOSIT" (see
//                             toMemberTransaction), never with admin wording.
//       ADMIN_PRINCIPAL_WITHDRAWAL — an admin principal cut is booked as a
//                             principal withdrawal (owner, 15 Oct 2026), so it
//                             is shown as a plain "WITHDRAWAL_PRINCIPAL".
//   - An ADMIN_PRINCIPAL_ADD whose deposit was later reversed (an
//     ADMIN_PRINCIPAL_REVERSAL with the same reference_id exists) is hidden
//     too, so the deposit and its reversal both vanish.
//   - Rows an admin nullified (corrected_amount = 0, e.g. the upline's bonus on
//     a top-up reversed before 15 Oct 2026 — reversals since then leave the
//     bonus alone) are hidden.
//   - `description` is never sent: it carries the admin's typed reason on
//     admin rows and internal figures on ROI rows, and no member screen
//     renders it.
//
// The explicit list below names every type known today; the ADMIN_ prefix
// test (isMemberHiddenType) also catches any admin type added later.
const USER_HIDDEN_TX_TYPES = [
  'ADMIN_ADJUSTMENT',
  'LEVEL_INCOME_ADJUSTMENT_DEBIT',
  'LEVEL_INCOME_ADJUSTMENT_CREDIT',
  'LEVEL_INCOME_ADJUSTMENT_REVERSAL',
  // Principal an admin corrected with no deposit behind it — the same kind of
  // bookkeeping as an ADMIN_ADJUSTMENT reduction, which was already hidden.
  'ADMIN_PRINCIPAL_CORRECTION_ADD',
  'ADMIN_PRINCIPAL_CORRECTION_SUB',
  // Every other admin action (owner, 8 Oct 2026).
  'ADMIN_PRINCIPAL_REVERSAL',
  'ADMIN_CAP_OVERRIDE',
  'ADMIN_PRINCIPAL_RETROACTIVE',
  'ADMIN_CYCLE_RECALC',
  // Credits written by admin-run scripts (diagnostics/audit-roi-discrepancies,
  // level-income probes). Not ADMIN_-prefixed, so they are named here.
  'ROI_CORRECTION',
  'LEVEL_INCOME_ADJUSTMENT',
];

// The only ADMIN_* types a member ever sees.
const MEMBER_VISIBLE_ADMIN_TYPES = ['ADMIN_CHARGE', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_PRINCIPAL_WITHDRAWAL'];

// Admin types a member sees under a plain name, and only under that name.
const MEMBER_TYPE_ALIASES = {
  ADMIN_PRINCIPAL_ADD: 'DEPOSIT',
  ADMIN_PRINCIPAL_WITHDRAWAL: 'WITHDRAWAL_PRINCIPAL',
};

// The "Deposit" filter on the ADMIN transaction list (AdminService imports
// this): money that went INTO principal as an investment, an admin top-up
// included, with its reversal next to it so the filtered list nets out.
const DEPOSIT_FILTER_TYPES = ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_PRINCIPAL_REVERSAL'];

// The member's "Deposit" filter: their own deposits plus admin top-ups, which
// they see as ordinary deposits. Reversals are hidden from members.
const MEMBER_DEPOSIT_FILTER_TYPES = ['DEPOSIT', 'ADMIN_PRINCIPAL_ADD'];

// The "Withdrawal Principal" filter, member and admin alike: approved member
// withdrawals plus admin principal cuts, which are booked as withdrawals.
// Only ever a READ filter — the untracked-principal sweep
// (AdminService.processRetroactiveAdjustments) must keep summing
// WITHDRAWAL_PRINCIPAL alone.
const WITHDRAWAL_PRINCIPAL_FILTER_TYPES = ['WITHDRAWAL_PRINCIPAL', 'ADMIN_PRINCIPAL_WITHDRAWAL'];

// Columns read for a member's history row. No description, no reference_id
// (on an admin top-up it is the admin-created deposit's id). corrected_amount
// is read only to work out the figure shown; toMemberTransaction drops it.
const MEMBER_TX_SELECT = {
  id: true,
  wallet_type: true,
  type: true,
  amount: true,
  corrected_amount: true,
  created_at: true,
};

// Wallet columns a member may see. admin_principal_adjustment (the running
// total of admin principal edits made without a deposit) is admin-only.
const MEMBER_WALLET_SELECT = {
  user_id: true,
  principal_balance: true,
  roi_balance: true,
  referral_balance: true,
  updated_at: true,
};

function isMemberHiddenType(type) {
  const t = String(type || '');
  if (USER_HIDDEN_TX_TYPES.includes(t)) return true;
  return t.startsWith('ADMIN_') && !MEMBER_VISIBLE_ADMIN_TYPES.includes(t);
}

// The member-facing shape of one ledger row: an admin top-up reads as a
// deposit, an admin principal cut as a principal withdrawal, and a corrected row carries only the figure that stands
// (corrected_amount ?? amount) — corrected_amount itself is never sent, so the
// original figure cannot be read off the row.
function toMemberTransaction(tx) {
  if (!tx) return tx;
  const { corrected_amount: corrected, ...row } = tx;
  if (corrected !== null && corrected !== undefined) row.amount = corrected;
  if (MEMBER_TYPE_ALIASES[row.type]) row.type = MEMBER_TYPE_ALIASES[row.type];
  return row;
}

// Strip admin-only columns from a wallet row, whatever produced it.
function toMemberWallet(wallet) {
  if (!wallet) return wallet;
  const out = {};
  for (const key of Object.keys(MEMBER_WALLET_SELECT)) {
    if (key in wallet) out[key] = wallet[key];
  }
  return out;
}

class WalletService {
  async getWallet(userId) {
    // Use upsert to safely create wallet if it doesn't exist (handles race conditions)
    const wallet = await prisma.wallet.upsert({
      where: { user_id: userId },
      update: {},
      create: { user_id: userId },
      select: MEMBER_WALLET_SELECT,
    });

    return wallet;
  }

  async getTransactions(userId, { type, wallet_type, page = 1, limit = 20 }) {
    const empty = {
      transactions: [],
      pagination: { page, limit, total: 0, pages: 0 },
    };
    const where = { user_id: userId };
    // Never leak admin/reconciliation rows to the user-facing history.
    // If the caller explicitly asks for a hidden type — or for an internal
    // name a member only ever sees aliased (ADMIN_PRINCIPAL_ADD as DEPOSIT,
    // ADMIN_PRINCIPAL_WITHDRAWAL as WITHDRAWAL_PRINCIPAL) — return nothing.
    if (type) {
      if (isMemberHiddenType(type) || MEMBER_TYPE_ALIASES[type]) return empty;
      where.type = type === 'DEPOSIT' ? { in: MEMBER_DEPOSIT_FILTER_TYPES }
        : type === 'WITHDRAWAL_PRINCIPAL' ? { in: WITHDRAWAL_PRINCIPAL_FILTER_TYPES }
        : type;
    } else {
      where.type = { notIn: USER_HIDDEN_TX_TYPES };
    }
    if (wallet_type) where.wallet_type = wallet_type;

    const and = [
      // Structural backstop for admin types added after this list was written.
      {
        OR: [
          { type: { in: MEMBER_VISIBLE_ADMIN_TYPES } },
          { NOT: { type: { startsWith: 'ADMIN_' } } },
        ],
      },
      // Rows an admin nullified. Spelled as an OR because `NOT (x = 0)` is
      // NULL — and so drops the row — when corrected_amount is NULL.
      { OR: [{ corrected_amount: null }, { corrected_amount: { not: 0 } }] },
    ];

    // Admin top-ups that were later reversed: both legs disappear. Done in the
    // WHERE (not after the query) so the pagination total stays exact.
    if (!type || type === 'DEPOSIT') {
      const reversals = await prisma.transaction.findMany({
        where: { user_id: userId, type: 'ADMIN_PRINCIPAL_REVERSAL', reference_id: { not: null } },
        select: { reference_id: true },
      });
      const reversedIds = [...new Set(reversals.map((r) => r.reference_id).filter(Boolean))];
      if (reversedIds.length > 0) {
        and.push({
          OR: [
            { type: { not: 'ADMIN_PRINCIPAL_ADD' } },
            { reference_id: null },
            { reference_id: { notIn: reversedIds } },
          ],
        });
      }
    }
    where.AND = and;

    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      prisma.transaction.findMany({
        where,
        select: MEMBER_TX_SELECT,
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
      }),
      prisma.transaction.count({ where }),
    ]);

    return {
      transactions: transactions.map(toMemberTransaction),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    };
  }
}

module.exports = new WalletService();
module.exports.DEPOSIT_FILTER_TYPES = DEPOSIT_FILTER_TYPES;
module.exports.MEMBER_DEPOSIT_FILTER_TYPES = MEMBER_DEPOSIT_FILTER_TYPES;
module.exports.WITHDRAWAL_PRINCIPAL_FILTER_TYPES = WITHDRAWAL_PRINCIPAL_FILTER_TYPES;
module.exports.USER_HIDDEN_TX_TYPES = USER_HIDDEN_TX_TYPES;
module.exports.MEMBER_VISIBLE_ADMIN_TYPES = MEMBER_VISIBLE_ADMIN_TYPES;
module.exports.MEMBER_WALLET_SELECT = MEMBER_WALLET_SELECT;
module.exports.isMemberHiddenType = isMemberHiddenType;
module.exports.toMemberTransaction = toMemberTransaction;
module.exports.toMemberWallet = toMemberWallet;
