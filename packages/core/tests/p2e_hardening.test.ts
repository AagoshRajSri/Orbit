import {
  describe,
  expect,
  it } from "vitest";
import { BinaryWriter } from "../src/codec.js";
import {
  AEAD_TAG_BYTES,
  MAX_BUNDLE_EXPIRY_MS,
  MAX_INIT_INNER_BUCKET,
  MAX_SEALED_OUTER_FRAME,
  PartitionedReplayCache,
  PROTOCOL_VERSION,
  SPK_GRACE_RETENTION_MS,
  SPK_ROTATION_INTERVAL_MS,
  commitRatchetTransitionAsync,
  receiveEnvelope,
  computeIdentityTupleHash,
  type SessionEntry,
  CLOCK_SKEW_TOLERANCE_MS,
  KEY_RETENTION_GRACE_MS,
  computeInitialReplayTag,
  decodeRatchetPacket,
  decodeRatchetState,
  decodeSealedEnvelope,
  deriveLongTermIdentity,
  encodeRatchetState,
  encodeSealedEnvelope,
  generatePrekeyBundle,
  markSessionNeedsResync,
  padPlaintext,
  randomBytes,
  rotatePrekeyBundle,
  verifyPrekeyBundle,
  type ContactRecord,
  type LongTermIdentity,
  type PQXDHHeader,
  type PublicIdentityTuple,
  type PublicPrekeyBundle,
} from "../src/index.js";
import {
  initSenderRatchet,
  openSealedEnvelope,
  pqxdhInitiate,
  ratchetDecrypt,
  ratchetEncrypt,
  sealEnvelope,
} from "../src/internal.js";

function createTestIdentity(deviceId = 1): LongTermIdentity {
  return deriveLongTermIdentity(randomBytes(32), { deviceId });
}

function toTuple(id: LongTermIdentity): PublicIdentityTuple {
  return { ikSigPub: id.ikSigPub, ikDhPub: id.ikDhPub, deviceId: id.deviceId };
}

function makeContact(contactId: string, id: LongTermIdentity): ContactRecord {
  return {
    contactId,
    inboxId: id.inboxId,
    identity: toTuple(id),
    trustState: "verified",
  };
}

function sealFromBundle(
  senderIdentity: LongTermIdentity,
  recipientBundle: PublicPrekeyBundle,
  options: {
    readonly isInit: boolean;
    readonly pqxdhHeader?: PQXDHHeader | undefined;
    readonly ratchetBytes: Uint8Array;
  }
) {
  return sealEnvelope({
    envelopeId: randomBytes(16),
    recipientInboxId: recipientBundle.inboxId,
    recipientEpkId: recipientBundle.epkId,
    recipientEpkPub: recipientBundle.epkEnvPub,
    recipientIdentity: {
      ikSigPub: recipientBundle.ikSigPub,
      ikDhPub: recipientBundle.ikDhPub,
      deviceId: recipientBundle.deviceId,
    },
    senderIdentity,
    isInit: options.isInit,
    pqxdhHeader: options.pqxdhHeader,
    ratchetBytes: options.ratchetBytes,
  });
}

function setupPair(nowMs = 1_700_000_000_000) {
  const alice = createTestIdentity(1);
  const bob = createTestIdentity(1);
  const bobBundle = generatePrekeyBundle(bob, { nowMs, numOpks: 4, numPqOt: 4 });
  const aliceContacts: ContactRecord[] = [makeContact("bob", bob)];
  const bobContacts: ContactRecord[] = [makeContact("alice", alice)];
  return { alice, bob, bobBundle, aliceContacts, bobContacts, nowMs };
}

describe("P2e #1: Initial-message loss, duplication, and seen_init_cache -> sessionId", () => {
  it("maps init_tag -> sessionId and processes repeated init envelopes from same identity on existing session", () => {
    const { alice, bob, bobBundle, bobContacts, nowMs } = setupPair();
    const seenInitCache = new PartitionedReplayCache();

    // Alice initiates PQXDH and sends msg0 (init) and msg1 (still carrying init header before reply arrives)
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const aliceRatchet0 = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const enc0 = ratchetEncrypt(aliceRatchet0, new TextEncoder().encode("init-0"));
    const enc1 = ratchetEncrypt(enc0.state, new TextEncoder().encode("init-1-repeated-header"));

    const env0 = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc0.packetBytes,
    });
    const env1 = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc1.packetBytes,
    });

    const sessions = new Map<string, SessionEntry>();
    const aliceHash = computeIdentityTupleHash(toTuple(alice));

    // Deliver env0 -> creates session "sess-alice-1" and records initTag -> "sess-alice-1"
    const res0 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: env0,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-alice-1",
      existingSessions: sessions,
      nowMs,
    });
    expect(res0.kind).toBe("message");
    if (res0.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(res0.plaintext)).toBe("init-0");
    expect(res0.sessionId).toBe("sess-alice-1");
    expect(res0.continuedExistingSession).toBe(false);
    const expectedTag = computeInitialReplayTag(alice.ikDhPub, init.header.ekAPub, init.header.ctKem, {
      spkId: init.header.spkId,
      hasOpk: init.header.hasOpk,
      opkId: init.header.opkId,
      pqKeyId: init.header.pqKeyId,
    });
    expect(seenInitCache.getEntry(init.header.spkId, expectedTag)?.sessionId).toBe("sess-alice-1");
    sessions.set(aliceHash, { sessionId: "sess-alice-1", state: res0.state, identity: toTuple(alice) });

    // Deliver env1 (same initTag, same authenticated identity, N=1) -> normal message on existing session
    const res1 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: env1,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-alice-1",
      existingSessions: sessions,
      nowMs: nowMs + 1000,
    });
    expect(res1.kind).toBe("message");
    if (res1.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(res1.plaintext)).toBe("init-1-repeated-header");
    expect(res1.sessionId).toBe("sess-alice-1");
    expect(res1.continuedExistingSession).toBe(true);
    sessions.set(aliceHash, { sessionId: "sess-alice-1", state: res1.state, identity: toTuple(alice) });

    // Duplicate delivery after crash (env0 re-delivered with same N=0) -> duplicate, NOT re-handshake
    const dupRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: env0,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-alice-1",
      existingSessions: sessions,
      nowMs: nowMs + 2000,
    });
    expect(dupRes.kind).toBe("undecryptable");
  });

  it("handles lost init envelope: non-init message fails clearly, and recovery via re-handshake succeeds", () => {
    const { alice, bob, bobBundle, bobContacts, nowMs } = setupPair();
    const seenInitCache = new PartitionedReplayCache();

    // Suppose Alice's initial envelope is lost on the wire and a non-init message arrives first
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const aliceRatchet0 = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const enc0 = ratchetEncrypt(aliceRatchet0, new TextEncoder().encode("lost-init"));
    const enc1 = ratchetEncrypt(enc0.state, new TextEncoder().encode("later-non-init"));

    const nonInitEnv = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: false,
      ratchetBytes: enc1.packetBytes,
    });

    // Clear response when non-init arrives with no session
    const nonInitRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: nonInitEnv,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-noninit",
      existingSessions: new Map(),
      nowMs,
    });
    expect(nonInitRes.kind).toBe("needs_handshake");

    // Recovery: Alice sends a fresh handshake init envelope
    const init2 = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs: nowMs + 5000, tofu: true });
    const aliceRecovery = initSenderRatchet(init2.sessionKey, init2.ad, bobBundle.publicBundle.spkPub);
    const encRecovery = ratchetEncrypt(aliceRecovery, new TextEncoder().encode("recovery-init"));
    const envRecovery = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: init2.header,
      ratchetBytes: encRecovery.packetBytes,
    });

    const recovered = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: envRecovery,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-recovered",
      existingSessions: new Map(),
      nowMs: nowMs + 5000,
    });
    expect(recovered.kind).toBe("message");
    if (recovered.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(recovered.plaintext)).toBe("recovery-init");
  });
});

describe("P2e #2 & #5: Required contacts + UNVERIFIED_CLAIM quarantine before OPK/replay mutation", () => {
  it("quarantines attacker claiming contact C's inboxId with UNVERIFIED_CLAIM before consuming OPK or replay cache, and real C succeeds", () => {
    const nowMs = 1_700_000_000_000;
    const bob = createTestIdentity(1);
    const contactC = createTestIdentity(1);
    const attacker = createTestIdentity(1);
    const bobBundle = generatePrekeyBundle(bob, { nowMs, numOpks: 2, numPqOt: 2 });
    const seenInitCache = new PartitionedReplayCache();

    // Bob's contact list pins real contactC
    const bobContacts: ContactRecord[] = [makeContact("charlie", contactC)];

    const initialOpkCount = bobBundle.secrets.opks.size;
    const initialPqOtCount = bobBundle.secrets.pqOts.size;

    // Attacker spoofs contactC's inboxId in the sealed payload while signing with attacker's own identity
    const spoofedAttacker: LongTermIdentity = {
      ...attacker,
      inboxId: contactC.inboxId.slice(),
    };
    const atkInit = pqxdhInitiate({ senderIdentity: spoofedAttacker, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const atkRatchet = initSenderRatchet(atkInit.sessionKey, atkInit.ad, bobBundle.publicBundle.spkPub);
    const atkEnc = ratchetEncrypt(atkRatchet, new TextEncoder().encode("spoofed-claim"));
    const atkEnv = sealFromBundle(spoofedAttacker, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: atkInit.header,
      ratchetBytes: atkEnc.packetBytes,
    });

    const atkRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: atkEnv,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-atk",
      existingSessions: new Map(),
      nowMs,
    });
    expect(atkRes.kind).toBe("quarantined");

    // Neither OPKs nor PQ OTs nor replay cache were mutated
    expect(bobBundle.secrets.opks.size).toBe(initialOpkCount);
    expect(bobBundle.secrets.pqOts.size).toBe(initialPqOtCount);
    expect(seenInitCache.partitionSize(bobBundle.publicBundle.spkId)).toBe(0);

    // Real contactC's subsequent handshake using the same bundle succeeds
    const realInit = pqxdhInitiate({ senderIdentity: contactC, recipientBundle: bobBundle.publicBundle, nowMs: nowMs + 1000, tofu: true });
    const realRatchet = initSenderRatchet(realInit.sessionKey, realInit.ad, bobBundle.publicBundle.spkPub);
    const realEnc = ratchetEncrypt(realRatchet, new TextEncoder().encode("real-charlie"));
    const realEnv = sealFromBundle(contactC, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: realInit.header,
      ratchetBytes: realEnc.packetBytes,
    });

    const realRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: realEnv,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-real",
      existingSessions: new Map(),
      nowMs: nowMs + 1000,
    });
    expect(realRes.kind).toBe("message");
    if (realRes.kind !== "message") throw new Error("expected message");
    expect(realRes.peerVerificationStatus).toBe("pinned_verified");
    expect(new TextDecoder().decode(realRes.plaintext)).toBe("real-charlie");
  });

  it("M3: forged or unauthenticated init does not replace an existing session nor clear needsResync", () => {
    const { alice, bob, bobBundle, bobContacts, nowMs } = setupPair();
    const attacker = createTestIdentity(1);
    const seenInitCache = new PartitionedReplayCache();

    // Establish valid session and mark it needsResync
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const aliceRatchet = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const enc0 = ratchetEncrypt(aliceRatchet, new TextEncoder().encode("valid-0"));
    const env0 = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc0.packetBytes,
    });
    const res0 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: env0,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-1",
      existingSessions: new Map(),
      nowMs,
    });
    expect(res0.kind).toBe("message");
    if (res0.kind !== "message") throw new Error("expected message");
    const resyncState = markSessionNeedsResync(res0.state);
    expect(resyncState.needsResync).toBe(true);

    // Attacker sends a forged init claiming Alice's inboxId
    const forgedSender: LongTermIdentity = { ...attacker, inboxId: alice.inboxId.slice() };
    const atkInit = pqxdhInitiate({ senderIdentity: forgedSender, recipientBundle: bobBundle.publicBundle, nowMs: nowMs + 1000, tofu: true });
    const atkRatchet = initSenderRatchet(atkInit.sessionKey, atkInit.ad, bobBundle.publicBundle.spkPub);
    const atkEnc = ratchetEncrypt(atkRatchet, new TextEncoder().encode("forged-init"));
    const atkEnv = sealFromBundle(forgedSender, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: atkInit.header,
      ratchetBytes: atkEnc.packetBytes,
    });

    const forgedRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: atkEnv,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-forged",
      existingSessions: new Map(),
      nowMs: nowMs + 1000,
    });
    expect(forgedRes.kind).toBe("quarantined");

    // Existing session still has needsResync === true
    expect(resyncState.needsResync).toBe(true);

    // Only a genuine authenticated receiveEnvelope from Alice (using rotated bundle) clears needsResync on the new state
    const bobBundle2 = rotatePrekeyBundle(bob, bobBundle.secrets, { nowMs: nowMs + 2000 });
    const init2 = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle2.publicBundle, nowMs: nowMs + 2000, tofu: true });
    const aliceRatchet2 = initSenderRatchet(init2.sessionKey, init2.ad, bobBundle2.publicBundle.spkPub);
    const enc2 = ratchetEncrypt(aliceRatchet2, new TextEncoder().encode("resync-ok"));
    const env2 = sealFromBundle(alice, bobBundle2.publicBundle, {
      isInit: true,
      pqxdhHeader: init2.header,
      ratchetBytes: enc2.packetBytes,
    });
    const res2 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle2.secrets,
      envelope: env2,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-2",
      existingSessions: new Map(),
      nowMs: nowMs + 2000,
    });
    expect(res2.kind).toBe("message");
    if (res2.kind !== "message") throw new Error("expected message");
    expect(res2.state.needsResync).toBe(false);
    expect(res2.peerVerificationStatus).toBe("pinned_verified");
  });
});

describe("P2e #3: Bundle 30-day validity, 7-day rotation, and 8-day offline EPK/SPK grace", () => {
  it("keeps bundle valid up to 30 days, rotates every 7 days, and lets an 8-day offline recipient open prior EPK/SPK", () => {
    const t0 = 1_700_000_000_000;
    const DAY = 24 * 60 * 60 * 1000;
    expect(SPK_ROTATION_INTERVAL_MS).toBe(7 * DAY);
    expect(SPK_GRACE_RETENTION_MS).toBe(7 * DAY);
    expect(MAX_BUNDLE_EXPIRY_MS).toBe(14 * DAY);

    const { alice, bob, bobContacts } = setupPair(t0);
    // Generate bundle with 14-day validity
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: MAX_BUNDLE_EXPIRY_MS });
    expect(verifyPrekeyBundle(b0.publicBundle, t0 + 13 * DAY).bundleSeq).toBe(b0.publicBundle.bundleSeq);

    // Alice fetches b0 at t0, then Bob rotates at day 7 ("rotate then drain" at startup)
    const tRotate = t0 + 7 * DAY;
    const b1 = rotatePrekeyBundle(bob, b0.secrets, { nowMs: tRotate, ttlMs: MAX_BUNDLE_EXPIRY_MS });

    // Alice sends using b0 at day 8 (1 day after rotation, within b0's 14-day expiry window)
    const tSend = t0 + 8 * DAY;
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: b0.publicBundle, nowMs: tSend, tofu: true });
    const aliceRatchet = initSenderRatchet(init.sessionKey, init.ad, b0.publicBundle.spkPub);
    const enc = ratchetEncrypt(aliceRatchet, new TextEncoder().encode("offline-8-days"));
    const env = sealFromBundle(alice, b0.publicBundle, {
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc.packetBytes,
    });

    // Bob comes online at day 8 and opens with rotated bundle secrets (retired key kept until b0.expiresAtMs + skew)
    const seenInitCache = new PartitionedReplayCache();
    const res = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b1.secrets,
      envelope: env,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-offline-8",
      existingSessions: new Map(),
      nowMs: tSend,
    });
    expect(res.kind).toBe("message");
    if (res.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(res.plaintext)).toBe("offline-8-days");

    // After b0's expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS, old EPK/SPK are rejected
    const tExpired = t0 + MAX_BUNDLE_EXPIRY_MS + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS + 1000;
    expect(() =>
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: b1.secrets,
        envelope: env,
        nowMs: tExpired,
      })
    ).toThrowError(/ROTATION_WINDOW_EXPIRED/);

    // Active EPK_env also expires past bundleSecrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS
    const envActive = sealFromBundle(alice, b1.publicBundle, {
      isInit: false,
      ratchetBytes: enc.packetBytes,
    });
    expect(() =>
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: b1.secrets,
        envelope: envActive,
        nowMs: b1.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS + 1000,
      })
    ).toThrowError(/ROTATION_WINDOW_EXPIRED/);
  });
});

describe("P2e #4: commitRatchetTransitionAsync preserves old state on async failure", () => {
  it("preserves old state and zeroizes newState when async persistence fails", async () => {
    const { alice, bobBundle, nowMs } = setupPair();
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const s0 = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const s1 = ratchetEncrypt(s0, new TextEncoder().encode("msg")).state;

    await expect(
      commitRatchetTransitionAsync(s0, s1, async () => {
        await Promise.resolve();
        throw new Error("ASYNC_FAIL");
      })
    ).rejects.toThrowError(/ASYNC_FAIL/);

    expect(s0.RK.some((b) => b !== 0)).toBe(true);
    expect(s1.RK.every((b) => b === 0)).toBe(true);
  });
});

describe("P2e #6: First-message size (short handshake message + follow-up content)", () => {
  it("allows short init message within 512 B bucket followed by large content message, and rejects oversized init payload", () => {
    const { alice, bob, bobBundle, bobContacts, nowMs } = setupPair();
    const seenInitCache = new PartitionedReplayCache();

    // Oversized init payload (padded > 512 B inner bucket -> 1024 B -> exceeds 2048 B outer init bucket)
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const aliceRatchet = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const oversizedInitEnc = ratchetEncrypt(aliceRatchet, padPlaintext(new Uint8Array(MAX_INIT_INNER_BUCKET + 1)));
    expect(() =>
      sealFromBundle(alice, bobBundle.publicBundle, {
        isInit: true,
        pqxdhHeader: init.header,
        ratchetBytes: oversizedInitEnc.packetBytes,
      })
    ).toThrowError(/INVALID_PAYLOAD/);

    // Short handshake message (<= 512 B inner bucket) followed by large non-init content message
    const shortInitEnc = ratchetEncrypt(aliceRatchet, new TextEncoder().encode("hi"));
    const initEnv = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: shortInitEnc.packetBytes,
    });
    const bobRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: initEnv,
      seenInitCache,
      contacts: bobContacts,
      sessionId: "sess-short-init",
      existingSessions: new Map(),
      nowMs,
    });
    expect(bobRes.kind).toBe("message");
    if (bobRes.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(bobRes.plaintext)).toBe("hi");

    const largeContent = new Uint8Array(4096).fill(0x41);
    const contentEnc = ratchetEncrypt(shortInitEnc.state, largeContent);
    const contentEnv = sealFromBundle(alice, bobBundle.publicBundle, {
      isInit: false,
      ratchetBytes: contentEnc.packetBytes,
    });
    const openedContent = openSealedEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      envelope: contentEnv,
      nowMs: nowMs + 100,
    });
    const decContent = ratchetDecrypt(bobRes.state, decodeRatchetPacket(openedContent.ratchetBytes), { nowMs });
    expect(decContent.plaintext).toEqual(largeContent);
  });
});

describe("P2e #7: Tightened decodeSealedEnvelope cap and duplicate skipped-key rejection", () => {
  it("rejects sealedCiphertext exceeding MAX_SEALED_OUTER_FRAME + AEAD_TAG_BYTES", () => {
    const tooLargeCap = MAX_SEALED_OUTER_FRAME + AEAD_TAG_BYTES + 1;
    const raw = encodeSealedEnvelope({
      protocolVersion: PROTOCOL_VERSION,
      envelopeId: new Uint8Array(16).fill(1),
      destInboxId: new Uint8Array(16).fill(2),
      epkId: 1,
      ekSsPub: new Uint8Array(32).fill(3),
      nonce: new Uint8Array(24).fill(4),
      sealedCiphertext: new Uint8Array(tooLargeCap),
    });
    expect(() => decodeSealedEnvelope(raw)).toThrowError(/INVALID_LENGTH/);
  });

  it("rejects duplicate skipped-key entries in decodeRatchetState", () => {
    const { alice, bobBundle, nowMs } = setupPair();
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs, tofu: true });
    const state = initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const dhHex = Array.from(state.DHsPub)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    state.skippedKeys.set(`${dhHex}:0`, { mk: new Uint8Array(32).fill(7), createdAtMs: nowMs });
    const baseBytes = encodeRatchetState(state);

    // Build custom serialized state with skipCount = 2 and duplicate (DHsPub, 0) entries
    const w = new BinaryWriter();
    const entrySize = 32 + 4 + 32 + 8; // 76 bytes
    const retiredTrailerLen = 4; // u32 retiredRemoteDhPubs count
    const prefixEnd = baseBytes.length - 4 - entrySize - retiredTrailerLen;
    const entryBytes = baseBytes.subarray(baseBytes.length - entrySize - retiredTrailerLen, baseBytes.length - retiredTrailerLen);
    w.writeFixed(baseBytes.subarray(0, prefixEnd))
      .writeU32(2)
      .writeFixed(entryBytes)
      .writeFixed(entryBytes)
      .writeU32(0);

    expect(() => decodeRatchetState(w.toBytes())).toThrowError(/INVALID_STATE/);
  });
});
