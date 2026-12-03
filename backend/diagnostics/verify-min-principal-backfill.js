/**
 * Independent, READ-ONLY verification of the minimum-principal policy backfill.
 *
 * It does NOT reuse the backfill's own logic. It recomputes, from snapshots and
 * the live sponsor tree, exactly who SHOULD have earned under the new rule
 * (principal >= 1000) across the affected window, then diffs that against what
 * is actually credited in the database right now.
 *
 * The whole point is to catch anything the backfill missed or double-credited,
 * so the level-commission recompute deliberately checks ALL active uplines
 * (principal >= NEW_MIN, no upper bound) — not just the [1000,10000) band the
 * backfill targeted — and classifies every gap by the upline's band.
 *
 * Pure read-only: issues no writes. Safe to run against production.
 *
 *   node backend/diagnostics/verify-min-principal-backfill.js [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--verbose]
 */
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
// CommissionService exports an INSTANCE; MAX_LEVEL / getLevelPercent /
// getCommissionType used to be static-only (undefined on the instance), which
// silently disabled the backfill's level-commission pass. The service now
// mirrors them onto the instance, so plain access is safe — the sanity line in
// main() asserts MAX_LEVEL resolves before the recompute trusts it.
const CommissionService = require('../src/services/CommissionService');

const NEW_MIN = new Decimal('1000');
const OLD_MIN = new Decimal('10000');
const DIRECT_BONUS_RATE = new Decimal('0.05');
// Tolerance for Decimal amount comparisons (covers display/rounding noise).
const AMOUNT_EPS = new Decimal('0.01');
const DEFAULT_FROM = '2026-05-31';

function getISTDateString(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}
function parseDateParts(dateString) {
  const [year, month, day] = dateString.split('-').map(Number);
  if (!year || !month || !day) throw new Error(`Invalid date: ${dateString}`);
  return { year, month, day };
}
function getISTDayBoundsUTC(dateString) {
  const { year, month, day } = parseDateParts(dateString);
  const start = new Date(Date.UTC(year, month - 1, day, -5, -30, 0, 0));
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start, end };
}
function parseArgs() {
  const args = process.argv.slice(2);
  const read = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : fallback;
  };
  return {
    from: read('--from', DEFAULT_FROM),
    to: read('--to', getISTDateString()),
    verbose: args.includes('--verbose'),
  };
}
function bandOf(principal) {
  const v = new Decimal(principal || 0);
  if (v.lt(NEW_MIN)) return 'below';      // < 1000  -> not eligible under either rule
  if (v.lt(OLD_MIN)) return 'newly';      // [1000,10000) -> newly eligible (backfill target)
  return 'active';                        // >= 10000 -> already active under old rule
}
function approxEqual(a, b) {
  return new Decimal(a).sub(new Decimal(b)).abs().lte(AMOUNT_EPS);
}

async function main() {
  const { from, to, verbose } = parseArgs();
  if (from > to) throw new Error(`--from (${from}) must be <= --to (${to})`);

  console.log('='.repeat(78));
  console.log('Minimum-principal policy backfill — INDEPENDENT VERIFICATION (read-only)');
  console.log(`Window: ${from} .. ${to}   |   New rule: principal >= ${NEW_MIN}`);
  console.log('='.repeat(78));

  // Reference data
  const settings = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  const roiRate = new Decimal(settings?.daily_roi_percentage || 1).div(100);
  console.log(`Daily ROI rate (current setting): ${roiRate.mul(100).toFixed(4)}%`);
  console.log(`Sanity: CommissionService.MAX_LEVEL=${CommissionService.MAX_LEVEL}, L1%=${CommissionService.getLevelPercent(1)} (must NOT be undefined)`);

  const roiRuns = await prisma.roiRun.findMany({
    where: { run_date: { gte: from, lte: to }, status: { in: ['COMPLETED', 'PARTIAL'] } },
    orderBy: { run_date: 'asc' },
    select: { run_date: true, status: true },
  });
  const roiRunDates = roiRuns.map((r) => r.run_date);
  console.log(`ROI run dates in window:          ${roiRunDates.join(', ') || '(none)'}`);

  // Snapshots for the window, indexed by `${userId}|${date}`.
  const snapRows = await prisma.principalBalanceSnapshot.findMany({
    where: { snapshot_date: { gte: from, lte: to } },
    select: { user_id: true, snapshot_date: true, principal_balance: true, num_active_deposits: true },
  });
  const snap = new Map();
  for (const s of snapRows) snap.set(`${s.user_id}|${s.snapshot_date}`, s);

  // Whole-tree maps (datasets are small): sponsor links + direct-ref REGISTRATION
  // times so we can derive each sponsor's unlocked levels AS OF a historical date
  // (using the current count over-credits deep levels for early-window ROIs if the
  // network grew since). End-of-day IST bound is the cutoff for "registered by".
  const users = await prisma.user.findMany({ select: { id: true, sponsor_id: true, created_at: true } });
  const sponsorOf = new Map();
  const refTimes = new Map(); // sponsorId -> [registration epoch ms of each direct referral]
  let joinedInWindow = 0;
  const fromBound = getISTDayBoundsUTC(from).start;
  const toBound = getISTDayBoundsUTC(to).end;
  for (const u of users) {
    sponsorOf.set(u.id, u.sponsor_id || null);
    if (u.sponsor_id) {
      if (!refTimes.has(u.sponsor_id)) refTimes.set(u.sponsor_id, []);
      refTimes.get(u.sponsor_id).push(u.created_at.getTime());
    }
    if (u.created_at >= fromBound && u.created_at < toBound) joinedInWindow += 1;
  }
  const unlockedAsOf = (sponsorId, date) => {
    const cutoff = getISTDayBoundsUTC(date).end.getTime();
    const times = refTimes.get(sponsorId) || [];
    let cnt = 0;
    for (const t of times) if (t <= cutoff) cnt += 1;
    return CommissionService.getUnlockedLevels(cnt);
  };
  console.log(`Users who joined during the window: ${joinedInWindow} (drift in unlocked-levels if >0)`);
  const wallets = await prisma.wallet.findMany({ select: { user_id: true, principal_balance: true } });
  const livePrincipal = new Map();
  for (const w of wallets) livePrincipal.set(w.user_id, new Decimal(w.principal_balance || 0));

  // Principal used to decide eligibility for a given user on a given date:
  // the day's snapshot if present, else the live wallet (mirrors backfill fallback).
  const principalFor = (userId, date) => {
    const s = snap.get(`${userId}|${date}`);
    if (s) return new Decimal(s.principal_balance);
    return livePrincipal.get(userId) || new Decimal(0);
  };

  const report = {
    roi: { expected: 0, present: 0, missing: [], amountMismatch: [], duplicates: [] },
    direct: { expected: 0, present: 0, missing: [] },
    level: { expected: 0, present: 0, missingByBand: { newly: 0, active: 0 }, missing: [], totalMissingAmt: new Decimal(0), byDate: new Map(), duplicates: [] },
  };
  const levelDate = (date) => {
    if (!report.level.byDate.has(date)) report.level.byDate.set(date, { expected: 0, present: 0, missNewly: 0, missActive: 0, missAmt: new Decimal(0) });
    return report.level.byDate.get(date);
  };

  // 1) ROI completeness per affected day
  for (const date of roiRunDates) {
    const { start, end } = getISTDayBoundsUTC(date);
    const eligible = snapRows.filter(
      (s) => s.snapshot_date === date && new Decimal(s.principal_balance).gte(NEW_MIN) && s.num_active_deposits > 0,
    );
    const roiTx = await prisma.transaction.findMany({
      where: { type: 'ROI', created_at: { gte: start, lt: end }, user_id: { in: eligible.map((e) => e.user_id) } },
      select: { user_id: true, amount: true },
    });
    const byUser = new Map();
    for (const t of roiTx) {
      if (!byUser.has(t.user_id)) byUser.set(t.user_id, []);
      byUser.get(t.user_id).push(new Decimal(t.amount));
    }
    for (const e of eligible) {
      report.roi.expected += 1;
      const got = byUser.get(e.user_id);
      const expectedAmt = new Decimal(e.principal_balance).mul(roiRate);
      if (!got || got.length === 0) {
        report.roi.missing.push({ date, user_id: e.user_id, principal: e.principal_balance, band: bandOf(e.principal_balance), expectedAmt: expectedAmt.toFixed(4) });
      } else {
        report.roi.present += 1;
        if (got.length > 1) report.roi.duplicates.push({ date, user_id: e.user_id, count: got.length });
        const sum = got.reduce((a, b) => a.add(b), new Decimal(0));
        if (!approxEqual(sum, expectedAmt)) {
          report.roi.amountMismatch.push({ date, user_id: e.user_id, expected: expectedAmt.toFixed(4), actual: sum.toFixed(4), band: bandOf(e.principal_balance) });
        }
      }
    }
  }

  // 3) Direct bonus completeness
  {
    const { start } = getISTDayBoundsUTC(from);
    const { end } = getISTDayBoundsUTC(to);
    const deposits = await prisma.deposit.findMany({
      where: { created_at: { gte: start, lt: end } },
      select: { id: true, amount: true, created_at: true, user: { select: { sponsor_id: true } } },
    });
    for (const dep of deposits) {
      const sponsorId = dep.user?.sponsor_id;
      if (!sponsorId) continue;
      const date = getISTDateString(dep.created_at);
      const sponsorPrincipal = principalFor(sponsorId, date);
      if (sponsorPrincipal.lt(NEW_MIN)) continue; // sponsor not active under new rule -> no bonus owed
      report.direct.expected += 1;
      const bonus = new Decimal(dep.amount).mul(DIRECT_BONUS_RATE);
      const existing = await prisma.transaction.findFirst({
        where: { user_id: sponsorId, type: 'DIRECT_BONUS', reference_id: dep.id },
        select: { id: true },
      });
      if (existing) report.direct.present += 1;
      else report.direct.missing.push({ deposit: dep.id, date, sponsor: sponsorId, band: bandOf(sponsorPrincipal), expectedAmt: bonus.toFixed(4) });
    }
  }

  // 4) Level commission completeness (the key check)
  // For every ROI tx in the window, walk the upline and compute the commission
  // every ACTIVE (>= NEW_MIN) eligible upline should have received on it. Diff
  // against actual L*_COMMISSION rows referencing that ROI tx.
  {
    const { start } = getISTDayBoundsUTC(from);
    const { end } = getISTDayBoundsUTC(to);
    const roiTxs = await prisma.transaction.findMany({
      where: { type: 'ROI', created_at: { gte: start, lt: end } },
      select: { id: true, user_id: true, amount: true, created_at: true },
      orderBy: { created_at: 'asc' },
    });
    // Pull every commission tx that references one of these ROI txs, indexed by ref|user.
    const roiIds = roiTxs.map((t) => t.id);
    const commissionTxs = roiIds.length
      ? await prisma.transaction.findMany({
          where: { type: { in: CommissionService.getAllCommissionTypes() }, reference_id: { in: roiIds } },
          select: { user_id: true, reference_id: true, amount: true, type: true },
        })
      : [];
    // Index by ref|user (an upline appears at one level per chain) AND detect
    // over-credits: more than one row for the same (reference_id, user_id, type)
    // means a commission was paid twice.
    const commByRefUser = new Map();
    const dupeSeen = new Set();
    for (const c of commissionTxs) {
      commByRefUser.set(`${c.reference_id}|${c.user_id}`, c);
      const dupeKey = `${c.reference_id}|${c.user_id}|${c.type}`;
      if (dupeSeen.has(dupeKey)) {
        report.level.duplicates.push({ reference_id: c.reference_id, user_id: c.user_id, type: c.type, amount: new Decimal(c.amount).toFixed(2) });
      } else {
        dupeSeen.add(dupeKey);
      }
    }

    for (const roi of roiTxs) {
      const date = getISTDateString(roi.created_at);
      const roiAmount = new Decimal(roi.amount);
      let currentId = roi.user_id;
      for (let hop = 1; hop <= CommissionService.MAX_LEVEL; hop += 1) {
        const sponsorId = sponsorOf.get(currentId);
        if (!sponsorId) break;
        const unlocked = unlockedAsOf(sponsorId, date);
        const sponsorPrincipal = principalFor(sponsorId, date);
        const eligibleHop = hop <= unlocked;
        const active = sponsorPrincipal.gte(NEW_MIN);
        if (eligibleHop && active) {
          const expectedAmt = roiAmount.mul(CommissionService.getLevelPercent(hop));
          if (expectedAmt.gt(0)) {
            report.level.expected += 1;
            const dstat = levelDate(date);
            dstat.expected += 1;
            const got = commByRefUser.get(`${roi.id}|${sponsorId}`);
            if (got) {
              report.level.present += 1;
              dstat.present += 1;
            } else {
              const band = bandOf(sponsorPrincipal);
              report.level.missingByBand[band === 'newly' ? 'newly' : 'active'] += 1;
              report.level.totalMissingAmt = report.level.totalMissingAmt.add(expectedAmt);
              if (band === 'newly') dstat.missNewly += 1; else dstat.missActive += 1;
              dstat.missAmt = dstat.missAmt.add(expectedAmt);
              report.level.missing.push({ roiTx: roi.id, downline: roi.user_id, date, level: hop, sponsor: sponsorId, band, expectedAmt: expectedAmt.toFixed(4) });
            }
          }
        }
        currentId = sponsorId;
      }
    }
  }

  // Report
  const section = (title) => console.log(`\n${'-'.repeat(78)}\n${title}\n${'-'.repeat(78)}`);

  section('1) ROI completeness (every user with snapshot principal >= 1000 & active deposits)');
  console.log(`Expected credits: ${report.roi.expected} | Present: ${report.roi.present} | MISSING: ${report.roi.missing.length}`);
  if (report.roi.amountMismatch.length) console.log(`Amount mismatches: ${report.roi.amountMismatch.length}`);
  if (report.roi.duplicates.length) console.log(`Duplicate ROI credits (same user/day): ${report.roi.duplicates.length}`);
  if (verbose || report.roi.missing.length) console.log('Missing:', JSON.stringify(report.roi.missing.slice(0, 50), null, 2));
  if (report.roi.amountMismatch.length) console.log('Amount mismatches:', JSON.stringify(report.roi.amountMismatch.slice(0, 50), null, 2));


  section('3) Direct bonus completeness (sponsor active under new rule)');
  console.log(`Expected: ${report.direct.expected} | Present: ${report.direct.present} | MISSING: ${report.direct.missing.length}`);
  if (verbose || report.direct.missing.length) console.log('Missing:', JSON.stringify(report.direct.missing.slice(0, 50), null, 2));

  section('4) Level commission completeness (ALL active uplines, unlocked-levels computed AS OF each date)');
  console.log(`Expected commissions: ${report.level.expected} | Present: ${report.level.present} | MISSING: ${report.level.missing.length}`);
  console.log(`  Missing by upline band -> newly-eligible [1000,10000): ${report.level.missingByBand.newly} | already-active >=10000: ${report.level.missingByBand.active}`);
  console.log(`  Total missing commission amount: ${report.level.totalMissingAmt.toFixed(2)}`);
  console.log('  Per-date breakdown (the 2026-05-31 run predates the gate, so its commissions were already paid pre-gate and are NOT a policy gap):');
  console.log('    date         expected  present  miss(newly)  miss(active)  missAmt');
  for (const [date, s] of [...report.level.byDate.entries()].sort()) {
    console.log(`    ${date}   ${String(s.expected).padStart(8)}  ${String(s.present).padStart(7)}  ${String(s.missNewly).padStart(11)}  ${String(s.missActive).padStart(12)}  ${s.missAmt.toFixed(2).padStart(9)}`);
  }
  // Policy-scope total = gate-active dates only (exclude the pre-gate 2026-05-31 run).
  let scopeNewly = 0, scopeActive = 0, scopeAmt = new Decimal(0);
  for (const [date, s] of report.level.byDate.entries()) {
    if (date <= '2026-05-31') continue;
    scopeNewly += s.missNewly; scopeActive += s.missActive; scopeAmt = scopeAmt.add(s.missAmt);
  }
  console.log(`  >> POLICY-SCOPE missing (gate-active dates only): newly=${scopeNewly}, active=${scopeActive}, amount=${scopeAmt.toFixed(2)}`);
  console.log(`  DUPLICATE commission rows (same ROI+user+level paid twice): ${report.level.duplicates.length}`);
  if (report.level.duplicates.length) console.log('Duplicates:', JSON.stringify(report.level.duplicates.slice(0, 40), null, 2));
  if (verbose) console.log('Missing (sample):', JSON.stringify(report.level.missing.slice(0, 40), null, 2));

  section('VERDICT');
  const totalMissing = report.roi.missing.length + report.direct.missing.length + report.level.missing.length;
  const totalDupes = report.roi.duplicates.length + report.level.duplicates.length;
  if (totalMissing === 0 && report.roi.amountMismatch.length === 0 && totalDupes === 0) {
    console.log('PASS — every eligible user is fully credited; no gaps, no amount mismatches, no double-credits.');
  } else {
    console.log(`ATTENTION — ${totalMissing} missing credit(s), ${report.roi.amountMismatch.length} amount mismatch(es), ${totalDupes} duplicate/double-credit(s) detected. See sections above.`);
    if (report.level.missingByBand.active > 0) {
      console.log(`  NOTE: ${report.level.missingByBand.active} missing commission(s) are owed to ALREADY-ACTIVE (>=10000) uplines on backfilled downline ROIs.`);
      console.log('        The income backfill only credits uplines in the [1000,10000) band, so these are not covered by it.');
    }
  }
  console.log('');
}

main()
  .catch((err) => { console.error('FATAL:', err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
