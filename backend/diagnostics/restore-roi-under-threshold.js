#!/usr/bin/env node
/*
 * One-time correction: give back the ROI the 2026-09-01 reset took from members
 * who were never meant to be included.
 *
 * THE RULE THE OWNER GAVE. "Zero the ROI of any member holding ₹1,000 or more."
 *
 * WHAT THE RESET DID. It selected on the WALLET balance at 00:54 IST. But the
 * daily ROI run had already credited every member 53 minutes earlier, at 00:01
 * IST. So a member whose own accumulated ROI stood at ₹900 was holding ₹900 plus
 * that morning's payout when the reset looked — and if that pushed the wallet to
 * ₹1,000 or more, the reset took ALL of it. The wallet was over the line; the
 * member was not. Those members should have been left completely alone.
 *
 * WHO THIS RESTORES. Exactly the members for whom
 *
 *     roi_before − (that morning's ROI)  <  ₹1,000
 *
 * where roi_before is the audited balance the reset removed (RoiResetEntry) and
 * the morning's ROI is their type='ROI' credits between IST midnight and the
 * reset's executed_at. Everyone whose own accumulated ROI was ₹1,000 or more is
 * left exactly as the reset left them — the owner's rule applied to them.
 *
 * HOW MUCH. The full roi_before, less anything already credited back to that
 * same reset entry by an earlier correction (ROI_RESTORED from
 * restore-roi-consumed-by-reset.js, or a previous run of this script). A member
 * therefore ends holding what the reset took, once, no matter how many
 * corrections have run — never twice.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO:
 *   - no commissions. The 00:01 run already distributed level income on that
 *     day's ROI, and referral balances were never reset. Re-running any of it
 *     would pay the upline a second time.
 *   - no CapCredit / 3X budget writes. The reset consumed no budget, so
 *     returning the money consumes none either — the two stay symmetric.
 *   - no last_roi_at changes. The daily engine's own idempotency is untouched.
 *   - no un-rejecting of withdrawals. The reset rejected pending ROI
 *     withdrawals; a member may since have requested again, and silently
 *     re-opening an old request risks paying the same money twice. The count is
 *     REPORTED so those members can be told to request again.
 *
 * IDEMPOTENT. The credit is guarded by NOT EXISTS on (type, reference_id) where
 * reference_id is the member's RoiResetEntry id, evaluated inside the same
 * statement that writes. A re-run repairs a partial pass; a double-click does
 * nothing.
 *
 * Run:
 *   DATABASE_URL=... node diagnostics/restore-roi-under-threshold.js
 *   DATABASE_URL=... CONFIRM_WRITE=RESTORE node diagnostics/restore-roi-under-threshold.js
 *
 * See first: diagnostics/audit-roi-reset-under-threshold.js (read-only).
 */

const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');

const prisma = new PrismaClient();

const RUN_KEY = 'ROI_RESET_2026_09_01_IST';
// 2026-09-01 00:00 IST expressed in UTC. IST is UTC+5:30, year-round.
const IST_MIDNIGHT_UTC = new Date('2026-08-31T18:30:00.000Z');
const THRESHOLD = '1000';

// This correction's own ledger type. Distinct from ROI_RESTORED, which was an
// earlier and narrower fix (it returned only the morning's payout). Keeping
// them apart means each correction stays separately auditable, and the sum of
// both is what a member has had returned.
const REVERSAL_TX_TYPE = 'ROI_RESET_REVERSAL';

// Both prior correction types count against what is still owed, so running this
// after restore-roi-consumed-by-reset.js tops a member up rather than paying
// them the morning's ROI twice.
const PRIOR_CREDIT_TYPES = ['ROI_RESTORED', REVERSAL_TX_TYPE];

const WRITE = process.env.CONFIRM_WRITE === 'RESTORE';

const money = (v) =>
  Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const line = (c = '-', n = 78) => c.repeat(n);

const DESCRIPTION =
  'ROI restored. The one-time ROI reset was meant for balances of ₹1,000 and above, ' +
  "but it ran after that morning's daily ROI had already been credited, which pushed " +
  'your balance over the line. Your ROI has been put back in full.';

(async () => {
  const run = await prisma.roiResetRun.findUnique({ where: { run_key: RUN_KEY } });
  if (!run || run.dry_run || run.status !== 'COMPLETED') {
    console.error(`Refusing: reset run ${RUN_KEY} is not present in a COMPLETED, non-dry state.`);
    process.exit(1);
  }

  console.log(line('='));
  console.log(`ROI RESET REVERSAL - members whose own ROI was under ₹${THRESHOLD}`);
  console.log(line('='));
  console.log(`Reset run     : ${run.id}`);
  console.log(`Executed at   : ${run.executed_at.toISOString()}`);
  console.log(`Day window    : ${IST_MIDNIGHT_UTC.toISOString()} -> ${run.executed_at.toISOString()}`);
  console.log(`Members reset : ${run.users_reset}, ₹${money(run.total_zeroed)} removed`);
  console.log(`Mode          : ${WRITE ? 'WRITE' : 'DRY RUN'}`);
  console.log(line());

  // The plan, computed server-side by exactly the SQL the write will use. Two
  // separate derivations of "who is owed what" is how the two drift apart, so
  // there is only one, and the dry run is the write's own query without the
  // write.
  const plan = await prisma.$queryRaw`
    WITH day_roi AS (
      SELECT user_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = 'ROI'
        AND created_at >= ${IST_MIDNIGHT_UTC}
        AND created_at <  ${run.executed_at}
      GROUP BY user_id
    ),
    prior AS (
      SELECT reference_id AS entry_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = ANY(${PRIOR_CREDIT_TYPES})
      GROUP BY reference_id
    )
    SELECT
      e.id                                          AS entry_id,
      e.user_id                                     AS user_id,
      u.full_name                                   AS full_name,
      u.referral_code                               AS referral_code,
      e.roi_before                                  AS roi_before,
      COALESCE(d.amt, 0)                            AS day_roi,
      e.roi_before - COALESCE(d.amt, 0)             AS accumulated,
      COALESCE(p.amt, 0)                            AS already_back,
      e.roi_before - COALESCE(p.amt, 0)             AS restore,
      e.withdrawals_rejected                        AS withdrawals_rejected
    FROM "RoiResetEntry" e
    JOIN "User" u ON u.id = e.user_id
    LEFT JOIN day_roi d ON d.user_id  = e.user_id
    LEFT JOIN prior   p ON p.entry_id = e.id
    WHERE e.run_id = ${run.id}
      AND e.roi_before - COALESCE(d.amt, 0) < ${THRESHOLD}::numeric
      AND e.roi_before - COALESCE(p.amt, 0) > 0
    ORDER BY (e.roi_before - COALESCE(d.amt, 0)) ASC
  `;

  const total = plan.reduce((a, r) => a.add(new Decimal(r.restore)), new Decimal(0));
  const reopenable = plan.reduce((a, r) => a + Number(r.withdrawals_rejected || 0), 0);

  console.log('');
  console.log(`Members to restore : ${plan.length}`);
  console.log(`Total to credit    : ₹${money(total)}`);
  console.log('');
  if (plan.length) {
    console.log('   ACCUMULATED     DAY ROI   ROI_BEFORE  ALREADY BACK    RESTORE  MEMBER');
    for (const r of plan) {
      console.log(
        `  ${money(r.accumulated).padStart(12)} ${money(r.day_roi).padStart(11)} ` +
          `${money(r.roi_before).padStart(12)} ${money(r.already_back).padStart(13)} ` +
          `${money(r.restore).padStart(10)}  ${r.full_name || r.user_id}` +
          `${r.referral_code ? ` (${r.referral_code})` : ''}`
      );
    }
  } else {
    console.log('  Nothing to do - every under-threshold member has already been made whole.');
  }

  if (reopenable > 0) {
    console.log('');
    console.log(
      `NOTE: ${reopenable} ROI withdrawal request(s) belonging to these members were ` +
        'REJECTED by the reset. They are deliberately NOT re-opened - the member may ' +
        'already have requested again, and re-opening could pay the same money twice. ' +
        'Tell these members to submit a fresh withdrawal request.'
    );
  }

  if (!WRITE) {
    console.log('');
    console.log(line('='));
    console.log('DRY RUN - nothing was written.');
    console.log('To apply:  CONFIRM_WRITE=RESTORE node diagnostics/restore-roi-under-threshold.js');
    console.log(line('='));
    await prisma.$disconnect();
    return;
  }

  // ONE atomic statement, ONE round-trip. Per-user interactive transactions over
  // a public (high-latency) connection exhausted Prisma's transaction pool and
  // timed out en masse on the previous correction, and hundreds of chatty
  // transactions were never the right shape for this. A single data-modifying
  // CTE recomputes the same plan SERVER-SIDE - same window, same under-threshold
  // predicate, same already-credited subtraction - then inserts the ledger rows
  // and applies the wallet increments together: all-or-nothing, replay-safe,
  // immune to latency.
  const written = await prisma.$executeRaw`
    WITH day_roi AS (
      SELECT user_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = 'ROI'
        AND created_at >= ${IST_MIDNIGHT_UTC}
        AND created_at <  ${run.executed_at}
      GROUP BY user_id
    ),
    prior AS (
      SELECT reference_id AS entry_id, SUM(amount) AS amt
      FROM "Transaction"
      WHERE type = ANY(${PRIOR_CREDIT_TYPES})
      GROUP BY reference_id
    ),
    todo AS (
      SELECT e.id AS entry_id, e.user_id, e.roi_before - COALESCE(p.amt, 0) AS restore
      FROM "RoiResetEntry" e
      LEFT JOIN day_roi d ON d.user_id  = e.user_id
      LEFT JOIN prior   p ON p.entry_id = e.id
      WHERE e.run_id = ${run.id}
        AND e.roi_before - COALESCE(d.amt, 0) < ${THRESHOLD}::numeric
        AND e.roi_before - COALESCE(p.amt, 0) > 0
    ),
    ins AS (
      INSERT INTO "Transaction"
        (id, user_id, wallet_type, type, reference_id, amount, description, created_at)
      SELECT gen_random_uuid()::text, user_id, 'ROI', ${REVERSAL_TX_TYPE}, entry_id,
             restore, ${DESCRIPTION}, now()
      FROM todo
      RETURNING user_id, amount
    )
    UPDATE "Wallet" w
    SET roi_balance = w.roi_balance + i.amount, updated_at = now()
    FROM ins i
    WHERE w.user_id = i.user_id`;

  // Report from the database, not from the plan computed above - the ledger is
  // the only thing that proves what actually landed.
  const ledger = await prisma.transaction.aggregate({
    where: { type: REVERSAL_TX_TYPE },
    _count: { _all: true },
    _sum: { amount: true },
  });

  console.log('');
  console.log(line('='));
  console.log(`Applied: ${written} member(s) credited this run.`);
  console.log(
    `Ledger now holds ${ledger._count._all} ${REVERSAL_TX_TYPE} row(s) ` +
      `totalling ₹${money(ledger._sum.amount || 0)}.`
  );
  console.log('Re-run the audit script to confirm nothing is still owed.');
  console.log(line('='));

  await prisma.$disconnect();
})().catch(async (e) => {
  console.error('RESTORE FAILED:', e);
  await prisma.$disconnect();
  process.exit(1);
});
