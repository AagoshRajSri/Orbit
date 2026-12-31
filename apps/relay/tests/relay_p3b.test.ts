import { connectWs } from "./wsTestPeer.js";
import { createHash } from "node:crypto";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  canonicalizeRelayOrigin,
  encodeRelayFrame,
  MAX_SEALED_PAYLOAD_BYTES,
  RELAY_AUTH_MODE,
  RELAY_ERROR_CODE,
  RELAY_OPCODE,
  RELAY_WS_CLOSE,
} from "@orbit/relay-protocol";
import {
  buildOwnerAuthTranscript,
  computePowDigest,
  verifyPowSolution,
  countLeadingZeroBits,
  InMemoryRelayQueue,
  InMemoryTokenVerifier,
  OrbitRelayServer,
} from "../src/index.js";

function makeEd25519Raw() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  return { rawPub, privateKey };
}

function solvePow(serverPowNonce: Uint8Array, destInboxId: Uint8Array, powEpochBucket: number, difficulty: number): bigint {
  for (let n = 0n; n < 10_000_000n; n += 1n) {
    const d = computePowDigest({ serverPowNonce, destInboxId, powEpochBucket, powNonce: n });
    if (countLeadingZeroBits(d) >= difficulty) return n;
  }
  throw new Error("PoW solve exceeded limit");
}


describe("P3b Relay Milestone 1 (WS + In-Memory Queue + Auth/PoW/Partitioning)", () => {
  const servers: OrbitRelayServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
  });

  it("binds SEND proof validation to the destination and server nonce", () => {
    const serverPowNonce = new Uint8Array(16).fill(1);
    const destInboxId = new Uint8Array(16).fill(2);
    const options = { serverPowNonce, destInboxId, powEpochBucket: 1, nowMs: 60_000, difficulty: 8 };
    const powNonce = solvePow(serverPowNonce, destInboxId, 1, 8);
    expect(verifyPowSolution({ ...options, powNonce })).toBe(true);
    expect(verifyPowSolution({ ...options, powNonce, destInboxId: new Uint8Array(16).fill(3) })).toBe(false);
    expect(verifyPowSolution({ ...options, powNonce, serverPowNonce: new Uint8Array(16).fill(4) })).toBe(false);
  });

  it("rejects a new ID when the dedupe set is full and accepts an existing ID as a duplicate", async () => {
    const queue = new InMemoryRelayQueue({ maxDedupePerInbox: 1 });
    const entry = {
      destInboxHex: "aa".repeat(16), authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
      cryptoVersion: 1, sealedPayload: Uint8Array.of(1), nowMs: 1000,
    };
    const envelopeIdHex = "bb".repeat(16);
    expect(await queue.enqueue({ ...entry, envelopeIdHex })).toMatchObject({ ok: true, status: "queued" });
    expect(await queue.enqueue({ ...entry, envelopeIdHex })).toMatchObject({ ok: true, status: "duplicate" });
    expect(await queue.enqueue({ ...entry, envelopeIdHex: "cc".repeat(16) })).toMatchObject({ ok: false });
    expect((await queue.getInboxStats(entry.destInboxHex)).count).toBe(1);
  });

  it("reports aggregate SEND and connection rate limits without retaining peer data in telemetry or the queue", async () => {
    const server = new OrbitRelayServer({
      relayOrigin: "https://relay.example.com",
      connectionsPerMinute: 1,
      sendFramesPerSecond: 1,
    });
    servers.push(server);
    const { port } = await server.listen();
    const url = `ws://127.0.0.1:${String(port)}/v1/ws/send`;
    const peer = await connectWs(url, { headers: { "X-Forwarded-For": "192.0.2.8" } });
    await peer.nextFrame();
    const inboxId = randomBytes(16);
    const frame = encodeRelayFrame({
      opcode: RELAY_OPCODE.SEND, requestId: 1, envelopeId: randomBytes(16),
      destInboxId: inboxId, cryptoVersion: 1, authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
      token: randomBytes(32), sealedPayload: Uint8Array.of(1),
    });
    peer.ws.send(frame);
    expect(await peer.nextFrame()).toMatchObject({ errorCode: RELAY_ERROR_CODE.INVALID_TOKEN });
    peer.ws.send(frame);
    expect(await peer.nextFrame()).toMatchObject({ errorCode: RELAY_ERROR_CODE.RATE_LIMITED });
    const report = vi.spyOn(console, "error");
    const log = vi.spyOn(console, "log");
    const warn = vi.spyOn(console, "warn");
    try {
      await expect(connectWs(url, { headers: { "X-Forwarded-For": "192.0.2.99" } })).rejects.toThrow();
      expect(report).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      report.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    }
    expect(server.getRateLimitCounts()).toEqual({ connection: 1, send: 1 });
    expect(await server.getRelayQueue().getInboxStats(inboxId.toString("hex"))).toEqual({ count: 0, bytes: 0 });
    peer.ws.close();
  });

  it("enforces OWNER vs SEND separation, origin canonicalization, tls-exporter guard, and 4001 supersede", async () => {
    let now = 1_700_000_000_000;
    const verifier = new InMemoryTokenVerifier(1000);
    const server = new OrbitRelayServer({
      relayOrigin: "https://RELAY.Example.COM:443/",
      tokenVerifier: verifier,
      directTls: false,
      defaultPowDifficulty: 8,
      nowFn: () => now,
      lookupOwnerAuthHash: (id, device) => Promise.resolve(
        id === Buffer.from(inboxId).toString("hex") && device === 1
          ? createHash("sha256").update(ownerKeys.rawPub).digest() : null
      ),
    });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");

    expect(canonicalizeRelayOrigin("https://MÜnchen.example:443/")).toBe("https://xn--mnchen-3ya.example:443");

    // 1. SEND session cannot read or ack any queue (UNAUTHORIZED)
    const sendConn = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/send`);
    const challenge = await sendConn.nextFrame();
    expect(challenge.opcode).toBe(RELAY_OPCODE.SEND_CHALLENGE);
    sendConn.ws.send(
      encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 7, deliveryId: randomBytes(16) })
    );
    const errAck = await sendConn.nextFrame();
    expect(errAck.opcode).toBe(RELAY_OPCODE.ERROR);
    if (errAck.opcode === RELAY_OPCODE.ERROR) {
      expect(errAck.errorCode).toBe(RELAY_ERROR_CODE.UNAUTHORIZED);
    }
    sendConn.ws.close();

    // 2. OWNER auth: mismatched dialed origin fails; tls-exporter rejected when directTls=false; matching origin succeeds
    const ownerKeys = makeEd25519Raw();
    const inboxId = new Uint8Array(randomBytes(16));
    const badOwner = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const authCh1 = await badOwner.nextFrame();
    if (authCh1.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");

    const badOriginTranscript = buildOwnerAuthTranscript({
      dialedOrigin: "https://evil.example:443",
      nonce: authCh1.nonce,
      serverTsMs: authCh1.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    badOwner.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 1,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(badOriginTranscript), ownerKeys.privateKey)),
      })
    );
    const badOriginErr = await badOwner.nextFrame();
    expect(badOriginErr.opcode).toBe(RELAY_OPCODE.ERROR);
    if (badOriginErr.opcode === RELAY_OPCODE.ERROR) {
      expect(badOriginErr.errorCode).toBe(RELAY_ERROR_CODE.UNAUTHORIZED);
    }

    badOwner.ws.close();
    const owner1 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const validChallenge = await owner1.nextFrame();
    if (validChallenge.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");

    // Valid web client (no tls-exporter) with matching canonical origin succeeds
    const goodTranscript = buildOwnerAuthTranscript({
      dialedOrigin: canonicalizeRelayOrigin("https://relay.example.com"),
      nonce: validChallenge.nonce,
      serverTsMs: validChallenge.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    owner1.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 2,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(goodTranscript), ownerKeys.privateKey)),
      })
    );
    const authOk1 = await owner1.nextFrame();
    expect(authOk1.opcode).toBe(RELAY_OPCODE.AUTH_OK);

    const ownerUrl = `ws://127.0.0.1:${String(port)}/v1/ws/owner`;
    const unregisteredKeys = makeEd25519Raw();
    const attempt = async (targetInbox: Uint8Array, keys: typeof ownerKeys, nonce?: Uint8Array, expire = false, hasTlsExporter = false) => {
      const peer = await connectWs(ownerUrl);
      const challenge = await peer.nextFrame();
      if (challenge.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
      if (expire) now += 61_000;
      const fields = {
        inboxId: targetInbox,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter,
        tlsExporter: new Uint8Array(32),
      };
      const transcript = buildOwnerAuthTranscript({
        ...fields,
        dialedOrigin: challenge.relayOrigin,
        nonce: nonce ?? challenge.nonce,
        serverTsMs: challenge.serverTsMs,
      });
      const startedAt = performance.now();
      peer.ws.send(encodeRelayFrame({
        ...fields,
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 5,
        authPub: keys.rawPub,
        authSig: new Uint8Array(sign(null, transcript, keys.privateKey)),
      }));
      const response = await peer.nextFrame();
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(115);
      peer.ws.close();
      return response;
    };
    const wrongKey = await attempt(inboxId, unregisteredKeys);
    expect(wrongKey).toMatchObject({ opcode: RELAY_OPCODE.ERROR, errorCode: RELAY_ERROR_CODE.UNAUTHORIZED });
    expect(await attempt(randomBytes(16), unregisteredKeys)).toEqual(wrongKey);
    expect(await attempt(inboxId, ownerKeys, validChallenge.nonce)).toEqual(wrongKey);
    expect(await attempt(inboxId, ownerKeys, undefined, true)).toEqual(wrongKey);
    expect(await attempt(inboxId, ownerKeys, undefined, false, true)).toEqual(wrongKey);
    expect(owner1.ws.readyState).toBe(WebSocket.OPEN);

    // 3. Newest OWNER connection wins and closes prior with 4001
    const owner2 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const authCh2 = await owner2.nextFrame();
    if (authCh2.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
    const t2 = buildOwnerAuthTranscript({
      dialedOrigin: canonicalizeRelayOrigin("https://relay.example.com"),
      nonce: authCh2.nonce,
      serverTsMs: authCh2.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    owner2.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 3,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(t2), ownerKeys.privateKey)),
      })
    );
    expect((await owner2.nextFrame()).opcode).toBe(RELAY_OPCODE.AUTH_OK);
    expect(await owner1.closed).toBe(RELAY_WS_CLOSE.SUPERSEDED);
    owner2.ws.close();
  });

  it("enforces PoW, queue partitioning, token revocation, global budget, dedupe, max payload, and disconnect reclaim", async () => {
    const now = 1_700_000_000_000;
    const queue = new InMemoryRelayQueue({
      requestSubQuotaMsgs: 2,
      maxInboxMsgs: 10,
      maxGlobalBytes: MAX_SEALED_PAYLOAD_BYTES + 4096,
      maxDedupePerInbox: 5,
    });
    const verifier = new InMemoryTokenVerifier(1000);
    const server = new OrbitRelayServer({
      relayOrigin: "https://relay.example.com",
      queue,
      tokenVerifier: verifier,
      defaultPowDifficulty: 8,
      nowFn: () => now,
      lookupOwnerAuthHash: (id, device) => Promise.resolve(
        id === Buffer.from(inboxId).toString("hex") && device === 1
          ? createHash("sha256").update(ownerKeys.rawPub).digest() : null
      ),
    });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");

    const inboxId = new Uint8Array(randomBytes(16));
    const inboxHex = Buffer.from(inboxId).toString("hex");
    const reqToken = new Uint8Array(randomBytes(32));
    const delToken = new Uint8Array(randomBytes(32));
    verifier.registerToken(reqToken, inboxHex, RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW);
    verifier.registerToken(delToken, inboxHex, RELAY_AUTH_MODE.DELIVERY_TOKEN);

    const sendConn = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/send`);
    const ch = await sendConn.nextFrame();
    if (ch.opcode !== RELAY_OPCODE.SEND_CHALLENGE) throw new Error("expected SEND_CHALLENGE");
    const bucket = Math.floor(now / 60_000);

    // Bad PoW (stale bucket) rejected
    sendConn.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 1,
        envelopeId: new Uint8Array(randomBytes(16)),
        destInboxId: inboxId,
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW,
        token: reqToken,
        powEpochBucket: bucket - 5,
        powNonce: 0n,
        sealedPayload: new Uint8Array(100),
      })
    );
    const powErr = await sendConn.nextFrame();
    expect(powErr.opcode).toBe(RELAY_OPCODE.ERROR);
    if (powErr.opcode === RELAY_OPCODE.ERROR) {
      expect(powErr.errorCode).toBe(RELAY_ERROR_CODE.POW_REQUIRED);
    }

    // Flood request-token sub-quota (2 msgs) -> 3rd fails QUEUE_FULL, but delivery-token still succeeds!
    for (let i = 0; i < 3; i += 1) {
      const nonce = solvePow(ch.serverPowNonce, inboxId, bucket, 8);
      sendConn.ws.send(
        encodeRelayFrame({
          opcode: RELAY_OPCODE.SEND,
          requestId: 10 + i,
          envelopeId: new Uint8Array(randomBytes(16)),
          destInboxId: inboxId,
          cryptoVersion: 1,
          authMode: RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW,
          token: reqToken,
          powEpochBucket: bucket,
          powNonce: nonce,
          sealedPayload: new Uint8Array(128),
        })
      );
      const r = await sendConn.nextFrame();
      if (i < 2) {
        expect(r.opcode).toBe(RELAY_OPCODE.RELAY_ACCEPT_ACK);
      } else {
        expect(r.opcode).toBe(RELAY_OPCODE.ERROR);
        if (r.opcode === RELAY_OPCODE.ERROR) expect(r.errorCode).toBe(RELAY_ERROR_CODE.QUEUE_FULL);
      }
    }

    // Delivery-token sender is NOT blocked by request-token flood, and accepts max sealed payload!
    const dupEnvId = new Uint8Array(randomBytes(16));
    sendConn.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 20,
        envelopeId: dupEnvId,
        destInboxId: inboxId,
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        token: delToken,
        sealedPayload: new Uint8Array(MAX_SEALED_PAYLOAD_BYTES),
      })
    );
    const ackDel = await sendConn.nextFrame();
    expect(ackDel.opcode).toBe(RELAY_OPCODE.RELAY_ACCEPT_ACK);

    // Duplicate envelopeId returns idempotent RELAY_ACCEPT_ACK (status=2)
    sendConn.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 21,
        envelopeId: dupEnvId,
        destInboxId: inboxId,
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        token: delToken,
        sealedPayload: new Uint8Array(100),
      })
    );
    const dupAck = await sendConn.nextFrame();
    expect(dupAck.opcode).toBe(RELAY_OPCODE.RELAY_ACCEPT_ACK);
    if (dupAck.opcode === RELAY_OPCODE.RELAY_ACCEPT_ACK) expect(dupAck.status).toBe(2);

    // Global memory budget exceeded -> RETRY_LATER instead of evicting
    sendConn.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 22,
        envelopeId: new Uint8Array(randomBytes(16)),
        destInboxId: inboxId,
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        token: delToken,
        sealedPayload: new Uint8Array(8192),
      })
    );
    const retryErr = await sendConn.nextFrame();
    expect(retryErr.opcode).toBe(RELAY_OPCODE.ERROR);
    if (retryErr.opcode === RELAY_OPCODE.ERROR) expect(retryErr.errorCode).toBe(RELAY_ERROR_CODE.RETRY_LATER);

    // Revoked token rejected immediately
    verifier.revokeToken(delToken, now);
    sendConn.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 23,
        envelopeId: new Uint8Array(randomBytes(16)),
        destInboxId: inboxId,
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        token: delToken,
        sealedPayload: new Uint8Array(64),
      })
    );
    const revErr = await sendConn.nextFrame();
    expect(revErr.opcode).toBe(RELAY_OPCODE.ERROR);
    if (revErr.opcode === RELAY_OPCODE.ERROR) expect(revErr.errorCode).toBe(RELAY_ERROR_CODE.INVALID_TOKEN);

    // Owner connects, receives 3 DELIVER frames, disconnects WITHOUT ack -> reclaimed; reconnects & acks -> deleted!
    const ownerKeys = makeEd25519Raw();
    const o1 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const chO1 = await o1.nextFrame();
    if (chO1.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
    const tr1 = buildOwnerAuthTranscript({
      dialedOrigin: "https://relay.example.com:443",
      nonce: chO1.nonce,
      serverTsMs: chO1.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    o1.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 1,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(tr1), ownerKeys.privateKey)),
      })
    );
    expect((await o1.nextFrame()).opcode).toBe(RELAY_OPCODE.AUTH_OK);
    expect((await o1.nextFrame()).opcode).toBe(RELAY_OPCODE.DELIVER);
    expect((await o1.nextFrame()).opcode).toBe(RELAY_OPCODE.DELIVER);
    expect((await o1.nextFrame()).opcode).toBe(RELAY_OPCODE.DELIVER);
    o1.ws.close();
    await o1.closed;

    // Reconnect and DELIVER_ACK all 3 -> queue count drops to 0
    const o2 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const chO2 = await o2.nextFrame();
    if (chO2.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
    const tr2 = buildOwnerAuthTranscript({
      dialedOrigin: "https://relay.example.com:443",
      nonce: chO2.nonce,
      serverTsMs: chO2.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    o2.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 1,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(tr2), ownerKeys.privateKey)),
      })
    );
    expect((await o2.nextFrame()).opcode).toBe(RELAY_OPCODE.AUTH_OK);
    for (let i = 0; i < 3; i += 1) {
      const d = await o2.nextFrame();
      expect(d.opcode).toBe(RELAY_OPCODE.DELIVER);
      if (d.opcode === RELAY_OPCODE.DELIVER) {
        o2.ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 100 + i, deliveryId: d.deliveryId }));
      }
    }
    await new Promise((r) => setTimeout(r, 30));
    expect((await queue.getInboxStats(inboxHex)).count).toBe(0);
    o2.ws.close();
    sendConn.ws.close();
  });

  it("rejects auth timestamp skew > 60s (#20), enforces 64 in-flight FIFO + 1h ts bucket (#21), idle timeout & maxConnections (#22)", async () => {
    let now = 1_700_000_123_456;
    const verifier = new InMemoryTokenVerifier(1000);
    const queue = new InMemoryRelayQueue();
    const server = new OrbitRelayServer({
      relayOrigin: "https://relay.example.com:443",
      queue,
      tokenVerifier: verifier,
      directTls: false,
      defaultPowDifficulty: 8,
      maxConnections: 3,
      idleTimeoutMs: 500,
      pingIntervalMs: 0,
      nowFn: () => now,
      lookupOwnerAuthHash: (id, device) => Promise.resolve(
        id === Buffer.from(inboxId).toString("hex") && device === 1
          ? createHash("sha256").update(ownerKeys.rawPub).digest() : null
      ),
    });
    servers.push(server);
    const { port } = await server.listen(0, "127.0.0.1");

    const ownerKeys = makeEd25519Raw();
    const inboxId = new Uint8Array(16).fill(0x22);
    const inboxHex = Buffer.from(inboxId).toString("hex");
    const delivToken = new Uint8Array(32).fill(0x33);
    verifier.registerToken(delivToken, inboxHex, RELAY_AUTH_MODE.DELIVERY_TOKEN);

    // #20: skew > 60s rejected with UNAUTHORIZED
    const oBad = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const chBad = await oBad.nextFrame();
    if (chBad.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
    const staleTs = now - 61_000;
    const trBad = buildOwnerAuthTranscript({
      dialedOrigin: "https://relay.example.com:443",
      nonce: chBad.nonce,
      serverTsMs: chBad.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: staleTs,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    oBad.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 1,
        inboxId,
        deviceId: 1,
        clientTsMs: staleTs,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(trBad), ownerKeys.privateKey)),
      })
    );
    const errBad = await oBad.nextFrame();
    expect(errBad.opcode).toBe(RELAY_OPCODE.ERROR);
    if (errBad.opcode === RELAY_OPCODE.ERROR) {
      expect(errBad.errorCode).toBe(RELAY_ERROR_CODE.UNAUTHORIZED);
    }
    oBad.ws.close();
    await oBad.closed;

    // #21: enqueue 70 messages -> OWNER receives at most 64 in-flight, FIFO order, 1h ts bucket
    const expectedBucket = Math.floor(now / 3_600_000) * 3_600_000;
    const sendConn = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/send`);
    expect((await sendConn.nextFrame()).opcode).toBe(RELAY_OPCODE.SEND_CHALLENGE);
    for (let i = 0; i < 70; i += 1) {
      const envId = new Uint8Array(16).fill(0);
      envId[0] = i + 1;
      const payload = new Uint8Array(32).fill(i + 1);
      sendConn.ws.send(
        encodeRelayFrame({
          opcode: RELAY_OPCODE.SEND,
          requestId: i + 1,
          envelopeId: envId,
          destInboxId: inboxId,
          cryptoVersion: 1,
          authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
          token: delivToken,
          sealedPayload: payload,
        })
      );
      expect((await sendConn.nextFrame()).opcode).toBe(RELAY_OPCODE.RELAY_ACCEPT_ACK);
    }

    const o1 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/owner`);
    const chO1 = await o1.nextFrame();
    if (chO1.opcode !== RELAY_OPCODE.AUTH_CHALLENGE) throw new Error("expected AUTH_CHALLENGE");
    const trO1 = buildOwnerAuthTranscript({
      dialedOrigin: "https://relay.example.com:443",
      nonce: chO1.nonce,
      serverTsMs: chO1.serverTsMs,
      inboxId,
      deviceId: 1,
      clientTsMs: now,
      hasTlsExporter: false,
      tlsExporter: new Uint8Array(32),
    });
    o1.ws.send(
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_RESPONSE,
        requestId: 1,
        inboxId,
        deviceId: 1,
        clientTsMs: now,
        hasTlsExporter: false,
        tlsExporter: new Uint8Array(32),
        authPub: ownerKeys.rawPub,
        authSig: new Uint8Array(sign(null, Buffer.from(trO1), ownerKeys.privateKey)),
      })
    );
    expect((await o1.nextFrame()).opcode).toBe(RELAY_OPCODE.AUTH_OK);
    const delivered: Uint8Array[] = [];
    for (let i = 0; i < 64; i += 1) {
      const d = await o1.nextFrame();
      expect(d.opcode).toBe(RELAY_OPCODE.DELIVER);
      if (d.opcode === RELAY_OPCODE.DELIVER) {
        expect(d.relayTsBucket).toBe(expectedBucket);
        expect(d.sealedPayload[0]).toBe(i + 1);
        delivered.push(d.deliveryId);
      }
    }
    // Acknowledge 6 -> remaining 6 (65..70) flush in FIFO order
    for (let i = 0; i < 6; i += 1) {
      const dId = delivered.at(i);
      if (!dId) throw new Error("missing deliveryId");
      o1.ws.send(encodeRelayFrame({ opcode: RELAY_OPCODE.DELIVER_ACK, requestId: 200 + i, deliveryId: dId }));
      const nextDeliv = await o1.nextFrame();
      expect(nextDeliv.opcode).toBe(RELAY_OPCODE.DELIVER);
      if (nextDeliv.opcode === RELAY_OPCODE.DELIVER) {
        expect(nextDeliv.sealedPayload[0]).toBe(65 + i);
      }
    }

    // #22: maxConnections = 3 (sendConn + o1 = 2; 3rd connects, 4th closed with 1013)
    const c3 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/send`);
    expect((await c3.nextFrame()).opcode).toBe(RELAY_OPCODE.SEND_CHALLENGE);
    const c4 = await connectWs(`ws://127.0.0.1:${String(port)}/v1/ws/send`);
    expect(await c4.closed).toBe(1013);

    // #22: idle timeout sweeps inactive sockets
    now += 600;
    const swept = server.sweepIdleAndPing();
    expect(swept).toBeGreaterThanOrEqual(3);
    expect(await o1.closed).toBe(1001);
    c3.ws.close();
    sendConn.ws.close();
  });
});
