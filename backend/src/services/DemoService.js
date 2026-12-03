// DemoService — seeds and drives the sales/demo environment.
// EVERY method here refuses to run unless DEMO_MODE is on, and the demo runs
// from its own Railway service against its own database. Nothing in this file
// can execute against the real books even if it were somehow reachable.
//
// The point of the demo is to show the REAL engine, so this file never fakes a
// number. Ageing a top-up writes genuine CapCredit and Transaction rows, one
// per virtual day, so "days paid", the per-cycle log and the wallet history all
// read exactly as they would after that many days of the live cron — and the
// 5-minute cron keeps crediting on top of the seeded history without noticing
// any difference.

const bcrypt = require('bcrypt');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../config/database');
const demoClock = require('../utils/demoClock');
const capService = require('./CapService');
const { CAP_CUTOFF_UTC } = require('../utils/capPolicy');
const roiService = require('./ROIService');

const DAY_MS = 24 * 60 * 60 * 1000;

// The account handed to the client. Deliberately fixed and boring so it can be
// read aloud in a meeting and typed on a phone.
const DEMO_EMAIL = 'demo@thefuturegrowth.in';
const DEMO_PASSWORD = 'Demo@12345';
const DEMO_NAME = 'Demo Investor';
const DEMO_REFERRAL = 'TFGDEMO';

function assertDemo() {
  if (!demoClock.isDemo()) {
    throw Object.assign(
      new Error('Demo endpoints are disabled. This is not a demo deployment.'),
      { status: 404 }
    );
  }
}

/** IST date string for a given instant — same rule the ROI engine uses. */
function istDate(d) {
  return new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

class DemoService {
  /**
   * The demo member, created if absent.
   *
   * created_at is written EXPLICITLY from the demo clock, which is the one
   * place this environment must diverge from AuthService.register (which lets
   * Postgres assign it). The cohort is resolved from created_at, and the demo
   * epoch sits after the 2026-09-01 IST cutoff — so without this the demo
   * account would register as LEGACY and exhibit no 3X cap at all, silently
   * demonstrating the wrong product.
   */
  async ensureAccount() {
    assertDemo();

    const existing = await prisma.user.findUnique({ where: { email: DEMO_EMAIL } });
    if (existing) return existing;

    const password_hash = await bcrypt.hash(DEMO_PASSWORD, 10);

    // Registered a year back (clamped to the cap cutoff, so the account stays
    // in the CAPPED cohort) rather than "now". Ageing a top-up would otherwise
    // have to drag the registration date backwards mid-demo, and the member's
    // own Profile screen renders it as "Member Since" — a date that visibly
    // moves while the client is watching.
    const target = new Date(demoClock.now().getTime() - 366 * DAY_MS);
    const now = target < CAP_CUTOFF_UTC ? CAP_CUTOFF_UTC : target;

    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          full_name: DEMO_NAME,
          email: DEMO_EMAIL,
          phone: '9000000001',
          password_hash,
          referral_code: DEMO_REFERRAL,
          created_at: now,
          cap_multiplier: new Decimal(3),
        },
      });
      await tx.wallet.create({ data: { user_id: user.id } });
      return user;
    });
  }

  /**
   * Add demo money as a real investment.
   *
   * Goes through the same CapService entry points the live deposit paths use —
   * depositCapFields stamps the 3X ceiling, linkRenewal clears an exhausted
   * slot — so the row is indistinguishable from one a member created.
   *
   * @param {number} amount
   * @param {number} [ageDays=0] back-date the top-up this many VIRTUAL days and
   *        replay the ROI it would have earned, so any point in a 300-day cycle
   *        can be shown without waiting for it.
   */
  async topUp(amount, ageDays = 0) {
    assertDemo();

    const amt = new Decimal(amount);
    if (amt.lte(0)) {
      throw Object.assign(new Error('Amount must be greater than zero'), { status: 400 });
    }
    // The demo mirrors production rules truthfully: a post-cutoff (virtual)
    // top-up below ₹10,000 is refused here exactly as it would be live. An
    // aged pre-cutoff top-up classifies LEGACY and passes untouched.
    // (Computed after the aging math below picks startedAt — validated there.)

    const user = await this.ensureAccount();

    // One extra day back, so the replayed credits end YESTERDAY and today is
    // still open. Otherwise the last replayed CapCredit lands on the current
    // virtual day, the engine correctly refuses a second credit for it, and
    // "Run payout now" appears to do nothing in front of the client. It is also
    // the truthful shape: a deposit made at T earns its first credit at T+1.
    const startedAt = new Date(demoClock.now().getTime() - (ageDays + (ageDays > 0 ? 1 : 0)) * DAY_MS);

    // An aged top-up must not predate the account that made it. Pull the
    // registration back to just before it, but never past the 3X cutoff —
    // crossing that would move the account into the LEGACY cohort and quietly
    // switch off the whole system being demonstrated.
    if (new Date(user.created_at) > startedAt) {
      const target = new Date(startedAt.getTime() - DAY_MS);
      const safe = target < CAP_CUTOFF_UTC ? CAP_CUTOFF_UTC : target;
      await prisma.user.update({
        where: { id: user.id },
        data: { created_at: safe },
      });
    }

    // See the note at the top of this method — enforced against the same
    // instant the classification below uses.
    require('../utils/activationPolicy').assertMinTopup(amt, startedAt, 'demo top-up');

    const deposit = await prisma.$transaction(async (tx) => {
      // Classify from the deposit's OWN (virtual, possibly backdated) date, not
      // from "now" — a demo deposit aged back before the cutoff must genuinely
      // be legacy, or the demo would show the wrong product.
      const capFields = await capService.depositCapFields(tx, user.id, amt, startedAt);
      const d = await tx.deposit.create({
        data: {
          user_id: user.id,
          amount: amt,
          created_at: startedAt,
          source: 'ADMIN',
          funds_received_at: startedAt,
          ...capFields,
        },
      });

      await tx.wallet.update({
        where: { user_id: user.id },
        data: { principal_balance: { increment: amt } },
      });

      await tx.transaction.create({
        data: {
          // Dated with the deposit, not with real time. Transaction.created_at
          // defaults to the DB clock, which in demo is a year behind every
          // other date on screen — the Transactions page would contradict ROI
          // Cycles in front of the client.
          created_at: startedAt,
          user_id: user.id,
          wallet_type: 'PRINCIPAL',
          type: 'DEPOSIT',
          reference_id: d.id,
          amount: amt,
          description: 'Demo top-up',
        },
      });

      // Real money in clears an exhausted slot, exactly as on the live paths.
      await capService.linkRenewal(tx, user.id, d.id, amt, startedAt);
      return d;
    });

    if (ageDays > 0) await this._replayHistory(deposit.id, ageDays);
    return this.state();
  }

  /**
   * Replay `days` of daily ROI against one deposit, writing the same rows the
   * cron writes. Stops early when the 3X budget is exhausted and closes the
   * slot, so an aged top-up can legitimately land in the frozen state.
   */
  async _replayHistory(depositId, days) {
    assertDemo();
    const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
    const rate = new Decimal(settings?.daily_roi_percentage || 0.5).div(100);

    const deposit = await prisma.deposit.findUnique({ where: { id: depositId } });
    const perDay = new Decimal(deposit.amount).mul(rate);
    const ceiling = new Decimal(deposit.max_eligible);

    let received = new Decimal(deposit.total_received);
    let credited = new Decimal(0);
    let lastAt = null;
    const rows = [];
    const txRows = [];

    for (let i = 1; i <= days; i += 1) {
      const headroom = ceiling.sub(received);
      if (headroom.lte(0)) break;
      const due = Decimal.min(perDay, headroom);
      const at = new Date(new Date(deposit.created_at).getTime() + i * DAY_MS);

      rows.push({
        deposit_id: deposit.id,
        user_id: deposit.user_id,
        source_type: 'ROI',
        credit_date: istDate(at),
        amount: due,
        created_at: at,
      });

      // A matching wallet ledger row for the SAME day. One lump row for N days
      // would make the Transactions page disagree with the per-cycle panel,
      // which counts CapCredit rows and reports "N days paid".
      txRows.push({
        created_at: at,
        user_id: deposit.user_id,
        wallet_type: 'ROI',
        type: 'ROI',
        reference_id: deposit.id,
        amount: due,
        description: `Daily ROI (${rate.mul(100)}%) on ${deposit.amount} top-up`,
      });

      received = received.add(due);
      credited = credited.add(due);
      lastAt = at;
    }

    if (!rows.length) return;
    const exhausted = received.gte(ceiling);

    await prisma.$transaction(async (tx) => {
      await tx.capCredit.createMany({ data: rows, skipDuplicates: true });
      await tx.deposit.update({
        where: { id: deposit.id },
        data: {
          total_received: received,
          last_roi_at: lastAt,
          ...(exhausted ? { is_capped: true, capped_at: lastAt } : {}),
        },
      });
      await tx.wallet.update({
        where: { user_id: deposit.user_id },
        data: { roi_balance: { increment: credited } },
      });
      await tx.transaction.createMany({ data: txRows });
    });
  }

  /**
   * Run one payout cycle immediately, instead of waiting for the next tick.
   *
   * Returns what actually happened. The engine correctly refuses a second
   * credit for a virtual day the 5-minute cron has already paid, and reporting
   * that as success made the button look broken in front of a client.
   */
  async tick() {
    assertDemo();
    const before = await prisma.wallet.findFirst({
      where: { user: { email: DEMO_EMAIL } },
      select: { roi_balance: true },
    });
    const result = await roiService.runDailyROI();
    const after = await prisma.wallet.findFirst({
      where: { user: { email: DEMO_EMAIL } },
      select: { roi_balance: true },
    });
    const credited = new Decimal(after?.roi_balance ?? 0)
      .sub(new Decimal(before?.roi_balance ?? 0));

    return {
      ...(await this.state()),
      run: {
        credited: credited.toFixed(2),
        paid: credited.gt(0),
        reason: result?.reason || null,
        message: credited.gt(0)
          ? `Credited ₹ ${credited.toFixed(2)}`
          : 'Already paid for this virtual day — wait for the next tick',
      },
    };
  }

  /** Delete every demo row and start over. */
  async reset() {
    assertDemo();
    const user = await prisma.user.findUnique({ where: { email: DEMO_EMAIL } });
    if (user) {
      // ONE transaction. Several of these children are RESTRICT, not CASCADE,
      // so a row this list does not know about (a Special ROI cycle, a stake,
      // a commission) makes the delete throw. Statement-by-statement that would
      // leave the wallet already gone and the account bricked mid-demo; inside
      // a transaction it rolls back and reset() simply reports the failure.
      await prisma.$transaction(async (tx) => {
        const where = { where: { user_id: user.id } };
        await tx.capCredit.deleteMany(where);
        await tx.withdrawal.deleteMany(where);
        await tx.transaction.deleteMany(where);
        await tx.deposit.deleteMany(where);
        await tx.principalBalanceSnapshot.deleteMany(where);
        await tx.wallet.deleteMany(where);
        await tx.user.delete({ where: { id: user.id } });
      });
    }
    // Unscoped by intent: the run ledger is global and a demo reset has to let
    // the same virtual dates be replayed. Safe only because this database is
    // provably a demo one — see the interlock in demoClock.js.
    await prisma.roiRun.deleteMany({});
    await this.ensureAccount();
    return this.state();
  }

  /** Everything the control panel renders. */
  async state() {
    assertDemo();
    const user = await prisma.user.findUnique({
      where: { email: DEMO_EMAIL },
      include: { wallet: true },
    });
    if (!user) return { clock: demoClock.describe(), account: null };

    return {
      clock: demoClock.describe(),
      credentials: { email: DEMO_EMAIL, password: DEMO_PASSWORD },
      account: {
        id: user.id,
        full_name: user.full_name,
        registered_at: user.created_at,
        principal_balance: String(user.wallet?.principal_balance ?? '0'),
        roi_balance: String(user.wallet?.roi_balance ?? '0'),
        referral_balance: String(user.wallet?.referral_balance ?? '0'),
      },
      cap: await capService.getUserCapStatus(user.id),
    };
  }
}

module.exports = new DemoService();
module.exports.DEMO_EMAIL = DEMO_EMAIL;
module.exports.DEMO_PASSWORD = DEMO_PASSWORD;
