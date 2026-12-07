// @ts-nocheck
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "packages/core/tests/**/*.test.ts",
    ],
    exclude: [
      "packages/core/tests/openssl_interop.test.ts",
      "packages/core/tests/properties.test.ts",
    ],
    environment: "node",
    pool: "threads",
    teardownTimeout: 2000,
    testTimeout: 10_000,
    passWithNoTests: false,
  },
});

