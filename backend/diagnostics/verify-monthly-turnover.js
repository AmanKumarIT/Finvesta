/**
 * Verifies TeamTurnoverService.getTeamTurnover() and the analytics leaderboard
 * against seeded fixtures on a throwaway local Postgres. The backend has no test
 * runner, and this SQL is subtle (IST offsets, level attribution, a 12-month
 * window that excludes older deposits from `months` but not from all-time, and
 * an UNBOUNDED recursive walk), so this script stands in for unit tests.
 *
 * Three fixtures, three concerns:
 *   SHALLOW — monthly bucketing, IST boundaries, and a regression gate proving
 *             all-time still matches the pre-monthly query for a team that fits
 *             inside the old 11-level cap.
 *   DEEP    — a 15-level chain proving turnover now counts the FULL downline,
 *             while the old capped query would have missed levels 12-15.
 *   CYCLE   — a corrupt sponsor loop proving the leaderboard's upward closure
 *             terminates. Without the path guard it recurses forever; a
 *             single-parent graph means a cycle is always a disconnected
 *             component, so only the upward walk can ever enter one.
 *
 * Usage (destroys and reseeds the target database — LOCAL ONLY):
 *   node diagnostics/start-postgres.js          # in another terminal
 *   DATABASE_URL=postgresql://postgres:postgres123@localhost:5432/mlm_platform \
 *     node diagnostics/verify-monthly-turnover.js
 */

// THIS SCRIPT DELETES EVERY USER, DEPOSIT AND WALLET IN THE TARGET DATABASE.
// "localhost" alone is not a safe guard — a developer machine can easily have a
// real Postgres holding real data on the default port, so an explicit opt-in is
// required as well. There is no default URL for the same reason.
const url = process.env.DATABASE_URL;

if (!url) {
  console.error('REFUSING TO RUN: set DATABASE_URL explicitly (this script wipes it).');
  console.error('  e.g. PG_PORT=55432 node diagnostics/start-postgres.js   # separate instance');
  console.error('       DATABASE_URL=postgresql://postgres:postgres123@localhost:55432/mlm_platform \\');
  console.error('         CONFIRM_WIPE=1 node diagnostics/verify-monthly-turnover.js');
  process.exit(1);
}
if (!/localhost|127\.0\.0\.1/.test(url)) {
  console.error('REFUSING TO RUN: DATABASE_URL is not local. This script wipes the database.');
  process.exit(1);
}
if (process.env.CONFIRM_WIPE !== '1') {
  console.error(`REFUSING TO RUN: set CONFIRM_WIPE=1 to confirm wiping ${url.replace(/:[^:@]*@/, ':***@')}`);
  process.exit(1);
}

const prisma = require('../src/config/database');
const teamTurnoverService = require('../src/services/TeamTurnoverService');
const analyticsService = require('../src/services/AnalyticsService');

const LEGACY_MAX_DEPTH = 11; // the cap this change removed
const IST_OFFSET_MS = 330 * 60 * 1000;

// helpers

/** UTC instant of the start of the IST calendar month `monthsBack` before now. */
function istMonthStartUTC(monthsBack = 0) {
  const shifted = new Date(Date.now() + IST_OFFSET_MS);
  shifted.setUTCDate(1);
  shifted.setUTCHours(0, 0, 0, 0);
  shifted.setUTCMonth(shifted.getUTCMonth() - monthsBack);
  return new Date(shifted.getTime() - IST_OFFSET_MS);
}

/** A safely mid-month instant inside the IST month `monthsBack` before now. */
function midMonth(monthsBack) {
  return new Date(istMonthStartUTC(monthsBack).getTime() + 5 * 86400000);
}

/** 'YYYY-MM' key of the IST month `monthsBack` before now. */
function monthKey(monthsBack) {
  const s = new Date(istMonthStartUTC(monthsBack).getTime() + IST_OFFSET_MS);
  return `${s.getUTCFullYear()}-${String(s.getUTCMonth() + 1).padStart(2, '0')}`;
}

const failures = [];
let checks = 0;

function eq(actual, expected, label) {
  checks += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) failures.push(`${label}\n      expected: ${e}\n      actual:   ${a}`);
}

/** Pull one level's row out of a levelBreakdown array. */
function lvl(breakdown, level) {
  const row = (breakdown || []).find((r) => r.level === level);
  return row ? { deposit: row.totalDeposit, members: row.memberCount } : null;
}

let seq = 0;
async function mkUser(name, sponsorId, createdAt) {
  seq += 1;
  const u = await prisma.user.create({
    data: {
      full_name: name,
      email: `${name.toLowerCase()}-${seq}@fixture.test`,
      phone: `9${String(1000000 + seq).padStart(9, '0').slice(0, 9)}`,
      password_hash: 'x',
      referral_code: `RC_${name}_${seq}`,
      sponsor_id: sponsorId,
      created_at: createdAt,
    },
  });
  return u.id;
}

async function wipe() {
  await prisma.teamTurnoverRank.deleteMany({});
  await prisma.deposit.deleteMany({});
  await prisma.wallet.deleteMany({});
  // Break every sponsor link first so cycle fixtures don't block deletion.
  await prisma.user.updateMany({ data: { sponsor_id: null } });
  await prisma.user.deleteMany({});
}

// the query this change replaced, verbatim from git (capped at 11)

async function legacyGetTeamTurnover(userId) {
  const rows = await prisma.$queryRaw`
      WITH RECURSIVE downline AS (
        SELECT u.id, u.sponsor_id, 1 AS level
        FROM "User" u
        WHERE u.sponsor_id = ${userId}

        UNION ALL

        SELECT u.id, u.sponsor_id, d.level + 1
        FROM "User" u
        INNER JOIN downline d ON u.sponsor_id = d.id
        WHERE d.level < ${LEGACY_MAX_DEPTH}
      ),
      deposit_totals AS (
        SELECT dep.user_id, COALESCE(SUM(dep.amount), 0) AS total_deposit
        FROM "Deposit" dep
        WHERE dep.user_id = ${userId}
          OR dep.user_id IN (SELECT id FROM downline)
        GROUP BY dep.user_id
      ),
      level_totals AS (
        SELECT d.level, COUNT(d.id) AS member_count,
               COALESCE(SUM(COALESCE(dt.total_deposit, 0)), 0) AS total_deposit
        FROM downline d
        LEFT JOIN deposit_totals dt ON dt.user_id = d.id
        GROUP BY d.level
      ),
      totals AS (
        SELECT
          COALESCE((SELECT total_deposit FROM deposit_totals WHERE user_id = ${userId}), 0) AS self_deposit,
          COALESCE((SELECT SUM(total_deposit) FROM deposit_totals WHERE user_id <> ${userId}), 0) AS team_deposit,
          COALESCE((SELECT COUNT(*) FROM downline), 0) AS member_count
      )
      SELECT levels.level,
             COALESCE(lt.member_count, 0) AS member_count,
             COALESCE(lt.total_deposit, 0) AS total_deposit,
             totals.self_deposit, totals.team_deposit,
             totals.member_count AS total_member_count
      FROM generate_series(1, ${LEGACY_MAX_DEPTH}) AS levels(level)
      CROSS JOIN totals
      LEFT JOIN level_totals lt ON lt.level = levels.level
      ORDER BY levels.level ASC
    `;

  const firstRow = rows[0] || {};
  const selfDeposit = Number(firstRow.self_deposit || 0);
  const teamDeposit = Number(firstRow.team_deposit || 0);
  return {
    selfDeposit,
    teamDeposit,
    totalTurnover: selfDeposit + teamDeposit,
    memberCount: Number(firstRow.total_member_count || 0),
    levelBreakdown: rows.map((row) => ({
      level: Number(row.level),
      memberCount: Number(row.member_count || 0),
      totalDeposit: Number(row.total_deposit || 0),
    })),
  };
}

// FIXTURE 1: shallow
//   ROOT ├─ L1A (L1) ── L2A (L2) ── L3A (L3)
//        └─ L1B (L1)
//   OUTSIDER — no sponsor, must never be counted.

async function shallowChecks() {
  await wipe();
  const ids = {};
  ids.ROOT = await mkUser('ROOT', null, midMonth(24));
  ids.L1A = await mkUser('L1A', ids.ROOT, midMonth(1));
  ids.L1B = await mkUser('L1B', ids.ROOT, midMonth(0));
  ids.L2A = await mkUser('L2A', ids.L1A, midMonth(0));
  ids.L3A = await mkUser('L3A', ids.L2A, midMonth(2));
  ids.OUTSIDER = await mkUser('OUTSIDER', null, midMonth(0));

  const dep = (key, amount, createdAt) =>
    prisma.deposit.create({ data: { user_id: ids[key], amount, created_at: createdAt } });

  // The 5000 sits 20 months back — inside all-time, outside the 12-month window.
  await dep('ROOT', 1000, midMonth(0));
  await dep('ROOT', 2000, midMonth(1));
  await dep('ROOT', 5000, midMonth(20));
  await dep('L1A', 400, midMonth(0));
  await dep('L1A', 800, midMonth(2));
  await dep('L1B', 150, midMonth(0));
  // IST boundary pair: the month flips at 18:30Z, not midnight Z.
  await dep('L1B', 11, new Date(istMonthStartUTC(0).getTime() - 60_000)); // → previous month
  await dep('L1B', 22, istMonthStartUTC(0));                              // → current month
  await dep('L2A', 70, midMonth(1));
  await dep('L3A', 30, midMonth(0));
  await dep('OUTSIDER', 99999, midMonth(0));

  teamTurnoverService.invalidateCache();
  const res = await teamTurnoverService.getTeamTurnover(ids.ROOT);
  const legacy = await legacyGetTeamTurnover(ids.ROOT);

  // 1. REGRESSION — for a team inside the old cap, all-time must be unchanged.
  eq(
    {
      selfDeposit: res.selfDeposit,
      teamDeposit: res.teamDeposit,
      totalTurnover: res.totalTurnover,
      memberCount: res.memberCount,
      levelBreakdown: res.levelBreakdown,
    },
    legacy,
    '1. shallow all-time matches the pre-change query'
  );
  eq(legacy.selfDeposit, 8000, '1b. legacy selfDeposit baseline');
  eq(legacy.teamDeposit, 1483, '1c. legacy teamDeposit baseline');
  eq(legacy.memberCount, 4, '1d. legacy memberCount baseline');
  eq(lvl(legacy.levelBreakdown, 1), { deposit: 1383, members: 2 }, '1e. legacy L1 baseline');

  // 2. SHAPE
  eq(res.months.length, 12, '2a. months has exactly 12 entries');
  eq(res.months[0].month, monthKey(0), '2b. months[0] is the current IST month');
  eq(res.months[11].month, monthKey(11), '2c. months[11] is 11 months back');
  eq(res.commissionMaxLevel, 11, '2d. commissionMaxLevel is exposed');
  eq(res.levelBreakdown.length, 11, '2e. a shallow team still shows the full L1-L11 ladder');
  const keys = res.months.map((m) => m.month);
  eq([...keys].sort().reverse(), keys, '2f. months are newest-first');
  eq(res.months[0].startsAt, istMonthStartUTC(0).toISOString(), '2g. startsAt is the IST month start');

  // 3. BUCKETING — hand-computed per month.
  const [m0, m1, m2] = res.months;
  eq(m0.selfDeposit, 1000, '3a. M0 selfDeposit');
  eq(m0.teamDeposit, 602, '3b. M0 teamDeposit (400 + 150 + 22 + 30)');
  eq(m0.newMembers, 2, '3c. M0 newMembers (L1B, L2A)');
  eq(lvl(m0.levelBreakdown, 1), { deposit: 572, members: 1 }, '3d. M0 L1');
  eq(lvl(m0.levelBreakdown, 2), { deposit: 0, members: 1 }, '3e. M0 L2 (member, no deposit)');
  eq(lvl(m0.levelBreakdown, 3), { deposit: 30, members: 0 }, '3f. M0 L3 (deposit, no new member)');
  eq(m1.selfDeposit, 2000, '3g. M1 selfDeposit');
  eq(m1.teamDeposit, 81, '3h. M1 teamDeposit (11 + 70)');
  eq(m1.newMembers, 1, '3i. M1 newMembers (L1A)');
  eq(m2.teamDeposit, 800, '3j. M2 teamDeposit');
  eq(m2.newMembers, 1, '3k. M2 newMembers (L3A)');

  // 4. IST EDGES
  eq(lvl(m0.levelBreakdown, 1).deposit - 150 - 400, 22, '4a. deposit AT the IST month start → new month');
  eq(lvl(m1.levelBreakdown, 1).deposit, 11, '4b. deposit 1min before → old month');

  // 5. WINDOW — all-time includes the 20-month-old 5000; the months do not.
  const monthsSum = res.months.reduce((a, m) => a + m.totalTurnover, 0);
  eq(monthsSum, 4483, '5a. months sum to in-window turnover only');
  eq(res.totalTurnover - monthsSum, 5000, '5b. out-of-window deposit is all-time only');

  // 6. ISOLATION
  eq(JSON.stringify(res).includes('99999'), false, '6a. a non-downline user contributes nothing');
}

// FIXTURE 2: deep (this change's whole point)
//   ROOT ── D1 ── D2 ── ... ── D15   (a single 15-level chain)

async function deepChecks() {
  await wipe();
  const root = await mkUser('DROOT', null, midMonth(6));
  const chain = [];
  let parent = root;
  for (let i = 1; i <= 15; i += 1) {
    parent = await mkUser(`D${i}`, parent, midMonth(0));
    chain.push(parent);
  }

  const depAt = (level, amount) =>
    prisma.deposit.create({
      data: { user_id: chain[level - 1], amount, created_at: midMonth(0) },
    });

  await prisma.deposit.create({ data: { user_id: root, amount: 50, created_at: midMonth(0) } });
  await depAt(11, 100); // last level the old cap could see
  await depAt(12, 200); // first level it could not
  await depAt(15, 400); // deepest

  teamTurnoverService.invalidateCache();
  const res = await teamTurnoverService.getTeamTurnover(root);
  const legacy = await legacyGetTeamTurnover(root);

  // 7. FULL DEPTH — the entire chain now counts.
  eq(res.selfDeposit, 50, '7a. deep selfDeposit');
  eq(res.teamDeposit, 700, '7b. deep teamDeposit counts L11 + L12 + L15 (100+200+400)');
  eq(res.totalTurnover, 750, '7c. deep totalTurnover');
  eq(res.memberCount, 15, '7d. memberCount counts all 15 levels');
  eq(res.levelBreakdown.length, 15, '7e. levelBreakdown extends to actual depth');
  eq(lvl(res.levelBreakdown, 11), { deposit: 100, members: 1 }, '7f. L11');
  eq(lvl(res.levelBreakdown, 12), { deposit: 200, members: 1 }, '7g. L12 — beyond the old cap');
  eq(lvl(res.levelBreakdown, 15), { deposit: 400, members: 1 }, '7h. L15 — deepest level');

  // 8. CONTRAST — prove the old query really did miss this, so 7 is not vacuous.
  eq(legacy.teamDeposit, 100, '8a. the capped query saw only L11');
  eq(legacy.memberCount, 11, '8b. the capped query counted only 11 members');
  eq(res.teamDeposit - legacy.teamDeposit, 600, '8c. the change recovers L12-L15 volume');

  // 9. MONTHLY respects full depth too.
  eq(res.months[0].teamDeposit, 700, '9a. current month also counts full depth');
  eq(res.months[0].newMembers, 15, '9b. current month new members counts full depth');
  eq(res.months[0].levelBreakdown.length, 15, '9c. monthly breakdown extends to actual depth');
}

// FIXTURE 3: sponsor cycle

async function cycleChecks() {
  await wipe();
  const clean = await mkUser('CLEAN', null, midMonth(0));
  const childId = await mkUser('CLEANCHILD', clean, midMonth(0));
  await prisma.deposit.create({ data: { user_id: childId, amount: 500, created_at: midMonth(0) } });

  // Corrupt component: X → Y → Z → X. Unreachable from any root by design —
  // a single-parent graph cannot attach a cycle to a tree — but the
  // leaderboard's UPWARD closure starts from every user, so it walks straight in.
  const x = await mkUser('CYCX', null, midMonth(0));
  const y = await mkUser('CYCY', x, midMonth(0));
  const z = await mkUser('CYCZ', y, midMonth(0));
  await prisma.user.update({ where: { id: x }, data: { sponsor_id: z } });

  // 10. The leaderboard recompute must terminate rather than spin forever.
  const started = Date.now();
  const result = await Promise.race([
    analyticsService.recomputeLeaderboard(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('TIMED OUT — cycle guard failed')), 30_000)),
  ]);
  eq(result.success, true, '10a. leaderboard recompute completes despite a sponsor cycle');
  checks += 1;
  if (Date.now() - started > 20_000) {
    failures.push('10b. recompute took > 20s — cycle guard is not pruning effectively');
  }

  // 11. The healthy branch is still ranked correctly alongside the corrupt one.
  const cleanRank = await prisma.teamTurnoverRank.findUnique({ where: { user_id: clean } });
  eq(Number(cleanRank?.team_deposit || 0), 500, '11a. clean user still gets correct team_deposit');
  eq(Number(cleanRank?.team_size || 0), 1, '11b. clean user still gets correct team_size');

  // 12. Turnover for a user inside the cycle terminates too.
  teamTurnoverService.invalidateCache();
  const cyc = await Promise.race([
    teamTurnoverService.getTeamTurnover(x),
    new Promise((_, rej) => setTimeout(() => rej(new Error('TIMED OUT — downward guard failed')), 20_000)),
  ]);
  eq(Number.isFinite(cyc.totalTurnover), true, '12a. turnover for a cycle member terminates');
}

// run

async function run() {
  await shallowChecks();
  await deepChecks();
  await cycleChecks();

  console.log(`\n  ${checks - failures.length}/${checks} checks passed\n`);
  if (failures.length) {
    console.error('FAILURES:\n');
    failures.forEach((f) => console.error(`  ✗ ${f}\n`));
    process.exitCode = 1;
  } else {
    console.log('  All checks passed.\n');
  }
}

run()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
