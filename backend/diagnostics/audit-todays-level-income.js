/**
 * Audit today's level-income delivery.
 *
 * For every ROI transaction on the given date (default = today UTC), recompute
 * the expected commission rows per the canonical rules:
 *
 *   - Walk up from the ROI user to their uplines, hop-by-hop (Level 1, 2, ...).
 *   - For each upline, compute unlockedLevels from upline.directReferralCount:
 *       0 directs => 0, 1 => 2, 2 => 4, 3 => 6, 4 => 8, 5+ => 11.
 *     Level n is paid only if n <= unlockedLevels.
 *   - Commission percent: L1 25%, L2 5%, L3 3%, L4 3%, L5..L11 2%.
 *   - Originating user must hold an active investment (any is_active deposit —
 *     NOT the 200-day principal lock; see CommissionService._hasActiveInvestment)
 *     AND their ID must be active (ActivationService.isMemberActivated — the
 *     2026-09-02 owner rule: an inactive member earns their upline nothing).
 *   - Each upline must be an active member (wallet principal >= minimum).
 *
 * Then compare expected vs actual rows by reference_id+upline+level and report
 * any missing/wrong entries. Optional --apply will create the missing rows and
 * credit the upline's REFERRAL wallet (will NOT delete extras unless --strict).
 *
 * CAVEAT: every eligibility test above is evaluated NOW, not at the moment the
 * ROI was paid. A member whose ID activated this afternoon, or an upline who
 * topped up past the minimum after the run, will show this morning's withheld
 * commission as "missing" although it was correctly withheld at the time.
 * Read the report before trusting --apply.
 *
 * Usage:
 *   node diagnostics/audit-todays-level-income.js              # dry, today UTC
 *   node diagnostics/audit-todays-level-income.js 2026-04-19   # specific date
 *   node diagnostics/audit-todays-level-income.js --apply      # deliver missing
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const activationService = require('../src/services/ActivationService');
const { isActivePrincipal } = require('../src/utils/activeStatus');

const APPLY = process.argv.includes('--apply');
const STRICT = process.argv.includes('--strict');
const dateArg = process.argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const targetDate = dateArg || new Date().toISOString().slice(0, 10);
const dayStart = new Date(`${targetDate}T00:00:00.000Z`);
const dayEnd = new Date(`${targetDate}T23:59:59.999Z`);

const MAX_LEVEL = 11;
const LEVEL_PERCENT = {
  1: new Decimal('0.25'),
  2: new Decimal('0.05'),
  3: new Decimal('0.03'),
  4: new Decimal('0.03'),
  5: new Decimal('0.02'),
  6: new Decimal('0.02'),
  7: new Decimal('0.02'),
  8: new Decimal('0.02'),
  9: new Decimal('0.02'),
  10: new Decimal('0.02'),
  11: new Decimal('0.02'),
};
function getUnlockedLevels(directs) {
  if (directs === 0) return 0;
  if (directs >= 5) return MAX_LEVEL;
  return directs * 2;
}

function getCommissionType(level) { return `L${level}_COMMISSION`; }
function getDescription(level) {
  const pct = LEVEL_PERCENT[level].mul(100).toString();
  return `L${level} commission (${pct}%) on downline ROI`;
}

// Same rule as CommissionService._hasActiveInvestment: any active deposit.
// The old version here compared "now" with the OLDEST deposit's lock window,
// which is the very bug that silently stopped level income after 200 days.
async function hasActiveInvestment(userId) {
  const dep = await prisma.deposit.findFirst({
    where: { user_id: userId, is_active: true },
    select: { id: true },
  });
  return !!dep;
}

async function uplineIsActiveMember(userId) {
  const w = await prisma.wallet.findUnique({ where: { user_id: userId }, select: { principal_balance: true } });
  return isActivePrincipal(w?.principal_balance);
}

async function buildUplineChain(userId) {
  const chain = []; // [{ uplineUserId, level, directReferralCount }]
  let cur = userId;
  let level = 1;
  while (level <= MAX_LEVEL) {
    const u = await prisma.user.findUnique({
      where: { id: cur },
      select: { sponsor: { select: { id: true, _count: { select: { referrals: true } } } } },
    });
    if (!u?.sponsor?.id) break;
    chain.push({ uplineUserId: u.sponsor.id, level, directReferralCount: u.sponsor._count.referrals });
    cur = u.sponsor.id;
    level++;
  }
  return chain;
}

(async () => {
  console.log(`Auditing level-income for ${targetDate} (UTC). APPLY=${APPLY}\n`);

  const rois = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: dayStart, lte: dayEnd } },
    orderBy: { created_at: 'asc' },
  });
  console.log(`ROI rows on ${targetDate}: ${rois.length}`);
  if (rois.length === 0) {
    console.log('Nothing to do.');
    await prisma.$disconnect();
    return;
  }

  let toCreate = [];
  let extras = [];
  let skippedNoInvestment = 0;
  let skippedIdInactive = 0;
  let skippedInactiveUpline = 0;

  for (const roi of rois) {
    if (!(await hasActiveInvestment(roi.user_id))) { skippedNoInvestment++; continue; }
    // ID-activation gate (owner rule, 2026-09-02): a member whose ID is not
    // active earns their whole upline nothing, and that income is forfeited,
    // never owed. Without this test every correctly-withheld commission looks
    // like a delivery failure — and --apply would mint it.
    if (!(await activationService.isMemberActivated(prisma, roi.user_id))) { skippedIdInactive++; continue; }

    const chain = await buildUplineChain(roi.user_id);

    // Expected rows
    const expected = [];
    for (const { uplineUserId, level, directReferralCount } of chain) {
      const unlocked = getUnlockedLevels(directReferralCount);
      if (level > unlocked) continue;
      if (!(await uplineIsActiveMember(uplineUserId))) { skippedInactiveUpline++; continue; }
      const amount = new Decimal(roi.amount).mul(LEVEL_PERCENT[level]);
      if (amount.lte(0)) continue;
      expected.push({ uplineUserId, level, amount });
    }

    // Existing commission rows for this ROI tx
    const existing = await prisma.transaction.findMany({
      where: { reference_id: roi.id, type: { startsWith: 'L' }, wallet_type: 'REFERRAL' },
    });
    const existingKey = new Map();
    for (const e of existing) existingKey.set(`${e.user_id}|${e.type}`, e);

    // Compare
    for (const exp of expected) {
      const k = `${exp.uplineUserId}|${getCommissionType(exp.level)}`;
      const cur = existingKey.get(k);
      if (!cur) {
        toCreate.push({ roi, ...exp });
      } else {
        const curAmt = new Decimal(cur.amount);
        if (!curAmt.eq(exp.amount)) {
          extras.push({ kind: 'WRONG_AMOUNT', roi, row: cur, expected: exp.amount.toString() });
        }
        existingKey.delete(k); // matched
      }
    }
    // Anything left over in existingKey is unexpected
    for (const [k, row] of existingKey.entries()) {
      extras.push({ kind: 'UNEXPECTED_ROW', roi, row });
    }
  }

  console.log(`Skipped ROIs (originator has no active investment): ${skippedNoInvestment}`);
  console.log(`Skipped ROIs (originator's ID not active — upline income forfeited by rule): ${skippedIdInactive}`);
  console.log(`Skipped upline rows (upline principal below the active minimum): ${skippedInactiveUpline}`);
  console.log(`\nMissing commissions to create: ${toCreate.length}`);
  let totalCreate = new Decimal(0);
  for (const m of toCreate) {
    totalCreate = totalCreate.add(m.amount);
    const u = await prisma.user.findUnique({ where: { id: m.uplineUserId }, select: { full_name: true, email: true } });
    console.log(`  L${m.level}  +${m.amount.toString().padStart(8)}  -> ${u.full_name} <${u.email}>  ref=${m.roi.id}`);
  }
  console.log(`Total to credit: ${totalCreate.toString()}`);

  console.log(`\nUnexpected/wrong rows: ${extras.length}`);
  for (const e of extras) {
    const u = await prisma.user.findUnique({ where: { id: e.row.user_id }, select: { full_name: true, email: true } });
    if (e.kind === 'WRONG_AMOUNT') {
      console.log(`  WRONG AMOUNT  ${e.row.type}  current=${e.row.amount}  expected=${e.expected}  ${u.full_name}  ref=${e.roi.id}`);
    } else {
      console.log(`  UNEXPECTED    ${e.row.type}  ${e.row.amount}  ${u.full_name}  ref=${e.roi.id}`);
    }
  }

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply to create missing rows (extras are NOT removed unless --strict).');
    await prisma.$disconnect();
    return;
  }

  // Batch per ROI to keep each Prisma interactive transaction small.
  const byRef = new Map();
  for (const m of toCreate) {
    const arr = byRef.get(m.roi.id) || { roi: m.roi, creates: [], removes: [] };
    arr.creates.push(m);
    byRef.set(m.roi.id, arr);
  }
  if (STRICT) {
    for (const e of extras) {
      const arr = byRef.get(e.roi.id) || { roi: e.roi, creates: [], removes: [] };
      arr.removes.push(e);
      byRef.set(e.roi.id, arr);
    }
  }

  let createdCount = 0;
  let removedCount = 0;
  for (const [refId, group] of byRef.entries()) {
    await prisma.$transaction(async (tx) => {
      for (const m of group.creates) {
        await tx.transaction.create({
          data: {
            user_id: m.uplineUserId,
            wallet_type: 'REFERRAL',
            type: getCommissionType(m.level),
            reference_id: m.roi.id,
            amount: m.amount,
            description: getDescription(m.level),
            created_at: m.roi.created_at,
          },
        });
        await tx.wallet.update({
          where: { user_id: m.uplineUserId },
          data: { referral_balance: { increment: m.amount } },
        });
        createdCount++;
      }
      for (const e of group.removes) {
        await tx.wallet.update({
          where: { user_id: e.row.user_id },
          data: { referral_balance: { decrement: new Decimal(e.row.amount) } },
        });
        await tx.transaction.delete({ where: { id: e.row.id } });
        removedCount++;
      }
    }, { timeout: 30000, maxWait: 10000 });
  }

  console.log(`\nCreated ${createdCount} rows, credited ${totalCreate.toString()}.`);
  if (STRICT) console.log(`Removed ${removedCount} unexpected/wrong rows.`);

  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
