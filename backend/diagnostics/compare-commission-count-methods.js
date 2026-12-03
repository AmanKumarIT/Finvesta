/**
 * READ-ONLY comparison of the level-commission backfill payout under two ways
 * of deriving each sponsor's unlocked levels:
 *
 *   CURRENT    — sponsor's CURRENT direct-referral count (what the committed
 *                backfill and the live cron use).
 *   HISTORICAL — sponsor's direct-referral count AS OF each ROI's IST date
 *                (referrals registered on/before that day), i.e. the levels the
 *                sponsor had actually unlocked when the ROI was generated.
 *
 * For each method it sums ONLY the commissions the backfill would newly write
 * (owed under the new rule AND not already credited live), so the totals are
 * the real incremental payout — not the 4,752 commissions already in the DB.
 *
 * Makes NO database writes.
 *   node backend/diagnostics/compare-commission-count-methods.js [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--all]
 */
const prisma = require('../src/config/database');
const { Decimal } = require('@prisma/client/runtime/library');
const CommissionService = require('../src/services/CommissionService');

const NEW_MIN = new Decimal('1000');
const DEFAULT_FROM = '2026-05-31';

function getISTDateString(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}
function parseDateParts(s) {
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`Invalid date: ${s}`);
  return { y, m, d };
}
function dayBounds(s) {
  const { y, m, d } = parseDateParts(s);
  const start = new Date(Date.UTC(y, m - 1, d, -5, -30, 0, 0));
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}
function parseArgs() {
  const a = process.argv.slice(2);
  const r = (n, f) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : f; };
  return { from: r('--from', DEFAULT_FROM), to: r('--to', getISTDateString()), all: a.includes('--all') };
}

async function main() {
  const { from, to, all } = parseArgs();
  if (from > to) throw new Error(`--from (${from}) must be <= --to (${to})`);

  console.log('='.repeat(80));
  console.log('Level-commission payout: CURRENT vs HISTORICAL referral-count method (READ-ONLY)');
  console.log(`Window: ${from} .. ${to}  |  active upline = principal >= ${NEW_MIN}`);
  console.log('='.repeat(80));
  console.log(`Sanity: CommissionService.MAX_LEVEL=${CommissionService.MAX_LEVEL}, L1%=${CommissionService.getLevelPercent(1)}`);

  const fromB = dayBounds(from).start;
  const toB = dayBounds(to).end;

  // Sponsor principal per date (snapshot, fallback live wallet).
  const snapRows = await prisma.principalBalanceSnapshot.findMany({
    where: { snapshot_date: { gte: from, lte: to } },
    select: { user_id: true, snapshot_date: true, principal_balance: true },
  });
  const snap = new Map();
  for (const s of snapRows) snap.set(`${s.user_id}|${s.snapshot_date}`, new Decimal(s.principal_balance));

  // Sponsor tree + names + CURRENT counts + referral registration times.
  const users = await prisma.user.findMany({ select: { id: true, sponsor_id: true, full_name: true, created_at: true } });
  const sponsorOf = new Map();
  const nameOf = new Map();
  const currentRefCount = new Map();
  const refTimes = new Map();
  for (const u of users) {
    sponsorOf.set(u.id, u.sponsor_id || null);
    nameOf.set(u.id, u.full_name || u.id.slice(0, 8));
    if (u.sponsor_id) {
      currentRefCount.set(u.sponsor_id, (currentRefCount.get(u.sponsor_id) || 0) + 1);
      if (!refTimes.has(u.sponsor_id)) refTimes.set(u.sponsor_id, []);
      refTimes.get(u.sponsor_id).push(u.created_at.getTime());
    }
  }
  const wallets = await prisma.wallet.findMany({ select: { user_id: true, principal_balance: true } });
  const liveP = new Map();
  for (const w of wallets) liveP.set(w.user_id, new Decimal(w.principal_balance || 0));
  const principalFor = (uid, date) => snap.get(`${uid}|${date}`) || liveP.get(uid) || new Decimal(0);
  const histCount = (sid, date) => {
    const cutoff = dayBounds(date).end.getTime();
    const t = refTimes.get(sid) || [];
    let c = 0;
    for (const x of t) if (x <= cutoff) c += 1;
    return c;
  };

  // ROI txs in window + commissions already credited against them (idempotency).
  const roiTxs = await prisma.transaction.findMany({
    where: { type: 'ROI', created_at: { gte: fromB, lt: toB } },
    select: { id: true, user_id: true, amount: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });
  const roiIds = roiTxs.map((t) => t.id);
  const commTxs = roiIds.length
    ? await prisma.transaction.findMany({
        where: { type: { in: CommissionService.getAllCommissionTypes() }, reference_id: { in: roiIds } },
        select: { user_id: true, reference_id: true },
      })
    : [];
  const present = new Set();
  for (const c of commTxs) present.add(`${c.reference_id}|${c.user_id}`);

  // Per-upline accumulators (MISSING commissions only = what the backfill would write).
  const perUser = new Map();
  const bump = (uid, key, amt) => {
    if (!perUser.has(uid)) perUser.set(uid, { cur: new Decimal(0), hist: new Decimal(0), curRows: 0, histRows: 0 });
    const o = perUser.get(uid);
    o[key] = o[key].add(amt);
    o[`${key}Rows`] += 1;
  };
  let totalCur = new Decimal(0), totalHist = new Decimal(0), rowsCur = 0, rowsHist = 0;
  const byDate = new Map(); // date -> { cur, hist }

  for (const roi of roiTxs) {
    const date = getISTDateString(roi.created_at);
    const roiAmt = new Decimal(roi.amount);
    if (!byDate.has(date)) byDate.set(date, { cur: new Decimal(0), hist: new Decimal(0) });
    const dstat = byDate.get(date);
    let cur = roi.user_id;
    for (let hop = 1; hop <= CommissionService.MAX_LEVEL; hop += 1) {
      const sid = sponsorOf.get(cur);
      if (!sid) break;
      const active = principalFor(sid, date).gte(NEW_MIN);
      if (active) {
        const amt = roiAmt.mul(CommissionService.getLevelPercent(hop));
        if (amt.gt(0) && !present.has(`${roi.id}|${sid}`)) {
          const owedCur = hop <= CommissionService.getUnlockedLevels(currentRefCount.get(sid) || 0);
          const owedHist = hop <= CommissionService.getUnlockedLevels(histCount(sid, date));
          if (owedCur) { bump(sid, 'cur', amt); totalCur = totalCur.add(amt); rowsCur += 1; dstat.cur = dstat.cur.add(amt); }
          if (owedHist) { bump(sid, 'hist', amt); totalHist = totalHist.add(amt); rowsHist += 1; dstat.hist = dstat.hist.add(amt); }
        }
      }
      cur = sid; // walk continues past inactive/locked uplines, matching live + backfill
    }
  }

  const rows = [];
  for (const [uid, o] of perUser.entries()) {
    const diff = o.cur.sub(o.hist);
    if (!diff.isZero() || all) rows.push({ uid, name: nameOf.get(uid), ...o, diff, diffRows: o.curRows - o.histRows });
  }
  rows.sort((a, b) => b.diff.abs().cmp(a.diff.abs()) || b.cur.cmp(a.cur));

  const line = (s) => console.log(`\n${'-'.repeat(80)}\n${s}\n${'-'.repeat(80)}`);

  line('HEADLINE');
  console.log(`Total payout — CURRENT counts    : ${totalCur.toFixed(2)}   (${rowsCur} commission rows)`);
  console.log(`Total payout — HISTORICAL counts : ${totalHist.toFixed(2)}   (${rowsHist} commission rows)`);
  console.log(`Over-credit of CURRENT vs HISTORICAL: ${totalCur.sub(totalHist).toFixed(2)}   (+${rowsCur - rowsHist} rows)`);
  console.log(`Uplines whose payout differs        : ${rows.filter((r) => !r.diff.isZero()).length}`);

  line('DIFFERENCE BY ROI DATE');
  console.log('  date          current     historical    diff(cur-hist)');
  for (const [date, d] of [...byDate.entries()].sort()) {
    console.log(`  ${date}  ${d.cur.toFixed(2).padStart(10)}  ${d.hist.toFixed(2).padStart(12)}  ${d.cur.sub(d.hist).toFixed(2).padStart(13)}`);
  }

  line(all ? 'PER-UPLINE PAYOUT (all credited uplines)' : 'PER-UPLINE DIFFERENCES (only uplines where the methods differ)');
  console.log('  user-id                               name                  current  historical     diff  +rows');
  for (const r of rows) {
    console.log(`  ${r.uid}  ${String(r.name).slice(0, 20).padEnd(20)}  ${r.cur.toFixed(2).padStart(8)}  ${r.hist.toFixed(2).padStart(10)}  ${r.diff.toFixed(2).padStart(7)}  ${String(r.diffRows).padStart(5)}`);
  }
  if (rows.length === 0) console.log('  (none — the two methods produce identical payouts)');
  console.log('');
}

main()
  .catch((err) => { console.error('FATAL:', err); process.exitCode = 1; })
  .finally(async () => { await prisma.$disconnect(); });
