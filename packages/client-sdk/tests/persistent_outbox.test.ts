import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import { bytesToHex } from "@orbit/core";
import { RELAY_AUTH_MODE, RELAY_OPCODE, decodeRelayFrame, encodeRelayFrame } from "@orbit/relay-protocol";
import { InMemoryTokenVerifier, OrbitRelayServer } from "../../../apps/relay/src/index.js";
import { relayAuthPublicKeyHash, FileTier1SecretStore, InMemoryDirectory, OrbitClient } from "../src/index.js";

it("recovers the persisted ratchet and exact outbox envelope after a disconnect before ACK", async () => {
  const temp = await mkdtemp(join(tmpdir(), "orbit-outbox-"));
  const key = randomBytes(32);
  const path = join(temp, "vault");
  const relayOrigin = "https://relay.orbit.test";
  const directory = new InMemoryDirectory();
  const tokenVerifier = new InMemoryTokenVerifier();
  const pins = new Map<string, Uint8Array>();
  const relay = new OrbitRelayServer({
    relayOrigin, tokenVerifier,
    lookupOwnerAuthHash: (id, device) => Promise.resolve(device === 1 ? pins.get(id) ?? null : null),
  });
  const dropping = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let sentBytes: Uint8Array | undefined;
  dropping.on("connection", (socket) => {
    socket.send(encodeRelayFrame({
      opcode: RELAY_OPCODE.SEND_CHALLENGE, requestId: 0, relayOrigin, serverPowNonce: new Uint8Array(16),
      defaultPowDifficulty: 1, serverTsMs: Date.now(),
    }));
    socket.on("message", (data: Buffer) => {
      const frame = decodeRelayFrame(data);
      if (frame.opcode === RELAY_OPCODE.SEND) sentBytes = new Uint8Array(frame.sealedPayload);
      socket.close();
    });
  });
  const listening = new Promise<void>((resolve, reject) => {
    dropping.once("listening", resolve);
    dropping.once("error", reject);
  });
  let bob: OrbitClient | undefined;
  try {
    await listening;
    const droppedAddress = dropping.address();
    if (!droppedAddress || typeof droppedAddress === "string") throw new Error("Expected TCP listener");
    const { port } = await relay.listen();
    const relayUrl = `ws://127.0.0.1:${String(port)}`;
    const beforeCrash = await FileTier1SecretStore.open(path, key);
    const alice = new OrbitClient({ relayOrigin, relayUrl: `ws://127.0.0.1:${String(droppedAddress.port)}`, directory, store: beforeCrash });
    const received: string[] = [];
    bob = new OrbitClient({ relayOrigin, relayUrl, directory, onMessage: (msg) => received.push(msg.text) });
    const a = await alice.initNewAccount();
    const b = await bob.initNewAccount();
    pins.set(bytesToHex(b.identity.inboxId), relayAuthPublicKeyHash(b.identity.receiveSecret));
    const toBob = randomBytes(32);
    tokenVerifier.registerToken(toBob, bytesToHex(b.identity.inboxId), RELAY_AUTH_MODE.DELIVERY_TOKEN);
    await alice.acceptInvite("bob", await bob.createInvite(toBob));
    await bob.acceptInvite("alice", await alice.createInvite(randomBytes(32)));
    const commit = beforeCrash.commitOutbound.bind(beforeCrash);
    vi.spyOn(beforeCrash, "commitOutbound").mockImplementationOnce(async (session, entry) => {
      await commit(session, entry);
      throw new Error("Simulated process stop after commit");
    });
    await expect(alice.sendText("bob", "recover me")).rejects.toThrow("Simulated process stop after commit");
    expect(sentBytes).toBeUndefined();

    const afterCommit = await FileTier1SecretStore.open(path, key);
    const retrying = new OrbitClient({
      relayOrigin, relayUrl: `ws://127.0.0.1:${String(droppedAddress.port)}`, directory, store: afterCommit,
    });
    await expect(retrying.flushOutbox()).rejects.toThrow("before acknowledging");

    const restored = await FileTier1SecretStore.open(path, key);
    expect((await restored.getIdentity())?.inboxId).toEqual(a.identity.inboxId);
    expect(await restored.listSessions()).toHaveLength(1);
    const queued = await restored.listOutbox();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.wireBytes).toEqual(sentBytes);
    await bob.connectOwner();
    await new OrbitClient({ relayOrigin, relayUrl, directory, store: restored }).flushOutbox();
    await expect.poll(() => received).toEqual(["recover me"]);
    expect(await (await FileTier1SecretStore.open(path, key)).listOutbox()).toEqual([]);
  } finally {
    bob?.disconnectOwner();
    await relay.close();
    await new Promise<void>((resolve) => { dropping.close(() => { resolve(); }); });
    await rm(temp, { recursive: true, force: true });
  }
});
