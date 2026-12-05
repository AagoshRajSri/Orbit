/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
// @ts-nocheck

// 

// 

export default {
  packageManager: "pnpm",
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  inPlace: true,
  ignoreStatic: true,
  ignorePatterns: ["apps/**", "legacy/**", "learning/**", "model/**", "docs/**"],
  vitest: {
    configFile: "vitest.stryker.config.ts",
    related: false,
  },
  mutate: [
    "packages/core/src/**/*.ts",
    "!packages/core/src/index.ts",
    "!packages/core/src/testing.ts",
  ],
  reporters: ["clear-text", "progress-append-only"],
  coverageAnalysis: "perTest",
  concurrency: 8,
  timeoutMS: 20000,
};

