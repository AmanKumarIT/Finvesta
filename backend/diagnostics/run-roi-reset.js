#!/usr/bin/env node
/**
 * ROI balance reset — operator entry point.
 *
 *   node diagnostics/run-roi-reset.js              # DRY RUN (default). Writes nothing.
 *   node diagnostics/run-roi-reset.js --commit     # actually zero the balances
 *   node diagnostics/run-roi-reset.js --report     # the audit trail after a run
 *   node diagnostics/run-roi-reset.js --report --csv > reset.csv
 *
 * DRY RUN IS THE DEFAULT, and --commit is spelled out in full rather than -c,
 * because the committing form permanently removes money from member wallets.
 * Running this script with no arguments can never change anything.
 *
 * The service is idempotent: --commit twice does nothing the second time.
 */

const roiResetService = require('../src/services/RoiResetService');

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);

const COMMIT = has('--commit');
const REPORT = has('--report');
const CSV = has('--csv');
const FORCE = has('--force'); // test harness only: run before the policy instant

function money(v) {
  return Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function line(char = '─', n = 66) {
  return char.repeat(n);
}

async function showReport() {
  const r = await roiResetService.report({ limit: 2000 });

  if (!r.has_run) {
    console.log('No ROI reset has been run yet.');
    console.log(`Policy instant: ${r.effective_at_ist} IST`);
    return;
  }

  if (CSV) {
    console.log('user_id,full_name,email,referral_code,roi_before,amount_zeroed,pending_roi_amount,withdrawals_rejected,at');
    for (const e of r.entries) {
      const name = String(e.full_name || '').replace(/"/g, '""');
      console.log(
        `${e.user_id},"${name}",${e.email || ''},${e.referral_code || ''},` +
        `${e.roi_before},${e.amount_zeroed},${e.pending_roi_amount},${e.withdrawals_rejected},${e.at.toISOString()}`
      );
    }
    return;
  }

  console.log(line('═'));
  console.log('ROI RESET — AUDIT REPORT');
  console.log(line('═'));
  console.log(`Run id            : ${r.run.id}`);
  console.log(`Status            : ${r.run.status}`);
  console.log(`Policy effective  : ${r.run.effective_at_ist} IST`);
  console.log(`Actually executed : ${r.run.executed_at.toISOString()}`);
  console.log(`Threshold         : ₹${money(r.run.threshold)} and above`);
  console.log(line());
  console.log(`Members scanned   : ${r.run.users_scanned}`);
  console.log(`Members reset     : ${r.run.users_reset}`);
  console.log(`Total zeroed      : ₹${money(r.run.total_zeroed)}`);
  console.log(`Withdrawals voided: ${r.run.withdrawals_rejected}`);
  if (r.run.note) console.log(`Note              : ${r.run.note}`);
  console.log(line());
  console.log(`Showing ${r.returned} of ${r.total_entries} entries, largest first:\n`);
  console.log('  ROI BEFORE     ZEROED   W/D  MEMBER');
  for (const e of r.entries) {
    console.log(
      `  ${money(e.roi_before).padStart(12)} ${money(e.amount_zeroed).padStart(12)} ` +
      `${String(e.withdrawals_rejected).padStart(4)}  ${e.full_name || e.user_id}`
    );
  }
  console.log(line());
  console.log('Full data is queryable in RoiResetRun / RoiResetEntry, and every');
  console.log('member has a ROI_RESET row in their own Transaction ledger.');
}

async function main() {
  if (REPORT) {
    await showReport();
    return;
  }

  const result = await roiResetService.run({ dryRun: !COMMIT, force: FORCE });

  if (result.reason === 'dry_run') {
    console.log(line('═'));
    console.log('ROI RESET — DRY RUN (nothing has been changed)');
    console.log(line('═'));
    console.log(`Policy effective   : ${result.effective_at_ist} IST`);
    console.log(`Cutoff passed      : ${result.due ? 'YES' : 'NO — the reset is not due yet'}`);
    console.log(`Already run        : ${result.already_run ? 'YES — a second run would do nothing' : 'no'}`);
    console.log(`Threshold          : ₹${money(result.threshold)} and above`);
    console.log(line());
    console.log(`Wallets total      : ${result.wallets_total}`);
    console.log(`WOULD BE ZEROED    : ${result.wallets_affected} members`);
    console.log(`WOULD BE REMOVED   : ₹${money(result.total_to_zero)}`);
    console.log(line());
    console.log(`Left untouched     : ${result.wallets_below_threshold} members below the threshold`);
    console.log(`  holding          : ₹${money(result.total_left_untouched)}`);
    console.log(line());
    console.log(`Pending ROI w/d    : ${result.pending_roi_withdrawals} requests, ₹${money(result.pending_roi_amount)}`);
    console.log('  These would be REJECTED by the reset: a withdrawal is only');
    console.log('  debited at approval, so once the balance is gone they can');
    console.log('  never be paid and would otherwise sit PENDING forever.');
    console.log(line('═'));
    console.log('\nTo apply for real:  node diagnostics/run-roi-reset.js --commit\n');
    return;
  }

  if (result.skipped) {
    console.log(`Skipped: ${result.reason}`);
    if (result.reason === 'already_completed') {
      console.log(`  Run ${result.run_id} already reset ${result.users_reset} members (₹${money(result.total_zeroed)}).`);
      console.log('  Use --report to see the audit trail.');
    }
    if (result.reason === 'not_due') {
      console.log(`  The policy instant is ${result.effective_at_ist} IST and has not passed.`);
    }
    return;
  }

  console.log(line('═'));
  console.log('ROI RESET — COMMITTED');
  console.log(line('═'));
  console.log(`Run id            : ${result.run_id}`);
  console.log(`Status            : ${result.status}`);
  console.log(`Members scanned   : ${result.users_scanned}`);
  console.log(`Members reset     : ${result.users_reset}`);
  console.log(`Total zeroed      : ₹${money(result.total_zeroed)}`);
  console.log(`Withdrawals voided: ${result.withdrawals_rejected}`);
  console.log(`Errors            : ${result.errors}`);
  console.log(line('═'));
  console.log('\nAudit trail:  node diagnostics/run-roi-reset.js --report\n');
}

main()
  .catch((err) => {
    console.error('\n[ROI_RESET] FAILED:', err.message);
    console.error(err.stack);
    process.exitCode = 1;
  })
  .finally(async () => {
    const prisma = require('../src/config/database');
    await prisma.$disconnect().catch(() => {});
  });
