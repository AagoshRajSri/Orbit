/**
 * Verify fail-closed startup environment validation:
 *  - Missing JWT_SECRET / CONSTELLATION_PEPPER must fail
 *  - Missing or non-strict ALLOW_SIGNUP must fail ("true"/"false" only)
 *  - Valid "true"/"false" passes
 *  - Spawning src/index.js without JWT_SECRET exits non-zero
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateEnv, parseAllowSignup } from "../src/lib/env.js";

const validBase = {
  NODE_ENV: "development",
  MONGODB_URI: "mongodb://127.0.0.1:27017/orbit_smoke",
  JWT_SECRET: "test_jwt_secret_minimum_32_characters_long",
  CONSTELLATION_PEPPER: "test_constellation_pepper_32_chars_minimum",
  CLOUDINARY_CLOUD_NAME: "test_unused",
  CLOUDINARY_API_KEY: "test_unused",
  CLOUDINARY_SECRET_KEY: "test_unused",
  ALLOW_SIGNUP: "true",
};

// 1. Valid configurations
assert.deepEqual(validateEnv(validBase), { allowSignup: true });
assert.deepEqual(validateEnv({ ...validBase, ALLOW_SIGNUP: "false" }), { allowSignup: false });
assert.equal(parseAllowSignup("true"), true);
assert.equal(parseAllowSignup("false"), false);

// 2. Missing JWT_SECRET must fail
assert.throws(
  () => validateEnv({ ...validBase, JWT_SECRET: "" }),
  /JWT_SECRET/
);
const { JWT_SECRET: _omitJwt, ...withoutJwt } = validBase;
assert.throws(() => validateEnv(withoutJwt), /JWT_SECRET/);

// 3. Missing CONSTELLATION_PEPPER must fail while Constellation is active
const { CONSTELLATION_PEPPER: _omitPepper, ...withoutPepper } = validBase;
assert.throws(() => validateEnv(withoutPepper), /CONSTELLATION_PEPPER/);

// 4. Strict ALLOW_SIGNUP enforcement ("true"/"false" only)
for (const bad of [undefined, "", "1", "0", "yes", "no", "TRUE", "False"]) {
  assert.throws(
    () => validateEnv({ ...validBase, ALLOW_SIGNUP: bad }),
    /ALLOW_SIGNUP/
  );
}

// 5. Subprocess smoke check: src/index.js refuses to boot without JWT_SECRET
const { JWT_SECRET: _omitted, ...spawnBase } = validBase;
const res = spawnSync(process.execPath, ["src/index.js"], {
  cwd: path.resolve(import.meta.dirname, ".."),
  env: {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    ...spawnBase,
    JWT_SECRET: "",
  },
  encoding: "utf8",
  timeout: 10_000,
});
assert.notEqual(res.status, 0, "Expected src/index.js to exit non-zero without JWT_SECRET");
assert.match(res.stderr + res.stdout, /JWT_SECRET/, "Expected error mentioning JWT_SECRET");

// 6. Subprocess smoke check: src/index.js refuses bad ALLOW_SIGNUP
const badSignup = spawnSync(process.execPath, ["src/index.js"], {
  cwd: path.resolve(import.meta.dirname, ".."),
  env: {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    ...validBase,
    ALLOW_SIGNUP: "maybe",
  },
  encoding: "utf8",
  timeout: 10_000,
});
assert.notEqual(badSignup.status, 0, "Expected src/index.js to exit non-zero on invalid ALLOW_SIGNUP");
assert.match(badSignup.stderr + badSignup.stdout, /ALLOW_SIGNUP/, "Expected error mentioning ALLOW_SIGNUP");

console.log("ENV CONFIG TESTS PASSED");
