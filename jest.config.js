/** @type {import('jest').Config} */
module.exports = {
  // HTTP server tests (supertest) need Node, not jsdom.
  testEnvironment: 'node',
  roots: ['<rootDir>/src', '<rootDir>/scripts', '<rootDir>/deploy'],
  testMatch: ['**/__tests__/**/*.ts', '**/*.test.ts'],
  // Integration tests need a database: `npm run test:integration`.
  testPathIgnorePatterns: ['/node_modules/', '\\.integration\\.test\\.ts$'],
  // TypeScript 7 has no JS API, so ts-jest cannot run: swc only transpiles,
  // type checking is done by `npm run typecheck` (tsc).
  transform: {
    '^.+\\.ts$': [
      '@swc/jest',
      {
        jsc: { parser: { syntax: 'typescript' }, target: 'es2022' },
        module: { type: 'commonjs' },
      },
    ],
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/logging/testLogger.ts',
    '!src/http/app/testRoutes.ts',
    '!src/testing/**',
    '!src/generated/**',
  ],
  // CI fails below 100 % coverage.
  coverageThreshold: { global: { statements: 100, branches: 100, functions: 100, lines: 100 } },
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
};
