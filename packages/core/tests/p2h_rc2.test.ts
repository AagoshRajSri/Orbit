import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

function id(deviceId = 1, seed = core.randomBytes(32)): core.LongTermIdentity {
  return core.deriveLongTermIdentity(seed, { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

function makeContact(contactId: string, identity: core.LongTermIdentity): core.ContactRecord {
  return { contactId, inboxId: identity.inboxId.slice(), identity: toTuple(identity) };
}

describe("Core v1 rc2 Hardening Suite (Tests First, Items 1–10)", () => {
  it("Item 1: prepareOutbound verifies bundle on every path and checks recipient identity against existing session AD", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const eve = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const epkRec = core.createSignedEpkUpdate(bob, bobGen.secrets, 1, t0);

    const out0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("hi"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    // Forged/tampered bundle signature even with an existing session -> INVALID_SIGNATURE
    const forgedBundle = { ...bobGen.publicBundle, epkEnvPub: core.randomBytes(32) };
    expect(() => {
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: forgedBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: out0.nextState,
        pqxdhHeader: out0.pqxdhHeader,
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        plaintext: core.UTF8_ENCODER.encode("hi-2"),
        nowMs: t0 + 100,
      });
    }).toThrow(/INVALID_SIGNATURE/);

    // Mismatched identity vs existing session AD -> KEY_CHANGED
    expect(() => {
      core.prepareOutbound({
        senderIdentity: alice,
        sessionState: out0.nextState,
        recipientIdentity: toTuple(eve),
        recipientInboxId: eve.inboxId,
        latestEpkUpdate: core.createSignedEpkUpdate(eve, core.generatePrekeyBundle(eve, { nowMs: t0 }).secrets, 1, t0),
        plaintext: core.UTF8_ENCODER.encode("wrong-session-ad"),
        awaitingFirstReply: false,
        nowMs: t0 + 100,
      });
    }).toThrow(/KEY_CHANGED/);
  });

  it("Item 2: retention covers expiresAtMs + skew + QUEUE_TTL (72h) + MAX_OUTBOX_RETRY_WINDOW (24h) on active & retired keys", () => {
    const HOUR = 60 * 60 * 1000;
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const b0 = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const epk0 = core.createSignedEpkUpdate(bob, b0.secrets, 1, t0);

    // Send before expiry
    const out0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: b0.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      latestEpkUpdate: epk0,
      plaintext: core.UTF8_ENCODER.encode("queued-70h"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    // Rotate twice before consuming OTK on b0.secrets so b2 retains b0's retired keys
    const b1 = core.rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 7 * 24 * HOUR });
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets, { nowMs: t0 + 14 * 24 * HOUR });

    // Deliver ~70h after bundle expiry on still-active key (within 72h+24h retention)
    const tDeliver = b0.secrets.expiresAtMs + 70 * HOUR;
    const recActive = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b0.secrets,
      envelope: out0.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [makeContact("alice", alice)],
      sessionId: "s-active-70h",
      existingSessions: new Map(),
      nowMs: tDeliver,
    });
    expect(recActive.kind).toBe("message");

    // Also survives 2 rotations and delivery ~70h after b0 expiry
    const recRetired = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b2.secrets,
      envelope: out0.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [makeContact("alice", alice)],
      sessionId: "s-retired-70h",
      existingSessions: new Map(),
      nowMs: tDeliver,
    });
    expect(recRetired.kind).toBe("message");
  });

  it("Item 3: PendingNonInitBuffer & QuarantineStore enforce global caps, sweep ALL identities, and bound lastUiNotify", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const env = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: toTuple(bob),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: false,
      ratchetBytes: new Uint8Array(64),
    });

    const pBuf = core.createPendingNonInitBuffer({
      maxPerIdentity: 4,
      maxTotalEntries: 3,
      maxTotalBytes: 1024 * 1024,
      ttlMs: 1000,
    });
    pBuf.add("id1", env, t0);
    pBuf.add("id2", env, t0 + 10);
    pBuf.add("id3", env, t0 + 20);
    pBuf.add("id4", env, t0 + 30); // global cap 3 evicts oldest across ALL identities
    expect(pBuf.totalEntries(t0 + 30)).toBe(3);

    // Expired entries on untouched id2/id3 are swept when id5 is added later
    pBuf.add("id5", env, t0 + 2000);
    expect(pBuf.totalEntries(t0 + 2000)).toBe(1);

    // QuarantineStore bounds lastUiNotify map
    const qStore = core.createQuarantineStore({ maxEntries: 3, maxUiNotifyEntries: 2, uiRateLimitMs: 1000 });
    qStore.record("in1", "h1", t0);
    qStore.record("in2", "h2", t0 + 10);
    qStore.record("in3", "h3", t0 + 20);
    expect(qStore.uiNotifyMapSize()).toBeLessThanOrEqual(2);
  });

  it("Item 4 & 6: Handshake state machine (split >512 B, hello lost/dup, content before hello, peer timeout, glare crossing inits)", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });

    // Item 4: > 512 B first message split into <= 512 B hello + isInit=false content; content arrives BEFORE hello
    const hello = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("hello"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bigContent = new Uint8Array(900).fill(0x42);
    const content = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: hello.nextState,
      plaintext: bigContent,
      awaitingFirstReply: false,
      nowMs: t0 + 10,
    });

    const bobSeen = core.createSeenInitCache();
    const bobSessions = new Map<string, core.SessionEntry>();
    const bobPending = core.createPendingNonInitBuffer();
    const bobContacts = [makeContact("alice", alice)];

    // Content arrives before hello -> buffered, returns needs_handshake
    const pre = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: content.envelope,
      seenInitCache: bobSeen,
      contacts: bobContacts,
      sessionId: "s-pre",
      existingSessions: bobSessions,
      pendingNonInitBuffer: bobPending,
      nowMs: t0 + 20,
    });
    expect(pre.kind).toBe("needs_handshake");

    // Hello arrives -> establishes session, drains & decrypts buffered content in FIFO order
    const recHello = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: hello.envelope,
      seenInitCache: bobSeen,
      contacts: bobContacts,
      sessionId: "s-main",
      existingSessions: bobSessions,
      pendingNonInitBuffer: bobPending,
      nowMs: t0 + 30,
    });
    expect(recHello.kind).toBe("message");
    if (recHello.kind !== "message") throw new Error("expected message");
    bobSessions.set(recHello.identityHash, { sessionId: recHello.sessionId, state: recHello.state, identity: toTuple(alice) });
    const drained = bobPending.drain(recHello.identityHash, t0 + 30);
    expect(drained.length).toBe(1);
    const firstDrained = drained[0];
    if (!firstDrained) throw new Error("expected drained envelope");
    const recContent = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: firstDrained,
      seenInitCache: bobSeen,
      contacts: bobContacts,
      sessionId: "s-main",
      existingSessions: bobSessions,
      nowMs: t0 + 30,
    });
    expect(recContent.kind).toBe("message");
    if (recContent.kind !== "message") throw new Error("expected message");
    expect(core.unpadPlaintext(recContent.plaintext)).toEqual(bigContent);

    // Timeout if peer never replies -> HANDSHAKE_TIMEOUT / BUNDLE_EXPIRED
    expect(() => {
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: hello.nextState,
        pqxdhHeader: hello.pqxdhHeader,
        handshakeStartedAtMs: t0,
        awaitingFirstReply: true,
        plaintext: core.UTF8_ENCODER.encode("retry-after-timeout"),
        nowMs: t0 + core.INIT_HANDSHAKE_TIMEOUT_MS + 1,
      });
    }).toThrow(/INIT_HANDSHAKE_TIMEOUT|BUNDLE_EXPIRED/);

    // Item 6: Glare crossing inits through prepareOutbound/receiveEnvelope
    const aCross = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("alice-cross"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bCross = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: aliceGen.publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      plaintext: core.UTF8_ENCODER.encode("bob-cross"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const aSessions = new Map<string, core.SessionEntry>([
      [core.computeIdentityTupleHash(toTuple(bob)), { sessionId: "a-out", state: aCross.nextState, identity: toTuple(bob), awaitingFirstReply: true }],
    ]);
    const aGlare = core.receiveEnvelope({
      recipientIdentity: alice,
      bundleSecrets: aliceGen.secrets,
      envelope: bCross.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [makeContact("bob", bob)],
      sessionId: "a-out",
      existingSessions: aSessions,
      nowMs: t0 + 5,
    });
    expect(aGlare.kind).toBe("message");
    if (aGlare.kind === "message") {
      expect(aGlare.glarePair).toBeDefined();
    }
  });

  it("Item 5, 7, 8, 9 & 10: replay quota, undecryptable vs duplicate, EPK_UPDATE inbox check, seq plausibility, hygiene", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    // Item 5: Sybil unknown identities cannot exhaust known contact capacity
    const rCache = core.createSeenInitCache({
      maxTagsPerSpk: 5,
      reservedKnownContacts: 2,
      maxTagsPerUnknownIdentityPerSpk: 1,
    });
    rCache.commit(1, core.randomBytes(32), { sessionId: "u1", identityHash: "unk1", isKnownContact: false });
    rCache.commit(1, core.randomBytes(32), { sessionId: "u2", identityHash: "unk2", isKnownContact: false });
    rCache.commit(1, core.randomBytes(32), { sessionId: "u3", identityHash: "unk3", isKnownContact: false });
    // Unknown pool (5 - 2 = 3) is full -> rejected, but known contact still succeeds!
    expect(() => { rCache.checkWritable(1, core.randomBytes(32), "unk4", false); }).toThrow(/INIT_CACHE_FULL/);
    expect(() => { rCache.checkWritable(1, core.randomBytes(32), "known1", true); }).not.toThrow();

    // Item 7: undecryptable vs duplicate
    const out0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      plaintext: core.UTF8_ENCODER.encode("m0"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const out1 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      sessionState: out0.nextState,
      plaintext: core.UTF8_ENCODER.encode("m1"),
      awaitingFirstReply: false,
      nowMs: t0 + 10,
    });
    const bSeen = core.createSeenInitCache();
    const bSessions = new Map<string, core.SessionEntry>();
    const dedupe = new Set<string>();
    const r0 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out0.envelope,
      seenInitCache: bSeen,
      contacts: [],
      sessionId: "s",
      existingSessions: bSessions,
      seenEnvelopeIds: dedupe,
      nowMs: t0,
    });
    if (r0.kind !== "message") throw new Error("expected message");
    bSessions.set(r0.identityHash, { sessionId: "s", state: r0.state, identity: toTuple(alice) });
    const r1 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: bSeen,
      contacts: [],
      sessionId: "s",
      existingSessions: bSessions,
      seenEnvelopeIds: dedupe,
      nowMs: t0 + 10,
    });
    if (r1.kind !== "message") throw new Error("expected message");
    bSessions.set(r1.identityHash, { sessionId: "s", state: r1.state, identity: toTuple(alice) });

    // Replayed envelopeId in dedupe -> duplicate; fresh envelopeId with stale counter -> undecryptable
    const rDup = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: bSeen,
      contacts: [],
      sessionId: "s",
      existingSessions: bSessions,
      seenEnvelopeIds: dedupe,
      nowMs: t0 + 20,
    });
    expect(rDup.kind).toBe("duplicate");
    const rUndec = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: bSeen,
      contacts: [],
      sessionId: "s",
      existingSessions: bSessions,
      nowMs: t0 + 20,
    });
    expect(rUndec.kind).toBe("undecryptable");

    // Item 8: EPK_UPDATE cross-inbox poisoning & control messages never trigger receipts
    const epkStore = new Map<string, core.SignedEpkUpdate>();
    const epkBob = core.createSignedEpkUpdate(bob, bobGen.secrets, 1, t0);
    expect(() => {
      core.applyEpkUpdate(epkStore, epkBob, bob.ikSigPub, t0, {
        contactId: "alice",
        expectedInboxId: alice.inboxId,
        deviceId: bob.deviceId,
      });
    }).toThrow(/KEY_CHANGED|INVALID_PAYLOAD/);
    expect(core.shouldSendDeliveryReceipt({ type: "EPK_UPDATE", sentTsMs: t0, record: epkBob })).toBe(false);
    expect(core.shouldSendDeliveryReceipt({ type: "DELIVERY_RECEIPT", sentTsMs: t0, targetEnvelopeId: new Uint8Array(16) })).toBe(false);
    expect(core.shouldSendDeliveryReceipt({ type: "TEXT", sentTsMs: t0, text: "hi" })).toBe(true);

    // Item 9: Sequence plausibility (> now + 1 day rejected)
    const implausible = core.generatePrekeyBundle(bob, { nowMs: t0, bundleSeq: t0 + 2 * 24 * 60 * 60 * 1000 });
    expect(() => core.verifyPrekeyBundle(implausible.publicBundle, t0)).toThrow(/INVALID_PAYLOAD/);

    // Item 10: OrbitEnvelopeError.diagnosticCode is non-enumerable with accessor
    const err = new core.OrbitEnvelopeError("AEAD_FAILED");
    expect(Object.keys(err)).not.toContain("diagnosticCode");
    expect(err.getDiagnosticCode()).toBe("AEAD_FAILED");
  });
});
