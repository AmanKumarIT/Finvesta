/**
 * verify-21-level-unlock.js — READ-ONLY. Checks that every member who is
 * eligible for the deeper levels (6+ directs -> 13..21 levels) actually gets
 * them under the deployed rule, and — once an ROI run has happened after the
 * deploy — that L12..L21 level income was paid to exactly the right uplines.
 * Nothing is written.
 *
 *   DATABASE_URL=... node diagnostics/verify-21-level-unlock.js [sinceISO]
 *
 * sinceISO defaults to the 21-level deploy (2026-10-01T09:53:00Z).
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const CommissionService = require('../src/services/CommissionService').constructor;
const { isActivePrincipal } = require('../src/utils/activeStatus');

const SINCE = new Date(process.argv[2] || '2026-10-01T09:53:00.000Z');
const MAX = CommissionService.MAX_LEVEL;
const money = (x) => new Decimal(x || 0).toFixed(2);

// The rule as the owner stated it — independent of the code under test.
function expectedUnlock(d) {
  if (d <= 0) return 0;
  if (d <= 4) return 2 * d;
  return Math.min(21, 11 + 2 * (d - 5));
}
const oldUnlock = (d) => (d <= 0 ? 0 : d <= 4 ? 2 * d : 11);

async function main() {
  // 1. Rule self-check against the deployed function
  let ruleOk = true;
  for (let d = 0; d <= 30; d += 1) {
    if (CommissionService.getUnlockedLevels(d) !== expectedUnlock(d)) {
      ruleOk = false;
      console.log(`RULE MISMATCH: directs=${d} code=${CommissionService.getUnlockedLevels(d)} expected=${expectedUnlock(d)}`);
    }
  }
  console.log(`1) Unlock rule in code matches owner table for 0..30 directs: ${ruleOk ? 'YES' : 'NO'}  (MAX_LEVEL=${MAX})`);

  // 2. Every member: directs -> unlocked levels
  const users = await prisma.user.findMany({
    select: {
      id: true, sponsor_id: true, referral_code: true, full_name: true,
      wallet: { select: { principal_balance: true } },
    },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const directs = new Map();
  const children = new Map();
  for (const u of users) {
    if (!u.sponsor_id) continue;
    directs.set(u.sponsor_id, (directs.get(u.sponsor_id) || 0) + 1);
    if (!children.has(u.sponsor_id)) children.set(u.sponsor_id, []);
    children.get(u.sponsor_id).push(u.id);
  }

  const buckets = {};
  const deep = []; // members whose unlock grew past 11
  for (const u of users) {
    const d = directs.get(u.id) || 0;
    const now = CommissionService.getUnlockedLevels(d);
    const key = d >= 10 ? '10+' : String(d);
    buckets[key] = buckets[key] || { members: 0, levels: now };
    buckets[key].members += 1;
    if (now > oldUnlock(d)) deep.push({ u, d, now });
  }
  console.log(`\n2) ${users.length} members. Unlocked levels by direct count (live, as the ROI engine and referral page compute it):`);
  for (const k of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10+']) {
    if (buckets[k]) console.log(`   directs ${k.padStart(3)} -> ${String(buckets[k].levels).padStart(2)} levels : ${buckets[k].members} members`);
  }

  // Downline depth per deep member: how many people sit at levels 12..unlocked.
  function depthCounts(rootId, maxDepth) {
    const counts = new Array(maxDepth + 1).fill(0);
    let frontier = [rootId];
    const seen = new Set([rootId]);
    for (let depth = 1; depth <= maxDepth && frontier.length; depth += 1) {
      const next = [];
      for (const id of frontier) {
        for (const c of children.get(id) || []) {
          if (seen.has(c)) continue;
          seen.add(c);
          next.push(c);
        }
      }
      counts[depth] = next.length;
      frontier = next;
    }
    return counts;
  }

  deep.sort((a, b) => b.d - a.d);
  let full21 = 0;
  console.log(`\n3) ${deep.length} members unlocked MORE than 11 levels (6+ directs). Code | name | directs | levels | active | downline people at L12..their max:`);
  for (const { u, d, now } of deep) {
    if (now === 21) full21 += 1;
    const c = depthCounts(u.id, now);
    const beyond11 = c.slice(12).reduce((a, b) => a + b, 0);
    console.log(
      `   ${u.referral_code} | ${u.full_name} | ${d} | ${now} | ${isActivePrincipal(u.wallet?.principal_balance) ? 'active' : 'INACTIVE'} | ${beyond11}`
    );
  }
  console.log(`   -> ${full21} of them have the full 21 levels (10+ directs).`);

  // 4. Payout check for ROI runs after the deploy
  const roiTx = await prisma.transaction.findMany({
    where: { type: { in: ['ROI', 'SPECIAL_ROI'] }, created_at: { gte: SINCE } },
    select: { id: true, user_id: true },
  });
  console.log(`\n4) ROI credits since ${SINCE.toISOString()}: ${roiTx.length}`);
  if (roiTx.length === 0) {
    console.log('   No ROI run since the deploy yet — re-run this after tonight\'s 00:01 IST run to check L12..L21 payouts.');
    return;
  }

  const levelTypes = CommissionService.LEVEL_TYPES;
  const levelRows = await prisma.transaction.findMany({
    where: { type: { in: [...levelTypes] }, created_at: { gte: SINCE } },
    select: { user_id: true, type: true, reference_id: true, amount: true },
  });
  const paid = new Map(); // `${ref}:${level}` -> row
  const refsWithAnyLevel = new Set();
  for (const r of levelRows) {
    const lvl = Number(r.type.slice(1, r.type.indexOf('_')));
    paid.set(`${r.reference_id}:${lvl}`, r);
    refsWithAnyLevel.add(r.reference_id);
  }

  const perLevel = {};
  for (const r of levelRows) {
    perLevel[r.type] = perLevel[r.type] || { n: 0, sum: new Decimal(0) };
    perLevel[r.type].n += 1;
    perLevel[r.type].sum = perLevel[r.type].sum.add(r.amount);
  }
  console.log('   Level rows written since then:');
  for (const t of levelTypes) if (perLevel[t]) console.log(`     ${t}: ${perLevel[t].n} rows, ₹${money(perLevel[t].sum)}`);

  // For every ROI credit whose member passed the member-side gates (proof: at
  // least one level row references it), walk the upline and compare each hop
  // 12..21 against the rule.
  let ok = 0; let missing = 0; let wrong = 0; let checked = 0;
  const problems = [];
  for (const t of roiTx) {
    if (!refsWithAnyLevel.has(t.id)) continue; // member-side gate stopped it
    checked += 1;
    let up = byId.get(t.user_id)?.sponsor_id;
    const seen = new Set([t.user_id]);
    for (let hop = 1; hop <= MAX && up && !seen.has(up); hop += 1) {
      seen.add(up);
      const upline = byId.get(up);
      const d = directs.get(up) || 0;
      const shouldPay = hop <= CommissionService.getUnlockedLevels(d) && isActivePrincipal(upline?.wallet?.principal_balance);
      const row = paid.get(`${t.id}:${hop}`);
      if (hop >= 12) {
        if (shouldPay && row && row.user_id === up) ok += 1;
        else if (shouldPay && !row) { missing += 1; problems.push(`MISSING L${hop} -> ${upline?.referral_code} (${d} directs) on ROI ${t.id}`); }
        else if (row && (!shouldPay || row.user_id !== up)) { wrong += 1; problems.push(`UNEXPECTED L${hop} -> ${row.user_id} on ROI ${t.id} (upline ${upline?.referral_code}, ${d} directs)`); }
      }
      up = upline?.sponsor_id;
    }
  }
  console.log(`\n   Checked ${checked} ROI credits that paid level income. Hops at L12..L21:`);
  console.log(`     paid correctly: ${ok}   missing: ${missing}   paid but not eligible: ${wrong}`);
  console.log('   (Directs/principal are read NOW; a member who gained a direct or topped up after the run can show as a false MISSING.)');
  for (const p of problems.slice(0, 50)) console.log(`     ${p}`);
  if (problems.length > 50) console.log(`     ... and ${problems.length - 50} more`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
