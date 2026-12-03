const prisma = require('../config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const demoClock = require('../utils/demoClock');
const { isActivePrincipal } = require('../utils/activeStatus');
const {
  SHOPPING_REQUIRED_RUPEES,
  ACTIVATION_SPONSOR_BONUS_RATE,
  activationEnforced,
  isGatedRegistration,
  directBonusSplitForDeposit,
  depositFundedAt,
  DIRECT_BONUS_TYPES,
} = require('../utils/activationPolicy');
const directBonusService = require('./DirectBonusService');
const { isLegacyRateHop1 } = require('./DirectBonusService');

// Members registered from the cutoff need ₹2,000 in admin-approved bills. Store
// events are recorded separately. Admins, pre-cutoff members and demo users are exempt.
//
// While inactive, members cannot withdraw and their uplines cannot earn from them.
// Level income starts at activation. Deferred direct bonuses are settled in the
// activation transaction.
//
// State is derived from approved bill totals and the latest override and hold.
// A hold takes precedence over an override.
// See docs/specs/2026-09-02-manual-bill-activation.md.

const OVERRIDE_KINDS = ['OVERRIDE_ON', 'OVERRIDE_OFF'];
const HOLD_KINDS = ['HOLD_ON', 'HOLD_OFF'];

class ActivationService {
  async _latestFlag(db, userId, kinds) {
    const row = await db.activationEvent.findFirst({
      where: { user_id: userId, kind: { in: kinds } },
      orderBy: { created_at: 'desc' },
      select: { kind: true, reason: true, created_at: true },
    });
    return row ? { active: row.kind.endsWith('_ON'), reason: row.reason, at: row.created_at } : { active: false };
  }

  /**
   * Is this member subject to the gate at all?
   *
   * Pre-cutoff members and admins are exempt by owner decision E3: they are
   * active by construction and have nothing to activate. That exemption has to
   * hold on the WRITE paths too, not just in getState — otherwise an exempt
   * member can upload a bill, an admin approves it in good faith, and the
   * sponsor is credited 10% for an "activation" that changed nothing.
   */
  async _isGatedMember(db, userId) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { created_at: true, role: true },
    });
    if (!user) return false;
    return user.role !== 'admin' && isGatedRegistration(user.created_at);
  }

  /** True while an admin has this member under a reconciliation hold. */
  async isOnHold(db, userId) {
    return (await this._latestFlag(db, userId, HOLD_KINDS)).active;
  }

  /** Total value an admin has verified across this member's approved bills. */
  async _approvedBillTotal(db, userId) {
    const agg = await db.shoppingBill.aggregate({
      where: { user_id: userId, status: 'APPROVED' },
      _sum: { verified_amount: true },
    });
    return new Decimal(agg._sum.verified_amount || 0);
  }

  /**
   * The member-facing view of getState, for GET /activation/status. An admin
   * override is an admin action and must leave no trace for the member (owner,
   * 8 Oct 2026): ACTIVE_OVERRIDE reads as ACTIVE and override_active is
   * dropped. The member UI already rendered ACTIVE_OVERRIDE as plain active;
   * this stops it showing in the raw JSON too. hold_active stays — the review
   * hold message is member-facing by design. Admin endpoints keep getState.
   */
  toMemberState(state) {
    if (!state) return state;
    // eslint-disable-next-line no-unused-vars
    const { override_active, ...rest } = state;
    return rest.status === 'ACTIVE_OVERRIDE' ? { ...rest, status: 'ACTIVE' } : rest;
  }

  async getMemberState(db, userId) {
    return this.toMemberState(await this.getState(db, userId));
  }

  /**
   * The full derived activation state for one member. `db` may be the shared
   * client or an open transaction — every read goes through it, matching the
   * house rule about not checking out a second pooled connection mid-tx.
   *
   * Five queries. Fine for the dashboard and the admin panel; too heavy for the
   * daily ROI transaction, which is what isMemberActivated() exists for.
   */
  async getState(db, userId) {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { created_at: true, role: true },
    });
    if (!user) {
      throw Object.assign(new Error('User not found'), { status: 404 });
    }

    const gated = user.role !== 'admin' && isGatedRegistration(user.created_at);
    const enforcement = activationEnforced() && !demoClock.isDemo();

    // With enforcement off, NOTHING is gated: isMemberActivated returns true so
    // every sponsor earns again, and assertWithdrawalAllowed returns before it
    // ever reaches here. Reporting `active: false` from this one function while
    // the rest of the system treats the member as active would make every
    // member-facing screen lie about a state that is not being enforced.
    if (!gated || !enforcement) {
      return {
        gated: false,
        enforcement_active: enforcement,
        approved_bill_total: null,
        required_amount: SHOPPING_REQUIRED_RUPEES.toFixed(2),
        // Null rather than absent, matching the other amount fields. An
        // ungated member renders no activation UI at all, but a payload whose
        // shape changes between branches invites `undefined` bugs downstream.
        remaining_amount: null,
        pending_bill_count: 0,
        shopping_satisfied: null,
        override_active: false,
        hold_active: false,
        active: true,
        status: 'NOT_APPLICABLE',
      };
    }

    const [approved, pendingCount, override, hold, everActivated] = await Promise.all([
      this._approvedBillTotal(db, userId),
      db.shoppingBill.count({ where: { user_id: userId, status: 'PENDING' } }),
      this._latestFlag(db, userId, OVERRIDE_KINDS),
      this._latestFlag(db, userId, HOLD_KINDS),
      db.activationEvent.findFirst({
        where: { user_id: userId, kind: 'ACTIVATED' },
        select: { id: true },
      }),
    ]);

    const satisfied = approved.gte(SHOPPING_REQUIRED_RUPEES);
    // HOLD WINS. A reconciliation hold means "nothing may move for this
    // member" — it is the one control an investigating admin reaches for, so
    // it must beat an override too. Until 2026-09-05 override was tested
    // first, so granting (or already holding) an override silently defeated a
    // hold: withdrawals and the sponsor's income resumed while the hold still
    // showed in the event log. isMemberActivated and ReferralService.isIdActive
    // apply the same order — keep all three in step.
    const active = !hold.active && (override.active || satisfied);

    let status;
    if (hold.active) status = 'HOLD_RECONCILIATION';
    else if (override.active) status = 'ACTIVE_OVERRIDE';
    else if (satisfied) status = 'ACTIVE';
    else if (everActivated) status = 'SUSPENDED_BILL_REVOKED';
    else if (pendingCount > 0) status = 'PENDING_BILL_REVIEW';
    else status = 'PENDING_SHOPPING_BILL';

    return {
      gated: true,
      enforcement_active: enforcement,
      approved_bill_total: approved.toFixed(2),
      required_amount: SHOPPING_REQUIRED_RUPEES.toFixed(2),
      remaining_amount: Decimal.max(SHOPPING_REQUIRED_RUPEES.sub(approved), new Decimal(0)).toFixed(2),
      pending_bill_count: pendingCount,
      shopping_satisfied: satisfied,
      override_active: override.active,
      hold_active: hold.active,
      active,
      status,
    };
  }

  /**
   * "Is this member's ID active?" in ONE round-trip.
   *
   * This is the version the money paths use. getState() issues five queries;
   * the daily ROI engine runs at concurrency 8 inside a 30-second transaction
   * that already holds a per-user advisory lock, and asking it to pay five more
   * round-trips per member per day is how a nightly job starts missing its
   * deadline. Same decision, same inputs, one query.
   *
   * Returns TRUE — never withholds — when enforcement is off, in the demo
   * deployment, for admins, for pre-cutoff members, and for a user row that
   * cannot be found. Withholding a sponsor's income is the expensive mistake
   * here: paying one bonus that should have waited is a rounding error, while
   * silently stopping every commission in the business because of a lookup miss
   * is not recoverable from logs after the fact.
   */
  async isMemberActivated(db, userId) {
    if (!activationEnforced() || demoClock.isDemo()) return true;

    const rows = await db.$queryRaw`
      SELECT
        u.role                                   AS role,
        u.created_at                             AS created_at,
        COALESCE((
          SELECT SUM(b.verified_amount)
          FROM "ShoppingBill" b
          WHERE b.user_id = u.id AND b.status = 'APPROVED'
        ), 0)                                    AS approved_total,
        (
          SELECT e.kind FROM "ActivationEvent" e
          WHERE e.user_id = u.id AND e.kind IN ('OVERRIDE_ON', 'OVERRIDE_OFF')
          ORDER BY e.created_at DESC LIMIT 1
        )                                        AS override_kind,
        (
          SELECT e.kind FROM "ActivationEvent" e
          WHERE e.user_id = u.id AND e.kind IN ('HOLD_ON', 'HOLD_OFF')
          ORDER BY e.created_at DESC LIMIT 1
        )                                        AS hold_kind
      FROM "User" u
      WHERE u.id = ${userId}
    `;

    const row = rows && rows[0];
    if (!row) return true;
    if (row.role === 'admin') return true;
    if (!isGatedRegistration(row.created_at)) return true;

    // Hold wins over override — see getState for why.
    if (row.hold_kind === 'HOLD_ON') return false;
    if (row.override_kind === 'OVERRIDE_ON') return true;

    return new Decimal(row.approved_total || 0).gte(SHOPPING_REQUIRED_RUPEES);
  }

  /**
   * Throw 403 SHOPPING_ACTIVATION_REQUIRED when this member's withdrawals are
   * gated and the requirement is unmet. A no-op for exempt members, when
   * enforcement is off, and in the demo deployment.
   *
   * The thrown error carries a structured `details_payload` the errorHandler
   * forwards, so the UI can show exact progress instead of a bare refusal.
   */
  async assertWithdrawalAllowed(db, userId) {
    if (!activationEnforced() || demoClock.isDemo()) return;

    const state = await this.getState(db, userId);
    if (!state.gated || state.active) return;

    const message = state.hold_active
      ? 'Withdrawals are temporarily on hold while your account is being reviewed. Please contact support.'
      : state.pending_bill_count > 0
        ? 'Your shopping bill is with our team for approval. Your ID activates as soon as it is approved, and withdrawals open with it.'
        : `Your ID is not active yet. Shop for ₹${SHOPPING_REQUIRED_RUPEES.toFixed(0)}, upload the bill here, and once our team approves it your ID activates and withdrawals open. ₹${state.remaining_amount} of approved shopping still to go.`;

    const err = new Error(message);
    err.status = 403;
    err.code = state.hold_active ? 'ACTIVATION_HOLD' : 'SHOPPING_ACTIVATION_REQUIRED';
    err.isOperational = true;
    err.details_payload = {
      approved_bill_total: state.approved_bill_total,
      required_amount: state.required_amount,
      remaining_amount: state.remaining_amount,
      pending_bill_count: state.pending_bill_count,
      status: state.status,
    };
    console.warn(
      `[ACTIVATION] Blocked withdrawal user=${userId} status=${state.status} ` +
      `approved=${state.approved_bill_total}`
    );
    throw err;
  }

  /**
   * Snapshot whether the member's OWN facts qualify them, BEFORE a bill write,
   * so the writer can call logTransition afterwards. Override/hold are ignored
   * here: transitions record what the MEMBER's own evidence did.
   */
  async qualificationSnapshot(db, userId) {
    const approved = await this._approvedBillTotal(db, userId);
    return { qualified: approved.gte(SHOPPING_REQUIRED_RUPEES), total: approved };
  }

  /** Append ACTIVATED/SUSPENDED when the qualification actually flipped. */
  async logTransition(tx, userId, before, after, meta = {}) {
    if (before.qualified === after.qualified) return;

    // EXEMPT MEMBERS NEVER "ACTIVATE". A pre-cutoff member or an admin is
    // active by construction — approving a bill for them changes nothing, so it
    // must not write an ACTIVATED event and above all must not pay their
    // sponsor 10% of whatever figure was on the document. Without this check
    // the bill endpoint is a lever any legacy member can pull on their
    // sponsor's referral wallet, and the admin queue shows nothing to
    // distinguish such a bill from a real one.
    if (!(await this._isGatedMember(tx, userId))) {
      console.warn(
        `[ACTIVATION] Ignoring qualification flip for exempt member=${userId} — ` +
        'not gated, so no ACTIVATED event and no sponsor bonus.'
      );
      return;
    }

    // The FIRST activation pays the sponsor bonus, so the "is this the first?"
    // question must be answered BEFORE the new ACTIVATED row lands.
    const firstActivation =
      after.qualified &&
      !(await tx.activationEvent.findFirst({
        where: { user_id: userId, kind: 'ACTIVATED' },
        select: { id: true },
      }));

    await tx.activationEvent.create({
      data: {
        user_id: userId,
        kind: after.qualified ? 'ACTIVATED' : 'SUSPENDED',
        reason: after.qualified
          ? 'approved shopping bills reached the activation requirement'
          : 'approved shopping bills fell below the activation requirement',
        actor_id: meta.actorId || null,
        correlation_id: meta.correlationId || null,
        meta: {
          approved_total_before: before.total.toFixed(2),
          approved_total_after: after.total.toFixed(2),
          ...meta.extra,
        },
      },
    });

    if (firstActivation) {
      await this._payActivationSponsorBonus(tx, userId, after.total);
    }

    // EVERY activation — not only the first — settles the deferred direct
    // bonus on the member's deposits. Unlike the 10% above, this cannot be
    // minted by a revoke/re-approve cycle: each hop of each deposit carries its
    // own row once paid (DIRECT_BONUS / _L2 / _L3), and only hops WITHOUT one
    // are ever paid.
    if (after.qualified) {
      await this._payDirectBonusOnPriorDeposits(tx, userId);
    }
  }

  /**
   * Deferred direct bonus on the member's earlier deposits (owner rule,
   * 2026-09-03: "whenever a new ID activates, the sponsor gets the referral
   * bonus on the amount the new member invested, instantly").
   *
   * A deposit approved while the member's ID was inactive skipped its direct
   * bonus at the commission door (PaymentService / InvestmentService /
   * AdminService). This pays it now, inside the same transaction that flips
   * the ID active, so "instant" is literal — the commit that turns the member
   * green credits the upline for everything the member has invested so far.
   *
   * HOW MUCH, TO WHOM. Whatever the commission doors would have paid, through
   * the same payer (DirectBonusService.payForDeposit): 5% to the sponsor for a
   * deposit funded before 2 Oct 2026, 3%/2%/1% to the first three uplines
   * for a deposit funded from then — whatever the member's registration date. Each recipient only while they are an
   * active member (isActivePrincipal).
   *
   * WHICH HOPS OF WHICH DEPOSITS. Per hop: a deposit is settled for a hop once
   * a transaction of that hop's type references it. That is the same ledger
   * the commission doors write (reference_id = deposit.id), so a hop already
   * paid at approval is skipped, and running this twice — a revoke/re-approve
   * cycle, a replayed request — pays nothing again. For a legacy member there
   * is one hop (DIRECT_BONUS) and this is exactly the old rule. The amount is
   * Deposit.amount, which every creation site sets to the money ACTUALLY
   * credited (an admin approving less than the member typed credits and
   * bonuses the smaller figure).
   *
   * Recipients are paid whether or not their own ID is active (owner rule,
   * 2026-10-01); only a recipient with no wallet is skipped. A split member's
   * deposit already paid at the legacy 5% is treated as fully settled.
   */
  async _payDirectBonusOnPriorDeposits(tx, userId) {
    const buyer = await tx.user.findUnique({
      where: { id: userId },
      select: { sponsor_id: true, full_name: true, created_at: true },
    });
    if (!buyer?.sponsor_id) return;

    // Which hops a deposit pays is decided PER DEPOSIT by its funding instant
    // (owner, 6 Oct 2026): one hop (DIRECT_BONUS, 5%) for money funded before
    // 2 Oct 2026 IST, three (DIRECT_BONUS / _L2 / _L3) for money funded from
    // then — whenever this member registered.
    const hopTypesFor = (d) => directBonusSplitForDeposit(d).map((entry) => entry.type);

    // Deposits with at least one hop never paid. PER HOP, against the same
    // ledger the commission doors write: "hop 1 paid at approval" does not
    // mean "hops 2 and 3 paid". For a legacy member this is exactly the old
    // NOT EXISTS DIRECT_BONUS test. ORM reads, not $queryRaw — nothing here
    // compares a date, but keeping it in Prisma keeps it off the raw-SQL
    // timezone trap entirely. Oldest-first so statements read in the order the
    // money arrived.
    const deposits = await tx.deposit.findMany({
      where: { user_id: userId },
      select: { id: true, amount: true, funds_received_at: true, created_at: true },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
    if (deposits.length === 0) return;

    const settledRows = await tx.transaction.findMany({
      where: { type: { in: [...DIRECT_BONUS_TYPES] }, reference_id: { in: deposits.map((d) => d.id) } },
      select: { type: true, reference_id: true, amount: true },
    });
    const settled = new Set(settledRows.map((r) => `${r.type}:${r.reference_id}`));
    // A split deposit whose hop-1 row was paid at the legacy 5% (by older
    // code) is fully settled — never top it up with hops 2 and 3.
    const legacySettled = new Set();
    const depositById = new Map(deposits.map((d) => [d.id, d]));
    for (const r of settledRows) {
      const dep = depositById.get(r.reference_id);
      const types = dep ? hopTypesFor(dep) : [];
      if (types.length > 1 && r.type === types[0] && isLegacyRateHop1(r.amount, dep.amount)) {
        legacySettled.add(r.reference_id);
      }
    }
    const unpaid = deposits.filter((d) => !legacySettled.has(d.id)
      && hopTypesFor(d).some((type) => !settled.has(`${type}:${d.id}`)));
    if (unpaid.length === 0) return;

    // The payer re-checks each hop inside this transaction before writing, so
    // a hop already on the ledger is never paid again.
    let total = new Decimal(0);
    let rows = 0;
    for (const dep of unpaid) {
      const result = await directBonusService.payForDeposit(tx, {
        memberId: userId,
        depositId: dep.id,
        amount: dep.amount,
        note: 'paid on activation of their ID',
        member: buyer,
        fundedAt: depositFundedAt(dep),
      });
      for (const p of result.paid) {
        total = total.add(p.amount);
        rows += 1;
      }
    }

    console.log(
      `[ACTIVATION] Deferred direct bonus settled: member=${userId} sponsor=${buyer.sponsor_id} ` +
      `deposits=${unpaid.length} rows=${rows} bonus=₹${total.toFixed(2)}`
    );
  }

  /**
   * Sponsor's instant 10% activation commission (owner rule, 2026-09-01;
   * re-based on the approved bill, 2026-09-02).
   *
   * Paid ONCE, in the same transaction as the member's FIRST ACTIVATED
   * transition, on the total an admin VERIFIED across their approved bills — so
   * a ₹2,500 approved bill pays ₹250, and a later revoke/re-approve cycle pays
   * nothing again. It runs inside the bill-approval transaction, which is the
   * only place activation ever flips to qualified, so "instant" is literal: the
   * same commit that turns the member green credits the sponsor.
   *
   * The 10% is deliberately computed from `verified_amount` and never from what
   * the member claimed — otherwise a member could type any figure and mint their
   * sponsor a commission out of it.
   *
   * Deliberately mirrors every other direct bonus in this codebase: REFERRAL
   * wallet, sponsor must be an active member (isActivePrincipal), member-visible
   * transaction row. reference_id = the ACTIVATED member's id, and its
   * uniqueness is the replay guard — checked here inside the same transaction
   * that writes it.
   */
  async _payActivationSponsorBonus(tx, userId, verifiedTotal) {
    const buyer = await tx.user.findUnique({
      where: { id: userId },
      select: { sponsor_id: true, full_name: true },
    });
    if (!buyer?.sponsor_id) return;

    // Belt over the firstActivation braces: one bonus per activated member,
    // ever, even if event history is somehow rewritten.
    const prior = await tx.transaction.findFirst({
      where: { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: userId },
      select: { id: true },
    });
    if (prior) return;

    const sponsorWallet = await tx.wallet.findUnique({
      where: { user_id: buyer.sponsor_id },
      select: { principal_balance: true },
    });
    if (!isActivePrincipal(sponsorWallet?.principal_balance)) {
      console.log(
        `[ACTIVATION] Sponsor bonus skipped: sponsor=${buyer.sponsor_id} inactive (member=${userId})`
      );
      return;
    }

    // Decimal end to end — never floats.
    const bonus = new Decimal(verifiedTotal).mul(ACTIVATION_SPONSOR_BONUS_RATE);
    if (bonus.lte(0)) return;

    await tx.wallet.update({
      where: { user_id: buyer.sponsor_id },
      data: { referral_balance: { increment: bonus } },
    });
    await tx.transaction.create({
      data: {
        user_id: buyer.sponsor_id,
        wallet_type: 'REFERRAL',
        type: 'SHOPPING_ACTIVATION_BONUS',
        reference_id: userId,
        amount: bonus,
        description:
          `10% activation commission: your direct ${buyer.full_name || 'member'} activated ` +
          `their ID with an approved shopping bill of ₹${new Decimal(verifiedTotal).toFixed(2)}.`,
      },
    });
    console.log(
      `[ACTIVATION] Sponsor bonus paid: sponsor=${buyer.sponsor_id} member=${userId} bonus=₹${bonus.toFixed(2)}`
    );
  }

  /**
   * Settle the deferred direct bonus for a member whose ID has just been
   * made active by something OTHER than a bill approval — an override being
   * granted, or a hold being lifted.
   *
   * logTransition only fires from bill approval, because it keys on the
   * member's own bill qualification flipping. An override does not touch the
   * bills, and lifting a hold does not either (the member may have been past
   * ₹2,000 before, during and after the hold). Until 2026-09-05 neither path
   * called _payDirectBonusOnPriorDeposits, so every deposit approved while the
   * member was inactive stayed unpaid forever — "deferred, not lost" was only
   * true for the bill path. The Sept 2 migration activated the whole legacy
   * Store-active cohort through OVERRIDE_ON, and the admin "Enable Override"
   * button does the same thing daily, so this was not a corner case.
   *
   * Same exemptions as logTransition: never for an ungated member (nothing to
   * activate, so nothing was deferred) and never when enforcement is off (the
   * commission doors pay at approval then). Pays only if the member is ACTIVE
   * after this event — an override granted under a hold settles nothing until
   * the hold is lifted, and lifting a hold on a member who still has no bill
   * and no override settles nothing either. Idempotent through the same
   * per-hop, per-deposit ledger (DIRECT_BONUS / _L2 / _L3) as every other path.
   *
   * The 10% activation commission is NOT paid here: it is 10% of the bill an
   * admin verified, and an override has no bill. If a bill is approved later,
   * logTransition pays it then (firstActivation is keyed on the ACTIVATED
   * event, which an override never writes).
   */
  async _settleDeferredDirectBonus(tx, userId, why) {
    if (!activationEnforced() || demoClock.isDemo()) return false;
    if (!(await this._isGatedMember(tx, userId))) return false;
    if (!(await this.isMemberActivated(tx, userId))) return false;
    console.log(`[ACTIVATION] ${why}: member=${userId} is active — settling deferred direct bonus.`);
    await this._payDirectBonusOnPriorDeposits(tx, userId);
    return true;
  }

  /**
   * Admin override — scoped to one member, reason mandatory, append-only.
   * Exists for emergencies; the normal path is an approved bill.
   *
   * Granting one is refused while the member is under a reconciliation hold,
   * for the same reason bill approval is: a hold is an investigation, and it
   * must be lifted by someone who says so, not bypassed by a second admin
   * clicking a different button.
   */
  async setOverride(userId, { enable, reason, actorId, correlationId }) {
    const trimmed = String(reason || '').trim();
    if (!trimmed) {
      throw Object.assign(new Error('A reason is required for an activation override'), { status: 400 });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

    await prisma.$transaction(async (tx) => {
      if (enable && (await this.isOnHold(tx, userId))) {
        const err = new Error(
          'This member is under a reconciliation hold. Lift the hold before granting an activation override.'
        );
        err.status = 400;
        err.code = 'ACTIVATION_HOLD';
        err.isOperational = true;
        throw err;
      }

      await tx.activationEvent.create({
        data: {
          user_id: userId,
          kind: enable ? 'OVERRIDE_ON' : 'OVERRIDE_OFF',
          reason: trimmed,
          actor_id: actorId,
          correlation_id: correlationId || null,
        },
      });

      // The override is what made the ID active, so it carries the same duty
      // a bill approval does: the deferred direct bonus is paid in this commit.
      if (enable) {
        await this._settleDeferredDirectBonus(tx, userId, 'Override granted');
      }
    });

    console.warn(
      `[ACTIVATION] Override ${enable ? 'GRANTED' : 'REVOKED'} user=${userId} actor=${actorId} reason="${trimmed}"`
    );
    return this.getState(prisma, userId);
  }

  /** Reconciliation hold — same shape as override, opposite direction. */
  async setHold(userId, { enable, reason, actorId, correlationId }) {
    const trimmed = String(reason || '').trim();
    if (!trimmed) {
      throw Object.assign(new Error('A reason is required for an activation hold'), { status: 400 });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) throw Object.assign(new Error('User not found'), { status: 404 });

    await prisma.$transaction(async (tx) => {
      await tx.activationEvent.create({
        data: {
          user_id: userId,
          kind: enable ? 'HOLD_ON' : 'HOLD_OFF',
          reason: trimmed,
          actor_id: actorId,
          correlation_id: correlationId || null,
        },
      });

      // Lifting the hold re-activates a member whose bills (or override)
      // already qualified them, and any deposit approved during the hold
      // deferred its direct bonus — settle it now, in the same commit.
      if (!enable) {
        await this._settleDeferredDirectBonus(tx, userId, 'Hold lifted');
      }
    });

    console.warn(
      `[ACTIVATION] Hold ${enable ? 'APPLIED' : 'LIFTED'} user=${userId} actor=${actorId} reason="${trimmed}"`
    );
    return this.getState(prisma, userId);
  }

  /** Everything the admin panel needs for one member. */
  async adminView(userId) {
    const [state, bills, events] = await Promise.all([
      this.getState(prisma, userId),
      prisma.shoppingBill.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: 50,
      }),
      prisma.activationEvent.findMany({
        where: { user_id: userId },
        orderBy: { created_at: 'desc' },
        take: 50,
      }),
    ]);
    return { state, bills, events };
  }
}

module.exports = new ActivationService();
