import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { connectWs } from "./wsTestPeer.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { Pool } from "pg";
import { createPrivateKey, createHash, randomBytes, sign, type KeyObject } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveLongTermIdentity, ed25519FromSeed, ed25519Sign, encodePrekeyBundle, generatePrekeyBundle } from "@orbit/core";
import { Redis } from "ioredis";
import { startRelay } from "../src/main.js";
import { FileTier1SecretStore, HttpDirectoryClient } from "../../../packages/client-sdk/src/index.js";
import { assertBundleMatchesInvite } from "../../../packages/client-sdk/src/invites.js";
import { buildOwnerAuthTranscript, encodeRelayFrame, RELAY_AUTH_MODE, RELAY_ERROR_CODE, RELAY_OPCODE } from "@orbit/relay-protocol";
import {
  DirectoryHttpHandler,
  directoryMutationTranscript,
  DirectoryTokenVerifier,
  InMemoryDirectoryStore,
  PostgresDirectoryStore,
  RedisRelayQueue,
  startOrphanReaper,
  verifyRedisNoEviction,
} from "../src/index.js";

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error) reject(error); else resolve(); });
  });
  if (!address || typeof address === "string") throw new Error("No loopback TCP port");
  return address.port;
}

function runCli(env: NodeJS.ProcessEnv, args: string[], input = ""): Promise<string> {
  const entry = fileURLToPath(new URL("../../cli/dist/main.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env, timeout: 20_000 });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(output.trim());
      else reject(new Error(`CLI ${args[0] ?? ""} failed (${String(code)}): ${errors.trim()}`));
    });
    child.stdin.end(input);
  });
}

function signDirAction(privateKey: KeyObject, action: string, inboxHex: string): string {
  return sign(null, Buffer.from(`Orbit-Dir-${action}-v1|${inboxHex}`, "utf8"), privateKey).toString("hex");
}

function signedMutation(
  key: KeyObject,
  action: string,
  inboxHex: string,
  body: Record<string, unknown>,
  target = ""
): string {
  return JSON.stringify({
    ...body,
    ownerSigHex: sign(null, directoryMutationTranscript(action, inboxHex, body, target), key).toString("hex"),
  });
}

function solveHttpPow(destInboxHex: string, powMacHex: string, difficulty: number): string {
  for (let n = 0; n < 500_000; n += 1) {
    const digest = createHash("sha256")
      .update(`Orbit-HTTP-PoW-Sol-v1|${powMacHex}|${destInboxHex}|${String(n)}`)
      .digest();
    let bits = 0;
    for (const byte of digest) {
      if (byte === 0) bits += 8;
      else {
        bits += Math.clz32(byte) - 24;
        break;
      }
    }
    if (bits >= difficulty) return String(n);
  }
  throw new Error("HTTP PoW solve exceeded limit");
}

const REDIS_URL = process.env.ORBIT_TEST_REDIS_URL ?? "redis://127.0.0.1:6379";
let redisAvailable = false;
let redisClient: Redis | null = null;

beforeAll(async () => {
  try {
    const c = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 800, maxRetriesPerRequest: 1, retryStrategy: () => null });
    c.on("error", () => undefined);
    await c.connect();
    await c.ping();
    redisClient = c;
    redisAvailable = true;
  } catch {
    redisAvailable = false;
  }
});

afterAll(async () => {
  if (redisClient) {
    await redisClient.quit();
    redisClient = null;
  }
});

describe("P3b Relay Milestone 2: Redis Lua Queue + Orphan Reaper & Directory API", () => {
  it("Redis Lua queue: noeviction check, partitioned quotas, 64 in-flight FIFO & multi-instance chaos reaper (#11, #12, #14, #21)", async (ctx) => {
    if (!redisAvailable || !redisClient) {
      if (process.env.CI) throw new Error("Redis is required in CI");
      ctx.skip();
      return;
    }

    const validConfig = new Map([["save", ""], ["appendonly", "no"], ["maxmemory", "1024"], ["maxmemory-policy", "noeviction"]]);
    for (const [key, invalidValue] of [["save", "900 1"], ["appendonly", "yes"], ["maxmemory", "0"], ["maxmemory-policy", "allkeys-lru"]] as const) {
      await expect(verifyRedisNoEviction({
        config: (_command, configKey) => Promise.resolve([configKey, key === configKey ? invalidValue : validConfig.get(String(configKey))]),
      })).rejects.toThrow(`Redis CONFIG ${key}`);
    }
    await verifyRedisNoEviction(redisClient);
    const prefix = `orbit:test:${randomBytes(4).toString("hex")}`;
    const qA = new RedisRelayQueue(redisClient, {
      keyPrefix: prefix,
      maxInboxMsgs: 100,
      maxInboxBytes: 1024 * 1024,
      requestSubQuotaMsgs: 2,
      requestSubQuotaBytes: 1024,
      maxGlobalBytes: 512 * 1024,
      maxDedupePerInbox: 200,
      maxInFlightPerInbox: 64,
      claimLeaseMs: 200,
    });
    const qB = new RedisRelayQueue(redisClient, {
      keyPrefix: prefix,
      maxInboxMsgs: 100,
      maxInboxBytes: 1024 * 1024,
      requestSubQuotaMsgs: 2,
      requestSubQuotaBytes: 1024,
      maxGlobalBytes: 512 * 1024,
      maxDedupePerInbox: 200,
      maxInFlightPerInbox: 64,
      claimLeaseMs: 200,
    });

    await qA.registerHeartbeat("instance-a", 1_700_000_000_000);
    const inbox = "aa".repeat(16);
    const payload = new Uint8Array([1, 2, 3, 4]);

    // Fill request_token sub-quota (2 msgs) -> 3rd request_token rejected, delivery_token still succeeds
    for (let i = 0; i < 2; i += 1) {
      const r = await qA.enqueue({
        envelopeIdHex: `1${String(i)}`.padStart(32, "0"),
        destInboxHex: inbox,
        authMode: RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW,
        cryptoVersion: 1,
        sealedPayload: payload,
        nowMs: 1_700_000_000_000 + i,
      });
      expect(r.ok).toBe(true);
    }
    const reqBlocked = await qA.enqueue({
      envelopeIdHex: "19".padStart(32, "0"),
      destInboxHex: inbox,
      authMode: RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW,
      cryptoVersion: 1,
      sealedPayload: payload,
      nowMs: 1_700_000_000_005,
    });
    expect(reqBlocked).toEqual({ ok: false, errorCode: RELAY_ERROR_CODE.QUEUE_FULL, retryAfterMs: 5000 });

    const delivOk = await qA.enqueue({
      envelopeIdHex: "20".padStart(32, "0"),
      destInboxHex: inbox,
      authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
      cryptoVersion: 1,
      sealedPayload: new Uint8Array([9, 9, 9, 9]),
      nowMs: 1_700_000_000_010,
    });
    expect(delivOk.ok).toBe(true);

    // A separate worker claims all three. Kill it without running cleanup.
    const worker = spawn(process.execPath, ["--input-type=module", "-e", `
      import { Redis } from "ioredis";
      import { RedisRelayQueue } from "./dist/redisQueue.js";
      const redis = new Redis(process.env.ORBIT_TEST_REDIS_URL);
      const queue = new RedisRelayQueue(redis, { keyPrefix: process.env.ORBIT_TEST_PREFIX, claimLeaseMs: 200 });
      const batch = await queue.claimBatch(process.env.ORBIT_TEST_INBOX, "sess-crashed-A", 64, 1700000000020);
      console.log(JSON.stringify(batch.map(item => item.envelopeIdHex)));
    `], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      env: { ...process.env, ORBIT_TEST_REDIS_URL: REDIS_URL, ORBIT_TEST_PREFIX: prefix, ORBIT_TEST_INBOX: inbox },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const workerExit = new Promise<void>((resolve) => { worker.once("close", () => { resolve(); }); });
    try {
      const claimed = await new Promise<string>((resolve, reject) => {
        let output = "";
        worker.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes("\n")) resolve(output.trim());
        });
        worker.once("error", reject);
        worker.once("close", () => { reject(new Error("Queue worker exited before claiming")); });
      });
      expect(JSON.parse(claimed)).toEqual(["10", "11", "20"].map((id) => id.padStart(32, "0")));
    } finally {
      worker.kill("SIGKILL");
      await workerExit;
    }

    // Instance B reaper runs after lease expiry -> reclaims all 3 to head of pending in FIFO order
    const now = 1_700_000_000_300;
    const reaper = startOrphanReaper(qB, { intervalMs: 20, nowFn: () => now });
    await new Promise((r) => setTimeout(r, 60));
    reaper.stop();

    const claimedB = await qB.claimBatch(inbox, "sess-live-B", 64, now + 10);
    expect(claimedB.length).toBe(3);
    expect(claimedB[0]?.envelopeIdHex).toBe("10".padStart(32, "0"));
    expect(claimedB[1]?.envelopeIdHex).toBe("11".padStart(32, "0"));
    expect(claimedB[2]?.envelopeIdHex).toBe("20".padStart(32, "0"));

    for (const item of claimedB) {
      expect(await qB.ack(inbox, item.deliveryIdHex, "sess-live-B")).toBe(true);
    }
    expect((await qB.getInboxStats(inbox)).count).toBe(0);
    expect(await qB.getGlobalBytes()).toBe(0);
  });

  it("Directory HTTP API (#16, #17, #23): PoW register, bundle_seq, OTK pop vs last-resort, revoke, delete, rotate, <5ms cache-miss", async () => {
    const now = 1_700_000_000_000;
    const store = new InMemoryDirectoryStore();
    const verifier = new DirectoryTokenVerifier(store, 2000);
    const handler = new DirectoryHttpHandler({
      store,
      tokenVerifier: verifier,
      defaultPowDifficulty: 6,
      nowFn: () => now,
    });

    const httpServer = createServer((req, res) => {
      void handler.handle(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const base = `http://127.0.0.1:${String(addr.port)}`;

    try {
      const identity = deriveLongTermIdentity(randomBytes(32), { deviceId: 1 });
      const { publicBundle } = generatePrekeyBundle(identity, { nowMs: now });
      const owner = {
        rawPubHex: Buffer.from(identity.ikSigPub).toString("hex"),
        privateKey: createPrivateKey({
          key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), identity.ikSigPriv]),
          format: "der",
          type: "pkcs8",
        }),
      };
      const inboxHex = Buffer.from(identity.inboxId).toString("hex");
      const authPubHashHex = createHash("sha256").update(identity.ikSigPub).digest("hex");

      // A signed bundle proves key possession. It cannot prove who chose a random routing ID first.
      const victim = deriveLongTermIdentity(randomBytes(32), { deviceId: 1 });
      const squatIdentity = { ...identity, inboxId: victim.inboxId };
      const { publicBundle: squatBundle } = generatePrekeyBundle(squatIdentity, { nowMs: now });
      const victimHex = Buffer.from(victim.inboxId).toString("hex");
      const sq = handler.issuePowChallenge(victimHex);
      const register = (bundleHex: string, ownerSigHex: string, ikSigPubHex: string, ikDhPubHex: string) =>
        fetch(`${base}/v1/directory/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            inboxHex: victimHex, deviceId: 1, authPubHashHex, bundleHex, ownerSigHex, ikSigPubHex, ikDhPubHex,
            powEpochBucket: sq.powEpochBucket, challengeMacHex: sq.challengeMacHex,
            powNonce: solveHttpPow(victimHex, sq.challengeMacHex, sq.difficulty),
          }),
        });
      const ownerProof = signDirAction(owner.privateKey, "Register", `${victimHex}|${authPubHashHex}`);
      const ownerDhHex = Buffer.from(identity.ikDhPub).toString("hex");
      const invalidBinding = { ...squatBundle, idBindingSig: new Uint8Array(64) };
      expect((await register(Buffer.from(encodePrekeyBundle(invalidBinding)).toString("hex"),
        ownerProof, owner.rawPubHex, ownerDhHex)).status).toBe(400);
      const invalidSignature = { ...squatBundle, bundleSig: new Uint8Array(64) };
      expect((await register(Buffer.from(encodePrekeyBundle(invalidSignature)).toString("hex"),
        ownerProof, owner.rawPubHex, ownerDhHex)).status).toBe(400);
      expect((await register(Buffer.from(encodePrekeyBundle(squatBundle)).toString("hex"),
        ownerProof, owner.rawPubHex, ownerDhHex)).status).toBe(201);
      expect(await store.getInboxPin(victimHex)).toMatchObject({ ikSigPubHex: owner.rawPubHex, authPubHashHex });
      expect(() => { assertBundleMatchesInvite(squatBundle, {
        version: 1, inboxId: victim.inboxId, identity: victim, deliveryToken: randomBytes(32),
      }); }).toThrow(/does not match invite identity fingerprint/);

      // Register with stateless HMAC PoW
      const chRes = await fetch(`${base}/v1/directory/pow-challenge?inboxId=${inboxHex}`);
      expect(chRes.headers.get("cache-control")).toBe("no-store");
      const ch = (await chRes.json()) as { powEpochBucket: number; challengeMacHex: string; difficulty: number };
      const regNonce = solveHttpPow(inboxHex, ch.challengeMacHex, ch.difficulty);
      const regRes = await fetch(`${base}/v1/directory/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          ikDhPubHex: Buffer.from(identity.ikDhPub).toString("hex"),
          authPubHashHex,
          bundleHex: Buffer.from(encodePrekeyBundle(publicBundle)).toString("hex"),
          ownerSigHex: signDirAction(owner.privateKey, "Register", `${inboxHex}|${authPubHashHex}`),
          deviceId: 1,
          powEpochBucket: ch.powEpochBucket,
          challengeMacHex: ch.challengeMacHex,
          powNonce: regNonce,
        }),
      });
      expect(regRes.status).toBe(201);
      expect(regRes.headers.get("cache-control")).toBe("no-store");

      // Upload bundle seq=10, then reject stale seq=9
      const epkPubHex = "cc".repeat(32);
      const up1 = await fetch(`${base}/v1/directory/bundle`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "Bundle", inboxHex, {
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          bundleSeq: 10,
          epkId: 1,
          epkPubHex,
          epkExpiresAtMs: now + 86_400_000,
          epkRecordSeq: 10,
          payloadJson: { spkId: 1 },
        }),
      });
      expect(up1.status).toBe(200);
      const upStale = await fetch(`${base}/v1/directory/bundle`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "Bundle", inboxHex, {
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          bundleSeq: 9,
          epkId: 1,
          epkPubHex,
          epkExpiresAtMs: now + 86_400_000,
          epkRecordSeq: 9,
          payloadJson: { spkId: 1 },
        }),
      });
      expect(upStale.status).toBe(409);

      // Replenish OTKs & issue delivery + request tokens
      const repRes = await fetch(`${base}/v1/directory/otks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "Otks", inboxHex, {
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          otks: [1, 2].map((keyId) => ({ keyId, pubHex: "11".repeat(32), sigHex: "22".repeat(64) })),
          pqOtks: [{ keyId: 1, pubHex: "33".repeat(32), sigHex: "44".repeat(64) }],
        }),
      });
      expect(repRes.status).toBe(200);

      const delivToken = randomBytes(32);
      const reqToken = randomBytes(32);
      const delivHash = createHash("sha256").update(delivToken).digest("hex");
      const reqHash = createHash("sha256").update(reqToken).digest("hex");
      for (const [tokenHashHex, authMode] of [
        [delivHash, RELAY_AUTH_MODE.DELIVERY_TOKEN],
        [reqHash, RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW],
      ] as const) {
        const tokRes = await fetch(`${base}/v1/directory/tokens`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: signedMutation(owner.privateKey, "IssueToken", inboxHex, {
            inboxHex,
            ikSigPubHex: owner.rawPubHex,
            tokenHashHex,
            authMode,
            expiresAtMs: now + 86_400_000,
          }),
        });
        expect(tokRes.status).toBe(201);
      }

      // Invalid token -> 401
      const badFetch = await fetch(`${base}/v1/directory/bundle/${inboxHex}`, {
        headers: { "x-orbit-token": "ff".repeat(32) },
      });
      expect(badFetch.status).toBe(401);

      // Request-token caller gets last-resort only (no OTK) and requires PoW
      const reqNonce = solveHttpPow(inboxHex, ch.challengeMacHex, ch.difficulty);
      const reqFetch = await fetch(`${base}/v1/directory/bundle/${inboxHex}`, {
        headers: {
          "x-orbit-token": reqToken.toString("hex"),
          "x-orbit-pow-bucket": String(ch.powEpochBucket),
          "x-orbit-pow-mac": ch.challengeMacHex,
          "x-orbit-pow-nonce": reqNonce,
        },
      });
      expect(reqFetch.status).toBe(200);
      const reqBody = (await reqFetch.json()) as { otk?: unknown; pqOtk?: unknown };
      expect(reqBody.otk).toBeUndefined();
      expect(reqBody.pqOtk).toBeUndefined();

      // Non-consuming EPK endpoint
      const epkRes = await fetch(`${base}/v1/directory/envelope-key/${inboxHex}`, {
        headers: { "x-orbit-token": delivToken.toString("hex") },
      });
      expect(epkRes.status).toBe(200);
      expect(((await epkRes.json()) as { epkId: number }).epkId).toBe(1);

      // Delivery-token caller pops OTK & PQ-OTK atomically
      const delivFetch1 = await fetch(`${base}/v1/directory/bundle/${inboxHex}`, {
        headers: { "x-orbit-token": delivToken.toString("hex") },
      });
      const delivBody1 = (await delivFetch1.json()) as { otk?: { keyId: number }; pqOtk?: { keyId: number } };
      expect(delivBody1.otk?.keyId).toBe(1);
      expect(delivBody1.pqOtk?.keyId).toBe(1);

      // Discard the next response as if the connection were lost after the one-time key was popped.
      const discarded = await fetch(`${base}/v1/directory/bundle/${inboxHex}`, {
        headers: { "x-orbit-token": delivToken.toString("hex") },
      });
      expect(discarded.status).toBe(200);
      await discarded.body?.cancel();
      // Retry must not return either popped key.
      const delivFetch2 = await fetch(`${base}/v1/directory/bundle/${inboxHex}`, {
        headers: { "x-orbit-token": delivToken.toString("hex") },
      });
      const delivBody2 = (await delivFetch2.json()) as { otk?: unknown };
      expect(delivBody2.otk).toBeUndefined();

      // #23: token-cache-miss lookup latency benchmark (< 5 ms p99)
      const missLatencies: number[] = [];
      for (let i = 0; i < 50; i += 1) {
        verifier.clearCache();
        const t0 = performance.now();
        expect(await verifier.verifyToken(inboxHex, RELAY_AUTH_MODE.DELIVERY_TOKEN, delivToken, now)).toBe(true);
        missLatencies.push(performance.now() - t0);
      }
      missLatencies.sort((a, b) => a - b);
      const p99 = missLatencies[Math.floor(missLatencies.length * 0.99)] ?? 0;
      expect(p99).toBeLessThan(5);

      // Revoke token -> immediate verifier invalidation
      const revRes = await fetch(`${base}/v1/directory/tokens/${delivHash}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "RevokeToken", inboxHex, {
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
        }, delivHash),
      });
      expect(revRes.status).toBe(200);
      expect(await verifier.verifyToken(inboxHex, RELAY_AUTH_MODE.DELIVERY_TOKEN, delivToken, now)).toBe(false);

      // Rotate inbox -> epoch=2, old tokens revoked
      const newInboxHex = randomBytes(16).toString("hex");
      const rotRes = await fetch(`${base}/v1/directory/rotate-inbox`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "RotateInbox", inboxHex, {
          oldInboxHex: inboxHex,
          newInboxHex,
          ikSigPubHex: owner.rawPubHex,
        }),
      });
      expect(rotRes.status).toBe(200);
      expect(((await rotRes.json()) as { epoch: number }).epoch).toBe(2);
      expect(await verifier.verifyToken(inboxHex, RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW, reqToken, now)).toBe(false);

      // Delete inbox
      const delRes = await fetch(`${base}/v1/directory/inbox`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: signedMutation(owner.privateKey, "DeleteInbox", newInboxHex, {
          inboxHex: newInboxHex,
          ikSigPubHex: owner.rawPubHex,
        }),
      });
      expect(delRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => { httpServer.close(() => { resolve(); }); });
    }
  });

  it("refuses startup when Redis snapshot persistence is enabled", async (ctx) => {
    if (!redisClient) {
      if (process.env.CI) throw new Error("Redis is required in CI");
      ctx.skip();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "orbit-relay-tls-"));
    const key = join(dir, "key.pem");
    const cert = join(dir, "cert.pem");
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ed25519", "-nodes",
        "-subj", "/CN=localhost", "-keyout", key, "-out", cert, "-days", "1"], { stdio: "ignore" });
      await redisClient.config("SET", "save", "900 1");
      try {
        await expect(startRelay({
          PORT: "0",
          ORBIT_BIND_HOST: "127.0.0.1",
          ORBIT_RELAY_ORIGIN: "https://localhost",
          ORBIT_TLS_KEY_FILE: key,
          ORBIT_TLS_CERT_FILE: cert,
          ORBIT_REDIS_URL: REDIS_URL,
          ORBIT_DATABASE_URL: "postgresql://unused@127.0.0.1:1/unused",
        })).rejects.toThrow("Redis CONFIG save must be empty");
      } finally {
        await redisClient.config("SET", "save", "");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("runs PostgreSQL migrations, exchanges CLI messages over TLS, supersedes owners, and drains live traffic on SIGTERM", async (ctx) => {
    const url = process.env.ORBIT_TEST_DATABASE_URL;
    if (!url) {
      if (process.env.CI) throw new Error("PostgreSQL is required in CI");
      ctx.skip();
      return;
    }
    const schema = `orbit_test_${randomBytes(8).toString("hex")}`;
    const admin = new Pool({ connectionString: url, connectionTimeoutMillis: 2000 });
    const db = new Pool({ connectionString: url, options: `-c search_path=${schema}`, statement_timeout: 2000 });
    let created = false;
    try {
      try {
        await admin.query("SELECT 1");
      } catch (error) {
        if (process.env.CI) throw error;
        ctx.skip("PostgreSQL is unreachable");
        return;
      }
      await admin.query(`CREATE SCHEMA "${schema}"`);
      created = true;
      for (const migration of ["001_init.sql", "002_owner_auth_pin.sql"]) {
        await db.query(await readFile(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));
      }
      const store = new PostgresDirectoryStore({
        query: (sql, params) => db.query(sql, params ? [...params] : undefined),
      });
      const inboxHex = "aa".repeat(16);
      const nowMs = 1000;
      const pin = { deviceId: 1, ikSigPubHex: "bb".repeat(32), authPubHashHex: "cc".repeat(32) };
      expect(await store.registerInbox({ inboxHex, nowMs, ikDhPubHex: "dd".repeat(32), ...pin }))
        .toEqual({ ok: true, epoch: 1 });
      expect(await store.registerInbox({ inboxHex, nowMs, ikDhPubHex: "dd".repeat(32), ...pin, authPubHashHex: "ee".repeat(32) }))
        .toEqual({ ok: false, reason: "EXISTS" });
      expect(await store.getInboxPin(inboxHex)).toEqual(pin);
      expect(await store.upsertBundle({
        inboxHex, nowMs, bundleSeq: 1, epkId: 4_000_000_000, epkPubHex: "aa".repeat(32),
        epkExpiresAtMs: 5000, epkRecordSeq: 1, payloadJson: { v: 1 },
      })).toEqual({ ok: true });
      const key = (keyId: number) => ({ keyId, pubHex: "ab".repeat(32), sigHex: "cd".repeat(64) });
      await store.replenishOtks({ inboxHex, otks: [key(1), key(2), key(3)], pqOtks: [] });
      const locked = await db.connect();
      try {
        await locked.query("BEGIN");
        await locked.query("SELECT id FROM one_time_keys WHERE key_id = 1 FOR UPDATE");
        const fetched = await Promise.all([
          store.fetchBundle({ inboxHex, nowMs, popOneTimeKeys: true }),
          store.fetchBundle({ inboxHex, nowMs, popOneTimeKeys: true }),
        ]);
        expect(fetched.map((entry) => entry?.otk?.keyId).sort()).toEqual([2, 3]);
      } finally {
        await locked.query("ROLLBACK");
        locked.release();
      }
      expect((await store.fetchBundle({ inboxHex, nowMs, popOneTimeKeys: true }))?.otk?.keyId).toBe(1);
      expect((await store.fetchBundle({ inboxHex, nowMs, popOneTimeKeys: true }))?.otk).toBeUndefined();

      const rotatingToken = "ab".repeat(32);
      expect(await store.issueToken({
        inboxHex, tokenHashHex: rotatingToken, authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        nowMs, expiresAtMs: nowMs + 60_000,
      })).toBe(true);
      expect(await store.lookupToken(rotatingToken, nowMs)).toMatchObject({ inboxHex });
      if (process.env.ORBIT_BENCH_POSTGRES === "1") {
        const rawToken = randomBytes(32);
        const tokenHashHex = createHash("sha256").update(rawToken).digest("hex");
        const mode = RELAY_AUTH_MODE.DELIVERY_TOKEN;
        expect(await store.issueToken({ inboxHex, tokenHashHex, authMode: mode, nowMs, expiresAtMs: nowMs + 60_000 }))
          .toBe(true);
        const verifier = new DirectoryTokenVerifier(store);
        const samples: number[] = [];
        for (let i = 0; i < 1020; i += 1) {
          verifier.clearCache();
          const started = performance.now();
          const verified = await verifier.verifyToken(inboxHex, mode, rawToken, nowMs);
          const elapsed = performance.now() - started;
          expect(verified).toBe(true);
          if (i >= 20) samples.push(elapsed);
        }
        samples.sort((a, b) => a - b);
        const percentile = (p: number) => samples[Math.ceil(p * samples.length) - 1]?.toFixed(3);
        console.info(`PostgreSQL token-cache misses, n=1000, p50=${percentile(0.5) ?? "n/a"} ms, p95=${percentile(0.95) ?? "n/a"} ms, p99=${percentile(0.99) ?? "n/a"} ms`);
      }
      const newInboxHex = "ff".repeat(16);
      expect(await store.rotateInbox({ oldInboxHex: inboxHex, newInboxHex, nowMs })).toEqual({ ok: true, epoch: 2 });
      expect(await store.getInboxPin(inboxHex)).toBeNull();
      expect(await store.getInboxPin(newInboxHex)).toEqual(pin);
      expect(await store.lookupToken(rotatingToken, nowMs)).toBeNull();
      expect(await store.deleteInbox(newInboxHex, nowMs + 1)).toBe(true);
      expect(await store.getInboxPin(newInboxHex)).toBeNull();
      expect(await store.fetchBundle({ inboxHex: newInboxHex, nowMs, popOneTimeKeys: false })).toBeNull();

      if (redisAvailable) {
        const dir = await mkdtemp(join(tmpdir(), "orbit-relay-start-"));
        const port = await freeLoopbackPort();
        const origin = `https://127.0.0.1:${String(port)}`;
        const key = join(dir, "key.pem");
        const cert = join(dir, "cert.pem");
        try {
          execFileSync("openssl", ["req", "-x509", "-newkey", "ed25519", "-nodes",
            "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
            "-keyout", key, "-out", cert, "-days", "1"], { stdio: "ignore" });
          const scopedUrl = new URL(url);
          scopedUrl.searchParams.set("options", `-c search_path=${schema}`);
          const env = {
            PORT: String(port), ORBIT_BIND_HOST: "127.0.0.1", ORBIT_RELAY_ORIGIN: origin,
            ORBIT_TLS_KEY_FILE: key, ORBIT_TLS_CERT_FILE: cert, ORBIT_REDIS_URL: REDIS_URL,
            ORBIT_DATABASE_URL: scopedUrl.href,
          };
          const relay = await startRelay(env);
          const peers: Awaited<ReturnType<typeof connectWs>>[] = [];
          const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/main.js", import.meta.url))], {
            env: { ...process.env, ...env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
          });
          const exited = new Promise<number | null>((resolve) => { child.once("close", resolve); });
          try {
            const childPort = await new Promise<number>((resolve, reject) => {
              let output = "";
              child.stdout.on("data", (line: Buffer) => {
                output += line.toString();
                const match = /listening on port (\d+)/.exec(output);
                if (match) resolve(Number(match[1]));
              });
              child.once("error", reject);
              child.once("close", (code) => { reject(new Error(`Second relay exited before readiness (${String(code)})`)); });
            });
            const profile = (name: string) => ({
              ...process.env, ORBIT_RELAY_ORIGIN: origin, ORBIT_TLS_CA_FILE: cert,
              ORBIT_VAULT_FILE: join(dir, `${name}.vault`), ORBIT_VAULT_KEY: randomBytes(32).toString("hex"),
            });
            const alice = profile("alice");
            const bob = profile("bob");
            const [aliceInbox, bobInbox] = await Promise.all([runCli(alice, ["init"]), runCli(bob, ["init"])]);
            expect(aliceInbox).toMatch(/^[a-f0-9]{32}$/);
            expect(bobInbox).toMatch(/^[a-f0-9]{32}$/);
            expect(bobInbox).not.toBe(aliceInbox);
            const [aliceInvite, bobInvite] = await Promise.all([runCli(alice, ["invite"]), runCli(bob, ["invite"])]);
            await Promise.all([runCli(alice, ["accept", "bob"], bobInvite), runCli(bob, ["accept", "alice"], aliceInvite)]);
            const ca = await readFile(cert);
            const aliceStore = await FileTier1SecretStore.open(
              alice.ORBIT_VAULT_FILE, Buffer.from(alice.ORBIT_VAULT_KEY, "hex"),
            );
            const httpDirectory = new HttpDirectoryClient({ origin, store: aliceStore, tlsCa: ca });
            const bobContact = await aliceStore.getContact("bob");
            if (!bobContact?.deliveryToken) throw new Error("Missing pinned contact or delivery token");
            expect(await httpDirectory.fetchEpk(bobContact.inboxId, bobContact.deliveryToken)).toMatchObject({
              inboxId: bobContact.inboxId, epkId: bobContact.latestBundle?.epkId,
            });
            await runCli(alice, ["send", "bob"], "hello from Alice");
            expect(await runCli(bob, ["receive"])).toBe(JSON.stringify({ from: "alice", text: "hello from Alice" }));
            await runCli(bob, ["send", "alice"], "reply from Bob");
            expect(await runCli(alice, ["receive"])).toBe(JSON.stringify({ from: "bob", text: "reply from Bob" }));

            const bobStore = await FileTier1SecretStore.open(
              bob.ORBIT_VAULT_FILE, Buffer.from(bob.ORBIT_VAULT_KEY, "hex"),
            );
            const bobDirectory = new HttpDirectoryClient({ origin, store: bobStore, tlsCa: ca });
            await bobDirectory.revokeDeliveryToken(bobContact.deliveryToken);
            await expect(httpDirectory.fetchBundle(bobContact.inboxId, bobContact.deliveryToken)).rejects.toThrow("HTTP 401");
            if (!redisClient) throw new Error("Missing Redis connection");
            const deliveryQueue = new RedisRelayQueue(redisClient);
            await expect.poll(async () => (await deliveryQueue.getInboxStats(aliceInbox)).count).toBe(0);
            await expect.poll(async () => (await deliveryQueue.getInboxStats(bobInbox)).count).toBe(0);

            const openPeer = async (port: number, kind: "owner" | "send") => {
              const peer = await connectWs(`wss://127.0.0.1:${String(port)}/v1/ws/${kind}`, { ca, servername: "localhost" });
              peers.push(peer);
              return peer;
            };
            const authKey = ed25519FromSeed(Uint8Array.from(randomBytes(32)));
            const inboxId = randomBytes(16);
            const liveInbox = inboxId.toString("hex");
            const token = randomBytes(32);
            const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
            await store.registerInbox({
              ...pin, inboxHex: liveInbox, nowMs: Date.now(), ikDhPubHex: "dd".repeat(32),
              authPubHashHex: hash(authKey.pub),
            });
            await store.issueToken({
              inboxHex: liveInbox, tokenHashHex: hash(token), authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
              nowMs: Date.now(), expiresAtMs: Date.now() + 60_000,
            });
            const owner = async (port: number) => {
              const peer = await openPeer(port, "owner");
              const challenge = await peer.nextFrame();
              if (challenge.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("Missing owner challenge");
              const fields = { inboxId, deviceId: 1, clientTsMs: Date.now(), hasTlsExporter: false, tlsExporter: new Uint8Array(32) };
              peer.ws.send(encodeRelayFrame({
                ...fields, opcode: RELAY_OPCODE.AUTH_RESPONSE, requestId: 1, authPub: authKey.pub,
                authSig: ed25519Sign(buildOwnerAuthTranscript({
                  ...fields, nonce: challenge.nonce, serverTsMs: challenge.serverTsMs, dialedOrigin: challenge.relayOrigin,
                }), authKey.priv),
              }));
              expect(await peer.nextFrame()).toMatchObject({ opcode: RELAY_OPCODE.AUTH_OK });
              return peer;
            };
            const wrongExporter = await openPeer(relay.port, "owner");
            const challenge = await wrongExporter.nextFrame();
            if (challenge.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("Missing TLS challenge");
            const exporterFields = {
              inboxId, deviceId: 1, clientTsMs: Date.now(), hasTlsExporter: true, tlsExporter: randomBytes(32),
            };
            wrongExporter.ws.send(encodeRelayFrame({
              ...exporterFields, opcode: RELAY_OPCODE.AUTH_RESPONSE, requestId: 1, authPub: authKey.pub,
              authSig: ed25519Sign(buildOwnerAuthTranscript({
                ...exporterFields, nonce: challenge.nonce, serverTsMs: challenge.serverTsMs, dialedOrigin: challenge.relayOrigin,
              }), authKey.priv),
            }));
            expect(await wrongExporter.nextFrame()).toMatchObject({ errorCode: RELAY_ERROR_CODE.UNAUTHORIZED });
            wrongExporter.ws.close();
            const first = await owner(relay.port);
            const sender = await openPeer(childPort, "send");
            await sender.nextFrame();
            const send = (requestId: number, envelopeId: Uint8Array) => {
              sender.ws.send(encodeRelayFrame({
                opcode: RELAY_OPCODE.SEND, requestId, envelopeId, destInboxId: inboxId, token,
                authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN, cryptoVersion: 1, sealedPayload: Uint8Array.of(42),
              }));
              return sender.nextFrame();
            };
            const envelopeId = randomBytes(16);
            expect(await send(2, envelopeId)).toMatchObject({ opcode: RELAY_OPCODE.RELAY_ACCEPT_ACK });
            const original = await first.nextFrame();
            if (original.opcode !== RELAY_OPCODE.DELIVER) throw new Error("Missing original delivery");
            const second = await owner(childPort);
            expect(await first.closed).toBe(4001);
            const redelivery = await second.nextFrame();
            expect(redelivery).toMatchObject({ opcode: RELAY_OPCODE.DELIVER, deliveryId: original.deliveryId });

            if (process.platform !== "win32") {
              const signalledAt = performance.now();
              expect(child.kill("SIGTERM")).toBe(true);
              // A SEND already admitted before signal dispatch can still finish.
              await expect.poll(async () => (await send(3, envelopeId))).toMatchObject({
                opcode: RELAY_OPCODE.ERROR, errorCode: RELAY_ERROR_CODE.RETRY_LATER,
              });
              second.ws.send(encodeRelayFrame({
                opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 4, deliveryId: original.deliveryId,
              }));
              const queue = new RedisRelayQueue(redisClient);
              await expect.poll(async () => (await queue.getInboxStats(liveInbox)).count).toBe(0);
              expect(await sender.closed).toBe(1001);
              expect(await exited).toBe(0);
              expect(performance.now() - signalledAt).toBeLessThan(16_000);
            }
          } finally {
            for (const peer of peers) peer.ws.terminate();
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await Promise.race([exited, delay(1000, null, { ref: false })]);
            await relay.stop(0);
          }
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    } finally {
      await db.end();
      try {
        if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await admin.end();
      }
    }
  }, 45_000);
});
