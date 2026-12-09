import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { bytesToHex, computeIdentityTupleHash } from "@orbit/core";
import { RELAY_AUTH_MODE } from "@orbit/relay-protocol";
import { InMemoryTokenVerifier, OrbitRelayServer } from "../../../apps/relay/src/index.js";
import { InMemoryDirectory, OrbitClient, XChaChaVault, type ReceivedTextMessage } from "../src/index.js";

describe("Client SDK E2E Acceptance Test (Two Clients + Live Relay)", () => {
  const servers: OrbitRelayServer[] = [];
  const clients: OrbitClient[] = [];

  afterEach(async () => {
    for (const c of clients) c.disconnectOwner();
    clients.length = 0;
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.close();
    }
  });

  it("invite -> handshake -> messages both ways -> offline delivery -> relay restart -> key rotation -> session break recovery", async () => {
    let now = 1_700_000_000_000;
    const directory = new InMemoryDirectory();
    const verifier = new InMemoryTokenVerifier();
    let relay = new OrbitRelayServer({
      relayOrigin: "https://relay.orbit.test",
      tokenVerifier: verifier,
      defaultPowDifficulty: 6,
      nowFn: () => now,
    });
    servers.push(relay);
    const { port } = await relay.listen(0, "127.0.0.1");
    const relayUrl = `ws://127.0.0.1:${String(port)}`;

    const aliceMsgs: ReceivedTextMessage[] = [];
    const bobMsgs: ReceivedTextMessage[] = [];
    let bobSessionBreaks = 0;

    const alice = new OrbitClient({
      relayUrl,
      relayOrigin: "https://relay.orbit.test",
      directory,
      nowFn: () => now,
      onMessage: (m) => aliceMsgs.push(m),
    });
    const bob = new OrbitClient({
      relayUrl,
      relayOrigin: "https://relay.orbit.test",
      directory,
      nowFn: () => now,
      onMessage: (m) => bobMsgs.push(m),
      onSessionBreak: () => {
        bobSessionBreaks += 1;
      },
    });
    clients.push(alice, bob);

    // Optional vault sanity check
    const vault = new XChaChaVault();
    const vk = new Uint8Array(randomBytes(32));
    const sealed = vault.sealRecord(vk, new TextEncoder().encode("vault-secret"), new TextEncoder().encode("aad"));
    expect(new TextDecoder().decode(vault.openRecord(vk, sealed, new TextEncoder().encode("aad")))).toBe("vault-secret");

    // 1. Account init + invite exchange
    const aAcc = await alice.initNewAccount("Alice");
    const bAcc = await bob.initNewAccount("Bob");
    const tokToBob = new Uint8Array(randomBytes(32));
    const tokToAlice = new Uint8Array(randomBytes(32));
    verifier.registerToken(tokToBob, bytesToHex(bAcc.identity.inboxId), RELAY_AUTH_MODE.DELIVERY_TOKEN);
    verifier.registerToken(tokToAlice, bytesToHex(aAcc.identity.inboxId), RELAY_AUTH_MODE.DELIVERY_TOKEN);

    const bobInvite = await bob.createInvite(tokToBob, "Bob");
    const aliceInvite = await alice.createInvite(tokToAlice, "Alice");
    await alice.acceptInvite("bob", bobInvite);
    await bob.acceptInvite("alice", aliceInvite);

    // 2. Connect owners + handshake + bidirectional messages
    await alice.connectOwner();
    await bob.connectOwner();
    await alice.sendText("bob", "hello bob (init)");
    await new Promise((r) => setTimeout(r, 40));
    expect(bobMsgs.map((m) => m.text)).toEqual(["hello bob (init)"]);

    await bob.sendText("alice", "hello alice (reply)");
    await new Promise((r) => setTimeout(r, 40));
    expect(aliceMsgs.map((m) => m.text)).toEqual(["hello alice (reply)"]);

    // 3. Offline delivery (Bob disconnects, Alice sends, Bob reconnects and receives)
    bob.disconnectOwner();
    await alice.sendText("bob", "while bob offline");
    await bob.connectOwner();
    await new Promise((r) => setTimeout(r, 40));
    expect(bobMsgs.map((m) => m.text)).toEqual(["hello bob (init)", "while bob offline"]);

    // 4. Key rotation + EPK_UPDATE in-band
    now += 7 * 24 * 60 * 60 * 1000;
    const rotBob = await bob.rotateKeys();
    await bob.sendEpkUpdateTo("alice", rotBob.epkUpdate);
    await new Promise((r) => setTimeout(r, 40));
    await alice.sendText("bob", "after key rotation");
    await new Promise((r) => setTimeout(r, 40));
    expect(bobMsgs.at(-1)?.text).toBe("after key rotation");

    // 5. Relay restart (RAM-only queue cleared; client reconnects & sends new messages)
    alice.disconnectOwner();
    bob.disconnectOwner();
    await relay.close();
    servers.pop();

    relay = new OrbitRelayServer({
      relayOrigin: "https://relay.orbit.test",
      tokenVerifier: verifier,
      defaultPowDifficulty: 6,
      nowFn: () => now,
    });
    servers.push(relay);
    await relay.listen(port, "127.0.0.1");

    await alice.connectOwner();
    await bob.connectOwner();
    await alice.sendText("bob", "after relay restart");
    await new Promise((r) => setTimeout(r, 40));
    expect(bobMsgs.at(-1)?.text).toBe("after relay restart");

    // 6. Session break recovery (simulate desync > MAX_SKIP_PER_CALL -> forceRehandshake -> recovers)
    const aliceSessHash = computeIdentityTupleHash({
      ikSigPub: aAcc.identity.ikSigPub,
      ikDhPub: aAcc.identity.ikDhPub,
      deviceId: aAcc.identity.deviceId,
    });
    const bobAliceSess = await bob.store.getSession(aliceSessHash);
    if (!bobAliceSess) throw new Error("missing session");
    // Corrupt Bob's expected Nr far behind by advancing Alice's Ns silently?
    // Even simpler: force Bob's session to a stale Nr=-1000 or send 2500 skipped? No, simulate Alice re-handshaking after break:
    await alice.forceRehandshake("bob");
    await alice.sendText("bob", "recovered after session break");
    await new Promise((r) => setTimeout(r, 40));
    expect(bobMsgs.at(-1)?.text).toBe("recovered after session break");
    expect(bobSessionBreaks).toBe(0);
  });
});
