#!/usr/bin/env node
/*
 * Refuse `prisma db push` against anything that is not obviously disposable.
 *
 * WHY THIS EXISTS. `db push` makes the database match schema.prisma. The
 * retired Future Stake tables and `Wallet.future_stake_balance` are
 * DELIBERATELY absent from that file while still present in the database — they
 * are the historical record of what the programme paid. Production deploys with
 * `prisma migrate deploy`, which never drops what a schema stops mentioning, so
 * the deploy path is safe. Two npm scripts are not.
 *
 * The exposure is worse than it looks: the runbook has operators putting a
 * PRODUCTION DATABASE_URL in their shell (and in backend/.env) to run the ROI
 * restore. One `npm run db:push` in that same directory afterwards silently
 * drops both tables and the column, with no backup and no audit row.
 *
 * ALLOWED: a localhost/127.0.0.1 database, or DEMO_MODE=true (the demo
 * deployment bootstraps a throwaway database on purpose).
 */

const url = process.env.DATABASE_URL || '';
const isDemo = String(process.env.DEMO_MODE || '').toLowerCase() === 'true';
const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(url);

if (isDemo || isLocal) {
  process.exit(0);
}

console.error('');
console.error('  REFUSING TO RUN `prisma db push`.');
console.error('');
console.error(`  DATABASE_URL does not point at localhost: ${url ? url.replace(/:[^:@/]*@/, ':***@') : '(unset)'}`);
console.error('');
console.error('  `db push` makes the database match schema.prisma, and this schema');
console.error('  deliberately omits the retired Future Stake tables and the');
console.error('  Wallet.future_stake_balance column that the database still holds.');
console.error('  Running it here would DROP them, permanently, with no audit row.');
console.error('');
console.error('  To change a real database, write a migration and use:');
console.error('      npx prisma migrate deploy');
console.error('');
console.error('  If you genuinely mean a throwaway database, set DEMO_MODE=true.');
console.error('');
process.exit(1);
