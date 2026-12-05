// Jest globalSetup of the integration tests: refuses any non-disposable database before a test
// (and its Prisma client) exists, even when Jest is run without scripts/integration.mjs.
const { assertDisposableDatabase } = require('./disposableDatabase.cjs');

module.exports = async () => {
  assertDisposableDatabase(
    process.env.INTEGRATION_DATABASE_URL,
    process.env.ALLOW_DISPOSABLE_DB_WIPE,
  );
};
