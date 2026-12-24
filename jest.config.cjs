/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: "node",
  extensionsToTreatAsEsm: [".ts"],
  moduleNameMapper: {
    "^(\\.{1,2}/.*)\\.js$": "$1",
    "^@prisma/client$": "<rootDir>/src/tests/__mocks__/prisma.ts",
    // pnpm hoists mime@2.x but send@0.19.2 (Express) needs mime@1.x (charsets/lookup)
    // while superagent (supertest) needs mime@2.x (getType). Use a shim with both APIs.
    "^mime$": "<rootDir>/src/tests/__mocks__/mime.cjs",
  },
  transform: {
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        useESM: true,
        tsconfig: "tsconfig.jest.json",
        diagnostics: { ignoreCodes: [151002] },
      },
    ],
  },
  setupFiles: ["<rootDir>/jest.setup.cjs"],
  testMatch: ["**/tests/**/*.test.ts", "**/src/**/*.test.ts", "**/{apilib,api,db}/__tests__/*.test.mjs"],
  // Some suites are written against a different test runner than the one
  // `npm test` uses (Jest): some target Bun's test runner (they import
  // 'bun:test' and/or call the ambient `mock.module()` API that Bun injects
  // globally), and others target Node's built-in `node:test` runner (they
  // import `test`/`describe` from 'node:test'). Jest cannot run either kind
  // ("Cannot find module 'bun:test'", "mock is not defined", "must contain
  // at least one test") when testMatch picks them up by filename. Excluding
  // them keeps `npm test` green without deleting the test source. The
  // node:test API integration suites listed below (including the apilib
  // suites) run via `npm run test:api`. The prismaScope suites below have
  // been ported to Jest and are intentionally not excluded.
  //
  // tests/multiVerifier.test.ts was previously excluded because it imported
  // 'bun:test' and used mock.module(). It has been ported to Jest ESM
  // (jest.unstable_mockModule + dynamic await import) in issue #1823 and
  // is no longer excluded.
  testPathIgnorePatterns: [
    "/node_modules/",
    // bun:test / mock.module()
    "<rootDir>/src/tests/privacy-logger.allowlist.test.ts",
    // node:test
    "<rootDir>/src/tests/apiKeyScopes.test.ts",
    // node:test API integration suites, run via `npm run test:api`
    "<rootDir>/api/__tests__/contract.test.mjs",
    "<rootDir>/api/__tests__/evidence.test.mjs",
    "<rootDir>/api/__tests__/onchain.flow.test.mjs",
    "<rootDir>/api/__tests__/expiry.test.mjs",
    "<rootDir>/api/__tests__/fail.test.mjs",
    "<rootDir>/apilib/__tests__/openapi.spec.test.mjs",
    "<rootDir>/api/__tests__/health.test.mjs",
    "<rootDir>/api/__tests__/lifecycle.snapshot.test.mjs",
    "<rootDir>/api/__tests__/pagination.test.mjs",
    "<rootDir>/api/__tests__/stats.test.mjs",
    "<rootDir>/api/__tests__/transactions.test.mjs",
    "<rootDir>/api/__tests__/validate.deadline.test.mjs",
    "<rootDir>/api/__tests__/validate.test.mjs",
    "<rootDir>/api/__tests__/vaults.test.mjs",
    "<rootDir>/api/__tests__/concurrency.test.mjs",
    "<rootDir>/api/__tests__/rateLimit.test.mjs",
    "<rootDir>/api/__tests__/cors.security.test.mjs",
    "<rootDir>/api/__tests__/vaults.amounts.test.mjs",
    "<rootDir>/api/__tests__/postgres.amounts.test.mjs",
    "<rootDir>/apilib/__tests__/amount.test.mjs",
    "<rootDir>/api/__tests__/errors.test.mjs",
    "<rootDir>/apilib/__tests__/query.test.mjs",
    "<rootDir>/api/__tests__/observability.test.mjs",
    "<rootDir>/apilib/__tests__/log.test.mjs",
    "<rootDir>/api/__tests__/vaults.create.test.mjs",
    "<rootDir>/apilib/__tests__/validation.test.mjs",
  ],
  moduleDirectories: ["node_modules", "<rootDir>/node_modules"],
  clearMocks: true,
};
