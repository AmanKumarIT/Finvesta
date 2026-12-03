// Demo clock — a time-dilated wall clock for the sales/demo environment.
// The demo deployment shows a client the real engine running, but a 3X cycle
// takes 300 days and nobody watches that. So in the demo environment one real
// TICK (default 5 minutes) is one virtual DAY: the ROI cron fires every tick,
// sees a brand-new IST date, and credits exactly as it would at 00:01 IST in
// production. Nothing about the engine is faked or special-cased — only what
// `now()` returns changes.
//
// Two things make this necessary rather than cosmetic:
//
//   1. IDEMPOTENCY. Every guard in the payout path is keyed to the IST date —
//      RoiRun, Deposit.last_roi_at, and the CapCredit unique index on
//      (deposit_id, source_type, credit_date). Ticking a real clock every five
//      minutes would either be skipped as "already ran today" or collide on
//      that index and roll the whole transaction back. Advancing the clock a
//      day per tick makes each tick a legitimately new day.
//
//   2. THE COHORT. The 3X system applies to users whose created_at is at or
//      after 2026-09-01 00:00:00 IST. A demo account registered against the
//      real clock before that date is LEGACY and shows no cap at all — the
//      demo would silently exhibit the wrong product. DEMO_EPOCH is set at or
//      after the cutoff so demo registrations land in the capped cohort.
//
// PRODUCTION IS UNAFFECTED. With DEMO_MODE unset, `now()` is `new Date()` and
// `stamp()` is an empty object, so every caller runs the exact code it ran
// before this file existed. The demo runs from its OWN Railway service and its
// OWN database; no demo row can ever reach the real books.

// Strict, and LOUD about near-misses. Accepting only the exact string 'true'
// silently meant DEMO_MODE=1 would boot a demo that looked real but ran on the
// real clock and the real daily cadence — the presenter would discover it in
// front of a client.
const RAW_DEMO = String(process.env.DEMO_MODE || '').trim().toLowerCase();
const DEMO_TRUE = ['true', '1', 'yes', 'on'];
const DEMO_FALSE = ['', 'false', '0', 'no', 'off'];
if (!DEMO_TRUE.includes(RAW_DEMO) && !DEMO_FALSE.includes(RAW_DEMO)) {
  throw new Error(
    `FATAL: DEMO_MODE="${process.env.DEMO_MODE}" is not a recognised boolean. ` +
    `Use one of ${DEMO_TRUE.join('/')} or leave it unset.`
  );
}
const DEMO_MODE = DEMO_TRUE.includes(RAW_DEMO);

// Real minutes per virtual day.
// Floor is deliberately fractional, not 1: the verification script needs a
// virtual day to pass in a few real seconds. Production never reads this.
const TICK_MINUTES = Math.max(0.01, Number(process.env.DEMO_TICK_MINUTES) || 5);

// How much faster the demo clock runs than the real one: a full 1440-minute
// day compressed into TICK_MINUTES. 288x at the 5-minute default.
const SPEED = (24 * 60) / TICK_MINUTES;

// The instant the demo clock is pinned to. Must be >= the 3X cutoff, or demo
// accounts register as legacy. Set a year past it so a top-up can be aged the
// full 300 days and still fall AFTER the demo account's registration date — a
// deposit that predates its own account is the first thing a sharp client
// spots on a screen share.
const EPOCH_ISO = process.env.DEMO_EPOCH || '2027-09-01T00:00:00.000Z';
const EPOCH_MS = Date.parse(EPOCH_ISO);

if (DEMO_MODE && Number.isNaN(EPOCH_MS)) {
  throw new Error(`FATAL: DEMO_EPOCH is not a valid date: ${EPOCH_ISO}`);
}

// The database interlock.
// Gating the /api/demo router is NOT what protects production, and believing
// it does is the dangerous mistake. The ROI cron is the thing that mints money,
// it runs unconditionally on the cron leader, and it takes its dates from this
// file. So a process with DEMO_MODE=true pointed at the LIVE database needs no
// endpoint and no DEMO_KEY to do harm: the virtual clock is a year ahead, so
// hasRunToday() finds no RoiRun for that date, the "last_roi_at < todayStart"
// eligibility filter matches EVERY live deposit, and the CapCredit unique index
// on (deposit_id, source_type, credit_date) collides with nothing. Every real
// member is credited a full day of ROI, upline commissions are distributed on
// it, and last_roi_at is stamped a year into the future — which then stalls the
// real cron for those members until real time catches up.
//
// Railway makes exactly that misconfiguration easy: services are commonly
// created by duplicating an existing one, and DATABASE_URL is typically a
// project-level reference. So DEMO_MODE must not be self-certifying.
//
// The operator therefore has to name the demo database explicitly, and it has
// to be the one actually connected. Copying production's variables and adding
// DEMO_MODE leaves DEMO_DATABASE_MUST_CONTAIN unset -> refuse. Copying the
// demo's variables onto production leaves it pointing at the demo database
// while DATABASE_URL points at the live one -> mismatch -> refuse.
if (DEMO_MODE) {
  const marker = (process.env.DEMO_DATABASE_MUST_CONTAIN || '').trim();
  const dbUrl = process.env.DATABASE_URL || '';
  if (!marker) {
    throw new Error(
      'FATAL: DEMO_MODE=true requires DEMO_DATABASE_MUST_CONTAIN, naming a ' +
      'substring unique to the demo database. Refusing to start: in demo mode ' +
      'the ROI cron would credit every account in whatever database is ' +
      'connected. NEVER set DEMO_MODE on the production service.'
    );
  }
  // A bare substring over the whole URL is weak: "railway", "postgres" or
  // "5432" appear in every Railway connection string, production included, so
  // a lazy marker would satisfy the interlock against the live database.
  const GENERIC = ['railway', 'postgres', 'postgresql', 'localhost', '127.0.0.1',
    'http', 'db', 'database', 'prod', 'production', '5432', 'internal'];
  if (marker.length < 6 || GENERIC.includes(marker.toLowerCase())) {
    throw new Error(
      `FATAL: DEMO_DATABASE_MUST_CONTAIN="${marker}" is too generic to prove a ` +
      'database is the demo one. Use something at least 6 characters and unique ' +
      'to the demo database, e.g. "tfgdemo".'
    );
  }
  if (!dbUrl.includes(marker)) {
    throw new Error(
      'FATAL: DEMO_MODE=true but DATABASE_URL does not contain ' +
      `"${marker}". This looks like a demo build pointed at the wrong ` +
      'database. Refusing to start.'
    );
  }

  // The virtual clock and the payout cadence are one setting in two places. If
  // ROI_CRON_SCHEDULE is left unset the cron falls back to once per REAL day
  // while the clock still advances a virtual day every DEMO_TICK_MINUTES, so
  // the demo silently jumps ~288 days per payout instead of one.
  if (!process.env.ROI_CRON_SCHEDULE) {
    throw new Error(
      'FATAL: DEMO_MODE=true requires ROI_CRON_SCHEDULE to match ' +
      `DEMO_TICK_MINUTES (${TICK_MINUTES}). For the default that is ` +
      '"*/5 * * * *". Unset, the cron would run once per real day.'
    );
  }
}

// Anchor for the dilation. Measured from boot rather than from the epoch,
// otherwise a demo left running a week would be thousands of virtual years
// ahead — but ROUNDED DOWN TO THE MINUTE so the 8 cluster workers, which are
// forked together, compute an identical anchor and therefore an identical
// virtual date. Without the rounding their millisecond boot skew is multiplied
// by SPEED (288x), and two workers can disagree about what day it is.
//
// A worker respawned much later anchors to a different minute and its clock
// will differ. That is tolerable: only the cron leader decides payouts, and the
// HTTP workers use this solely for projections.
const BOOT_REAL_MS = Math.floor(Date.now() / 60000) * 60000;

/** True only in the demo deployment. */
function isDemo() {
  return DEMO_MODE;
}

/**
 * The current instant. Real time in production; dilated virtual time in demo.
 *
 * Derived from the epoch, the minute-rounded boot anchor and the real clock,
 * so workers forked together compute the same value without coordination. A
 * restart resumes from the epoch rather than jumping forward.
 */
function now() {
  if (!DEMO_MODE) return new Date();
  return new Date(EPOCH_MS + (Date.now() - BOOT_REAL_MS) * SPEED);
}

/**
 * Timestamp fields to spread into a `create({ data: ... })`.
 *
 * Returns `{}` in production so the row keeps its DB-assigned `now()` default
 * and is byte-identical to what was written before. In demo it pins the row to
 * virtual time, which is what makes "invested 10 days ago" mean 10 VIRTUAL
 * days — i.e. 50 real minutes — to every projection in CapService.
 *
 * @param {string} [field='created_at']
 */
function stamp(field = 'created_at') {
  if (!DEMO_MODE) return {};
  return { [field]: now() };
}

/** Virtual days elapsed since the demo epoch. For the demo control panel. */
function virtualDaysElapsed() {
  if (!DEMO_MODE) return 0;
  return Math.floor((now().getTime() - EPOCH_MS) / 86400000);
}

/** Everything the demo panel needs to describe the clock to a viewer. */
function describe() {
  return {
    demo: DEMO_MODE,
    tick_minutes: TICK_MINUTES,
    speed: SPEED,
    epoch: EPOCH_ISO,
    virtual_now: now().toISOString(),
    virtual_days_elapsed: virtualDaysElapsed(),
  };
}

module.exports = { isDemo, now, stamp, virtualDaysElapsed, describe, TICK_MINUTES, SPEED };
