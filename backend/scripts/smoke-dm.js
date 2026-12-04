/**
 * Golden-path smoke test: signup -> login -> send DM -> receive (Socket.IO + HTTP fetch)
 *
 * Requires a running Orbit backend (or spawns one against local MongoDB + Redis).
 *
 * Usage (from backend/):
 *   ORBIT_URL=http://127.0.0.1:5001 node scripts/smoke-dm.js
 *
 * Or let the script spawn src/index.js against local MongoDB + Redis:
 *   MONGODB_URI=mongodb://127.0.0.1:27017/orbit_smoke \
 *   REDIS_URL=redis://127.0.0.1:6379 \
 *   JWT_SECRET=smoke_test_jwt_secret_minimum_32_characters_long \
 *   node scripts/smoke-dm.js --spawn
 */

import { io } from "socket.io-client";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const SPAWN_SERVER = process.argv.includes("--spawn");
const PORT = process.env.SMOKE_PORT || "5099";
const BASE_URL = (process.env.ORBIT_URL || `http://127.0.0.1:${SPAWN_SERVER ? PORT : (process.env.PORT || "5001")}`).replace(/\/$/, "");

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`SMOKE ASSERTION FAILED: ${msg}`);
  }
}

async function waitForHealth(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) {
        const body = await res.json();
        if (body?.status === "ok") return body;
      }
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}/health`);
}

async function jsonPost(path, body, token = null) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function jsonGet(path, token) {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function deleteAccount(token, password) {
  const res = await fetch(`${BASE_URL}/api/auth/delete-account`, {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ password }),
  });
  return res.status;
}

async function main() {
  let serverProc = null;
  let socketB = null;
  const createdAccounts = [];

  try {
    if (SPAWN_SERVER) {
      if (!process.env.MONGODB_URI && !process.env.DB_URI) {
        throw new Error("MONGODB_URI (or DB_URI) is required with --spawn");
      }
      serverProc = spawn(process.execPath, ["src/index.js"], {
        env: {
          ...process.env,
          NODE_ENV: "development",
          PORT,
          // Keep pre-strip validateEnv() satisfied until Cloudinary is removed in Step 4:
          CLOUDINARY_CLOUD_NAME: process.env.CLOUDINARY_CLOUD_NAME || "smoke_unused",
          CLOUDINARY_API_KEY: process.env.CLOUDINARY_API_KEY || "smoke_unused",
          CLOUDINARY_SECRET_KEY: process.env.CLOUDINARY_SECRET_KEY || "smoke_unused",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      serverProc.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
    }

    const health = await waitForHealth(BASE_URL);
    console.log("[smoke] /health OK:", JSON.stringify(health.services));

    const suffix = crypto.randomBytes(3).toString("hex");
    const password = `SmokeTest!${suffix}9`;
    const userA = {
      handle: `smka_${suffix}#TagA1`,
      email: `smka_${suffix}@example.com`,
      password,
    };
    const userB = {
      handle: `smkb_${suffix}#TagB1`,
      email: `smkb_${suffix}@example.com`,
      password,
    };

    // 1. Signup
    const upA = await jsonPost("/api/auth/signup", userA);
    assert(upA.status === 201 && upA.data?.data?.authToken, `Signup A failed: ${upA.status} ${JSON.stringify(upA.data)}`);
    createdAccounts.push({ token: upA.data.data.authToken, password });

    const upB = await jsonPost("/api/auth/signup", userB);
    assert(upB.status === 201 && upB.data?.data?.authToken, `Signup B failed: ${upB.status} ${JSON.stringify(upB.data)}`);
    createdAccounts.push({ token: upB.data.data.authToken, password });
    console.log("[smoke] 1/4 Signup passed for Alice and Bob");

    // 2. Login
    const inA = await jsonPost("/api/auth/login", { email: userA.email, password });
    assert(inA.status === 200 && inA.data?.data?.authToken, `Login A failed: ${inA.status}`);
    const tokenA = inA.data.data.authToken;
    const idA = inA.data.data.id;

    const inB = await jsonPost("/api/auth/login", { email: userB.email, password });
    assert(inB.status === 200 && inB.data?.data?.authToken, `Login B failed: ${inB.status}`);
    const tokenB = inB.data.data.authToken;
    const idB = inB.data.data.id;
    console.log("[smoke] 2/4 Login passed for Alice and Bob");

    // 3. Connect Bob's Socket.IO client & listen for newMessage
    socketB = io(BASE_URL, {
      auth: { token: tokenB },
      transports: ["websocket"],
      reconnection: false,
    });

    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Socket.IO connect timeout")), 8000);
      socketB.once("connect", () => { clearTimeout(t); resolve(); });
      socketB.once("connect_error", (err) => { clearTimeout(t); reject(err); });
    });

    const idempotencyKey = crypto.randomUUID();
    const receivedPromise = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Timed out waiting for Socket.IO newMessage")), 8000);
      socketB.on("newMessage", (msg, ack) => {
        if (typeof ack === "function") ack();
        if (msg?.idempotencyKey === idempotencyKey) {
          clearTimeout(t);
          resolve(msg);
        }
      });
    });

    // 4. Alice sends encrypted v3 DM payload to Bob
    const dmPayload = {
      idempotencyKey,
      v: 3,
      dh: Buffer.from("smoke-dh-pubkey-placeholder").toString("base64"),
      n: 0,
      pn: 0,
      ciphertext: Buffer.from("smoke-ciphertext-payload").toString("base64"),
      iv: Buffer.from("123456789012").toString("base64"),
      x3dh: {
        identityKey: Buffer.from("smoke-id-key").toString("base64"),
        ephemeralKey: Buffer.from("smoke-eph-key").toString("base64"),
        opkId: null,
      },
    };

    const sendRes = await jsonPost(`/api/message/send/${idB}`, dmPayload, tokenA);
    assert(sendRes.status === 201, `Send DM failed: ${sendRes.status} ${JSON.stringify(sendRes.data)}`);
    console.log("[smoke] 3/4 Send DM passed");

    const socketMsg = await receivedPromise;
    assert(socketMsg?.ciphertext === dmPayload.ciphertext, "Socket.IO received message ciphertext mismatch");

    // Verify HTTP history retrieval as Bob
    const histRes = await jsonGet(`/api/message/${idA}`, tokenB);
    assert(histRes.status === 200 && Array.isArray(histRes.data), `Get DM history failed: ${histRes.status}`);
    assert(histRes.data.some((m) => m.idempotencyKey === idempotencyKey), "Sent DM not returned in Bob's history");
    console.log("[smoke] 4/4 Receive DM (Socket.IO + HTTP fetch) passed");
  } finally {
    if (socketB) socketB.disconnect();
    for (const acc of createdAccounts) {
      await deleteAccount(acc.token, acc.password).catch(() => {});
    }
    if (serverProc) {
      serverProc.kill("SIGTERM");
    }
  }
}

main()
  .then(() => {
    console.log("SMOKE TEST PASSED");
    process.exit(0);
  })
  .catch((err) => {
    console.error("SMOKE TEST FAILED:", err);
    process.exit(1);
  });
