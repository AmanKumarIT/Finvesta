// Disposable UTF8 Postgres for verification scripts.
//
// The embedded cluster initialises with the host's Windows locale, which is
// WIN1252 here. Any row carrying a rupee sign then fails to insert with
// "character 0x20b9 of encoding UTF8 has no equivalent in WIN1252" — and the
// reset writes exactly such a row into every member's ledger. So the test
// database is created explicitly as UTF8/template0 rather than inheriting the
// cluster default.
//
//   node diagnostics/_start-test-pg.js          # start + create db, stay up
//   PG_PORT=55444 PG_DATA_DIR=./pg-test node diagnostics/_start-test-pg.js

const EmbeddedPostgres = require('embedded-postgres').default;
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PG_PORT) || 55444;
const DATA_DIR = process.env.PG_DATA_DIR || './postgres-data-verify';
const DB_NAME = process.env.PG_DB || 'verifydb';

async function main() {
  const initialized = fs.existsSync(path.join(DATA_DIR, 'PG_VERSION'));

  const pg = new EmbeddedPostgres({
    databaseDir: DATA_DIR,
    user: 'postgres',
    password: 'postgres123',
    port: PORT,
    persistent: true,
  });

  if (!initialized) {
    console.log(`[pg] initialising cluster in ${DATA_DIR}...`);
    await pg.initialise();
  }

  await pg.start();
  console.log(`[pg] started on ${PORT}`);

  // Create the database as UTF8 explicitly. template0 is required: template1
  // inherits the cluster encoding and CREATE DATABASE would refuse the change.
  const client = pg.getPgClient();
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB_NAME]);
    if (exists.rowCount === 0) {
      await client.query(
        `CREATE DATABASE "${DB_NAME}" WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`
      );
      console.log(`[pg] created UTF8 database "${DB_NAME}"`);
    } else {
      console.log(`[pg] database "${DB_NAME}" already exists`);
    }
    const enc = await client.query(
      'SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = $1',
      [DB_NAME]
    );
    console.log(`[pg] encoding: ${enc.rows[0].enc}`);
  } finally {
    await client.end();
  }

  console.log(`[pg] DATABASE_URL=postgresql://postgres:postgres123@localhost:${PORT}/${DB_NAME}`);
  console.log('[pg] ready — Ctrl+C to stop');

  process.on('SIGINT', async () => {
    await pg.stop();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error('[pg] failed:', e.message);
  process.exit(1);
});
