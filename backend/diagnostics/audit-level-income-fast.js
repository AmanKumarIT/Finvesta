/**
 * Fast bulk audit + fix for level-income on a given date (UTC).
 *
 * Rules (canonical):
 *   - Walk up from the ROI user hop-by-hop (L1, L2, ...).
 *   - For each upline, unlocked = directs===0?0 : directs>=5?11 : directs*2.
 *     Pay only if hop <= unlocked.
 *   - Percent: L1 25%, L2 5%, L3 3%, L4 3%, L5..L11 2%.
 *   - Originator must have an active locked investment.
 *
 * Speed: pre-loads all users, sponsors, direct-counts, locks, and existing
 * commission rows referencing today's ROIs into memory, then does the whole
 * audit with zero per-ROI round-trips.
 *
 * Usage:
 *   node diagnostics/audit-level-income-fast.js 2026-04-18            # dry
 *   node diagnostics/audit-level-income-fast.js 2026-04-18 --apply    # create missing
 *   node diagnostics/audit-level-income-fast.js 2026-04-18 --apply --strict  # also remove extras
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');

const APPLY = process.argv.includes('--apply');
const STRICT = process.argv.includes('--strict');
const dateArg = process.argv.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
const targetDate = dateArg || new Date().toISOString().slice(0, 10);
const dayStart = new Date(`${targetDate}T00:00:00.000Z`);
const dayEnd = new Date(`${targetDate}T23:59:59.999Z`);

const MAX_LEVEL = 11;
const LOCK_PERIOD_DAYS = 200;
const LEVEL_PERCENT = {
  1: new Decimal('0.25'), 2: new Decimal('0.05'),
  3: new Decimal('0.03'), 4: new Decimal('0.03'),
  5: new Decimal('0.02'), 6: new Decimal('0.02'),
  7: new Decimal('0.02'), 8: new Decimal('0.02'),
  9: new Decimal('0.02'), 10: new Decimal('0.02'),
  11: new Decimal('0.02'),
};
const LEVEL_TYPES = new Set(Array.from({ length: MAX_LEVEL }, (_, i) => `L${i + 1}_COMMISSION`));

const getUnlockedLevels = (d) => (d === 0 ? 0 : d >= 5 ? MAX_LEVEL : d * 2);
const commType = (l) => `L${l}_COMMISSION`;
const commDesc = (l) => `L${l} commission (${LEVEL_PERCENT[l].mul(100)}%) on downline ROI`;

(async () => {
  const t0 = Date.now();
  console.log(`Fast audit ${targetDate} UTC. APPLY=${APPLY} STRICT=${STRICT}`);

  // 1. Load today's ROI rows
  const rois = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: dayStart, lte: dayEnd } },
    orderBy: { created_at: 'asc' },
    select: { id: true, user_id: true, amount: true, created_at: true },
  });
  console.log(`ROI rows: ${rois.length}`);
  if (rois.length === 0) {
    console.log('Nothing to do.');
    await prisma.$disconnect();
    return;
  }

  // 2. Load ALL users with sponsor_id (one query)
  const allUsers = await prisma.user.findMany({
    select: { id: true, sponsor_id: true, full_name: true, email: true },
  });
  const sponsorOf = new Map();   // userId -> sponsorId
  const userMeta = new Map();    // userId -> {full_name, email}
  for (const u of allUsers) {
    sponsorOf.set(u.id, u.sponsor_id);
    userMeta.set(u.id, { full_name: u.full_name, email: u.email });
  }

  // 3. Direct referral counts via groupBy
  const directsRows = await prisma.user.groupBy({
    by: ['sponsor_id'],
    where: { sponsor_id: { not: null } },
    _count: { _all: true },
  });
  const directsOf = new Map();
  for (const r of directsRows) directsOf.set(r.sponsor_id, r._count._all);

  // 4. Active-lock check for originators only
  const originatorIds = Array.from(new Set(rois.map((r) => r.user_id)));
  const deposits = await prisma.deposit.findMany({
    where: { user_id: { in: originatorIds }, is_active: true },
    select: { user_id: true, lock_start: true, lock_end: true },
    orderBy: { lock_start: 'asc' },
  });
  const now = new Date();
  const hasActive = new Map();
  for (const d of deposits) {
    if (hasActive.get(d.user_id)) continue;
    const end = d.lock_end
      ? new Date(d.lock_end)
      : (() => { const x = new Date(d.lock_start); x.setDate(x.getDate() + LOCK_PERIOD_DAYS); return x; })();
    if (now < end) hasActive.set(d.user_id, true);
  }

  // 5. Existing commission rows for these ROI reference ids
  const refIds = rois.map((r) => r.id);
  const existing = await prisma.transaction.findMany({
    where: {
      reference_id: { in: refIds },
      wallet_type: 'REFERRAL',
      type: { in: Array.from(LEVEL_TYPES) },
    },
    select: { id: true, user_id: true, type: true, amount: true, reference_id: true },
  });
  // key = `${ref}|${user}|${type}`
  const existingByKey = new Map();
  const existingByRef = new Map();
  for (const e of existing) {
    const k = `${e.reference_id}|${e.user_id}|${e.type}`;
    existingByKey.set(k, e);
    if (!existingByRef.has(e.reference_id)) existingByRef.set(e.reference_id, []);
    existingByRef.get(e.reference_id).push(e);
  }

  console.log(`Loaded: users=${allUsers.length} sponsors=${directsRows.length} deposits=${deposits.length} existing-rows=${existing.length}  (${Date.now() - t0}ms)`);

  // 6. Compute expected per ROI + diff
  const toCreate = [];
  const extras = [];
  let skippedNoLock = 0;

  for (const roi of rois) {
    if (!hasActive.get(roi.user_id)) { skippedNoLock++; continue; }

    // build expected set for this roi
    const expectedKeys = new Set();
    let cur = roi.user_id;
    for (let hop = 1; hop <= MAX_LEVEL; hop++) {
      const up = sponsorOf.get(cur);
      if (!up) break;
      const directs = directsOf.get(up) || 0;
      if (hop <= getUnlockedLevels(directs)) {
        const amt = new Decimal(roi.amount).mul(LEVEL_PERCENT[hop]);
        if (amt.gt(0)) {
          const type = commType(hop);
          const k = `${roi.id}|${up}|${type}`;
          expectedKeys.add(k);
          const existingRow = existingByKey.get(k);
          if (!existingRow) {
            toCreate.push({ roi, uplineUserId: up, level: hop, amount: amt });
          } else if (!new Decimal(existingRow.amount).eq(amt)) {
            extras.push({ kind: 'WRONG_AMOUNT', roi, row: existingRow, expected: amt });
          }
        }
      }
      cur = up;
    }
    // anything in existingByRef not in expected = unexpected
    for (const row of existingByRef.get(roi.id) || []) {
      const k = `${row.reference_id}|${row.user_id}|${row.type}`;
      if (!expectedKeys.has(k)) extras.push({ kind: 'UNEXPECTED_ROW', roi, row });
    }
  }

  let totalCreate = new Decimal(0);
  for (const m of toCreate) totalCreate = totalCreate.add(m.amount);
  let totalExtraAmt = new Decimal(0);
  for (const e of extras) totalExtraAmt = totalExtraAmt.add(new Decimal(e.row.amount));

  console.log(`\nSkipped (no active lock): ${skippedNoLock}`);
  console.log(`Missing rows to create:   ${toCreate.length}   totalCredit=${totalCreate}`);
  console.log(`Wrong/unexpected rows:    ${extras.length}   totalAmount=${totalExtraAmt}`);

  // Show first 30 of each for visibility
  const showUser = (id) => {
    const u = userMeta.get(id) || {};
    return `${u.full_name || '?'} <${u.email || '?'}>`;
  };
  console.log('\n--- missing (first 30) ---');
  for (const m of toCreate.slice(0, 30)) {
    console.log(`  L${m.level}  +${m.amount}  -> ${showUser(m.uplineUserId)}  ref=${m.roi.id}`);
  }
  if (toCreate.length > 30) console.log(`  ... ${toCreate.length - 30} more`);
  console.log('\n--- extras (first 30) ---');
  for (const e of extras.slice(0, 30)) {
    const tag = e.kind === 'WRONG_AMOUNT' ? `WRONG(exp=${e.expected})` : 'UNEXPECTED';
    console.log(`  ${tag}  ${e.row.type}  cur=${e.row.amount}  -> ${showUser(e.row.user_id)}  ref=${e.roi.id}`);
  }
  if (extras.length > 30) console.log(`  ... ${extras.length - 30} more`);

  if (!APPLY) {
    console.log('\nDRY RUN. Re-run with --apply (add --strict to also remove wrong/unexpected rows).');
    await prisma.$disconnect();
    return;
  }

  // 7. Apply in chunks (groups of ~50 ops per tx)
  const CHUNK = 40;
  let created = 0;
  let removed = 0;

  for (let i = 0; i < toCreate.length; i += CHUNK) {
    const slice = toCreate.slice(i, i + CHUNK);
    await prisma.$transaction(
      slice.flatMap((m) => [
        prisma.transaction.create({
          data: {
            user_id: m.uplineUserId,
            wallet_type: 'REFERRAL',
            type: commType(m.level),
            reference_id: m.roi.id,
            amount: m.amount,
            description: commDesc(m.level),
            created_at: m.roi.created_at,
          },
        }),
        prisma.wallet.update({
          where: { user_id: m.uplineUserId },
          data: { referral_balance: { increment: m.amount } },
        }),
      ]),
      { timeout: 60000 }
    );
    created += slice.length;
    process.stdout.write(`\r  applied creates: ${created}/${toCreate.length}`);
  }
  if (toCreate.length) process.stdout.write('\n');

  if (STRICT && extras.length) {
    // For WRONG_AMOUNT we delete the wrong row then add correct one (already queued above if amount mismatches).
    // We only DELETE here (the correct row would already be present if amounts matched).
    // For mismatch, we also need to create the correct row.
    const extraCreates = [];
    for (const e of extras) {
      if (e.kind === 'WRONG_AMOUNT') {
        extraCreates.push({ roi: e.roi, uplineUserId: e.row.user_id, level: Number(e.row.type.match(/^L(\d+)_/)[1]), amount: e.expected });
      }
    }
    for (let i = 0; i < extras.length; i += CHUNK) {
      const slice = extras.slice(i, i + CHUNK);
      await prisma.$transaction(
        slice.flatMap((e) => [
          prisma.wallet.update({
            where: { user_id: e.row.user_id },
            data: { referral_balance: { decrement: new Decimal(e.row.amount) } },
          }),
          prisma.transaction.delete({ where: { id: e.row.id } }),
        ]),
        { timeout: 60000 }
      );
      removed += slice.length;
      process.stdout.write(`\r  applied removes: ${removed}/${extras.length}`);
    }
    if (extras.length) process.stdout.write('\n');

    for (let i = 0; i < extraCreates.length; i += CHUNK) {
      const slice = extraCreates.slice(i, i + CHUNK);
      await prisma.$transaction(
        slice.flatMap((m) => [
          prisma.transaction.create({
            data: {
              user_id: m.uplineUserId,
              wallet_type: 'REFERRAL',
              type: commType(m.level),
              reference_id: m.roi.id,
              amount: m.amount,
              description: commDesc(m.level),
              created_at: m.roi.created_at,
            },
          }),
          prisma.wallet.update({
            where: { user_id: m.uplineUserId },
            data: { referral_balance: { increment: m.amount } },
          }),
        ]),
        { timeout: 60000 }
      );
    }
    if (extraCreates.length) console.log(`  corrected ${extraCreates.length} WRONG_AMOUNT rows`);
  }

  console.log(`\nDone. created=${created} credit=${totalCreate}  removed=${removed}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  await prisma.$disconnect();
})().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
