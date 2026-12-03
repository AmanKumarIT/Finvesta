/**
 * Runs SQL or a diagnostics script with the read-only database login.
 * SQL runs in a read-only transaction. The login URL is loaded from
 * ~/.tfg/readonly-db.env and kept out of logs.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENV_FILE = path.join(os.homedir(), '.tfg', 'readonly-db.env');

function loadReadonlyUrl() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error(`${ENV_FILE} not found — run scripts/create-readonly-db-role.js first`);
  }
  const line = fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/).find((l) => l.startsWith('TFG_READONLY_DATABASE_URL='));
  const url = line && line.slice('TFG_READONLY_DATABASE_URL='.length).trim();
  if (!url) throw new Error(`${ENV_FILE} has no TFG_READONLY_DATABASE_URL`);
  if (new URL(url).username !== 'claude_readonly') throw new Error('refusing: the stored login is not claude_readonly');
  return url;
}

function jsonSafe(_key, v) {
  if (typeof v === 'bigint') return v.toString();
  if (v && typeof v === 'object' && v.constructor && v.constructor.name === 'Decimal') return v.toString();
  return v;
}

async function runSql(sql) {
  // Pin a small pool; this login has CONNECTION LIMIT 3.
  const u = new URL(process.env.DATABASE_URL);
  u.searchParams.set('connection_limit', '1');
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient({ datasources: { db: { url: u.toString() } } });
  try {
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
      return tx.$queryRawUnsafe(sql);
    }, { timeout: 70000, maxWait: 10000 });
    for (const r of rows) console.log(JSON.stringify(r, jsonSafe));
    console.log(`(${rows.length} row${rows.length === 1 ? '' : 's'})`);
  } finally {
    await prisma.$disconnect();
  }
}

function runScript(name, args) {
  const dir = __dirname;
  const file = path.resolve(dir, name);
  if (path.dirname(file) !== dir || !file.endsWith('.js') || file === __filename) {
    throw new Error('run: give a .js file directly inside diagnostics/');
  }
  if (!fs.existsSync(file)) throw new Error(`run: ${name} not found in diagnostics/`);
  process.argv = [process.argv[0], file, ...args];
  require(file);
}

(async () => {
  process.env.DATABASE_URL = loadReadonlyUrl();
  process.env.PRISMA_CONNECTION_LIMIT = '2';
  const [mode, ...rest] = process.argv.slice(2);
  if (mode === 'sql' && rest.length) return runSql(rest.join(' '));
  if (mode === 'run' && rest.length) return runScript(rest[0], rest.slice(1));
  console.error('usage: node diagnostics/ro.js sql "SELECT ..." | node diagnostics/ro.js run <script.js> [args]');
  process.exitCode = 2;
})().catch((e) => {
  // Prisma errors can quote the datasource; never echo a connection string.
  console.error('FAILED:', String(e.message).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '<db-url>'));
  process.exitCode = 1;
});
