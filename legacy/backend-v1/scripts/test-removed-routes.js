/**
 * Verify all stripped routes return 404 (Commit 8).
 * Forces local MongoDB/Redis (127.0.0.1) and ignores backend/.env.
 *
 * Usage (from backend/):
 *   node scripts/test-removed-routes.js
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";

const LOCAL_MONGO_URI = "mongodb://127.0.0.1:27017/orbit_smoke";
const LOCAL_REDIS_URL = "redis://127.0.0.1:6379";

if (/mongodb\+srv|mongodb\.net/i.test(LOCAL_MONGO_URI)) {
  console.error("ABORT: refusing non-local Mongo URI");
  process.exit(2);
}

const PORT = "5098";
const BASE_URL = `http://127.0.0.1:${PORT}`;

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

async function main() {
  let serverProc = null;

  try {
    const childEnv = {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NODE_ENV: "development",
      PORT,
      DOTENV_CONFIG_PATH: os.devNull,
      MONGODB_URI: LOCAL_MONGO_URI,
      DB_URI: LOCAL_MONGO_URI,
      REDIS_URL: LOCAL_REDIS_URL,
      JWT_SECRET: "removed_routes_test_jwt_secret_32_chars_min",
      ALLOW_SIGNUP: "true",
      FRONTEND_URL: "http://127.0.0.1:5173",
    };

    let tempAccount = null;

    serverProc = spawn(process.execPath, ["src/index.js"], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

    await waitForHealth(BASE_URL);

    // Sign up temporary user so protected route prefixes (prekeys, message) hit 404 instead of 401
    const suffix = crypto.randomBytes(3).toString("hex");
    const password = `RemRoute!${suffix}9`;
    const upRes = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        handle: `rem_${suffix}#TagR1`,
        email: `rem_${suffix}@example.com`,
        password,
      }),
    });
    const upJson = await upRes.json();
    assert.equal(upRes.status, 201, `Temp signup failed: ${upRes.status}`);
    const authToken = upJson.data.authToken;
    tempAccount = { token: authToken, password };

    const removedEndpoints = [
      ["GET", "/api/starweave/challenge"],
      ["POST", "/api/starweave/enroll"],
      ["POST", "/api/starweave/login"],
      ["GET", "/api/auth/constellation/challenge"],
      ["POST", "/api/auth/constellation/signup"],
      ["POST", "/api/auth/constellation/login"],
      ["GET", "/api/auth/validate-handle?handle=test#tag1"],
      ["GET", "/api/auth/profile/000000000000000000000000"],
      ["GET", "/api/auth/contacts"],
      ["POST", "/api/auth/contacts"],
      ["GET", "/api/contacts/search?q=abc"],
      ["POST", "/api/contacts/request"],
      ["POST", "/api/prekeys/hybrid-bundle"],
      ["PATCH", "/api/message/000000000000000000000000"],
      ["GET", "/api/nexus/my"],
      ["POST", "/api/nexus/create"],
      ["POST", "/api/nexus/000000000000000000000000/send"],
      ["GET", "/api/nexus/000000000000000000000000/messages"],
    ];

    try {
      // Confirm /api/message/users is no longer a dedicated route (falls through to protected /:id -> 401 unauth)
      const msgUsersRes = await fetch(`${BASE_URL}/api/message/users`, {
        method: "GET",
        headers: { Authorization: "Bearer dummy-route-probe-token" },
      });
      assert.equal(msgUsersRes.status, 401, `Expected /api/message/users to hit protected /:id -> 401, got ${msgUsersRes.status}`);
      console.log("[shadow-check] GET /api/message/users -> falls through to protected /:id (401) OK");

      for (const [method, endpoint] of removedEndpoints) {
        const res = await fetch(`${BASE_URL}${endpoint}`, {
          method,
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: method === "GET" ? undefined : JSON.stringify({}),
        });
        assert.equal(
          res.status,
          404,
          `Expected ${method} ${endpoint} -> 404, got ${res.status}`
        );
        console.log(`[404-check] ${method} ${endpoint} -> 404 OK`);
      }

      console.log("REMOVED ROUTES 404 TEST PASSED");
    } finally {
      if (tempAccount) {
        await fetch(`${BASE_URL}/api/auth/delete-account`, {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${tempAccount.token}`,
          },
          body: JSON.stringify({ password: tempAccount.password }),
        }).catch(() => {});
      }
    }
  } finally {
    if (serverProc && !serverProc.killed) {
      serverProc.kill("SIGTERM");
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("REMOVED ROUTES 404 TEST FAILED:", err);
    process.exit(1);
  });
