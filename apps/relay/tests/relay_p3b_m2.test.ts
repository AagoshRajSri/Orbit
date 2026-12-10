import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { RELAY_AUTH_MODE, RELAY_ERROR_CODE } from "@orbit/relay-protocol";
import {
  DirectoryHttpHandler,
  DirectoryTokenVerifier,
  InMemoryDirectoryStore,
  PostgresDirectoryStore,
  RedisRelayQueue,
  type SqlExecutor,
  startOrphanReaper,
  verifyRedisNoEviction,
} from "../src/index.js";

function makeEd25519Raw() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  return { rawPub, rawPubHex: Buffer.from(rawPub).toString("hex"), privateKey };
}

function signDirAction(privateKey: ReturnType<typeof makeEd25519Raw>["privateKey"], action: string, inboxHex: string): string {
  return sign(null, Buffer.from(`Orbit-Dir-${action}-v1|${inboxHex}`, "utf8"), privateKey).toString("hex");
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
    const c = new Redis(REDIS_URL, { lazyConnect: true, connectTimeout: 800, maxRetriesPerRequest: 1 });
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
      ctx.skip();
      return;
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

    // Instance A claims all 3 in FIFO order, then "crashes" without acking
    const claimedA = await qA.claimBatch(inbox, "sess-crashed-A", 64, 1_700_000_000_020);
    expect(claimedA.length).toBe(3);
    expect(claimedA[0]?.envelopeIdHex).toBe("10".padStart(32, "0"));
    expect(claimedA[2]?.envelopeIdHex).toBe("20".padStart(32, "0"));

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
      const owner = makeEd25519Raw();
      const inboxHex = randomBytes(16).toString("hex");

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
          ikDhPubHex: "bb".repeat(32),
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
        body: JSON.stringify({
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "Bundle", inboxHex),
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
        body: JSON.stringify({
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "Bundle", inboxHex),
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
        body: JSON.stringify({
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "Otks", inboxHex),
          otks: [{ keyId: 1, pubHex: "11".repeat(32), sigHex: "22".repeat(64) }],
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
          body: JSON.stringify({
            inboxHex,
            ikSigPubHex: owner.rawPubHex,
            ownerSigHex: signDirAction(owner.privateKey, "IssueToken", inboxHex),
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

      // Second delivery-token fetch has no OTK left (burned on first pop)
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
        body: JSON.stringify({
          inboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "RevokeToken", inboxHex),
        }),
      });
      expect(revRes.status).toBe(200);
      expect(await verifier.verifyToken(inboxHex, RELAY_AUTH_MODE.DELIVERY_TOKEN, delivToken, now)).toBe(false);

      // Rotate inbox -> epoch=2, old tokens revoked
      const newInboxHex = randomBytes(16).toString("hex");
      const rotRes = await fetch(`${base}/v1/directory/rotate-inbox`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          oldInboxHex: inboxHex,
          newInboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "RotateInbox", inboxHex),
        }),
      });
      expect(rotRes.status).toBe(200);
      expect(((await rotRes.json()) as { epoch: number }).epoch).toBe(2);
      expect(await verifier.verifyToken(inboxHex, RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW, reqToken, now)).toBe(false);

      // Delete inbox
      const delRes = await fetch(`${base}/v1/directory/inbox`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inboxHex: newInboxHex,
          ikSigPubHex: owner.rawPubHex,
          ownerSigHex: signDirAction(owner.privateKey, "DeleteInbox", newInboxHex),
        }),
      });
      expect(delRes.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => { httpServer.close(() => { resolve(); }); });
    }
  });

  it("PostgresDirectoryStore issues parameterized SQL matching 001_init.sql schema", async () => {
    const queries: string[] = [];
    const mockSql: SqlExecutor = {
      query(sql: string): Promise<{ readonly rows: readonly Record<string, unknown>[] }> {
        queries.push(sql);
        if (sql.includes("RETURNING epoch")) return Promise.resolve({ rows: [{ epoch: 1 }] });
        if (sql.includes("SELECT deleted_at_ms")) return Promise.resolve({ rows: [{ deleted_at_ms: null }] });
        if (sql.includes("RETURNING bundle_seq")) return Promise.resolve({ rows: [{ bundle_seq: 1 }] });
        if (sql.includes("FROM tokens")) {
          return Promise.resolve({ rows: [{ inbox_hex: "aa".repeat(16), auth_mode: 1, expires_at_ms: 9_999_999_999_999 }] });
        }
        return Promise.resolve({ rows: [] });
      },
    };
    const pgDir = new PostgresDirectoryStore(mockSql);
    expect(
      await pgDir.registerInbox({
        inboxHex: "aa".repeat(16),
        ikSigPubHex: "bb".repeat(32),
        ikDhPubHex: "cc".repeat(32),
        deviceId: 1,
        nowMs: 1000,
      })
    ).toEqual({ ok: true, epoch: 1 });
    expect(
      await pgDir.upsertBundle({
        inboxHex: "aa".repeat(16),
        bundleSeq: 1,
        epkId: 1,
        epkPubHex: "dd".repeat(32),
        epkExpiresAtMs: 5000,
        epkRecordSeq: 1,
        payloadJson: {},
        nowMs: 1000,
      })
    ).toEqual({ ok: true });
    expect(await pgDir.lookupToken("ee".repeat(32), 1000)).toEqual({
      tokenHashHex: "ee".repeat(32),
      inboxHex: "aa".repeat(16),
      authMode: 1,
      expiresAtMs: 9_999_999_999_999,
    });
    expect(queries.some((q) => q.includes("WHERE EXCLUDED.bundle_seq > bundles.bundle_seq"))).toBe(true);
  });
});

