/** Integration tests against a real Postgres: `npm run test:integration` (never run by `npm test`). */
const base = require('./jest.config');

module.exports = {
  testEnvironment: base.testEnvironment,
  roots: base.roots,
  transform: base.transform,
  moduleNameMapper: base.moduleNameMapper,
  testMatch: ['**/*.integration.test.ts'],
  // One database, shared by every file: no parallel workers.
  maxWorkers: 1,
};
