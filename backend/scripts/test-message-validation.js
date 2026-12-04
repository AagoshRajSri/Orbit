/**
 * Strict wire-format validation tests (Commit 9):
 *  1. Unit tests against exported DM messageSchema (v3 strict) & Nexus nexusMessageSchema (v4 strict).
 *  2. HTTP integration tests against a spawned local server verifying:
 *     - Plaintext payloads (text / image) rejected with 400
 *     - Legacy versions (v1 RSA-OAEP, v2 ECDH, missing/unknown v) rejected with 400
 *     - Unknown fields rejected with 400
 *     - Mixed plaintext + ciphertext rejected with 400 (NOT silently stripped)
 *     - Valid v3 DM payload accepted (201) and Nexus plaintext/unknown rejected (400)
 *
 * Forces local MongoDB/Redis (127.0.0.1) and ignores backend/.env.
 *
 * Usage (from backend/):
 *   node scripts/test-message-validation.js
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import os from "node:os";
import { messageSchema } from "../src/controllers/message.controller.js";
import { nexusMessageSchema } from "../src/controllers/nexus.controller.js";
import { publishBundleSchema } from "../src/controllers/prekey.controller.js";
import { registerDeviceSchema } from "../src/controllers/device.controller.js";
import { upsertVaultSchema } from "../src/controllers/keyVault.controller.js";

const LOCAL_MONGO_URI = "mongodb://127.0.0.1:27017/orbit_smoke";
const LOCAL_REDIS_URL = "redis://127.0.0.1:6379";

if (/mongodb\+srv|mongodb\.net/i.test(LOCAL_MONGO_URI)) {
  console.error("ABORT: refusing non-local Mongo URI");
  process.exit(2);
}

const PORT = "5097";
const BASE_URL = `http://127.0.0.1:${PORT}`;

const validV3 = {
  v: 3,
  ciphertext: Buffer.from("encrypted-ratchet-payload").toString("base64"),
  dh: Buffer.from("sender-dh-pubkey").toString("base64"),
  n: 0,
  pn: 0,
  iv: Buffer.from("123456789012").toString("base64"),
  x3dh: {
    identityKey: Buffer.from("ik").toString("base64"),
    ephemeralKey: Buffer.from("ek").toString("base64"),
    opkId: null,
  },
};

const validV4 = {
  v: 4,
  ciphertext: Buffer.from("encrypted-nexus-payload").toString("base64"),
  iv: Buffer.from("123456789012").toString("base64"),
  n: 1,
  sig: Buffer.from("ecdsa-sig").toString("base64"),
};

function runSchemaUnitTests() {
  // Valid envelopes
  assert.equal(messageSchema.safeParse(validV3).success, true, "Valid v3 DM envelope must pass");
  assert.equal(nexusMessageSchema.safeParse(validV4).success, true, "Valid v4 Nexus envelope must pass");

  // 1. Plaintext payloads rejected
  for (const payload of [
    { text: "hello world" },
    { image: "https://example.com/a.png" },
    { text: "hello", image: "data:image/png;base64,AAA" },
  ]) {
    assert.equal(messageSchema.safeParse(payload).success, false, `DM plaintext rejected: ${JSON.stringify(payload)}`);
    assert.equal(nexusMessageSchema.safeParse(payload).success, false, `Nexus plaintext rejected: ${JSON.stringify(payload)}`);
  }

  // 2. Legacy / unknown versions rejected
  for (const payload of [
    // v1 RSA-OAEP
    {
      v: 1,
      encryptedContent: "abc",
      encryptedKeyForReceiver: "k1",
      encryptedKeyForSender: "k2",
      iv: "iv",
    },
    // v2 ECDH
    {
      v: 2,
      ephemeralPublicKey: "eph",
      encryptedContent: "abc",
      aad: "aad",
      iv: "iv",
    },
    // Missing v
    {
      ciphertext: validV3.ciphertext,
      dh: validV3.dh,
      n: 0,
      pn: 0,
      iv: validV3.iv,
    },
    // Wrong version on DM (v4 instead of v3)
    { ...validV3, v: 4 },
    // Unknown version
    { ...validV3, v: 99 },
  ]) {
    assert.equal(messageSchema.safeParse(payload).success, false, `DM legacy/bad version rejected: v=${payload.v}`);
  }

  for (const payload of [
    { ...validV4, v: 2 },
    { ...validV4, v: 3 },
    { ciphertext: validV4.ciphertext, iv: validV4.iv, n: 1, sig: validV4.sig },
  ]) {
    assert.equal(nexusMessageSchema.safeParse(payload).success, false, `Nexus bad version rejected: v=${payload.v}`);
  }

  // 3. Unknown fields rejected (.strict())
  assert.equal(
    messageSchema.safeParse({ ...validV3, unexpectedField: "evil" }).success,
    false,
    "DM unknown top-level field must fail"
  );
  assert.equal(
    messageSchema.safeParse({
      ...validV3,
      x3dh: { ...validV3.x3dh, extraKey: "evil" },
    }).success,
    false,
    "DM unknown nested x3dh field must fail"
  );
  assert.equal(
    nexusMessageSchema.safeParse({ ...validV4, extra: 123 }).success,
    false,
    "Nexus unknown top-level field must fail"
  );

  // 4. Mixed plaintext + ciphertext rejected (never silently stripped)
  assert.equal(
    messageSchema.safeParse({ ...validV3, text: "leak" }).success,
    false,
    "DM mixed text+ciphertext must fail"
  );
  assert.equal(
    messageSchema.safeParse({ ...validV3, image: "leak.png" }).success,
    false,
    "DM mixed image+ciphertext must fail"
  );
  assert.equal(
    nexusMessageSchema.safeParse({ ...validV4, text: "leak" }).success,
    false,
    "Nexus mixed text+ciphertext must fail"
  );

  // 5. Max-length caps across message, nexus, prekey, device, and keyVault schemas
  assert.equal(messageSchema.safeParse({ ...validV3, ciphertext: "A".repeat(65537) }).success, false, "DM ciphertext cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, dh: "A".repeat(513) }).success, false, "DM dh cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, iv: "A".repeat(65) }).success, false, "DM iv cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, idempotencyKey: "A".repeat(129) }).success, false, "DM idempotencyKey cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, x3dh: { ...validV3.x3dh, identityKey: "A".repeat(513) } }).success, false, "DM x3dh.identityKey cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, x3dh: { ...validV3.x3dh, ephemeralKey: "A".repeat(513) } }).success, false, "DM x3dh.ephemeralKey cap enforced");
  assert.equal(messageSchema.safeParse({ ...validV3, x3dh: { ...validV3.x3dh, opkId: "A".repeat(129) } }).success, false, "DM x3dh.opkId cap enforced");

  assert.equal(nexusMessageSchema.safeParse({ ...validV4, ciphertext: "A".repeat(65537) }).success, false, "Nexus ciphertext cap enforced");
  assert.equal(nexusMessageSchema.safeParse({ ...validV4, iv: "A".repeat(65) }).success, false, "Nexus iv cap enforced");
  assert.equal(nexusMessageSchema.safeParse({ ...validV4, sig: "A".repeat(513) }).success, false, "Nexus sig cap enforced");

  const validBundle = {
    identityKey: "A".repeat(32),
    signingKey: "A".repeat(32),
    signedPrekey: "A".repeat(32),
    spkSignature: "A".repeat(32),
    oneTimePrekeys: [{ id: crypto.randomUUID(), publicKey: "A".repeat(32) }],
  };
  assert.equal(publishBundleSchema.safeParse(validBundle).success, true, "Valid prekey bundle passes");
  assert.equal(publishBundleSchema.safeParse({ ...validBundle, identityKey: "A".repeat(1025) }).success, false, "Prekey identityKey cap enforced");

  const validDevice = {
    deviceId: "device-1234567890",
    devicePublicKey: "A".repeat(32),
    deviceName: "Test Device",
    timestamp: new Date().toISOString(),
    attestation: "A".repeat(32),
  };
  assert.equal(registerDeviceSchema.safeParse(validDevice).success, true, "Valid device registration passes");
  assert.equal(registerDeviceSchema.safeParse({ ...validDevice, devicePublicKey: "A".repeat(1025) }).success, false, "Device publicKey cap enforced");
  assert.equal(registerDeviceSchema.safeParse({ ...validDevice, attestation: "A".repeat(1025) }).success, false, "Device attestation cap enforced");

  const validVault = {
    epoch: 1,
    counter: 1,
    eMEKEnvelope: { version: 1, epoch: 1, salt: "A".repeat(32), eMEK: "A".repeat(64), ts: Date.now() },
    signature: "A".repeat(64),
    deviceId: "device-1234567890",
  };
  assert.equal(upsertVaultSchema.safeParse(validVault).success, true, "Valid KeyVault payload passes");
  assert.equal(upsertVaultSchema.safeParse({ ...validVault, eMEKEnvelope: { ...validVault.eMEKEnvelope, eMEK: "A".repeat(4097) } }).success, false, "KeyVault eMEK cap enforced");
  assert.equal(upsertVaultSchema.safeParse({ ...validVault, extra: 1 }).success, false, "KeyVault unknown field rejected");

  console.log("[unit] Strict DM, Nexus, Prekey, Device, and KeyVault schema assertions passed");
}

async function waitForHealth(baseUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {
      // starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

async function postJson(url, body, token) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

async function main() {
  runSchemaUnitTests();

  let serverProc = null;
  const accounts = [];
  let createdNexusId = null;

  try {
    serverProc = spawn(process.execPath, ["src/index.js"], {
      env: {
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
        JWT_SECRET: crypto.randomBytes(32).toString("hex"),
        ALLOW_SIGNUP: "true",
        FRONTEND_URL: "http://127.0.0.1:5173",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

    await waitForHealth(BASE_URL);

    const suffix = crypto.randomBytes(3).toString("hex");
    const password = `MsgVal!${suffix}9`;
    const upA = await postJson(`${BASE_URL}/api/auth/signup`, {
      handle: `mva_${suffix}#TagA1`,
      email: `mva_${suffix}@example.com`,
      password,
    });
    assert.equal(upA.status, 201);
    const tokenA = upA.data.data.authToken;
    accounts.push({ token: tokenA, password });

    const upB = await postJson(`${BASE_URL}/api/auth/signup`, {
      handle: `mvb_${suffix}#TagB1`,
      email: `mvb_${suffix}@example.com`,
      password,
    });
    assert.equal(upB.status, 201);
    const idB = upB.data.data.id;
    accounts.push({ token: upB.data.data.authToken, password });

    // Create a nexus for Nexus strict validation HTTP checks
    const nxRes = await postJson(`${BASE_URL}/api/nexus/create`, { name: `mv_${suffix}` }, tokenA);
    assert.equal(nxRes.status, 201, `Nexus create failed: ${nxRes.status}`);
    const nexusId = nxRes.data._id;
    createdNexusId = nexusId;

    // HTTP rejections for DM
    for (const [label, badBody] of [
      ["DM plaintext", { text: "hello" }],
      ["DM v1 legacy", { v: 1, encryptedContent: "x", encryptedKeyForReceiver: "k1", encryptedKeyForSender: "k2", iv: "iv" }],
      ["DM v2 legacy", { v: 2, ephemeralPublicKey: "e", encryptedContent: "x", aad: "a", iv: "iv" }],
      ["DM unknown field", { ...validV3, evilExtra: true }],
      ["DM mixed text+ciphertext", { ...validV3, text: "sneaky" }],
      ["DM mixed image+ciphertext", { ...validV3, image: "sneaky.png" }],
      ["DM over-cap ciphertext", { ...validV3, ciphertext: "A".repeat(65537) }],
      ["DM over-cap dh", { ...validV3, dh: "A".repeat(513) }],
      ["DM over-cap iv", { ...validV3, iv: "A".repeat(65) }],
    ]) {
      const r = await postJson(`${BASE_URL}/api/message/send/${idB}`, badBody, tokenA);
      assert.equal(r.status, 400, `${label}: expected 400, got ${r.status} (${JSON.stringify(r.data)})`);
      assert.equal(r.data?.error?.code, "VALIDATION_ERROR", `${label}: expected VALIDATION_ERROR`);
    }

    // HTTP rejections for Nexus
    for (const [label, badBody] of [
      ["Nexus plaintext", { text: "hello nexus" }],
      ["Nexus legacy v2", { ...validV4, v: 2 }],
      ["Nexus unknown field", { ...validV4, unexpected: 1 }],
      ["Nexus mixed text+ciphertext", { ...validV4, text: "sneaky" }],
    ]) {
      const r = await postJson(`${BASE_URL}/api/nexus/${nexusId}/send`, badBody, tokenA);
      assert.equal(r.status, 400, `${label}: expected 400, got ${r.status} (${JSON.stringify(r.data)})`);
      assert.equal(r.data?.error?.code, "VALIDATION_ERROR", `${label}: expected VALIDATION_ERROR`);
    }

    // Valid v3 DM & v4 Nexus still succeed
    const okDm = await postJson(`${BASE_URL}/api/message/send/${idB}`, validV3, tokenA);
    assert.equal(okDm.status, 201, `Valid v3 DM expected 201, got ${okDm.status}`);

    const okNx = await postJson(`${BASE_URL}/api/nexus/${nexusId}/send`, validV4, tokenA);
    assert.equal(okNx.status, 201, `Valid v4 Nexus expected 201, got ${okNx.status}`);

    console.log("MESSAGE STRICT VALIDATION TESTS PASSED");
  } finally {
    if (createdNexusId && accounts[0]?.token) {
      await fetch(`${BASE_URL}/api/nexus/${createdNexusId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${accounts[0].token}` },
      }).catch(() => {});
    }
    for (const acc of accounts) {
      await fetch(`${BASE_URL}/api/auth/delete-account`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${acc.token}` },
        body: JSON.stringify({ password: acc.password }),
      }).catch(() => {});
    }
    if (serverProc && !serverProc.killed) {
      serverProc.kill("SIGTERM");
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("MESSAGE VALIDATION TESTS FAILED:", err);
    process.exit(1);
  });
