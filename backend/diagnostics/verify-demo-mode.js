/**
 * verify-demo-mode.js — proves the demo environment shows the REAL engine.
 *
 * The demo exists to show a client the 3X system working. That is only worth
 * anything if the demo is not a mock, so this asserts the two properties that
 * make it honest:
 *
 *   1. The demo account lands in the CAPPED cohort. The 3X cutoff is
 *      2026-09-01 IST; a demo account registered against the real clock before
 *      that date would be LEGACY and silently demonstrate the wrong product.
 *   2. An aged top-up carries GENUINE history — one CapCredit row per virtual
 *      day, matching total_received — so "days paid", the per-cycle log and the
 *      wallet balance are what the live cron would have produced, not numbers
 *      typed into a fixture.
 *
 * It also proves the tick advances a real virtual day, which is what lets the
 * date-keyed idempotency guards (RoiRun, last_roi_at, the CapCredit unique
 * index) accept a payout every five minutes instead of rejecting it.
 *
 * Usage (LOCAL ONLY — WRITES):
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:55433/demodb \
 *     DEMO_MODE=true DEMO_KEY=x DEMO_TICK_MINUTES=0.05 \
 *     DEMO_DATABASE_MUST_CONTAIN=demodb CONFIRM_WRITE=1 \
 *     ROI_CRON_SCHEDULE="<an every-5-minutes cron expression>" \
 *     node diagnostics/verify-demo-mode.js
 */

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required.'); process.exit(1); }
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error(`Refusing non-local database: ${url.replace(/:[^:@/]*@/, ':***@')}`);
  process.exit(1);
}
if (process.env.CONFIRM_WRITE !== '1') {
  console.error('This script WRITES. Re-run with CONFIRM_WRITE=1.');
  process.exit(1);
}
if (String(process.env.DEMO_MODE).toLowerCase() !== 'true') {
  console.error('Set DEMO_MODE=true — this script verifies the demo environment.');
  process.exit(1);
}

const { execFileSync } = require('child_process');
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();

const demoClock = require('../src/utils/demoClock');
const demoService = require('../src/services/DemoService');
const { isTopupInvestment, POLICY_VERSION } = require('../src/utils/capPolicy');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, actual, expected) {
  const a = actual instanceof Decimal ? actual.toFixed(2) : String(actual);
  const e = expected instanceof Decimal ? expected.toFixed(2) : String(expected);
  if (a === e) { passed += 1; console.log(`  ✓ ${name} = ${a}`); }
  else { failed += 1; failures.push(`${name}: expected ${e}, got ${a}`); console.log(`  ✗ ${name} — expected ${e}, got ${a}`); }
}
function ok(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** IST date string of the current VIRTUAL instant — what the engine keys on. */
const vDate = () => new Date(demoClock.now().getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * Block until the virtual clock rolls into a new day.
 *
 * The replayed history runs up to and including the current virtual day, so
 * the engine is RIGHT to refuse a payout until the next one starts. Waiting
 * for the roll is what a real demo does between ticks; here it costs seconds.
 */
async function waitForNewVirtualDay() {
  const from = vDate();
  const deadline = Date.now() + 60000;
  while (vDate() === from && Date.now() < deadline) await sleep(250);
  return vDate();
}

async function main() {
  console.log('='.repeat(72));
  console.log('  DEMO MODE — is the demo showing the real engine?');
  console.log('='.repeat(72));

  await prisma.systemSetting.upsert({
    where: { id: 1 },
    update: { daily_roi_percentage: new Decimal('1.0') },
    create: { id: 1, daily_roi_percentage: new Decimal('1.0') },
  });

  console.log('\n[1] CLOCK');
  const c = demoClock.describe();
  ok('demo mode is on', c.demo === true);
  check('one tick is one virtual day (speed)', Math.round(c.speed * c.tick_minutes), 1440);
  ok('epoch is at/after the 3X cutoff', isTopupInvestment(new Date(c.epoch)),
    `epoch ${c.epoch} is before 2026-09-01 IST — demo accounts would be LEGACY`);

  const t1 = demoClock.now();
  await sleep(1500);
  const t2 = demoClock.now();
  ok('virtual clock advances faster than real time',
    t2.getTime() - t1.getTime() > 1500 * 10, `advanced ${t2 - t1}ms in 1500ms real`);

  console.log('\n[2] ACCOUNT — must be in the CAPPED cohort, not legacy');
  await demoService.reset();
  const user = await prisma.user.findUnique({ where: { email: 'demo@thefuturegrowth.in' } });
  ok('demo account exists', !!user);
  ok('registered at/after the cutoff', isTopupInvestment(user.created_at),
    `created_at ${user.created_at && user.created_at.toISOString()}`);

  // Every 3X top-up is subject to the ₹10,000 minimum (activationPolicy), the
  // demo's included, so the owner's 1,000 worked example runs here at x10.
  console.log('\n[3] FRESH TOP-UP — the numbers the client sees first');
  let st = await demoService.topUp(10000, 0);
  // The policy is per DEPOSIT, chosen from its funding instant on the VIRTUAL
  // clock: the row itself must say it is a 3X top-up, or the demo is showing
  // the legacy engine.
  const dep0 = await prisma.deposit.findFirst({ where: { user_id: st.account.id } });
  ok('the demo top-up is stamped TOPUP_3X_V1', dep0 && dep0.policy_version === POLICY_VERSION.TOPUP_3X,
    `policy_version=${dep0 && dep0.policy_version}`);
  check('  -> with a 3X ceiling', new Decimal(dep0.max_eligible || 0), new Decimal(30000));
  const inv0 = st.cap.investments[0];
  check('total payout for a 10,000 top-up', new Decimal(inv0.max_3x_amount), new Decimal(30000));
  check('  -> capital part (1X)', new Decimal(inv0.capital_part), new Decimal(10000));
  check('  -> profit part (2X)', new Decimal(inv0.profit_part), new Decimal(20000));
  check('  -> daily payout', new Decimal(inv0.daily_roi), new Decimal(100));
  check('  -> window', inv0.window_days, 300);
  check('  -> released so far', new Decimal(inv0.roi_received), new Decimal(0));
  check('  -> still to come', new Decimal(inv0.remaining_amount), new Decimal(30000));

  console.log('\n[4] AGED TOP-UP — 10 days of REAL history, not a fixture');
  await demoService.reset();
  st = await demoService.topUp(10000, 10);
  const d1 = await prisma.deposit.findFirst({ where: { user_id: st.account.id } });
  const credits = await prisma.capCredit.findMany({ where: { deposit_id: d1.id } });
  check('CapCredit rows written (one per virtual day)', credits.length, 10);
  check('total_received matches the ledger',
    new Decimal(d1.total_received),
    credits.reduce((s, r) => s.add(new Decimal(r.amount)), new Decimal(0)));
  check('  -> which is 10 days x 100', new Decimal(d1.total_received), new Decimal(1000));
  const dates = new Set(credits.map((r) => r.credit_date));
  check('  -> every credit on a DISTINCT date', dates.size, 10);
  const inv1 = st.cap.investments[0];
  check('remaining shown to member', new Decimal(inv1.remaining_amount), new Decimal(29000));
  check('  -> days paid', inv1.roi_days_paid, 10);
  check('  -> wallet ROI balance', new Decimal(st.account.roi_balance), new Decimal(1000));

  // The wallet ledger must agree with the per-cycle panel. A single lump ROI
  // row for N days is exactly what a fabricated history looks like: the panel
  // says "10 days paid" and the Transactions page shows one credit.
  const roiTx = await prisma.transaction.findMany({
    where: { user_id: st.account.id, type: 'ROI' },
    orderBy: { created_at: 'asc' },
  });
  check('  -> one ledger row per credited day, not one lump', roiTx.length, credits.length);
  check('  -> ledger total matches the cap ledger',
    roiTx.reduce((s, r) => s.add(new Decimal(r.amount)), new Decimal(0)), new Decimal(1000));

  // Every screen must read one calendar. Ledger rows dated by the DB clock
  // while deposits are dated by the virtual one puts two contradictory
  // timelines two taps apart in the member app.
  const virtualYear = demoClock.now().getUTCFullYear();
  ok('  -> ledger rows carry VIRTUAL dates, not real ones',
    roiTx.every((r) => new Date(r.created_at).getUTCFullYear() === virtualYear),
    `ledger years: ${[...new Set(roiTx.map((r) => new Date(r.created_at).getUTCFullYear()))].join(',')} vs virtual ${virtualYear}`);

  console.log("\n[5] SECOND TOP-UP — the product owner's exact worked example");
  st = await demoService.topUp(10000, 0);
  check('combined remaining after a 2nd 10,000 top-up',
    new Decimal(st.cap.remaining_amount), new Decimal(59000));
  check('  -> combined daily payout', new Decimal(st.cap.daily_roi_total), new Decimal(200));
  check('  -> two independent cycles', st.cap.investments.length, 2);
  check('  -> total payout across both', new Decimal(st.cap.max_3x_amount), new Decimal(60000));
  const older = st.cap.investments.find((i) => i.deposit_id === d1.id);
  check('  -> the older cycle is untouched by the new one',
    new Decimal(older.remaining_amount), new Decimal(29000));

  console.log('\n[6] TICK — a payout lands, and only once per virtual day');
  await waitForNewVirtualDay();
  const before = new Decimal((await prisma.wallet.findUnique({
    where: { user_id: st.account.id },
  })).roi_balance);
  await demoService.tick();
  const after = new Decimal((await prisma.wallet.findUnique({
    where: { user_id: st.account.id },
  })).roi_balance);
  check('tick credited 1% of both top-ups', after.sub(before), new Decimal(200));

  const mid = new Decimal(after);
  await demoService.tick(); // same virtual day -> must be refused
  const again = new Decimal((await prisma.wallet.findUnique({
    where: { user_id: st.account.id },
  })).roi_balance);
  check('a second tick in the SAME virtual day pays nothing', again.sub(mid), new Decimal(0));

  console.log('\n[7] EXHAUSTED CYCLE — the renewal freeze can be demonstrated');
  await demoService.reset();
  st = await demoService.topUp(10000, 300);
  const spent = st.cap.investments[0];
  check('a 300-day-old top-up has paid its full 3X',
    new Decimal(spent.roi_received), new Decimal(30000));
  check('  -> nothing left', new Decimal(spent.remaining_amount), new Decimal(0));
  ok('  -> the cycle is closed', spent.is_capped === true);
  ok('  -> and withdrawals are frozen', st.cap.renewal.frozen === true);
  check('  -> renewal required', new Decimal(st.cap.renewal.next_required), new Decimal(10000));

  console.log('\n[8] DATABASE INTERLOCK — DEMO_MODE cannot certify itself');

  // Loading demoClock in a CHILD process, because the guard runs at require
  // time and this process has already passed it.
  const loadWith = (env) => {
    try {
      execFileSync(process.execPath, ['-e', "require('./src/utils/demoClock')"], {
        cwd: require('path').join(__dirname, '..'),
        env: { ...process.env, ...env },
        stdio: 'pipe',
      });
      return null;
    } catch (e) {
      return String(e.stderr || e.message);
    }
  };

  const LIVE = 'postgresql://u:p@postgres.railway.internal:5432/railway';
  ok('DEMO_MODE with NO marker refuses to boot',
    /DEMO_DATABASE_MUST_CONTAIN/.test(loadWith({
      DEMO_MODE: 'true', DEMO_DATABASE_MUST_CONTAIN: '', DATABASE_URL: LIVE,
    }) || ''),
    'a copied production env + DEMO_MODE would have started and minted real ROI');

  ok('DEMO_MODE whose marker is NOT in DATABASE_URL refuses to boot',
    /does not contain/.test(loadWith({
      DEMO_MODE: 'true', DEMO_DATABASE_MUST_CONTAIN: 'tfgdemo', DATABASE_URL: LIVE,
    }) || ''),
    'demo variables pointed at the live database would have started');

  ok('a correctly configured demo boots',
    loadWith({
      DEMO_MODE: 'true', DEMO_DATABASE_MUST_CONTAIN: 'tfgdemo',
      DATABASE_URL: 'postgresql://u:p@host:5432/tfgdemo',
    }) === null);

  ok('production (DEMO_MODE unset) is unaffected by the guard',
    loadWith({ DEMO_MODE: '', DEMO_DATABASE_MUST_CONTAIN: '', DATABASE_URL: LIVE }) === null);

  console.log('\n[9] ONE CLOCK — "credited today" must not read the real date');
  await demoService.reset();
  st = await demoService.topUp(10000, 5);
  await waitForNewVirtualDay();
  st = await demoService.tick();
  // CapService kept its own getTodayString on the real clock, so this filtered
  // a 2026 date against virtual-dated CapCredit rows and was always zero while
  // the balance visibly climbed — the seam a client would notice first.
  check("today's payout is visible to the member", new Decimal(st.cap.todays_roi_unlocked), new Decimal(100));

  console.log('\n' + '='.repeat(72));
  console.log(`  RESULT: ${passed} passed, ${failed} failed`);
  console.log('='.repeat(72));
  if (failed) { console.log('\nFAILURES:\n'); failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`)); }
}

main()
  .catch((e) => { console.error('\nFATAL:', e); failed += 1; })
  .finally(async () => { await prisma.$disconnect(); process.exit(failed ? 1 : 0); });
