/**
 * A tiny in-memory stand-in for the Prisma client, for the withdrawal-side
 * guards in CapService.
 *
 * ── why a fake evaluator rather than a canned-answer stub ──
 * These guards are SELECTION rules. What makes them right or wrong is which
 * deposits they count, so a stub that returns a fixed sum tests the arithmetic
 * and leaves the actual rule — the `where` — untested. Break the predicate and
 * a canned stub still passes.
 *
 * So this evaluates the `where` against real rows. Change the predicate and the
 * numbers move; the assertions are about member-visible outcomes ("this member
 * may withdraw 50,000") rather than about query shapes.
 *
 * ── it fails loudly, never silently ──
 * Every unsupported operator, and every reference to a column a row does not
 * define, THROWS. That is the point: a fake that quietly returned "no match"
 * for a filter it did not understand would turn a real regression into a green
 * test, which is the failure mode this suite was rewritten to avoid. If
 * CapService starts using an operator this does not model, the tests break and
 * ask to be taught it — they do not go vacuous.
 *
 * It is deliberately NOT a general Prisma emulator. It models exactly the
 * operators the code under test uses, and nothing more.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const { CAP_CUTOFF_UTC, maxEligibleFor } = require('../../src/utils/capPolicy');

const unsupported = (what) =>
  new Error(
    `fakeDb does not model ${what}. The code under test started using it — ` +
    'teach this helper, do not weaken the test.'
  );

/** Every column the guards under test may filter, select or order on. */
const DEPOSIT_COLUMNS = [
  'id', 'user_id', 'amount', 'cycle_amount', 'cycle_rebased_at', 'policy_version', 'max_eligible', 'total_received',
  'is_capped', 'capped_at', 'is_active', 'created_at', 'funds_received_at',
  'renewed_by_deposit_id', 'renewed_at', 'lock_start', 'lock_end',
];

function compare(a, b) {
  if (a instanceof Date || b instanceof Date) {
    return new Date(a).getTime() - new Date(b).getTime();
  }
  const da = new Decimal(a);
  const db = new Decimal(b);
  return da.cmp(db);
}

function matchField(value, condition, column) {
  const absent = value === null || value === undefined;

  if (condition === null) return absent;
  if (condition instanceof Date) return !absent && compare(value, condition) === 0;
  if (condition instanceof Decimal) return !absent && compare(value, condition) === 0;
  if (typeof condition !== 'object') return value === condition;

  for (const [op, operand] of Object.entries(condition)) {
    switch (op) {
      case 'not':
        if (operand !== null) throw unsupported(`{ not: ${JSON.stringify(operand)} } on ${column}`);
        if (absent) return false;
        break;
      case 'gte':
        if (absent) return false; // SQL: NULL >= x is never true
        if (compare(value, operand) < 0) return false;
        break;
      case 'lt':
        if (absent) return false;
        if (compare(value, operand) >= 0) return false;
        break;
      default:
        throw unsupported(`operator "${op}" on ${column}`);
    }
  }
  return true;
}

function matchWhere(row, where) {
  for (const [key, condition] of Object.entries(where || {})) {
    if (key === 'OR') {
      if (!condition.some((sub) => matchWhere(row, sub))) return false;
      continue;
    }
    if (key === 'AND') {
      if (!condition.every((sub) => matchWhere(row, sub))) return false;
      continue;
    }
    if (key === 'NOT') throw unsupported('a NOT clause');
    // A column the row does not define is a typo or a schema drift, not a
    // non-match: answering "no rows" would hide it.
    if (!(key in row)) throw unsupported(`column "${key}" (not present on the row)`);
    if (!matchField(row[key], condition, key)) return false;
  }
  return true;
}

function project(row, select) {
  if (!select) return { ...row };
  const out = {};
  for (const [column, wanted] of Object.entries(select)) {
    if (wanted !== true) throw unsupported(`select: { ${column}: ${JSON.stringify(wanted)} }`);
    if (!(column in row)) throw unsupported(`select of unknown column "${column}"`);
    out[column] = row[column];
  }
  return out;
}

function sortRows(rows, orderBy) {
  if (!orderBy) return rows;
  const keys = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const clause of keys) {
      const [column, direction] = Object.entries(clause)[0];
      if (direction !== 'asc' && direction !== 'desc') {
        throw unsupported(`orderBy direction "${direction}"`);
      }
      const av = a[column];
      const bv = b[column];
      const aAbsent = av === null || av === undefined;
      const bAbsent = bv === null || bv === undefined;
      if (aAbsent && bAbsent) continue;
      if (aAbsent) return 1; // Postgres default: NULLS LAST for ASC
      if (bAbsent) return -1;
      const c = compare(av, bv);
      if (c !== 0) return direction === 'asc' ? c : -c;
    }
    return 0;
  });
}

// row factories
// Shaped exactly as CapService.depositCapFields would have stamped them, so a
// test scenario cannot describe a row production could never write.

let seq = 0;

function baseDeposit(overrides) {
  seq += 1;
  return {
    id: `d${seq}`,
    user_id: 'u1',
    amount: new Decimal(0),
    // The 3X cycle principal. NULL on legacy rows; topupDeposit stamps it
    // equal to amount, as depositCapFields and the 20261008 backfill do.
    cycle_amount: null,
    cycle_rebased_at: null,
    policy_version: null,
    max_eligible: null,
    total_received: new Decimal(0),
    is_capped: false,
    capped_at: null,
    is_active: true,
    created_at: new Date(CAP_CUTOFF_UTC.getTime() - 86_400_000),
    funds_received_at: null,
    renewed_by_deposit_id: null,
    renewed_at: null,
    lock_start: null,
    lock_end: null,
    ...overrides,
  };
}

/** A pre-cutoff investment: uncapped, principal separately withdrawable. */
function legacyDeposit(amount, fundedAt, extra = {}) {
  const when = fundedAt || new Date(CAP_CUTOFF_UTC.getTime() - 86_400_000);
  return baseDeposit({
    amount: new Decimal(amount),
    policy_version: 'LEGACY',
    created_at: when,
    funds_received_at: when,
    ...extra,
  });
}

/**
 * A post-cutoff deposit by a member holding `legacy_roi_override`: stamped
 * LEGACY with no ceiling, exactly like a pre-cutoff row, but funded after the
 * cutoff. This is the row both findings are about.
 */
function overrideDeposit(amount, fundedAt, extra = {}) {
  const when = fundedAt || new Date(CAP_CUTOFF_UTC.getTime() + 86_400_000);
  return legacyDeposit(amount, when, extra);
}

/** A post-cutoff 3X tranche, carrying its own budget. */
function topupDeposit(amount, fundedAt, extra = {}) {
  const when = fundedAt || new Date(CAP_CUTOFF_UTC.getTime() + 86_400_000);
  return baseDeposit({
    amount: new Decimal(amount),
    policy_version: 'TOPUP_3X_V1',
    cap_multiplier: new Decimal(3),
    max_eligible: maxEligibleFor(amount),
    cycle_amount: new Decimal(amount),
    created_at: when,
    funds_received_at: when,
    ...extra,
  });
}

/** A 3X tranche that has paid out its whole budget and awaits renewal. */
function exhaustedTopup(amount, fundedAt, extra = {}) {
  const row = topupDeposit(amount, fundedAt, extra);
  row.total_received = new Decimal(row.max_eligible);
  row.is_capped = true;
  row.capped_at = row.created_at;
  return row;
}

// the client

/**
 * @param {object} opts
 * @param {number|string} opts.principal  the member's wallet principal balance
 * @param {object[]} opts.deposits        rows from the factories above
 * @param {string} [opts.userId]
 */
function makeDb({ principal, deposits = [], userId = 'u1' }) {
  const rows = deposits.map((d) => ({ ...d, user_id: d.user_id === 'u1' ? userId : d.user_id }));
  for (const row of rows) {
    for (const column of DEPOSIT_COLUMNS) {
      if (!(column in row)) throw new Error(`test row is missing column "${column}"`);
    }
  }

  const rawCalls = [];

  const db = {
    rows,
    rawCalls,
    wallet: {
      findUnique: async ({ where, select }) => {
        if (where.user_id !== userId) return null;
        return project({ user_id: userId, principal_balance: new Decimal(principal) }, select);
      },
    },
    deposit: {
      findUnique: async ({ where, select }) => {
        const found = rows.find((r) => r.id === where.id);
        return found ? project(found, select) : null;
      },
      findFirst: async ({ where, select }) => {
        const found = rows.find((r) => matchWhere(r, where));
        return found ? project(found, select) : null;
      },
      findMany: async ({ where, select, orderBy }) =>
        sortRows(rows.filter((r) => matchWhere(r, where)), orderBy).map((r) => project(r, select)),
      aggregate: async ({ where, _sum }) => {
        const keys = Object.keys(_sum || {});
        if (keys.length === 0) throw unsupported('an aggregate with no _sum');
        const matched = rows.filter((r) => matchWhere(r, where));
        const sums = {};
        for (const column of keys) {
          if (_sum[column] !== true) throw unsupported(`_sum: { ${column}: ... }`);
          // Prisma returns null, not 0, when nothing matched.
          sums[column] = matched.length === 0
            ? null
            : matched.reduce((acc, r) => acc.add(new Decimal(r[column] || 0)), new Decimal(0));
        }
        return { _sum: sums };
      },
    },
    // linkRenewal's atomic slot claim. Recorded rather than executed: the
    // assertions are about WHETHER the claim was attempted at all.
    $queryRaw: (strings, ...values) => {
      rawCalls.push({ sql: strings.join('?'), values });
      return Promise.resolve([]);
    },
  };

  return db;
}

module.exports = {
  makeDb,
  legacyDeposit,
  overrideDeposit,
  topupDeposit,
  exhaustedTopup,
  DEPOSIT_COLUMNS,
};
