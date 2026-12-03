/**
 * Require this FIRST in any test that loads a service from src/.
 *
 * src/config/database.js constructs the PrismaClient at module load and reads
 * DATABASE_URL to do it, so importing a service without one throws before a
 * single test runs. Prisma connects lazily, so a syntactically valid URL is
 * enough to construct the client — nothing here opens a socket, and no test in
 * this suite performs a query against it.
 *
 * The placeholder is forced, NOT defaulted. An earlier version wrote
 * `process.env.DATABASE_URL = process.env.DATABASE_URL || placeholder`, which
 * inverted the guarantee below: on any machine that already exports a real
 * DATABASE_URL — a shell sourced from the deploy env, a CI job with the
 * production secret attached — the suite would have pointed at the real
 * database instead of the dead port. Overwriting unconditionally is what makes
 * the guarantee hold everywhere rather than only on a clean laptop.
 *
 * If a test ever DOES reach the real client, that is a bug in the test: every
 * function under test takes its client as an argument precisely so it can be
 * stubbed. A connection attempt to 127.0.0.1:1 is the signal — it fails fast
 * and loudly rather than quietly succeeding against something real.
 */
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/unused_by_tests';

// Keep the client quiet and out of "development" logging during tests.
process.env.NODE_ENV = 'test';
