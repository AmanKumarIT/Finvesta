/**
 * READ-ONLY. Finds deposits that look like ONE payment credited TWICE: same
 * member, same amount, created within 2 minutes of each other, since a given
 * date (default 1 Sept 2026).
 *
 * For each pair it counts the member's APPROVED InvestmentPayment rows whose
 * approved_at falls in the same window. Two deposits with only ONE approved
 * payment behind them is the signature of the approve race (two concurrent
 * "Approve" clicks both passing the pending check). Two deposits with two
 * payments is a member who genuinely submitted twice.
 *
 * Usage (from backend/, typed by the user — see memory prod-db-readonly-access):
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node diagnostics/find-duplicate-deposits.js 2026-09-01T00:00:00Z'
 *
 * Never prints a connection string. Writes nothing.
 */
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../src/config/database');

const WINDOW_MS = 2 * 60 * 1000;
const ist = (d) => new Date(new Date(d).getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');

(async () => {
  const since = new Date(process.argv[2] || '2026-09-01T00:00:00Z');
  const deposits = await prisma.deposit.findMany({
    where: { created_at: { gte: since } },
    orderBy: [{ user_id: 'asc' }, { created_at: 'asc' }],
    select: {
      id: true, user_id: true, amount: true, source: true, created_at: true,
      user: { select: { referral_code: true } },
    },
  });

  // Cluster consecutive same-user, same-amount deposits within the window.
  const clusters = [];
  let cur = null;
  for (const d of deposits) {
    const amt = new Decimal(d.amount);
    if (cur && cur.user_id === d.user_id && cur.amount.eq(amt)
        && d.created_at - cur.rows[cur.rows.length - 1].created_at <= WINDOW_MS) {
      cur.rows.push(d);
    } else {
      cur = { user_id: d.user_id, amount: amt, rows: [d] };
      clusters.push(cur);
    }
  }
  const dupes = clusters.filter((c) => c.rows.length > 1);

  let suspicious = 0;
  let excess = new Decimal(0);
  console.log(`Same member + same amount within 2 min, since ${ist(since)} IST:\n`);
  for (const c of dupes) {
    const first = c.rows[0].created_at;
    const last = c.rows[c.rows.length - 1].created_at;
    const payments = await prisma.investmentPayment.findMany({
      where: {
        user_id: c.user_id,
        status: 'approved',
        approved_at: { gte: new Date(first.getTime() - WINDOW_MS), lte: new Date(last.getTime() + WINDOW_MS) },
      },
      select: { id: true, amount_credited: true, approved_at: true, created_at: true },
    });
    const sources = [...new Set(c.rows.map((r) => r.source || 'PAYMENT'))].join('/');
    const paymentDeposits = c.rows.filter((r) => !r.source).length;
    const verdict = sources === 'PAYMENT' && payments.length < paymentDeposits
      ? `LIKELY DOUBLE CREDIT (${paymentDeposits} deposits, ${payments.length} approved payment(s))`
      : `${payments.length} approved payment(s) — probably separate submissions`;
    if (verdict.startsWith('LIKELY')) {
      suspicious += 1;
      excess = excess.add(c.amount.mul(paymentDeposits - payments.length));
    }
    console.log(`${c.rows[0].user.referral_code}  ₹${c.amount.toFixed(2)} x${c.rows.length} [${sources}]  ${ist(first)} → ${ist(last)} IST  — ${verdict}`);
    for (const p of payments) {
      console.log(`    payment ${p.id.slice(0, 8)} submitted ${ist(p.created_at)} approved ${ist(p.approved_at)} ₹${p.amount_credited}`);
    }
  }

  console.log(`\n${dupes.length} cluster(s); ${suspicious} look like one payment credited more than once (₹${excess.toFixed(2)} principal over-credited).`);
  await prisma.$disconnect();
})().catch(async (err) => {
  console.error('FAILED:', err.message);
  await prisma.$disconnect();
  process.exit(1);
});
