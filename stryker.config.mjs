/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */










export default {
  packageManager: "pnpm",
  plugins: ["@stryker-mutator/vitest-runner"],
  testRunner: "vitest",
  inPlace: true,
  incremental: true,
  incrementalFile: "reports/mutation/stryker-incremental.json",
  ignoreStatic: true,
  ignorePatterns: ["apps/**", "legacy/**", "learning/**", "model/**", "docs/**", "reports/**"],
  vitest: {
    configFile: "vitest.stryker.config.ts",
    related: false,
  },
  mutate: [
    "packages/core/src/pqxdh.ts",
    "packages/core/src/ratchet.ts",
    "packages/core/src/sealedBox.ts",
    "packages/core/src/contacts.ts",
    "packages/core/src/buffers.ts",
    "packages/core/src/receive.ts",
    "packages/core/src/outbound.ts",
    "packages/core/src/bundles.ts",
    "packages/core/src/identity.ts",
  ],
  reporters: ["clear-text", "json", "progress-append-only"],
  // Error-message strings & diagnostic text are equivalent mutants (domain-separation labels are verified byte-for-byte by vectors.test.ts & verify_vectors.py).
  mutator: {
    excludedMutations: ["StringLiteral"],
  },
  coverageAnalysis: "perTest",
  concurrency: 8,
  timeoutMS: 5000,
  timeoutFactor: 1.5,
};
