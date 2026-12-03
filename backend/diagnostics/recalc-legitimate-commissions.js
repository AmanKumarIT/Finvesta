/**
 * Recompute the CORRECT level commissions for every ROI transaction in the
 * last 3 days and compare with existing commission rows in the DB.
 *
 * "Correct" here uses the standard MLM relative-depth rule: L1 sponsor gets
 * 25 %, L2 gets 5 %, L3 gets 3 %, L4-L11 get 2 %… eligibility based on the
 * upline's unlocked levels (direct referral count × 2, capped at 11 with 5+).
 *
 * Reports any missing or extra legitimate commissions (independent of the
 * wrongful-debit issue).
 *
 * Eligibility, evaluated NOW rather than at the ROI's moment (so read the
 * output with that in mind):
 *   - originator holds an active investment (any is_active deposit — not the
 *     200-day lock, which is a principal-withdrawal rule);
 *   - originator's ID is active (2026-09-02 owner rule; withheld level income
 *     is forfeited, so it is NOT "missing");
 *   - each upline is an active member (principal >= minimum).
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const commissionService = require('../src/services/CommissionService');
const activationService = require('../src/services/ActivationService');
const { isActivePrincipal } = require('../src/utils/activeStatus');

function fmt(d) { return new Date(d).toISOString().replace('T', ' ').substring(0, 19); }

async function main() {
  const cutoff = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);

  const users = await prisma.user.findMany({
    select: { id: true, full_name: true, sponsor_id: true, _count: { select: { referrals: true } } },
  });
  const userMap = new Map(users.map((u) => [u.id, u]));

  // Active investment map: any active deposit, same rule as
  // CommissionService._hasActiveInvestment.
  const activeDeposits = await prisma.deposit.findMany({
    where: { is_active: true },
    select: { user_id: true },
    distinct: ['user_id'],
  });
  const hasActive = new Map(activeDeposits.map((d) => [d.user_id, true]));

  // Upline active-member status (wallet principal >= minimum).
  const wallets = await prisma.wallet.findMany({ select: { user_id: true, principal_balance: true } });
  const uplineActive = new Map(wallets.map((w) => [w.user_id, isActivePrincipal(w.principal_balance)]));
  const idActiveCache = new Map();
  async function idActive(userId) {
    if (!idActiveCache.has(userId)) {
      idActiveCache.set(userId, await activationService.isMemberActivated(prisma, userId));
    }
    return idActiveCache.get(userId);
  }

  const roiTxns = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: cutoff } },
    include: { user: { select: { full_name: true } } },
  });

  const commissionTypes = commissionService.constructor.getAllCommissionTypes();
  const existing = await prisma.transaction.findMany({
    where: { type: { in: commissionTypes }, reference_id: { in: roiTxns.map((t) => t.id) } },
  });
  const existingMap = new Map();
  for (const c of existing) {
    existingMap.set(`${c.reference_id}|${c.user_id}|${c.type}`, c);
  }

  const missing = [];
  const extra = [...existing]; // track; remove matches

  let skippedIdInactive = 0;
  for (const roi of roiTxns) {
    if (!hasActive.get(roi.user_id)) continue;
    if (!(await idActive(roi.user_id))) { skippedIdInactive++; continue; }
    // Walk sponsor chain
    let cur = roi.user_id;
    for (let rel = 1; rel <= commissionService.constructor.MAX_LEVEL; rel++) {
      const u = userMap.get(cur);
      if (!u || !u.sponsor_id) break;
      const uplineId = u.sponsor_id;
      const upline = userMap.get(uplineId);
      if (!upline) break;
      const unlocked = commissionService.constructor.getUnlockedLevels(upline._count.referrals);
      if (rel <= unlocked && uplineActive.get(uplineId)) {
        const pct = commissionService.constructor.getLevelPercent(rel);
        const expectedAmt = new Decimal(roi.amount).mul(pct);
        const type = commissionService.constructor.getCommissionType(rel);
        const k = `${roi.id}|${uplineId}|${type}`;
        const match = existingMap.get(k);
        if (match) {
          // Mark as seen
          const idx = extra.findIndex((x) => x.id === match.id);
          if (idx >= 0) extra.splice(idx, 1);
          // Check amount
          if (!new Decimal(match.amount).eq(expectedAmt)) {
            console.log(
              `AMOUNT MISMATCH  upline=${upline.full_name}  rel=${rel}  expected=${expectedAmt}  actual=${match.amount}  roi_tx=${roi.id}`
            );
          }
        } else {
          missing.push({
            roi_tx_id: roi.id,
            roi_user: roi.user.full_name,
            roi_amount: roi.amount.toString(),
            roi_created_at: roi.created_at,
            upline_id: uplineId,
            upline_name: upline.full_name,
            relative_level: rel,
            type,
            expected_amount: expectedAmt.toString(),
          });
        }
      }
      cur = uplineId;
    }
  }

  console.log(`\nROI txns analyzed: ${roiTxns.length}`);
  console.log(`ROI txns skipped because the originator's ID is not active (income forfeited by rule): ${skippedIdInactive}`);
  console.log(`Existing commission rows matched: ${existing.length - extra.length}`);
  console.log(`Missing legitimate commissions: ${missing.length}`);
  console.log(`Extra/unexpected commission rows: ${extra.length}`);

  if (missing.length > 0) {
    const total = missing.reduce((s, m) => s.add(new Decimal(m.expected_amount)), new Decimal(0));
    console.log(`Total missing: ₹${total.toString()}`);
    console.log('\nFirst 30 missing:');
    for (const m of missing.slice(0, 30)) {
      console.log(`  ${fmt(m.roi_created_at)}  ${m.upline_name.padEnd(25)}  L${m.relative_level}  ${m.type.padEnd(15)}  expect=₹${m.expected_amount}  roi_by=${m.roi_user}`);
    }
  }
  if (extra.length > 0) {
    const total = extra.reduce((s, m) => s.add(new Decimal(m.amount)), new Decimal(0));
    console.log(`\nExtra commission rows total: ₹${total}`);
    console.log('First 10 extra:');
    for (const x of extra.slice(0, 10)) {
      console.log(`  ${fmt(x.created_at)}  upline_id=${x.user_id}  type=${x.type}  amt=₹${x.amount}  ref=${x.reference_id}`);
    }
  }

  require('fs').writeFileSync(
    path.join(__dirname, 'legit-commission-recalc.json'),
    JSON.stringify({ generated_at: new Date().toISOString(), missing, extra_count: extra.length }, null, 2)
  );

  await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
