/**
 * Settle PAST data under the owner decisions of 15 Oct 2026:
 *   "If admin INCREASES principal it is an INVESTMENT and the sponsors get the
 *    bonuses and everything else a real investment gets."
 *   A top-up reversal no longer takes the uplines' referral bonus back.
 *
 * DRY RUN BY DEFAULT — strictly read-only, prints the full plan. Nothing is
 * written without --apply.
 *
 *   !! 16 Oct 2026: the 12 raises of 11-16 Oct were settled ANOTHER way. The
 *   owner wanted the referral bonus delivered that day, so it was paid
 *   directly: one REFERRAL row per hop (DIRECT_BONUS / _L2 / _L3) whose
 *   reference_id is the ADMIN_CYCLE_RECALC transaction itself; the principal
 *   stays in the rebased cycles and no Deposit was created. A raise that
 *   already carries such rows is SETTLED here and never re-booked — doing
 *   step 1 on it would pay the uplines a second time. Step 1 below therefore
 *   only applies to a recalc raise made AFTER that back-pay (and the editor
 *   refuses those since 15 Oct, so normally none).
 *
 *   STEP 1. "Recalculate 3X cycle" saves that RAISED principal
 *     (ADMIN_CYCLE_RECALC, "principal X -> Y" with Y > X; 8 rows, 11-14 Oct
 *     2026). Each raise is re-booked as the top-up it now is, per member:
 *       a. every running cycle the raise rebased UP (cycle_amount > amount) goes
 *          back to its own money: cycle_amount = amount, max_eligible =
 *          max(3 x amount, total_received) — closed quietly, exactly like
 *          planCycleRecalc, when 3 x amount is at or below what it received;
 *       b. ONE new Deposit per raise: source 'ADMIN', amount = the raise,
 *          funds_received_at = the recalc instant (so the 3/2/1 split and Future
 *          Nova apply as on that day), 3X stamp from CapService.depositCapFields
 *          at that instant, total_received 0, last_roi_at = now (no back-paid
 *          ROI);
 *       c. CapService.linkRenewal, as an admin top-up does;
 *       d. an ADMIN_PRINCIPAL_ADD row (the member sees a plain DEPOSIT) whose
 *          description carries the idempotency tag settle-recalc-raise:<id>;
 *       e. DirectBonusService.payForNewDeposit — paid now, or deferred until the
 *          member's ID activates, exactly as for any admin top-up.
 *     Wallet principal and admin_principal_adjustment are NOT touched: the
 *     money moves from the rebased cycles to the new deposit, so the
 *     untracked-principal sweep identity
 *       principal - Σ cycle base + Σ WITHDRAWAL_PRINCIPAL - adjustment
 *     is asserted identical before and after, per member.
 *     A member is SKIPPED (printed as a mismatch) when the rebased-up deposits
 *     do not add up to exactly their raises, one of them is already capped or
 *     renewed, or they also have a recalc cut, re-sync or untracked-principal
 *     shift — those need a person to read them.
 *
 *   STEP 2. Referral bonus taken back by a top-up reversal (a DIRECT_BONUS /
 *     _L2 / _L3 row with corrected_amount = 0 and the reversal's " — adjusted"
 *     marker, whose deposit has an ADMIN_PRINCIPAL_REVERSAL row) is restored:
 *     corrected_amount back to null, " — restored" appended, and the
 *     recipient's referral wallet credited with `amount`. Only when the
 *     deposit's zeroed rows add up to the "referral bonus of ₹X taken back" on
 *     its reversal row; otherwise printed as a step-2 mismatch, untouched.
 *
 * --exclude=TFGxxxx,...  members never touched, in either step; listed under
 *   "needs owner decision" with their numbers. ADDED to the default TFG22332
 *   (its raise re-covered deposits from a double-save race, and its reversed
 *   race-duplicate deposit carries a clawed bonus); --no-default-exclude drops
 *   the default.
 *
 * --activation-enforcement=on|off  production's SHOPPING_ACTIVATION_ENFORCEMENT
 *   (a BACKEND service variable — `railway run -s Postgres` does not carry it).
 *   Decides "paid now vs deferred"; required with --apply.
 *
 * --apply: one transaction per member under the SAME per-member 3X advisory
 *   lock the wallet editor and the nightly ROI engine take, then the wallet row
 *   lock (same order). Refused between 00:00 and 00:30 IST (nightly ROI).
 *   Idempotent: a member whose tag row exists, and a bonus row already
 *   restored, are skipped on a re-run.
 *
 * Usage (from backend/):
 *   dry run:  node diagnostics/ro.js run settle-recalc-raises.js [--exclude=...] [--activation-enforcement=on|off]
 *   apply (the owner, admin login, after approving the dry run; check the
 *   backend service's SHOPPING_ACTIVATION_ENFORCEMENT first):
 *     railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/settle-recalc-raises.js --apply --activation-enforcement=on'
 *
 * Never prints a connection string, and no personal data beyond names/codes.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const { CAP_MULTIPLIER, cycleBaseOf, maxEligibleFor } = require('../src/utils/capPolicy');
const { directBonusSplitFor, MIN_TOPUP_RUPEES, DIRECT_BONUS_TYPES } = require('../src/utils/activationPolicy');

const ZERO = new Decimal(0);
const TAG_PREFIX = 'settle-recalc-raise:';
const DEFAULT_EXCLUDE = ['TFG22332'];
// The nightly ROI run starts at 00:00 IST; stay out of its way.
const NIGHTLY_WINDOW_MINUTES = 30;
const IST_OFFSET_MS = 330 * 60 * 1000;

const D = (v) => new Decimal(String(v ?? 0));
const money = (v) => `₹${D(v).toFixed(2)}`;
const ist = (d) => (d ? new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ') : '-');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "11 Oct 2026" — the calendar day in IST. */
function istDay(value) {
  const d = new Date(new Date(value).getTime() + IST_OFFSET_MS);
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

// Pure planning (tests/settleRecalcRaises.test.js)

function parseArgs(argv) {
  const out = { apply: false, exclude: new Set(), activationEnforcement: null };
  // --exclude ADDS to the default list: dropping TFG22332 by naming someone
  // else would let step 2 pay back its race-duplicate bonus. Opting out of
  // the default takes an explicit --no-default-exclude.
  let withDefault = true;
  for (const a of argv) {
    if (a === '--apply') out.apply = true;
    else if (a === '--no-default-exclude') withDefault = false;
    else if (a.startsWith('--exclude=')) {
      for (const s of a.slice('--exclude='.length).split(',')) {
        const code = s.trim().toUpperCase();
        if (code) out.exclude.add(code);
      }
    } else if (a.startsWith('--activation-enforcement=')) {
      const v = a.slice('--activation-enforcement='.length).trim().toLowerCase();
      if (v !== 'on' && v !== 'off') throw new Error('--activation-enforcement must be on or off');
      out.activationEnforcement = v;
    } else {
      throw new Error(`unknown argument ${a} (expected --apply, --activation-enforcement=on|off, --exclude=TFGxxxx,..., --no-default-exclude)`);
    }
  }
  if (withDefault) for (const code of DEFAULT_EXCLUDE) out.exclude.add(code);
  return out;
}

/** True between 00:00 and 00:30 IST, while the nightly ROI run may be paying. */
function inNightlyRoiWindow(now = new Date()) {
  const d = new Date(new Date(now).getTime() + IST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes() < NIGHTLY_WINDOW_MINUTES;
}

/**
 * Read an ADMIN_CYCLE_RECALC description back into numbers. Returns null when
 * it has no "principal X -> Y" (never written by this code base, but a row
 * must not be guessed at).
 */
function parseRecalc(description) {
  const text = description || '';
  const m = /principal\s+([\d.,]+)\s*->\s*([\d.,]+)/i.exec(text);
  if (!m) return null;
  const from = D(m[1].replace(/,/g, ''));
  const to = D(m[2].replace(/,/g, ''));
  const cycles = [];
  const re = /cycle\s+([0-9a-f-]{36}):\s*principal\s+([\d.]+)\s*->\s*([\d.]+)/gi;
  let c;
  while ((c = re.exec(text)) !== null) cycles.push({ id: c[1], from: D(c[2]), to: D(c[3]) });
  const shift = /untracked-principal adjustment\s+(-?[\d.]+)/i.exec(text);
  return {
    from,
    to,
    diff: to.sub(from),
    resync: /\(unchanged;/.test(text),
    sweepShift: shift ? D(shift[1]) : ZERO,
    cycles,
  };
}

/**
 * Put a cycle the raise rebased up back on its own money. Same closing rule as
 * AdminService.planCycleRecalc: a ceiling at or below what the cycle already
 * received closes it quietly (ceiling = received, renewed by itself, so it is
 * no renewal slot and freezes nothing).
 */
function planRevert(deposit) {
  const amount = D(deposit.amount);
  const received = D(deposit.total_received);
  const ceiling = maxEligibleFor(amount, CAP_MULTIPLIER);
  const closed = ceiling.lte(received);
  return {
    id: deposit.id,
    amount,
    oldCyc: cycleBaseOf(deposit),
    oldMax: D(deposit.max_eligible),
    received,
    newCyc: amount,
    newMax: closed ? received : ceiling,
    closed,
  };
}

/** The Deposit update for one planned revert. `at` stamps a quiet close. */
function revertData(r, at) {
  // cycle_rebased_at back to null: the cycle is on its own money again, and the
  // raise was the only recalculation it ever had (any other one is a mismatch).
  return r.closed
    ? {
      cycle_amount: r.newCyc, max_eligible: r.newMax, cycle_rebased_at: null,
      is_capped: true, capped_at: at, renewed_by_deposit_id: r.id, renewed_at: at,
    }
    : { cycle_amount: r.newCyc, max_eligible: r.newMax, cycle_rebased_at: null };
}

/**
 * principal - Σ cycle base + Σ WITHDRAWAL_PRINCIPAL - adjustment: what
 * AdminService.processRetroactiveAdjustments would mint as untracked principal.
 */
function sweepIdentity({ principal, deposits, withdrawn, adjustment }) {
  const base = deposits.reduce((acc, d) => acc.add(cycleBaseOf(d)), ZERO);
  return D(principal).sub(base).add(D(withdrawn)).sub(D(adjustment));
}

/**
 * Plan STEP 1 for one member.
 *
 * @param {object}   p
 * @param {object[]} p.recalcs   EVERY ADMIN_CYCLE_RECALC row of the member { id, description, created_at }
 * @param {object[]} p.deposits  EVERY Deposit row of the member
 * @param {Set}      p.tagged    recalc ids whose settle tag row already exists
 * @param {Set}      p.bonusPaid recalc ids that already carry DIRECT_BONUS* rows
 *                               (reference_id = the recalc row; the 16 Oct 2026
 *                               back-pay) — settled, never re-booked
 * @param {boolean}  p.excluded
 * @returns {{ status: 'PLAN'|'SETTLED'|'EXCLUDED'|'MISMATCH', reasons: string[],
 *   raise: Decimal, delta: Decimal, raises: object[], reverts: object[], newDeposits: object[] }}
 */
function planMember({ recalcs, deposits, tagged = new Set(), bonusPaid = new Set(), excluded = false }) {
  const parsed = recalcs.map((r) => ({ row: r, p: parseRecalc(r.description) }));
  const raises = parsed.filter((x) => x.p && x.p.diff.gt(0));
  const others = parsed.filter((x) => !x.p || !x.p.diff.gt(0));
  const raise = raises.reduce((acc, x) => acc.add(x.p.diff), ZERO);
  const up = deposits.filter((d) => d.cycle_amount !== null && d.cycle_amount !== undefined
    && D(d.cycle_amount).gt(D(d.amount)));
  const delta = up.reduce((acc, d) => acc.add(D(d.cycle_amount).sub(D(d.amount))), ZERO);
  const reverts = up.map(planRevert);
  const newDeposits = raises.map((x) => ({
    recalcId: x.row.id,
    amount: x.p.diff,
    fundedAt: new Date(x.row.created_at),
    from: x.p.from,
    to: x.p.to,
    tag: `${TAG_PREFIX}${x.row.id}`,
  }));
  const base = { raise, delta, raises, reverts, newDeposits, reasons: [] };

  if (excluded) return { ...base, status: 'EXCLUDED', reasons: ['excluded (--exclude)'] };
  const done = raises.filter((x) => tagged.has(x.row.id)).length;
  if (raises.length > 0 && done === raises.length) return { ...base, status: 'SETTLED', reasons: ['already settled (tag row exists)'] };
  // The 16 Oct 2026 back-pay: bonus rows sit on the recalc row itself. Those
  // uplines were paid; re-booking the raise would pay them again.
  const paidOnRow = raises.filter((x) => bonusPaid.has(x.row.id)).length;
  if (raises.length > 0 && paidOnRow === raises.length) {
    return { ...base, status: 'SETTLED', reasons: ['referral bonus already paid on the recalc row itself (16 Oct 2026 back-pay) — not re-booked'] };
  }

  const reasons = [];
  if (done > 0) reasons.push(`only ${done} of ${raises.length} raises carry a settle tag`);
  if (paidOnRow > 0) reasons.push(`${paidOnRow} of ${raises.length} raises already carry DIRECT_BONUS* rows (16 Oct 2026 back-pay)`);
  for (const x of others) {
    if (!x.p) reasons.push(`recalc ${x.row.id} has no readable "principal X -> Y"`);
    else if (x.p.resync) reasons.push(`also has a re-sync recalc (${istDay(x.row.created_at)})`);
    else reasons.push(`also has a recalc cut ${x.p.from.toFixed(2)} -> ${x.p.to.toFixed(2)} (${istDay(x.row.created_at)})`);
  }
  for (const x of raises) {
    if (!x.p.sweepShift.isZero()) reasons.push(`raise ${istDay(x.row.created_at)} moved the untracked-principal adjustment by ${x.p.sweepShift.toFixed(2)}`);
    if (x.p.diff.lt(MIN_TOPUP_RUPEES)) reasons.push(`raise of ${x.p.diff.toFixed(2)} is below the ₹${MIN_TOPUP_RUPEES.toFixed(0)} top-up minimum`);
  }
  const named = new Set(raises.flatMap((x) => x.p.cycles.map((c) => c.id)));
  for (const d of up) {
    if (!named.has(d.id)) reasons.push(`deposit ${d.id} is rebased up but not named by any raise`);
    // A finished cycle (or one already renewed) is not just "back on its own
    // money": reverting it would overwrite capped_at and the renewal link —
    // clearing a genuine renewal slot or the deposit that filled it.
    if (d.is_capped || d.renewed_by_deposit_id) {
      reasons.push(`deposit ${d.id} is rebased up but already ${d.is_capped ? 'capped' : 'renewed'}`);
    }
  }
  if (up.length === 0) reasons.push('no deposit is rebased up any more');
  if (!delta.eq(raise)) reasons.push(`rebased-up deposits hold ${delta.toFixed(2)} above their own money, the raises total ${raise.toFixed(2)}`);

  return { ...base, status: reasons.length ? 'MISMATCH' : 'PLAN', reasons };
}

/**
 * What DirectBonusService.payForNewDeposit would do with a deposit of
 * `amount` funded at `fundedAt`, hop by hop.
 *
 * @param {object[]} chain  uplines nearest first, { id, code, name, hasWallet },
 *                          already cut at a sponsor loop (the payer's guard)
 * @param {boolean}  memberActive  the DEPOSITING member's ID is active
 */
function planBonusHops({ amount, fundedAt, chain, memberActive }) {
  const split = directBonusSplitFor(fundedAt);
  return split.map((entry, i) => {
    const up = chain[i];
    const bonus = D(amount).mul(entry.rate);
    const hop = { hop: entry.hop, type: entry.type, rate: entry.rate, amount: bonus, recipient: up || null };
    if (!up) return { ...hop, amount: ZERO, status: 'SKIPPED', why: 'no upline at this hop' };
    if (!up.hasWallet) return { ...hop, status: 'SKIPPED', why: 'upline has no wallet' };
    if (!memberActive) return { ...hop, status: 'DEFERRED', why: 'paid when the member\'s ID activates' };
    return { ...hop, status: 'PAY_NOW', why: '' };
  });
}

// What the pre-15-Oct reverseAdminTopup appended to each bonus row it zeroed,
// and wrote on its ADMIN_PRINCIPAL_REVERSAL row.
const CLAWED_SUFFIX = ' — adjusted';
const RESTORED_SUFFIX = `${CLAWED_SUFFIX} — restored`;
const CLAWED_TOTAL_RE = /referral bonus of ₹([\d,]+(?:\.\d+)?) taken back/;

/**
 * Plan STEP 2. Each row: a DIRECT_BONUS* Transaction on a reversed deposit,
 * joined with the reversal, { id, type, amount, corrected_amount, description,
 * reference_id, reversal_description, recipient_code, depositor_code }. Rows
 * this script already restored (corrected_amount null, RESTORED_SUFFIX) are
 * passed too, so a re-run after a partial apply still adds up.
 *
 * The reversal zeroed `corrected_amount ?? amount` and then lost that figure,
 * so restoring `amount` is right only when the reversal took back exactly the
 * rows' full amounts. Its own row records the total; a deposit whose zeroed
 * rows do not add up to it (an earlier partial correction), or whose rows were
 * not zeroed by the reversal at all, is a MISMATCH and is never restored.
 */
function planBonusRestore(rows, exclude = new Set()) {
  const restore = [];
  const held = [];
  const mismatch = [];
  const isZero = (r) => r.corrected_amount !== null && r.corrected_amount !== undefined && D(r.corrected_amount).isZero();
  const byDeposit = new Map();
  for (const r of rows) {
    if (!byDeposit.has(r.reference_id)) byDeposit.set(r.reference_id, []);
    byDeposit.get(r.reference_id).push(r);
  }
  for (const group of byDeposit.values()) {
    const clawed = group.filter((r) => isZero(r) && (r.description || '').endsWith(CLAWED_SUFFIX));
    const restored = group.filter((r) => (r.corrected_amount === null || r.corrected_amount === undefined)
      && (r.description || '').endsWith(RESTORED_SUFFIX));
    const m = CLAWED_TOTAL_RE.exec(group[0].reversal_description || '');
    const recorded = m ? D(m[1].replace(/,/g, '')) : null;
    const full = clawed.concat(restored).reduce((acc, r) => acc.add(D(r.amount)), ZERO);
    let why = '';
    if (recorded === null) why = 'the reversal row records no referral bonus taken back';
    else if (!full.eq(recorded)) why = `the reversal took back ₹${recorded.toFixed(2)}, the zeroed rows' full amounts total ₹${full.toFixed(2)}`;

    for (const r of group) {
      if (!isZero(r)) continue; // already restored, or never zeroed
      const item = {
        ...r,
        increment: D(r.amount),
        newDescription: `${r.description || r.type} — restored`,
      };
      if (exclude.has(r.depositor_code) || exclude.has(r.recipient_code)) held.push(item);
      else if (!(r.description || '').endsWith(CLAWED_SUFFIX)) mismatch.push({ ...item, why: 'zeroed, but not by a top-up reversal' });
      else if (why) mismatch.push({ ...item, why });
      else restore.push(item);
    }
  }
  return { restore, held, mismatch };
}

// Database

const DEPOSIT_SELECT = {
  id: true, amount: true, cycle_amount: true, policy_version: true, max_eligible: true,
  total_received: true, is_capped: true, renewed_by_deposit_id: true, created_at: true, source: true,
};

async function loadMember(db, userId) {
  const [user, wallet, deposits, recalcs, tags, withdrawn] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { id: true, full_name: true, referral_code: true, sponsor_id: true } }),
    db.wallet.findUnique({ where: { user_id: userId }, select: { principal_balance: true, admin_principal_adjustment: true } }),
    db.deposit.findMany({ where: { user_id: userId }, select: DEPOSIT_SELECT, orderBy: { created_at: 'asc' } }),
    db.transaction.findMany({
      where: { user_id: userId, type: 'ADMIN_CYCLE_RECALC' },
      select: { id: true, description: true, created_at: true },
      orderBy: { created_at: 'asc' },
    }),
    db.transaction.findMany({
      where: { user_id: userId, type: 'ADMIN_PRINCIPAL_ADD', description: { contains: TAG_PREFIX } },
      select: { description: true },
    }),
    db.transaction.aggregate({ where: { user_id: userId, type: 'WITHDRAWAL_PRINCIPAL' }, _sum: { amount: true } }),
  ]);
  const tagged = new Set();
  for (const t of tags) {
    const m = new RegExp(`${TAG_PREFIX}([0-9a-f-]{36})`).exec(t.description || '');
    if (m) tagged.add(m[1]);
  }
  // Raises whose referral bonus was paid straight onto the recalc row (the
  // 16 Oct 2026 back-pay): DIRECT_BONUS* rows with reference_id = recalc id.
  const bonusRows = recalcs.length ? await db.transaction.findMany({
    where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: { in: recalcs.map((r) => r.id) } },
    select: { reference_id: true },
  }) : [];
  const bonusPaid = new Set(bonusRows.map((b) => b.reference_id));
  return { user, wallet, deposits, recalcs, tagged, bonusPaid, withdrawn: D(withdrawn._sum.amount) };
}

function identityOf(m) {
  return sweepIdentity({
    principal: m.wallet?.principal_balance,
    deposits: m.deposits,
    withdrawn: m.withdrawn,
    adjustment: m.wallet?.admin_principal_adjustment,
  });
}

/** The identity once the plan is applied: reverted cycles + the new deposits. */
function projectedIdentity(m, plan, capFieldsByRecalc) {
  const byId = new Map(plan.reverts.map((r) => [r.id, r]));
  const deposits = m.deposits.map((d) => (byId.has(d.id) ? { ...d, cycle_amount: byId.get(d.id).newCyc } : d));
  for (const n of plan.newDeposits) deposits.push({ amount: n.amount, ...(capFieldsByRecalc.get(n.recalcId) || {}) });
  return sweepIdentity({ principal: m.wallet?.principal_balance, deposits, withdrawn: m.withdrawn, adjustment: m.wallet?.admin_principal_adjustment });
}

async function uplineChain(db, memberId, sponsorId, hops) {
  const chain = [];
  const seen = new Set([memberId]);
  let cur = sponsorId;
  while (cur && chain.length < hops && !seen.has(cur)) {
    seen.add(cur);
    const u = await db.user.findUnique({
      where: { id: cur },
      select: { id: true, full_name: true, referral_code: true, sponsor_id: true, wallet: { select: { user_id: true } } },
    });
    if (!u) break;
    chain.push({ id: u.id, code: u.referral_code, name: u.full_name, hasWallet: Boolean(u.wallet) });
    cur = u.sponsor_id;
  }
  return chain;
}

/** ROI already paid on the raised part of each rebased cycle since the raise (information only). */
async function roiOnRaise(db, reverts, since) {
  if (!reverts.length) return ZERO;
  const credits = await db.capCredit.findMany({
    where: { deposit_id: { in: reverts.map((r) => r.id) }, created_at: { gte: since } },
    select: { deposit_id: true, amount: true },
  });
  const share = new Map(reverts.map((r) => [r.id, r.oldCyc.gt(0) ? r.oldCyc.sub(r.amount).div(r.oldCyc) : ZERO]));
  return credits.reduce((acc, c) => acc.add(D(c.amount).mul(share.get(c.deposit_id) || ZERO)), ZERO).toDecimalPlaces(2);
}

// Apply (one member, one transaction)

async function applyMember(prisma, services, userId, expectedRecalcIds) {
  const { capService, directBonusService } = services;
  return prisma.$transaction(async (tx) => {
    // Lock order: the per-member 3X lock, then the wallet row — the order the
    // wallet editor, reverseAdminTopup and the nightly ROI engine use.
    await capService._acquireUserLock(tx, userId);
    const locked = await tx.$queryRaw`SELECT user_id FROM "Wallet" WHERE user_id = ${userId} FOR UPDATE`;
    if (!locked || !locked[0]) throw new Error('wallet not found');

    // Re-plan from what is true under the lock.
    const m = await loadMember(tx, userId);
    const plan = planMember({ recalcs: m.recalcs, deposits: m.deposits, tagged: m.tagged, bonusPaid: m.bonusPaid });
    if (plan.status === 'SETTLED') return { skipped: 'already settled' };
    if (plan.status !== 'PLAN') throw new Error(`no longer plannable: ${plan.reasons.join('; ')}`);
    const ids = plan.newDeposits.map((n) => n.recalcId).sort().join(',');
    if (ids !== [...expectedRecalcIds].sort().join(',')) throw new Error('raises changed since the plan was printed');

    const before = identityOf(m);
    const now = new Date();

    for (const r of plan.reverts) {
      await tx.deposit.update({ where: { id: r.id }, data: revertData(r, now) });
    }

    const created = [];
    for (const n of plan.newDeposits) {
      const deposit = await tx.deposit.create({
        data: {
          user_id: userId,
          amount: n.amount,
          source: 'ADMIN',
          funds_received_at: n.fundedAt,
          total_received: ZERO,
          // No back-paid ROI: the rebased cycles were already paid on this
          // money since the raise, and they keep what they received.
          last_roi_at: now,
          ...(await capService.depositCapFields(tx, userId, n.amount, n.fundedAt)),
        },
      });
      const renewed = await capService.linkRenewal(tx, userId, deposit.id, n.amount);
      await tx.transaction.create({
        data: {
          user_id: userId,
          type: 'ADMIN_PRINCIPAL_ADD',
          amount: n.amount,
          wallet_type: 'PRINCIPAL',
          reference_id: deposit.id,
          description:
            `Admin added principal: "Recalculate 3X cycle" raise of ${istDay(n.fundedAt)} ` +
            `(${n.from.toFixed(2)} -> ${n.to.toFixed(2)}) re-booked as a top-up, owner decision 15 Oct 2026 ` +
            `[${n.tag}]`,
        },
      });
      const bonus = await directBonusService.payForNewDeposit(tx, {
        memberId: userId,
        depositId: deposit.id,
        amount: n.amount,
        // Neutral: the bonus row is the UPLINE's statement line, and no admin
        // wording reaches members (owner rule, 8 Oct 2026). The date tells
        // them why a bonus lands today for money that came in earlier.
        note: `funded ${istDay(n.fundedAt)}`,
        fundedAt: n.fundedAt,
      });
      created.push({ recalcId: n.recalcId, depositId: deposit.id, policy: deposit.policy_version, renewed, bonus });
    }

    const after = identityOf(await loadMember(tx, userId));
    if (!after.eq(before)) {
      throw new Error(`sweep identity moved ${before.toFixed(2)} -> ${after.toFixed(2)}; rolled back`);
    }
    return { created, identity: before };
  }, { timeout: 60000, maxWait: 15000 });
}

// Main

const STATUS_LABEL = { PAY_NOW: 'paid now', DEFERRED: 'deferred until activation', SKIPPED: 'skipped' };

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // "Paid now vs deferred" follows SHOPPING_ACTIVATION_ENFORCEMENT, which
  // lives on the BACKEND service: `railway run -s Postgres` does not inject
  // it, and this script loads no backend env. So --apply makes the operator
  // state production's value; the flag overrides whatever this process has.
  if (args.apply && !args.activationEnforcement) {
    throw new Error('--apply needs --activation-enforcement=on|off — the backend service\'s SHOPPING_ACTIVATION_ENFORCEMENT in production');
  }
  if (args.activationEnforcement) process.env.SHOPPING_ACTIVATION_ENFORCEMENT = args.activationEnforcement;
  const prisma = require('../src/config/database');
  const capService = require('../src/services/CapService');
  const directBonusService = require('../src/services/DirectBonusService');
  const activationService = require('../src/services/ActivationService');
  const { activationEnforced } = require('../src/utils/activationPolicy');

  const now = new Date();
  console.log(`\nsettle-recalc-raises — ${args.apply ? 'APPLY' : 'DRY RUN (read-only, nothing is written)'} at ${ist(now)} IST`);
  console.log(`Excluded: ${[...args.exclude].join(', ') || '(none)'}`);
  console.log(`Shopping activation enforcement: ${activationEnforced() ? 'ON' : 'OFF'} — decides paid now vs deferred ` +
    (args.activationEnforcement
      ? '(--activation-enforcement)'
      : '(this process\'s SHOPPING_ACTIVATION_ENFORCEMENT; unset = ON)'));
  if (!args.activationEnforcement) {
    console.log('!! WARNING: --activation-enforcement=on|off not given. This plan assumes the value above, which need not be ' +
      'production\'s (it is set on the backend service, not on Postgres). --apply requires the flag.');
  }
  if (inNightlyRoiWindow(now)) {
    if (args.apply) throw new Error('refusing to apply between 00:00 and 00:30 IST (nightly ROI run)');
    console.log('NOTE: 00:00-00:30 IST — --apply would be refused right now.');
  }

  // STEP 1
  const allRecalcs = await prisma.transaction.findMany({
    where: { type: 'ADMIN_CYCLE_RECALC' },
    orderBy: { created_at: 'asc' },
    select: { user_id: true, description: true },
  });
  const memberIds = [...new Set(allRecalcs
    .filter((r) => { const p = parseRecalc(r.description); return p && p.diff.gt(0); })
    .map((r) => r.user_id))];

  const plans = [];
  for (const userId of memberIds) {
    const m = await loadMember(prisma, userId);
    const code = m.user?.referral_code || '?';
    const plan = planMember({ recalcs: m.recalcs, deposits: m.deposits, tagged: m.tagged, bonusPaid: m.bonusPaid, excluded: args.exclude.has(code) });
    const entry = { userId, code, name: m.user?.full_name || '?', m, plan };
    if (!m.wallet && plan.status === 'PLAN') { plan.status = 'MISMATCH'; plan.reasons.push('member has no wallet'); }
    if (plan.status === 'PLAN' || plan.status === 'EXCLUDED') {
      const firstRaise = plan.newDeposits[0]?.fundedAt;
      entry.roiOnRaise = firstRaise ? await roiOnRaise(prisma, plan.reverts, firstRaise) : ZERO;
      entry.capFields = new Map();
      entry.renewal = new Map();
      for (const n of plan.newDeposits) {
        // Read-only: depositCapFields only reads the member's override flag.
        const fields = await capService.depositCapFields(prisma, userId, n.amount, n.fundedAt);
        entry.capFields.set(n.recalcId, fields);
        // What linkRenewal would claim (it only matches a 3X deposit).
        entry.renewal.set(n.recalcId, fields.max_eligible ? await prisma.deposit.findFirst({
          where: {
            user_id: userId, is_capped: true, max_eligible: { not: null },
            renewed_by_deposit_id: null, amount: { lte: n.amount },
          },
          orderBy: [{ capped_at: { sort: 'asc', nulls: 'last' } }, { created_at: 'asc' }],
          select: { id: true, amount: true },
        }) : null);
      }
      const active = await activationService.isMemberActivated(prisma, userId);
      const chain = await uplineChain(prisma, userId, m.user?.sponsor_id, 3);
      entry.active = active;
      entry.hops = plan.newDeposits.map((n) => ({ n, hops: planBonusHops({ amount: n.amount, fundedAt: n.fundedAt, chain, memberActive: active }) }));
      entry.before = identityOf(m);
      entry.after = projectedIdentity(m, plan, entry.capFields);
    }
    plans.push(entry);
  }

  const toPlan = plans.filter((e) => e.plan.status === 'PLAN');
  console.log(`\nSTEP 1. "Recalculate 3X cycle" raises: ${memberIds.length} member(s); ` +
    `${toPlan.length} to settle, ${plans.filter((e) => e.plan.status === 'SETTLED').length} already settled, ` +
    `${plans.filter((e) => e.plan.status === 'MISMATCH').length} mismatch, ${plans.filter((e) => e.plan.status === 'EXCLUDED').length} excluded`);

  const memberRows = [];
  const hopRows = [];
  const revertRows = [];
  let tRaise = ZERO; let tNow = ZERO; let tDeferred = ZERO; let tSkipped = ZERO;
  for (const e of toPlan) {
    const p = e.plan;
    tRaise = tRaise.add(p.raise);
    memberRows.push({
      member: `${e.name} [${e.code}]`,
      raised_on: p.newDeposits.map((n) => ist(n.fundedAt)).join(', '),
      raise: p.raise.toFixed(2),
      reverted: p.reverts.length,
      new_deposit: p.newDeposits.map((n) => `${n.amount.toFixed(2)} ${e.capFields.get(n.recalcId)?.policy_version || '?'}`).join(', '),
      renews: p.newDeposits.map((n) => e.renewal.get(n.recalcId)?.id || '-').join(', '),
      id_active: e.active ? 'yes' : 'NO',
      roi_on_raise_so_far: e.roiOnRaise.toFixed(2),
      identity_before: e.before.toFixed(2),
      identity_after: e.after.toFixed(2),
    });
    for (const r of p.reverts) {
      revertRows.push({
        member: e.code,
        deposit: r.id,
        amount: r.amount.toFixed(2),
        cycle: `${r.oldCyc.toFixed(2)} -> ${r.newCyc.toFixed(2)}`,
        max_eligible: `${r.oldMax.toFixed(2)} -> ${r.newMax.toFixed(2)}`,
        received: r.received.toFixed(2),
        closes: r.closed ? 'YES (at/over 3X)' : 'no',
      });
    }
    for (const { n, hops } of e.hops) {
      for (const h of hops) {
        if (h.status === 'PAY_NOW') tNow = tNow.add(h.amount);
        else if (h.status === 'DEFERRED') tDeferred = tDeferred.add(h.amount);
        else tSkipped = tSkipped.add(h.amount);
        hopRows.push({
          member: e.code,
          on: n.amount.toFixed(2),
          hop: `${h.hop} ${h.type} ${D(h.rate).mul(100).toString()}%`,
          recipient: h.recipient ? `${h.recipient.name} [${h.recipient.code}]` : '-',
          amount: h.amount.toFixed(2),
          status: STATUS_LABEL[h.status],
          why: h.why,
        });
      }
    }
  }
  if (memberRows.length) {
    console.log('\nPer member (wallet principal and admin_principal_adjustment unchanged; identity = untracked-principal sweep, must not move):');
    console.table(memberRows);
    console.log('\nDeposits reverted to their own money:');
    console.table(revertRows);
    console.log('\nReferral bonus on the new deposits (DirectBonusService.payForNewDeposit):');
    console.table(hopRows);
  }
  const moved = toPlan.filter((e) => !e.after.eq(e.before));
  if (moved.length) console.log(`\n!! sweep identity would move for ${moved.map((e) => e.code).join(', ')} — --apply refuses them`);

  const settled = plans.filter((e) => e.plan.status === 'SETTLED');
  if (settled.length) console.log(`\nAlready settled: ${settled.map((e) => `${e.code} (${e.plan.reasons[0]})`).join('; ')}`);
  const mismatched = plans.filter((e) => e.plan.status === 'MISMATCH');
  if (mismatched.length) {
    console.log('\nMISMATCH — skipped, needs a person to read them:');
    for (const e of mismatched) console.log(`  ${e.name} [${e.code}]: ${e.plan.reasons.join('; ')}`);
  }

  // STEP 2
  const clawed = await prisma.transaction.findMany({
    where: {
      type: { in: ['DIRECT_BONUS', 'DIRECT_BONUS_L2', 'DIRECT_BONUS_L3'] },
      // Zeroed rows, plus the ones a previous run already restored (so a
      // deposit's rows still add up to its reversal after a partial apply).
      OR: [{ corrected_amount: 0 }, { corrected_amount: null, description: { endsWith: RESTORED_SUFFIX } }],
    },
    select: { id: true, type: true, amount: true, corrected_amount: true, description: true, reference_id: true, user: { select: { referral_code: true, full_name: true } } },
    orderBy: { created_at: 'asc' },
  });
  const reversals = clawed.length ? await prisma.transaction.findMany({
    where: { type: 'ADMIN_PRINCIPAL_REVERSAL', reference_id: { in: clawed.map((r) => r.reference_id).filter(Boolean) } },
    select: { reference_id: true, created_at: true, description: true, user: { select: { referral_code: true, full_name: true } } },
  }) : [];
  const revByDep = new Map(reversals.map((r) => [r.reference_id, r]));
  const step2Rows = clawed.filter((r) => revByDep.has(r.reference_id)).map((r) => ({
    id: r.id,
    type: r.type,
    amount: r.amount,
    corrected_amount: r.corrected_amount,
    description: r.description,
    reference_id: r.reference_id,
    reversal_description: revByDep.get(r.reference_id).description,
    recipient_code: r.user.referral_code,
    recipient_name: r.user.full_name,
    depositor_code: revByDep.get(r.reference_id).user.referral_code,
    depositor_name: revByDep.get(r.reference_id).user.full_name,
    reversed_at: revByDep.get(r.reference_id).created_at,
  }));
  const step2 = planBonusRestore(step2Rows, args.exclude);
  const s2table = (xs) => xs.map((r) => ({
    recipient: `${r.recipient_name} [${r.recipient_code}]`,
    type: r.type,
    restore: r.increment.toFixed(2),
    on_deposit_of: `${r.depositor_name} [${r.depositor_code}]`,
    reversed: ist(r.reversed_at),
  }));
  const t2 = step2.restore.reduce((acc, r) => acc.add(r.increment), ZERO);
  console.log(`\nSTEP 2. Referral bonus taken back by a top-up reversal: ${step2.restore.length} row(s) to restore, ${money(t2)}`);
  if (step2.restore.length) console.table(s2table(step2.restore));
  if (step2.mismatch.length) {
    console.log(`\nSTEP 2 MISMATCH — ${step2.mismatch.length} zeroed row(s) NOT restored, needs a person to read them:`);
    console.table(step2.mismatch.map((r) => ({ ...s2table([r])[0], why: r.why })));
  }

  // Needs owner decision
  const held = plans.filter((e) => e.plan.status === 'EXCLUDED');
  if (held.length || step2.held.length) {
    console.log('\nNEEDS OWNER DECISION (excluded — never touched by this script):');
    for (const e of held) {
      const p = e.plan;
      console.log(`  ${e.name} [${e.code}]: wallet principal ${money(e.m.wallet?.principal_balance)}, ` +
        `admin_principal_adjustment ${money(e.m.wallet?.admin_principal_adjustment)}, sweep identity ${e.before.toFixed(2)}`);
      for (const x of p.raises) {
        console.log(`    raise ${ist(x.row.created_at)} IST: ${x.p.from.toFixed(2)} -> ${x.p.to.toFixed(2)} (+${x.p.diff.toFixed(2)})` +
          (x.p.sweepShift.isZero() ? '' : `, untracked-principal adjustment ${x.p.sweepShift.toFixed(2)}`));
      }
      console.log(`    rebased-up deposits: ${p.reverts.length}, holding ${p.delta.toFixed(2)} above their own money ` +
        `(${p.reverts.map((r) => `${r.amount.toFixed(2)} -> ${r.oldCyc.toFixed(2)}`).join(', ')}); ROI on that part so far ${e.roiOnRaise.toFixed(2)}`);
      for (const { n, hops } of e.hops || []) {
        console.log(`    if settled like the others: new deposit ${n.amount.toFixed(2)}, bonus ` +
          hops.map((h) => `${h.hop}:${h.recipient?.code || '-'} ${h.amount.toFixed(2)} ${STATUS_LABEL[h.status]}`).join(', '));
      }
    }
    if (step2.held.length) {
      console.log('  Step 2 rows held back (excluded member):');
      console.table(s2table(step2.held));
    }
  }

  console.log('\nGRAND TOTALS');
  console.table([{
    members_to_settle: toPlan.length,
    raises_rebooked: tRaise.toFixed(2),
    new_deposits: toPlan.reduce((n, e) => n + e.plan.newDeposits.length, 0),
    deposits_reverted: toPlan.reduce((n, e) => n + e.plan.reverts.length, 0),
    bonus_paid_now: tNow.toFixed(2),
    bonus_deferred: tDeferred.toFixed(2),
    bonus_skipped: tSkipped.toFixed(2),
    bonus_restored_step2: t2.toFixed(2),
  }]);

  if (!args.apply) {
    console.log('\nDry run only. Nothing was written. Re-run with --apply (admin login) to write it.');
    return;
  }

  // APPLY
  console.log('\nAPPLYING...');
  for (const e of toPlan) {
    if (!e.after.eq(e.before)) { console.log(`  ${e.code}: SKIPPED — identity would move`); continue; }
    if (inNightlyRoiWindow()) throw new Error('reached 00:00 IST — stopping before the nightly ROI run; re-run after 00:30');
    try {
      const out = await applyMember(prisma, { capService, directBonusService }, e.userId, e.plan.newDeposits.map((n) => n.recalcId));
      if (out.skipped) { console.log(`  ${e.code}: ${out.skipped}`); continue; }
      for (const c of out.created) {
        const paid = (c.bonus?.paid || []).map((x) => `${x.type} ${D(x.amount).toFixed(2)}`).join(', ') || 'none';
        console.log(`  ${e.code}: deposit ${c.depositId} (${c.policy})${c.renewed ? `, renewed ${c.renewed}` : ''}; ` +
          `bonus ${c.bonus?.deferred ? 'DEFERRED until activation' : `paid ${paid}`}` +
          ((c.bonus?.skipped || []).length ? `; skipped ${c.bonus.skipped.map((s) => `${s.hop}:${s.reason}`).join(', ')}` : ''));
      }
    } catch (err) {
      console.log(`  ${e.code}: FAILED, rolled back — ${err.message}`);
      process.exitCode = 1;
    }
  }
  for (const r of step2.restore) {
    try {
      const done = await prisma.$transaction(async (tx) => {
        // Conditional on the row still being at 0: a re-run, or a second
        // copy of this script, restores nothing twice.
        const upd = await tx.transaction.updateMany({
          where: { id: r.id, corrected_amount: 0 },
          data: { corrected_amount: null, description: r.newDescription },
        });
        if (upd.count !== 1) return false;
        const row = await tx.transaction.findUnique({ where: { id: r.id }, select: { user_id: true } });
        await tx.wallet.update({ where: { user_id: row.user_id }, data: { referral_balance: { increment: r.increment } } });
        return true;
      });
      console.log(`  step 2 ${r.recipient_code} ${r.type} ${r.increment.toFixed(2)}: ${done ? 'restored' : 'already restored'}`);
    } catch (err) {
      console.log(`  step 2 ${r.recipient_code} ${r.type}: FAILED, rolled back — ${err.message}`);
      process.exitCode = 1;
    }
  }
}

// Run only as a script (directly, or through diagnostics/ro.js run, which sets
// argv[1] to this file) — never when a test requires the planning functions.
if (require.main === module || (process.argv[1] && require('path').resolve(process.argv[1]) === __filename)) {
  main()
    .catch((e) => {
      // Prisma errors can quote the datasource; never echo a connection string.
      console.error('FAILED:', String(e.message).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '<db-url>'));
      process.exitCode = 1;
    })
    .finally(() => require('../src/config/database').$disconnect());
}

module.exports = {
  parseArgs,
  inNightlyRoiWindow,
  parseRecalc,
  planRevert,
  revertData,
  sweepIdentity,
  planMember,
  planBonusHops,
  planBonusRestore,
  TAG_PREFIX,
};
