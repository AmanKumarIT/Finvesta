/**
 * READ-ONLY analysis of the last 2 days of transactions.
 * 
 * Goals:
 * 1. List all ADMIN_ADJUSTMENT debits
 * 2. List all ROI runs and compute the level-income (L1..L11) that SHOULD have been
 *    distributed based on the CommissionService rules.
 * 3. Compare actual commission transactions vs expected → identify missing.
 * 4. Identify wrongly-debited admin adjustments (no matching reason, looks like a bug).
 *
 * Does NOT modify the database.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const commissionService = require('../src/services/CommissionService');

function fmt(d) {
  return new Date(d).toISOString().replace('T', ' ').substring(0, 19);
}

function dec(x) {
  return new Decimal(x || 0);
}

async function main() {
  const now = new Date();
  // Last 2 full days (48h window + today)
  const cutoff = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);

  console.log('========================================================');
  console.log(`ANALYSIS WINDOW: ${fmt(cutoff)}  →  ${fmt(now)}`);
  console.log('========================================================\n');

  // SECTION 1 : All ADMIN_* transactions in the window
  console.log('### 1. ADMIN-RELATED TRANSACTIONS IN LAST 2 DAYS ###\n');

  const adminTxns = await prisma.transaction.findMany({
    where: {
      created_at: { gte: cutoff },
      type: {
        in: [
          'ADMIN_ADJUSTMENT', 'ADMIN_PRINCIPAL_ADD', 'ADMIN_PRINCIPAL_RETROACTIVE', 'ADMIN_CHARGE',
          // An admin principal cut since 15 Oct 2026 (was a PRINCIPAL ADMIN_ADJUSTMENT).
          'ADMIN_PRINCIPAL_WITHDRAWAL',
        ],
      },
    },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });

  console.log(`Found ${adminTxns.length} admin-type transactions:\n`);
  let totalAdjPrincipal = dec(0), totalAdjRoi = dec(0), totalAdjRef = dec(0), totalAdminWithdrawn = dec(0);
  for (const t of adminTxns) {
    console.log(
      `  [${fmt(t.created_at)}] ${t.type.padEnd(30)} ${String(t.wallet_type).padEnd(10)} ${String(t.amount).padStart(12)}  ${t.user.full_name} <${t.user.email}>`
    );
    if (t.description) console.log(`     → ${t.description}`);
    if (t.type === 'ADMIN_PRINCIPAL_WITHDRAWAL') totalAdminWithdrawn = totalAdminWithdrawn.add(t.amount);
    if (t.type === 'ADMIN_ADJUSTMENT') {
      if (t.wallet_type === 'PRINCIPAL') totalAdjPrincipal = totalAdjPrincipal.add(t.amount);
      if (t.wallet_type === 'ROI') totalAdjRoi = totalAdjRoi.add(t.amount);
      if (t.wallet_type === 'REFERRAL') totalAdjRef = totalAdjRef.add(t.amount);
    }
  }
  console.log('\nADMIN_ADJUSTMENT totals (audit-log magnitudes, direction unknown from type alone):');
  console.log(`  PRINCIPAL: ${totalAdjPrincipal}`);
  console.log(`  ROI:       ${totalAdjRoi}`);
  console.log(`  REFERRAL:  ${totalAdjRef}`);
  console.log(`ADMIN_PRINCIPAL_WITHDRAWAL total (principal cut by an admin): ${totalAdminWithdrawn}`);

  // Group by user for overview
  const byUser = new Map();
  for (const t of adminTxns.filter((x) => x.type === 'ADMIN_ADJUSTMENT')) {
    const k = t.user_id;
    if (!byUser.has(k)) byUser.set(k, { name: t.user.full_name, email: t.user.email, rows: [] });
    byUser.get(k).rows.push(t);
  }
  console.log(`\nADMIN_ADJUSTMENT affected ${byUser.size} distinct users.`);

  // SECTION 2 : ROI runs in the window + expected vs actual commissions
  console.log('\n### 2. ROI RUNS & LEVEL-INCOME RECONCILIATION ###\n');

  const roiRuns = await prisma.roiRun.findMany({
    where: { executed_at: { gte: cutoff } },
    orderBy: { executed_at: 'asc' },
  });
  console.log(`Found ${roiRuns.length} ROI runs:`);
  for (const r of roiRuns) {
    console.log(`  run_date=${r.run_date}  status=${r.status}  executed_at=${fmt(r.executed_at)}`);
  }

  // Pull ALL ROI transactions in window → each is the anchor for commissions
  const roiTxns = await prisma.transaction.findMany({
    where: {
      type: 'ROI',
      created_at: { gte: cutoff },
    },
    include: { user: { select: { full_name: true, email: true } } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`\n${roiTxns.length} ROI transactions in window.`);

  // Pre-compute referral counts and sponsor chains for all users
  const allUsers = await prisma.user.findMany({
    select: { id: true, full_name: true, sponsor_id: true, _count: { select: { referrals: true } } },
  });
  const userMap = new Map(allUsers.map((u) => [u.id, u]));
  function directCount(uid) {
    return userMap.get(uid)?._count.referrals || 0;
  }
  function getSponsorChain(uid) {
    const chain = [];
    let cur = userMap.get(uid)?.sponsor_id;
    while (cur && chain.length < commissionService.constructor.MAX_LEVEL) {
      chain.push(cur);
      cur = userMap.get(cur)?.sponsor_id;
    }
    return chain; // [L1sponsor, L2sponsor, ...]
  }

  // Pre-check: which users have an active locked investment (needed for commission eligibility)
  const activeDeposits = await prisma.deposit.findMany({
    where: { is_active: true },
    select: { user_id: true, lock_start: true, lock_end: true },
  });
  const activeByUser = new Map();
  for (const d of activeDeposits) {
    if (!activeByUser.has(d.user_id)) activeByUser.set(d.user_id, d);
  }
  function hasActiveLocked(uid) {
    const d = activeByUser.get(uid);
    if (!d) return false;
    const lockEnd = d.lock_end
      ? new Date(d.lock_end)
      : new Date(new Date(d.lock_start).getTime() + 200 * 24 * 60 * 60 * 1000);
    return new Date() < lockEnd;
  }

  // Existing commission txns keyed by reference_id + upline user_id + type
  const commissionTypes = commissionService.constructor.getAllCommissionTypes();
  const existingCommissions = await prisma.transaction.findMany({
    where: {
      type: { in: commissionTypes },
      reference_id: { in: roiTxns.map((t) => t.id) },
    },
  });
  const existingKey = (refId, uplineId, type) => `${refId}|${uplineId}|${type}`;
  const existingSet = new Map();
  for (const c of existingCommissions) {
    existingSet.set(existingKey(c.reference_id, c.user_id, c.type), c);
  }

  // For each ROI txn, compute expected commissions
  const missing = []; // entries we expect but didn't find
  const extra = [];   // commissions present but not expected

  // ⚠ KNOWN BUG in CommissionService: it uses absolute tree-depth `userLevel`
  // for every upline, so every upline gets the SAME percentage (based on originator's depth).
  // I compute BOTH "as-coded" expected (buggy) and "correct relative-depth" expected.

  function getAbsoluteLevel(uid) {
    let level = 1;
    let cur = uid;
    while (true) {
      const u = userMap.get(cur);
      if (!u || !u.sponsor_id) break;
      level++;
      cur = u.sponsor_id;
    }
    return level;
  }

  const sumExpectedCorrect = new Map(); // upline -> Decimal
  const sumExpectedAsCoded = new Map();
  const sumActual = new Map();

  for (const roi of roiTxns) {
    if (!hasActiveLocked(roi.user_id)) continue; // no commission
    const absLevel = getAbsoluteLevel(roi.user_id);
    const chain = getSponsorChain(roi.user_id);
    const roiAmt = dec(roi.amount);

    for (let i = 0; i < chain.length; i++) {
      const relativeLevel = i + 1; // correct level (distance from upline to originator)
      if (relativeLevel > commissionService.constructor.MAX_LEVEL) break;
      const upline = chain[i];
      const unlocked = commissionService.constructor.getUnlockedLevels(directCount(upline));

      // As-coded (buggy) eligibility: absLevel <= unlocked
      const eligibleAsCoded = absLevel <= unlocked;
      if (eligibleAsCoded) {
        const pctAsCoded = commissionService.constructor.getLevelPercent(absLevel);
        const comAsCoded = roiAmt.mul(pctAsCoded);
        const typeAsCoded = commissionService.constructor.getCommissionType(absLevel);
        sumExpectedAsCoded.set(upline, (sumExpectedAsCoded.get(upline) || dec(0)).add(comAsCoded));

        const k = existingKey(roi.id, upline, typeAsCoded);
        if (!existingSet.has(k) && comAsCoded.gt(0)) {
          missing.push({
            basis: 'as-coded',
            roiTxId: roi.id,
            roi_user: roi.user.full_name,
            roi_amount: roiAmt.toString(),
            roi_created_at: roi.created_at,
            upline_user_id: upline,
            upline_name: userMap.get(upline)?.full_name,
            level: absLevel,
            relative: relativeLevel,
            type: typeAsCoded,
            expected_amount: comAsCoded.toString(),
          });
        }
      }

      // Correct-logic eligibility: relativeLevel <= unlocked
      const eligibleCorrect = relativeLevel <= unlocked;
      if (eligibleCorrect) {
        const pctCorrect = commissionService.constructor.getLevelPercent(relativeLevel);
        const comCorrect = roiAmt.mul(pctCorrect);
        sumExpectedCorrect.set(upline, (sumExpectedCorrect.get(upline) || dec(0)).add(comCorrect));
      }
    }
  }

  for (const c of existingCommissions) {
    sumActual.set(c.user_id, (sumActual.get(c.user_id) || dec(0)).add(c.amount));
  }

  console.log(`\nCommission existing rows for window ROI txns: ${existingCommissions.length}`);
  console.log(`Missing (by as-coded rules): ${missing.length}`);
  console.log('\nTop 20 missing commissions (as-coded logic, i.e. what the live code OUGHT to have produced):');
  for (const m of missing.slice(0, 20)) {
    console.log(
      `  ${fmt(m.roi_created_at)}  upline=${m.upline_name}  lvl=${m.level}  type=${m.type}  expected=${m.expected_amount}  roi_by=${m.roi_user} roi_amt=${m.roi_amount}`
    );
  }

  // Upline-level reconciliation
  console.log('\n### 3. PER-UPLINE RECONCILIATION (actual vs expected) ###\n');
  const allUplines = new Set([
    ...sumExpectedAsCoded.keys(),
    ...sumExpectedCorrect.keys(),
    ...sumActual.keys(),
  ]);
  const rows = [];
  for (const uid of allUplines) {
    const actual = sumActual.get(uid) || dec(0);
    const expAsCoded = sumExpectedAsCoded.get(uid) || dec(0);
    const expCorrect = sumExpectedCorrect.get(uid) || dec(0);
    rows.push({
      user_id: uid,
      name: userMap.get(uid)?.full_name,
      actual: actual.toString(),
      expected_as_coded: expAsCoded.toString(),
      expected_correct: expCorrect.toString(),
      delta_as_coded: expAsCoded.sub(actual).toString(),
      delta_correct: expCorrect.sub(actual).toString(),
    });
  }
  rows.sort((a, b) => dec(b.delta_as_coded).cmp(dec(a.delta_as_coded)));
  console.log('User / actual / expected(as-coded) / expected(correct-relative-depth) / delta(as-coded) / delta(correct)');
  for (const r of rows) {
    console.log(
      `  ${String(r.name).padEnd(30)} actual=${String(r.actual).padStart(12)}  asCoded=${String(r.expected_as_coded).padStart(12)}  correct=${String(r.expected_correct).padStart(12)}  Δcoded=${String(r.delta_as_coded).padStart(12)}  Δcorrect=${String(r.delta_correct).padStart(12)}`
    );
  }

  // SECTION 4 : Any transactions that look like wrongful debits
  // (ADMIN_ADJUSTMENT on ROI/REFERRAL with generic "Manual wallet update" reason,
  //  clustered in time → likely bug)
  console.log('\n### 4. SUSPICIOUS WRONG-DEBIT CANDIDATES ###\n');
  const suspect = adminTxns.filter(
    (t) =>
      t.type === 'ADMIN_ADJUSTMENT' &&
      (t.wallet_type === 'ROI' || t.wallet_type === 'REFERRAL' || t.wallet_type === 'PRINCIPAL')
  );
  // For each, compare current wallet vs sum of expected flows to see if it looks like a bad debit
  const suspectByTimestamp = new Map();
  for (const t of suspect) {
    const key = fmt(t.created_at).substring(0, 16); // minute precision
    if (!suspectByTimestamp.has(key)) suspectByTimestamp.set(key, []);
    suspectByTimestamp.get(key).push(t);
  }
  console.log('Clusters of ADMIN_ADJUSTMENT (same minute):');
  for (const [k, v] of suspectByTimestamp) {
    if (v.length >= 2) {
      console.log(`  ${k}: ${v.length} adjustments totalling ${v.reduce((a, b) => a.add(b.amount), dec(0))}`);
    }
  }

  // SECTION 5 : Emit machine-readable JSON artefact for the fix step
  const fs = require('fs');
  const outPath = path.join(__dirname, 'last-2-days-analysis.json');
  fs.writeFileSync(
    outPath,
    JSON.stringify(
      {
        generated_at: now.toISOString(),
        window_start: cutoff.toISOString(),
        window_end: now.toISOString(),
        adminTxns: adminTxns.map((t) => ({
          id: t.id,
          user_id: t.user_id,
          user: t.user.full_name,
          email: t.user.email,
          wallet_type: t.wallet_type,
          type: t.type,
          amount: t.amount.toString(),
          description: t.description,
          created_at: t.created_at,
        })),
        roiTxns: roiTxns.map((t) => ({
          id: t.id,
          user_id: t.user_id,
          user: t.user.full_name,
          amount: t.amount.toString(),
          created_at: t.created_at,
          description: t.description,
        })),
        existingCommissions: existingCommissions.map((c) => ({
          id: c.id,
          user_id: c.user_id,
          type: c.type,
          reference_id: c.reference_id,
          amount: c.amount.toString(),
          created_at: c.created_at,
        })),
        missing_as_coded: missing,
        perUpline: rows,
      },
      null,
      2
    )
  );
  console.log(`\nArtefact written to ${outPath}`);

  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
