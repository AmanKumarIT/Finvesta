#!/usr/bin/env node
/*
 * READ-ONLY AUDIT — who did the 2026-09-01 ROI reset actually take money from,
 * and which of them were never supposed to be touched?
 *
 * THE OWNER'S REPORT. "I said zero anyone holding ₹1,000 or more. You zeroed
 * people who held 800, 900, 999 too. Give it back."
 *
 * THE PUZZLE. RoiResetService only ever selects `roi_balance >= 1000`, and it
 * re-reads the balance under a row lock and bails with `below_threshold` if it
 * dropped in between (RoiResetService.js:349). So no member could be zeroed
 * while the WALLET held under ₹1,000. Both statements are true at once, and
 * this script exists to show how:
 *
 *   The daily ROI run credited every member at 00:01 IST. The reset ran at
 *   00:54 IST. A member whose ACCUMULATED ROI was ₹900 was holding ₹900 plus
 *   that morning's payout when the reset looked at them. If the payout was
 *   ₹150 the wallet read ₹1,050 — at threshold — and the whole ₹1,050 went.
 *
 *   By the wallet, that member was over the line. By what the owner means,
 *   they held ₹900 and should have been left alone entirely.
 *
 * WHAT THIS PRINTS. Per zeroed member:
 *
 *   roi_before   what the reset actually removed (the audited wallet balance)
 *   day_roi      ROI credited that same morning, before the reset ran
 *   accumulated  roi_before − day_roi — the member's balance as it stood
 *                BEFORE the morning payout. THIS is the "800 / 900 / 999".
 *   restored     any ROI_RESTORED already credited back to them
 *   current      what their ROI wallet holds right now
 *
 * and then buckets them: accumulated < ₹1,000 (wrongly zeroed — owed the full
 * roi_before back, less anything already restored) vs accumulated >= ₹1,000
 * (correctly zeroed — the owner's rule applied to them).
 *
 * IT ALSO CHECKS the competing explanations, so the conclusion is tested and
 * not assumed:
 *   - every Transaction type that moved money in that window (was something
 *     other than the reset zeroing balances?);
 *   - members holding ₹0 ROI today who have no reset entry at all;
 *   - the withdrawals the reset rejected.
 *
 * WRITES NOTHING. No transaction, no wallet update, no run row. Safe to run
 * against production at any time, as often as you like.
 *
 * Run:
 *   DATABASE_URL=... node diagnostics/audit-roi-reset-under-threshold.js
 *   DATABASE_URL=... node diagnostics/audit-roi-reset-under-threshold.js --all
 *   DATABASE_URL=... node diagnostics/audit-roi-reset-under-threshold.js --csv > under-threshold.csv
 */

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = new PrismaClient();

const RUN_KEY = 'ROI_RESET_2026_09_01_IST';
// 2026-09-01 00:00 IST expressed in UTC. IST is UTC+5:30, year-round.
const IST_MIDNIGHT_UTC = new Date('2026-08-31T18:30:00.000Z');
const THRESHOLD = new Decimal('1000');

// BOTH correction types count as money already returned. The first restore
// (restore-roi-consumed-by-reset.js) wrote ROI_RESTORED; this repo's
// restore-roi-under-threshold.js writes ROI_RESET_REVERSAL. Counting only
// the first made this script — which the restore itself tells the operator
// to re-run for confirmation — report a fully successful payout as still
// outstanding, and the natural reaction to that is to pay it again.
const PRIOR_CREDIT_TYPES = ['ROI_RESTORED', 'ROI_RESET_REVERSAL'];

const argv = process.argv.slice(2);
const CSV = argv.includes('--csv');
const ALL = argv.includes('--all');

const money = (v) =>
  Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const line = (c = '-', n = 100) => c.repeat(n);

(async () => {
  const run = await prisma.roiResetRun.findUnique({ where: { run_key: RUN_KEY } });
  if (!run) {
    console.error(`No RoiResetRun with run_key=${RUN_KEY}. Nothing to audit.`);
    process.exit(1);
  }

  // One round-trip for the whole per-member picture. The per-entry loop shape
  // used elsewhere in this folder timed out over a public connection at 385
  // entries; this is the same facts in a single query.
  const rows = await prisma.$queryRaw`
    WITH day_roi AS (
      SELECT user_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = 'ROI'
        AND created_at >= ${IST_MIDNIGHT_UTC}
        AND created_at <  ${run.executed_at}
      GROUP BY user_id
    ),
    restored AS (
      SELECT reference_id AS entry_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = ANY(${PRIOR_CREDIT_TYPES})
      GROUP BY reference_id
    )
    SELECT
      e.id                        AS entry_id,
      e.user_id                   AS user_id,
      u.full_name                 AS full_name,
      u.email                     AS email,
      u.referral_code             AS referral_code,
      e.roi_before                AS roi_before,
      e.amount_zeroed             AS amount_zeroed,
      e.pending_roi_amount        AS pending_roi_amount,
      e.withdrawals_rejected      AS withdrawals_rejected,
      COALESCE(d.amt, 0)          AS day_roi,
      COALESCE(r.amt, 0)          AS restored,
      COALESCE(w.roi_balance, 0)  AS current_roi
    FROM "RoiResetEntry" e
    JOIN "User"   u ON u.id      = e.user_id
    LEFT JOIN day_roi  d ON d.user_id  = e.user_id
    LEFT JOIN restored r ON r.entry_id = e.id
    LEFT JOIN "Wallet" w ON w.user_id  = e.user_id
    WHERE e.run_id = ${run.id}
    ORDER BY (e.roi_before - COALESCE(d.amt, 0)) ASC
  `;

  const members = rows.map((r) => {
    const roiBefore = new Decimal(r.roi_before);
    const dayRoi = new Decimal(r.day_roi);
    const restored = new Decimal(r.restored);
    // What the member had accumulated BEFORE that morning's payout landed.
    // Clamped at zero: a same-day debit could in principle make this negative,
    // and a negative "accumulated" is not a meaningful thing to owe anyone.
    const accumulated = Decimal.max(roiBefore.sub(dayRoi), new Decimal(0));
    return {
      ...r,
      roiBefore,
      dayRoi,
      restored,
      accumulated,
      currentRoi: new Decimal(r.current_roi),
      // Wrongly zeroed by the owner's rule: their own accumulated ROI was
      // under the threshold, and only the morning payout pushed the wallet over.
      wronglyZeroed: accumulated.lt(THRESHOLD),
      // Still owed: the reset took roi_before; some may already be back.
      owed: Decimal.max(roiBefore.sub(restored), new Decimal(0)),
    };
  });

  const wrong = members.filter((m) => m.wronglyZeroed);
  const right = members.filter((m) => !m.wronglyZeroed);
  const sum = (list, key) => list.reduce((a, m) => a.add(m[key]), new Decimal(0));

  if (CSV) {
    console.log(
      'user_id,full_name,email,referral_code,roi_before,day_roi,accumulated_before_day_roi,' +
        'already_restored,still_owed,current_roi_balance,wrongly_zeroed'
    );
    for (const m of members) {
      const name = String(m.full_name || '').replace(/"/g, '""');
      console.log(
        `${m.user_id},"${name}",${m.email || ''},${m.referral_code || ''},` +
          `${m.roiBefore.toFixed(2)},${m.dayRoi.toFixed(2)},${m.accumulated.toFixed(2)},` +
          `${m.restored.toFixed(2)},${m.owed.toFixed(2)},${m.currentRoi.toFixed(2)},${m.wronglyZeroed}`
      );
    }
    await prisma.$disconnect();
    return;
  }

  console.log(line('='));
  console.log('ROI RESET - WHO WAS ZEROED BELOW THE Rs 1,000 RULE');
  console.log(line('='));
  console.log(`Run              : ${run.id}  status=${run.status}  dry_run=${run.dry_run}`);
  console.log(`Policy effective : ${run.effective_at.toISOString()}`);
  console.log(`Actually executed: ${run.executed_at.toISOString()}`);
  console.log(`IST day window   : ${IST_MIDNIGHT_UTC.toISOString()}  ->  ${run.executed_at.toISOString()}`);
  console.log(`Threshold        : ₹${money(run.threshold)}`);
  console.log(`Members reset    : ${run.users_reset}   Total zeroed: ₹${money(run.total_zeroed)}`);
  console.log(line());
  console.log('');
  console.log('THE ANSWER');
  console.log(line());
  console.log(`  WRONGLY ZEROED (accumulated ROI was under ₹1,000): ${wrong.length} members`);
  console.log(`    the reset removed          ₹${money(sum(wrong, 'roiBefore'))}`);
  console.log(`    already restored           ₹${money(sum(wrong, 'restored'))}`);
  console.log(`    STILL OWED                 ₹${money(sum(wrong, 'owed'))}`);
  console.log('');
  console.log(
    `  CORRECTLY ZEROED (held ₹1,000+ of their own): ${right.length} members, ` +
      `₹${money(sum(right, 'roiBefore'))} removed`
  );
  console.log(line());

  const show = ALL ? members : wrong;
  console.log('');
  console.log(`${ALL ? 'Every' : 'Wrongly-zeroed'} member (${show.length}), smallest accumulated first:`);
  console.log('');
  console.log('   ACCUMULATED     DAY ROI   ROI_BEFORE    RESTORED    STILL OWED  MEMBER');
  for (const m of show) {
    console.log(
      `  ${money(m.accumulated).padStart(12)} ${money(m.dayRoi).padStart(11)} ` +
        `${money(m.roiBefore).padStart(12)} ${money(m.restored).padStart(11)} ` +
        `${money(m.owed).padStart(13)}  ${m.full_name || m.user_id}` +
        `${m.referral_code ? ` (${m.referral_code})` : ''}`
    );
  }
  if (!ALL && right.length) {
    console.log('');
    console.log(`  ... and ${right.length} correctly-zeroed members not shown. Use --all to see them.`);
  }

  // Competing explanations, so the conclusion above is tested, not assumed
  console.log('');
  console.log(line('='));
  console.log('CROSS-CHECKS');
  console.log(line('='));

  const windowStart = new Date(IST_MIDNIGHT_UTC.getTime() - 24 * 3600 * 1000);
  const windowEnd = new Date(run.executed_at.getTime() + 24 * 3600 * 1000);
  const activity = await prisma.$queryRaw`
    SELECT type, wallet_type, COUNT(*)::int AS n, SUM(amount) AS total
    FROM "Transaction"
    WHERE created_at >= ${windowStart}
      AND created_at <  ${windowEnd}
    GROUP BY type, wallet_type
    ORDER BY n DESC
  `;
  console.log('\nEverything that moved money from 24h before the reset to 24h after:');
  console.log('        N  TYPE                              WALLET      TOTAL');
  for (const a of activity) {
    console.log(
      `  ${String(a.n).padStart(7)}  ${String(a.type).padEnd(32)}  ${String(a.wallet_type).padEnd(10)}  ₹${money(a.total)}`
    );
  }
  console.log('\n  -> If anything other than ROI_RESET zeroed balances, it shows up here.');

  const orphanZero = await prisma.$queryRaw`
    SELECT COUNT(*)::int AS n
    FROM "Wallet" w
    WHERE w.roi_balance = 0
      AND NOT EXISTS (SELECT 1 FROM "RoiResetEntry" e WHERE e.user_id = w.user_id)
      AND EXISTS (SELECT 1 FROM "Transaction" t WHERE t.user_id = w.user_id AND t.type = 'ROI')
  `;
  console.log(`\nMembers holding ₹0 ROI, with ROI history, and NO reset entry: ${orphanZero[0].n}`);
  console.log('  -> These were emptied by something other than the reset (withdrawals, or another script).');

  const rejected = await prisma.withdrawal.aggregate({
    where: {
      wallet_type: 'ROI',
      status: 'REJECTED',
      processed_at: {
        gte: run.executed_at,
        lt: new Date(run.executed_at.getTime() + 3600 * 1000),
      },
    },
    _count: { _all: true },
    _sum: { requested_amount: true },
  });
  console.log(
    `\nROI withdrawals the reset rejected: ${rejected._count._all}, ` +
      `₹${money(rejected._sum.requested_amount || 0)}`
  );
  console.log('  -> A restore should re-open the ones belonging to wrongly-zeroed members.');

  // Retired programme: is there member money still sitting in Future Stake?
  // Asked here because this is the one script that already has a production
  // connection, and the answer decides whether retiring the programme strands
  // anything. Raw SQL on purpose: the models are no longer in the Prisma schema
  // (deliberately), but the tables and the column are still in the database.
  console.log('');
  console.log(line('='));
  console.log('RETIRED PROGRAMME: FUTURE STAKE');
  console.log(line('='));

  const hasFsTable = await prisma.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'FutureStake'
    ) AS present
  `;
  const hasFsColumn = await prisma.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = 'Wallet' AND column_name = 'future_stake_balance'
    ) AS present
  `;

  if (!hasFsColumn[0].present) {
    console.log('\nWallet.future_stake_balance does not exist in this database. Nothing is held.');
  } else {
    const held = await prisma.$queryRawUnsafe(`
      SELECT COUNT(*)::int AS members, COALESCE(SUM(future_stake_balance), 0) AS total
      FROM "Wallet" WHERE future_stake_balance > 0
    `);
    console.log(
      `\nMembers still holding a Future Stake balance: ${held[0].members}, ` +
        `totalling ₹${money(held[0].total)}`
    );
    if (Number(held[0].members) > 0) {
      console.log('  !! This is real member money. Retiring the programme hides it from');
      console.log('     the product; it does NOT pay it out. Decide explicitly what happens');
      console.log('     to it before telling members the programme is closed.');
    } else {
      console.log('  Nothing is held — the retirement strands no member money.');
    }
  }

  if (hasFsTable[0].present) {
    const locked = await prisma.$queryRawUnsafe(`
      SELECT is_locked, COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total
      FROM "FutureStake" GROUP BY is_locked ORDER BY is_locked DESC
    `);
    if (locked.length === 0) {
      console.log('FutureStake rows: none.');
    } else {
      for (const r of locked) {
        console.log(
          `FutureStake rows ${r.is_locked ? 'STILL LOCKED' : 'unlocked'}: ${r.n}, ₹${money(r.total)}`
        );
      }
    }
  } else {
    console.log('FutureStake table does not exist in this database.');
  }

  const fsPending = await prisma.withdrawal.aggregate({
    where: { wallet_type: 'FUTURE_STAKE', status: 'PENDING' },
    _count: { _all: true },
    _sum: { requested_amount: true },
  });
  console.log(
    `PENDING Future Stake withdrawal requests: ${fsPending._count._all}, ` +
      `₹${money(fsPending._sum.requested_amount || 0)}`
  );
  if (fsPending._count._all > 0) {
    console.log('  These can no longer be approved and must be REJECTED — the approval');
    console.log('  path refuses them by name rather than debiting the wrong wallet.');
  }

  console.log('');
  console.log(line('='));
  console.log('Nothing was written. To act on this, run the restore script with its dry run first.');
  console.log(line('='));

  await prisma.$disconnect();
})().catch(async (e) => {
  console.error('AUDIT FAILED:', e);
  await prisma.$disconnect();
  process.exit(1);
});
