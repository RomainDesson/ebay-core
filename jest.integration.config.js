/** Integration tests against a real Postgres: `npm run test:integration` (never run by `npm test`). */
const base = require('./jest.config');

module.exports = {
  testEnvironment: base.testEnvironment,
  transform: base.transform,
  moduleNameMapper: base.moduleNameMapper,
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.integration.test.ts'],
  globalSetup: '<rootDir>/scripts/lib/integrationGlobalSetup.cjs',
  // One database, shared by every file: no parallel workers.
  maxWorkers: 1,
};
