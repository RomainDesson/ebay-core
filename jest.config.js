/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  // HTTP server tests (supertest) need Node, not jsdom.
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.ts', '**/*.test.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
  },
};
