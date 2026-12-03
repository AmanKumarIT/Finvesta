const EmbeddedPostgres = require('embedded-postgres').default;
const fs = require('fs');
const path = require('path');

// Port and data directory are overridable so this can run alongside another
// Postgres already holding 5432 (a system install, or a second checkout)
// instead of failing with "could not create any TCP/IP sockets". Defaults are
// unchanged, so the documented command still behaves exactly as before.
//   PG_PORT=55432 PG_DATA_DIR=./postgres-data-test node diagnostics/start-postgres.js
async function start() {
  const port = Number(process.env.PG_PORT) || 5432;
  const dataDir = process.env.PG_DATA_DIR || './postgres-data';

  console.log(`Starting embedded PostgreSQL on port ${port} (data: ${dataDir})...`);

  const isInitialized = fs.existsSync(path.join(dataDir, 'PG_VERSION'));

  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres123',
    port,
    persistent: true
  });
  
  if (!isInitialized) {
    console.log('Initializing database...');
    await pg.initialise();
  }
  
  await pg.start();
  
  if (!isInitialized) {
    await pg.createDatabase('mlm_platform');
  }
  
  console.log('PostgreSQL started successfully!');
  console.log(`Connection URL: postgresql://postgres:postgres123@localhost:${port}/mlm_platform`);
  console.log('\nPress Ctrl+C to stop the server');
  
  // Keep the process running
  process.on('SIGINT', async () => {
    console.log('\nStopping PostgreSQL...');
    await pg.stop();
    process.exit(0);
  });
}

start().catch(err => {
  console.error('Failed to start PostgreSQL:', err);
  process.exit(1);
});
