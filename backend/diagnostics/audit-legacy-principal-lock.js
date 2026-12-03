/**
 * audit-legacy-principal-lock.js — READ-ONLY. Is the legacy 200-day principal
 * lock actually protecting anyone? Nothing is written.
 *
 * WithdrawalService only enforces the lock from deposits whose lock_end is
 * NOT NULL, and the live creation paths (payment approval, admin principal)
 * never stamp lock_end. This reports how many legacy members are inside their
 * 200 days with no stamped lock, and every PRINCIPAL withdrawal filed inside
 * a member's 200 days.
 *
 *   DATABASE_URL=... node diagnostics/audit-legacy-principal-lock.js
 */
const { PrismaClient } = require('@prisma/client');
const { Decimal } = require('@prisma/client/runtime/library');
const prisma = new PrismaClient();
const { isTopupDeposit } = require('../src/utils/capPolicy');

const DAY = 86400000;
const LOCK_DAYS = 200;
const now = new Date();
const fmt = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '-');
const money = (x) => new Decimal(x || 0).toFixed(2);

async function main() {
  const deposits = await prisma.deposit.findMany({
    where: { is_active: true },
    select: {
      id: true, user_id: true, amount: true, source: true, policy_version: true,
      max_eligible: true, lock_start: true, lock_end: true, created_at: true, funds_received_at: true,
    },
  });
  const legacy = deposits.filter((d) => !isTopupDeposit(d));
  const stamped = legacy.filter((d) => d.lock_end);
  console.log(`Active deposits: ${deposits.length}  |  legacy: ${legacy.length}  |  legacy with lock_end set: ${stamped.length}  |  legacy with lock_end NULL: ${legacy.length - stamped.length}`);

  // Per member: the unified lock is the EARLIEST legacy deposit's lock_start +
  // 200 days (what the member-facing lock status shows).
  const byUser = new Map();
  for (const d of legacy) {
    const u = byUser.get(d.user_id) || { start: null, anyStamped: false, stampedEnd: null };
    const start = d.lock_start || d.created_at;
    if (!u.start || start < u.start) u.start = start;
    if (d.lock_end) {
      u.anyStamped = true;
      if (!u.stampedEnd || d.lock_end < u.stampedEnd) u.stampedEnd = d.lock_end;
    }
    byUser.set(d.user_id, u);
  }

  const wallets = await prisma.wallet.findMany({
    where: { user_id: { in: [...byUser.keys()] } },
    select: { user_id: true, principal_balance: true },
  });
  const principalOf = new Map(wallets.map((w) => [w.user_id, new Decimal(w.principal_balance || 0)]));

  let inside = 0, unprotected = 0, atRisk = new Decimal(0);
  for (const [userId, u] of byUser) {
    u.lockEnd = new Date(u.start.getTime() + LOCK_DAYS * DAY);
    if (u.lockEnd > now) {
      inside += 1;
      // Enforced only when a stamped lock_end is still in the future.
      const enforced = u.anyStamped && u.stampedEnd > now;
      if (!enforced) {
        unprotected += 1;
        atRisk = atRisk.add(principalOf.get(userId) || 0);
      }
    }
  }
  console.log(`Legacy members still inside their ${LOCK_DAYS} days: ${inside}`);
  console.log(`  ...of whom the withdrawal code does NOT lock (no future lock_end): ${unprotected}, principal ₹${money(atRisk)}`);

  const pw = await prisma.withdrawal.findMany({
    where: { wallet_type: 'PRINCIPAL' },
    select: { id: true, user_id: true, status: true, requested_amount: true, created_at: true },
    orderBy: { created_at: 'asc' },
  });
  const byStatus = {};
  const early = [];
  for (const w of pw) {
    byStatus[w.status] = byStatus[w.status] || { n: 0, sum: new Decimal(0) };
    byStatus[w.status].n += 1;
    byStatus[w.status].sum = byStatus[w.status].sum.add(w.requested_amount);
    const u = byUser.get(w.user_id);
    if (u && w.created_at < u.lockEnd) early.push({ ...w, lockEnd: u.lockEnd });
  }
  console.log('\nPRINCIPAL withdrawals by status:');
  for (const [s, v] of Object.entries(byStatus)) console.log(`  ${s}: ${v.n}  ₹${money(v.sum)}`);

  console.log(`\nPRINCIPAL withdrawals filed INSIDE the member's ${LOCK_DAYS} days: ${early.length}`);
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(early.map((w) => w.user_id))] } },
    select: { id: true, referral_code: true },
  });
  const code = new Map(users.map((u) => [u.id, u.referral_code]));
  const sums = {};
  for (const w of early) {
    sums[w.status] = (sums[w.status] || new Decimal(0)).add(w.requested_amount);
  }
  for (const [s, v] of Object.entries(sums)) console.log(`  ${s}: ₹${money(v)}`);
  for (const w of early.slice(-40)) {
    console.log(`  ${code.get(w.user_id) || w.user_id}  ${w.status.padEnd(9)} ₹${money(w.requested_amount).padStart(11)}  filed ${fmt(w.created_at)}  lock ends ${fmt(w.lockEnd)}`);
  }
  if (early.length > 40) console.log(`  (showing the latest 40 of ${early.length})`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
