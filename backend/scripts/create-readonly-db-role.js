/**
 * Provisions the read-only diagnostics login or rotates its password.
 * The login has a three-connection limit and a 60-second statement timeout.
 * The generated URL is saved to ~/.tfg/readonly-db.env.
 *
 * From backend/:
 *   railway run -s Postgres -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/create-readonly-db-role.js'
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PrismaClient } = require('@prisma/client');

const ROLE = 'claude_readonly';
const OUT_FILE = path.join(os.homedir(), '.tfg', 'readonly-db.env');

(async () => {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) throw new Error('DATABASE_URL is not set — run it through `railway run -s Postgres` as shown above');
  const parsed = new URL(adminUrl);
  if (/\.railway\.internal$/.test(parsed.hostname)) {
    throw new Error('DATABASE_URL is the internal host (unreachable from a laptop) — use DATABASE_PUBLIC_URL as shown above');
  }

  const prisma = new PrismaClient({ datasources: { db: { url: adminUrl } } });
  try {
    const [{ db, version }] = await prisma.$queryRawUnsafe(
      `SELECT current_database() AS db, current_setting('server_version_num')::int AS version`
    );
    // Hex only, so it is safe inside the SQL literal below.
    const password = crypto.randomBytes(24).toString('hex');

    await prisma.$executeRawUnsafe(
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ROLE}') THEN
           CREATE ROLE ${ROLE} LOGIN;
         END IF;
       END $$`
    );
    await prisma.$executeRawUnsafe(
      `ALTER ROLE ${ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS ` +
      `CONNECTION LIMIT 3 PASSWORD '${password}'`
    );
    await prisma.$executeRawUnsafe(`ALTER ROLE ${ROLE} SET default_transaction_read_only = on`);
    await prisma.$executeRawUnsafe(`ALTER ROLE ${ROLE} SET statement_timeout = '60s'`);
    await prisma.$executeRawUnsafe(`ALTER ROLE ${ROLE} SET idle_in_transaction_session_timeout = '60s'`);
    await prisma.$executeRawUnsafe(`GRANT CONNECT ON DATABASE "${db}" TO ${ROLE}`);
    await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);

    if (version >= 140000) {
      // Built-in: SELECT on every table/view/sequence, present and future.
      await prisma.$executeRawUnsafe(`GRANT pg_read_all_data TO ${ROLE}`);
    } else {
      await prisma.$executeRawUnsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
      await prisma.$executeRawUnsafe(`GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);
      await prisma.$executeRawUnsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${ROLE}`);
      await prisma.$executeRawUnsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO ${ROLE}`);
    }

    // Prove what the login can and cannot do, from the server's own view.
    const [check] = await prisma.$queryRawUnsafe(`
      SELECT
        has_table_privilege('${ROLE}', '"User"', 'SELECT')        AS can_select_user,
        has_table_privilege('${ROLE}', '"Transaction"', 'SELECT') AS can_select_transaction,
        has_table_privilege('${ROLE}', '"Wallet"', 'INSERT')      AS can_insert_wallet,
        has_table_privilege('${ROLE}', '"Wallet"', 'UPDATE')      AS can_update_wallet,
        has_table_privilege('${ROLE}', '"Transaction"', 'DELETE') AS can_delete_transaction,
        has_schema_privilege('${ROLE}', 'public', 'CREATE')       AS can_create_in_public
    `);

    const roUrl = new URL(adminUrl);
    roUrl.username = ROLE;
    roUrl.password = password;
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, `TFG_READONLY_DATABASE_URL=${roUrl.toString()}\n`, { mode: 0o600 });

    console.log(`Postgres ${version} — database "${db}"`);
    console.log(`Login "${ROLE}" ready. Connection string written to ${OUT_FILE} (not printed).`);
    console.log('Privilege check:', check);
    const bad = check.can_insert_wallet || check.can_update_wallet || check.can_delete_transaction;
    if (bad || !check.can_select_user || !check.can_select_transaction) {
      console.error('Unexpected database privileges. Do not use this login. Contact the database administrator.');
      process.exitCode = 1;
    } else if (check.can_create_in_public) {
      console.log('Note: PUBLIC can create tables in schema public on this server (Postgres < 15 default); existing data stays read-only.');
    }
  } finally {
    await prisma.$disconnect();
  }
})().catch((e) => {
  console.error('FAILED:', e.message);
  process.exitCode = 1;
});
