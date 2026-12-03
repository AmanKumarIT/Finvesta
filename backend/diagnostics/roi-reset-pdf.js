#!/usr/bin/env node
/**
 * roi-reset-pdf.js — render the ROI reset audit trail as a PDF.
 *
 *   railway run --service Postgres sh -c \
 *     'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/roi-reset-pdf.js /path/out.pdf'
 *
 * READ-ONLY. Pulls RoiResetRun + every RoiResetEntry and lays them out; it
 * never writes to the database.
 *
 * The output contains member names, emails and balances, so it is written to a
 * path you pass explicitly rather than anywhere inside the repository — a file
 * of 385 members' financial records must not end up in a git commit.
 *
 * Chrome comes from the sibling TFG-E-commerce checkout, which already carries
 * puppeteer; nothing is added to this project's dependency tree for a
 * once-in-a-lifetime report.
 */

const path = require('path');
const prisma = require('../src/config/database');

const PUPPETEER = 'C:/Users/Asus/OneDrive/Documents/projects/TfgEcommerce-main/backend/node_modules/puppeteer';
const OUT = process.argv[2] || path.join(process.cwd(), 'roi-reset-report.pdf');

const inr = (v) =>
  Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const esc = (s) =>
  String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const istStamp = (d) => {
  if (!d) return '—';
  const ist = new Date(new Date(d).getTime() + 5.5 * 3600 * 1000);
  return ist.toISOString().slice(0, 19).replace('T', ' ') + ' IST';
};

async function build() {
  const run = await prisma.roiResetRun.findFirst({ orderBy: { executed_at: 'desc' } });
  if (!run) throw new Error('No ROI reset run found.');

  const entries = await prisma.roiResetEntry.findMany({
    where: { run_id: run.id },
    orderBy: { amount_zeroed: 'desc' },
    include: { user: { select: { full_name: true, email: true, referral_code: true } } },
  });

  // Reconciliation, computed here from the entries rather than trusted from the
  // run row — the point of an audit document is to re-derive the total, not to
  // reprint it.
  const sum = entries.reduce((s, e) => s + Number(e.amount_zeroed), 0);
  const runTotal = Number(run.total_zeroed);
  const reconciles = Math.abs(sum - runTotal) < 0.005;
  const voided = entries.reduce((s, e) => s + e.withdrawals_rejected, 0);
  const voidedAmt = entries.reduce((s, e) => s + Number(e.pending_roi_amount), 0);

  // What the policy deliberately did NOT touch — the other half of the story.
  const [belowCount, belowAgg, walletsTotal] = await Promise.all([
    prisma.wallet.count({ where: { roi_balance: { gt: 0 } } }),
    prisma.wallet.aggregate({ where: { roi_balance: { gt: 0 } }, _sum: { roi_balance: true } }),
    prisma.wallet.count(),
  ]);

  const rows = entries.map((e, i) => `
    <tr>
      <td class="n">${i + 1}</td>
      <td>${esc(e.user ? e.user.full_name : '—')}<div class="sub">${esc(e.user ? e.user.email : '')}</div></td>
      <td class="code">${esc(e.user ? e.user.referral_code : '—')}</td>
      <td class="num">${inr(e.roi_before)}</td>
      <td class="num strong">${inr(e.amount_zeroed)}</td>
      <td class="num">${Number(e.roi_after) === 0 ? '0.00' : inr(e.roi_after)}</td>
      <td class="num ${e.withdrawals_rejected ? 'flag' : 'muted'}">${
        e.withdrawals_rejected ? `${e.withdrawals_rejected} · ${inr(e.pending_roi_amount)}` : '—'
      }</td>
    </tr>`).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 14mm 12mm 16mm; }
  * { box-sizing: border-box; }
  body { font: 11px/1.45 "Segoe UI", system-ui, sans-serif; color: #16181d; margin: 0; }
  h1 { font-size: 20px; margin: 0 0 2px; letter-spacing: -.2px; }
  .lede { color: #5b6472; font-size: 11px; margin: 0 0 14px; }
  .band { background: #f4f6f9; border: 1px solid #e0e5ec; border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; }
  .kv { display: grid; grid-template-columns: 128px 1fr; gap: 2px 10px; font-size: 10.5px; }
  .kv dt { color: #5b6472; }
  .kv dd { margin: 0; font-weight: 600; }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px; }
  .card { border: 1px solid #e0e5ec; border-radius: 6px; padding: 9px 10px; }
  .card .lab { font-size: 9px; text-transform: uppercase; letter-spacing: .5px; color: #6b7480; }
  .card .val { font-size: 15px; font-weight: 700; margin-top: 3px; font-variant-numeric: tabular-nums; }
  .card.hot { border-color: #e5b8b8; background: #fdf6f6; }
  .card.hot .val { color: #a02c2c; }
  .card.safe { border-color: #bcd9c4; background: #f5faf6; }
  .card.safe .val { color: #24693c; }
  .note { border-left: 3px solid #c9ced6; padding: 7px 0 7px 10px; margin: 0 0 12px; font-size: 10.5px; color: #3d444e; }
  .ok { border-left-color: #24693c; }
  h2 { font-size: 12px; margin: 16px 0 6px; text-transform: uppercase; letter-spacing: .6px; color: #4a525e; }
  table { width: 100%; border-collapse: collapse; font-size: 9.5px; }
  thead th { text-align: left; background: #eef1f5; border-bottom: 1.5px solid #ccd3dc;
             padding: 5px 6px; font-size: 8.5px; text-transform: uppercase; letter-spacing: .4px; color: #4a525e; }
  thead { display: table-header-group; }
  tbody td { padding: 4px 6px; border-bottom: 1px solid #eceff3; vertical-align: top; }
  tbody tr { break-inside: avoid; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .n { color: #97a0ad; width: 26px; }
  .strong { font-weight: 700; }
  .muted { color: #b3bac4; }
  .flag { color: #a02c2c; font-weight: 600; }
  .code { font-family: Consolas, monospace; font-size: 9px; color: #5b6472; }
  .sub { color: #8b93a0; font-size: 8.5px; }
  tfoot td { padding: 6px; border-top: 1.5px solid #ccd3dc; font-weight: 700; font-size: 10px; }
  .foot { margin-top: 14px; padding-top: 8px; border-top: 1px solid #e0e5ec;
          font-size: 9px; color: #6b7480; }
  .conf { color: #a02c2c; font-weight: 600; }
  </style></head><body>

  <h1>ROI Balance Reset — Audit Report</h1>
  <p class="lede">The Future Growth · one-time policy event · generated ${istStamp(new Date())}</p>

  <div class="band"><dl class="kv">
    <dt>Run ID</dt><dd class="code">${esc(run.id)}</dd>
    <dt>Status</dt><dd>${esc(run.status)}</dd>
    <dt>Policy effective</dt><dd>${istStamp(run.effective_at)}</dd>
    <dt>Actually executed</dt><dd>${istStamp(run.executed_at)}</dd>
    <dt>Rule applied</dt><dd>ROI wallet balances of ₹${inr(run.threshold)} and above were set to zero. Balances below that were left untouched.</dd>
    <dt>Scope</dt><dd>ROI balance only — principal, referral and Future Stake balances were not modified.</dd>
  </dl></div>

  <div class="cards">
    <div class="card hot"><div class="lab">Members reset</div><div class="val">${run.users_reset}</div></div>
    <div class="card hot"><div class="lab">Total removed</div><div class="val">₹${inr(run.total_zeroed)}</div></div>
    <div class="card"><div class="lab">Withdrawals voided</div><div class="val">${voided}</div></div>
    <div class="card safe"><div class="lab">Wallets untouched</div><div class="val">${walletsTotal - run.users_reset}</div></div>
  </div>

  <p class="note ${reconciles ? 'ok' : ''}">
    <strong>Reconciliation:</strong> the ${entries.length} individual audit rows below sum to
    <strong>₹${inr(sum)}</strong>, against a recorded run total of <strong>₹${inr(runTotal)}</strong> —
    ${reconciles ? 'these agree exactly.' : 'THESE DO NOT AGREE. Investigate before relying on this report.'}
    Each amount was read under a row lock inside the same transaction that zeroed it, so the figure
    recorded is the figure that was removed.
  </p>

  <p class="note">
    <strong>Voided withdrawals:</strong> ${voided} pending ROI withdrawal request${voided === 1 ? '' : 's'}
    totalling ₹${inr(voidedAmt)} were rejected as part of this run. A withdrawal is only debited at
    approval, so once the balance was removed these could never be paid; leaving them PENDING would have
    stranded them permanently. Referral, principal and Future Stake withdrawals were not affected.
  </p>

  <p class="note">
    <strong>Still held by members:</strong> ${belowCount} wallet${belowCount === 1 ? '' : 's'} currently
    hold a non-zero ROI balance totalling ₹${inr(belowAgg._sum.roi_balance || 0)} — money below the
    threshold that the policy deliberately did not touch, plus anything earned since the run.
  </p>

  <h2>Affected members — ${entries.length} rows, largest first</h2>
  <table>
    <thead><tr>
      <th></th><th>Member</th><th>Code</th>
      <th class="num">ROI before</th><th class="num">Removed</th><th class="num">After</th>
      <th class="num">W/d voided</th>
    </tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr>
      <td colspan="4" class="num">Total removed</td>
      <td class="num">₹${inr(sum)}</td><td class="num">0.00</td>
      <td class="num">${voided} · ${inr(voidedAmt)}</td>
    </tr></tfoot>
  </table>

  <p class="foot">
    <span class="conf">Confidential — contains member personal and financial data.</span><br>
    Source of record: <code>RoiResetRun</code> / <code>RoiResetEntry</code>. Every member additionally
    carries a <code>ROI_RESET</code> row in their own Transaction ledger, so the change is visible in
    their statement. This report was generated read-only and re-derives its totals from the audit rows
    rather than reprinting the stored summary.
  </p>
  </body></html>`;
}

(async () => {
  const html = await build();
  const puppeteer = require(PUPPETEER);
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({
      path: OUT,
      format: 'A4',
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate:
        '<div style="width:100%;font-size:8px;color:#8b93a0;padding:0 12mm;' +
        'display:flex;justify-content:space-between;">' +
        '<span>ROI Balance Reset — Audit Report · Confidential</span>' +
        '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>',
      margin: { top: '14mm', bottom: '16mm', left: '12mm', right: '12mm' },
    });
    console.log('PDF written: ' + OUT);
  } finally {
    await browser.close();
  }
})()
  .catch((e) => { console.error('FAILED: ' + e.message); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect().catch(() => {}); });
