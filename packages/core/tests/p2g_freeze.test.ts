import { describe, expect, it, vi } from "vitest";
import * as core from "../src/index.js";
import * as primitives from "../src/primitives.js";
import * as pqxdh from "../src/pqxdh.js";
import * as ratchet from "../src/ratchet.js";
import * as codec from "../src/codec.js";

function id(deviceId = 1, seed = core.randomBytes(32)): core.LongTermIdentity {
  return core.deriveLongTermIdentity(seed, { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

function makeContact(contactId: string, identity: core.LongTermIdentity): core.ContactRecord {
  return {
    contactId,
    inboxId: identity.inboxId.slice(),
    identity: toTuple(identity),
  };
}

describe("Core v1 Freeze Review Round (Items 1–8)", () => {
  it("Item 1: restore-safe monotonic bundleSeq and EPK recordSeq survive recovery-phrase restore", () => {
    const phrase = core.generateRecoveryPhrase();
    const seed = core.mnemonicToMasterSeed(phrase);
    const t0 = 1_700_000_000_000;
    const bob0 = core.deriveLongTermIdentity(seed, { deviceId: 1 });
    const b0 = core.restorePrekeyBundle(bob0, { nowMs: t0 });
    const epk0 = core.createSignedEpkUpdate(bob0, b0.secrets, core.nextMonotonicSeq(0, t0), t0);

    // Alice pins Bob's sequences
    const pinnedMinBundleSeq = b0.publicBundle.bundleSeq;
    const pinnedMinEpkSeq = epk0.recordSeq;
    const epkStore = new Map<string, core.SignedEpkUpdate>();
    core.applyEpkUpdate(epkStore, epk0, bob0.ikSigPub, t0);

    // Bob wipes local state, restores from recovery phrase later (tRestore > t0)
    const tRestore = t0 + 60_000;
    const restoredSeed = core.mnemonicToMasterSeed(phrase);
    const bobRestored = core.deriveLongTermIdentity(restoredSeed, { deviceId: 1 });
    const bRestored = core.restorePrekeyBundle(bobRestored, { nowMs: tRestore });
    const epkRestored = core.createSignedEpkUpdate(
      bobRestored,
      bRestored.secrets,
      core.nextMonotonicSeq(0, tRestore),
      tRestore
    );

    expect(bRestored.publicBundle.bundleSeq).toBeGreaterThan(pinnedMinBundleSeq);
    expect(epkRestored.recordSeq).toBeGreaterThan(pinnedMinEpkSeq);

    // Alice with pinned min seqs still accepts restored bundle & EPK_UPDATE
    const verified = core.verifyPrekeyBundle(bRestored.publicBundle, tRestore, {
      minBundleSeq: pinnedMinBundleSeq,
    });
    expect(verified.bundleSeq).toBe(bRestored.publicBundle.bundleSeq);
    const applied = core.applyEpkUpdate(epkStore, epkRestored, bob0.ikSigPub, tRestore);
    expect(applied.recordSeq).toBe(epkRestored.recordSeq);
  });

  it("Item 2: BUNDLE_VALIDITY_MS (14d) separated from ROTATION_INTERVAL_MS (7d); no-option defaults valid through day 13 and 2 rotations", () => {
    const DAY = 24 * 60 * 60 * 1000;
    expect(core.BUNDLE_VALIDITY_MS).toBe(14 * DAY);
    expect(core.ROTATION_INTERVAL_MS).toBe(7 * DAY);

    const bob = id(1);
    const b0 = core.generatePrekeyBundle(bob);
    const issued0 = b0.publicBundle.issuedAtMs;
    expect(b0.publicBundle.expiresAtMs - issued0).toBe(14 * DAY);
    expect(core.verifyPrekeyBundle(b0.publicBundle, issued0 + 13 * DAY).bundleSeq).toBe(b0.publicBundle.bundleSeq);

    const b1 = core.rotatePrekeyBundle(bob, b0.secrets);
    expect(b1.secrets.retiredSpks.length).toBe(1);
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets);
    expect(b2.secrets.retiredSpks.length).toBe(2);
    expect(b2.publicBundle.expiresAtMs - b2.publicBundle.issuedAtMs).toBe(14 * DAY);
  });

  it("Item 3a: pqxdhInitiate requires expectedIdentity + expectedInboxId (or explicit { tofu: true }) verified before ML-KEM encap", () => {
    const alice = id(1);
    const bob = id(1);
    const eve = id(1);
    const t0 = 1_700_000_000_000;
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const kemSpy = vi.spyOn(primitives, "mlKem768Encapsulate");
    try {
      expect(() =>
        pqxdh.pqxdhInitiate({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(eve),
          expectedInboxId: bob.inboxId,
          nowMs: t0,
        })
      ).toThrow(/KEY_CHANGED/);
      expect(kemSpy).not.toHaveBeenCalled();

      expect(() =>
        pqxdh.pqxdhInitiate({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: eve.inboxId,
          nowMs: t0,
        })
      ).toThrow(/KEY_CHANGED/);
      expect(kemSpy).not.toHaveBeenCalled();

      // Explicit { tofu: true } succeeds for first contact without an invite
      const tofuInit = pqxdh.pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        tofu: true,
        nowMs: t0,
      });
      expect(tofuInit.sessionKey.length).toBe(32);
      expect(kemSpy).toHaveBeenCalledTimes(1);
    } finally {
      kemSpy.mockRestore();
    }
  });

  it("Item 3b: PartitionedReplayCache enforces per-identity quota separately from global SPK partition cap", () => {
    const cache = core.createSeenInitCache({ maxTagsPerSpk: 10, maxTagsPerIdentityPerSpk: 2 });
    cache.commit(1, core.randomBytes(32), { sessionId: "s1", identityHash: "idA" });
    cache.commit(1, core.randomBytes(32), { sessionId: "s2", identityHash: "idA" });

    expect(() => {
      cache.checkWritable(1, core.randomBytes(32), "idA");
    }).toThrow(/IDENTITY_INIT_QUOTA_EXCEEDED/);

    // Different identity in the same SPK partition still succeeds up to global cap
    cache.commit(1, core.randomBytes(32), { sessionId: "s3", identityHash: "idB" });
    expect(cache.partitionSize(1)).toBe(3);
  });

  it("Item 3c & 3e: pruneGlarePair is pure (returns retiredStates) and rotatePrekeyBundle does not alias opks/pqOts Maps", () => {
    const bob = id(1);
    const alice = id(1);
    const t0 = 1_700_000_000_000;
    const b0 = core.generatePrekeyBundle(bob, { nowMs: t0, numOpks: 2, numPqOt: 2 });
    const b1 = core.rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 1000 });

    // 3e: deleting from b1.secrets.opks must not mutate b0.secrets.opks
    const firstKey = b1.secrets.opks.keys().next().value;
    if (firstKey === undefined) throw new Error("expected opk");
    b1.secrets.opks.delete(firstKey);
    expect(b0.secrets.opks.has(firstKey)).toBe(true);
    expect(b0.secrets.opks.size).toBe(2);
    expect(b1.secrets.opks.size).toBe(1);

    // 3c: pruneGlarePair is pure and does not zeroize losingState in place
    const init1 = pqxdh.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: b0.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const init2 = pqxdh.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: b0.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const cState = ratchet.initSenderRatchet(init1.sessionKey, init1.ad, b0.publicBundle.spkPub);
    const lState = ratchet.initSenderRatchet(init2.sessionKey, init2.ad, b0.publicBundle.spkPub);
    const lRkCopy = lState.RK.slice();

    const pair = core.createGlareSessionPair({ canonicalState: cState, losingState: lState, createdAtMs: t0 });
    const pruned = core.pruneGlarePair(pair, t0 + core.GLARE_RETIRE_TIMEOUT_MS + 1);
    expect(pruned.pair.losingState).toBeNull();
    expect(pruned.retiredStates.length).toBe(1);
    // Still intact until caller persists and explicitly zeroizes
    expect(lState.RK).toEqual(lRkCopy);
    for (const s of pruned.retiredStates) {
      core.zeroizeRatchetState(s);
    }
    expect(lState.RK.every((b) => b === 0)).toBe(true);
  });

  it("Item 3f: verifyRecoveryWords rejects duplicate indices and mismatched requested set", () => {
    const phrase = core.generateRecoveryPhrase();
    const words = phrase.split(" ");
    expect(
      core.verifyRecoveryWords(phrase, [
        { index: 0, word: words[0] ?? "" },
        { index: 0, word: words[0] ?? "" },
        { index: 1, word: words[1] ?? "" },
      ])
    ).toBe(false);

    expect(
      core.verifyRecoveryWords(
        phrase,
        [
          { index: 0, word: words[0] ?? "" },
          { index: 1, word: words[1] ?? "" },
          { index: 2, word: words[2] ?? "" },
        ],
        [0, 1, 3]
      )
    ).toBe(false);

    expect(
      core.verifyRecoveryWords(
        phrase,
        [
          { index: 2, word: words[2] ?? "" },
          { index: 0, word: words[0] ?? "" },
          { index: 1, word: words[1] ?? "" },
        ],
        [0, 1, 2]
      )
    ).toBe(true);
  });

  it("Items 4, 5 & 6: prepareOutbound + handshake state machine + bounded pending non-init & quarantine rate limiting", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const epkRec = core.createSignedEpkUpdate(bob, bobGen.secrets, 1, t0);

    // Item 5: prepareOutbound enforces pinned identity, EPK_UPDATE, init-attach, and size caps
    const out1 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("hello-bob"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    expect(out1.envelope.epkId).toBe(epkRec.epkId);
    expect(out1.pqxdhHeader).toBeDefined();
    expect(out1.needsCommit).toBe(true);

    // Oversized payload while awaitingFirstReply must be split into <= 512 B init + follow-up (or rejected if single init requested)
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        latestEpkUpdate: epkRec,
        plaintext: new Uint8Array(core.MAX_INIT_INNER_BUCKET + 100),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    // Bob receives Alice's init via receiveEnvelope
    const bobContacts = [makeContact("alice", alice)];
    const bobSessions = new Map<string, core.SessionEntry>();
    const bobSeen = core.createSeenInitCache();
    const rec1 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: bobSeen,
      contacts: bobContacts,
      sessionId: "sess-1",
      existingSessions: bobSessions,
      nowMs: t0,
    });
    expect(rec1.kind).toBe("message");
    if (rec1.kind !== "message") throw new Error("expected message");
    expect(core.UTF8_DECODER.decode(core.unpadPlaintext(rec1.plaintext))).toBe("hello-bob");
    bobSessions.set(rec1.identityHash, { sessionId: rec1.sessionId, state: rec1.state, identity: toTuple(alice) });

    // Item 4: non-init from unknown identity buffers in bounded PendingNonInitBuffer and returns needs_handshake
    const charlie = id(1);
    const charlieOut = core.prepareOutbound({
      senderIdentity: charlie,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("init-lost"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const charlieFollowup = core.prepareOutbound({
      senderIdentity: charlie,
      sessionState: charlieOut.nextState,
      recipientIdentity: toTuple(bob),
      recipientInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("non-init-straggler"),
      awaitingFirstReply: false,
      nowMs: t0 + 100,
    });
    const pendingBuf = core.createPendingNonInitBuffer({ maxPerIdentity: 2, ttlMs: 10_000 });
    const recUnknown = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: charlieFollowup.envelope,
      seenInitCache: bobSeen,
      contacts: bobContacts,
      sessionId: "sess-c",
      existingSessions: bobSessions,
      pendingNonInitBuffer: pendingBuf,
      nowMs: t0 + 100,
    });
    expect(recUnknown.kind).toBe("needs_handshake");
    expect(pendingBuf.countForIdentity(core.computeIdentityTupleHash(toTuple(charlie)), t0 + 100)).toBe(1);

    // Item 6: bounded quarantine store & UI rate limit
    const qStore = core.createQuarantineStore({ maxEntries: 2, uiRateLimitMs: 5000 });
    expect(qStore.record("inbox1", "hash1", t0).notifyUi).toBe(true);
    expect(qStore.record("inbox1", "hash2", t0 + 1000).notifyUi).toBe(false); // rate-limited
    expect(qStore.record("inbox2", "hash3", t0 + 6000).size).toBe(2); // bounded at 2
  });

  it("Item 7: EPK_UPDATE binds protocolVersion, suiteId, deviceId, inboxId, epkId, epkPub, expiresAtMs, recordSeq and rejects cross-context", () => {
    const t0 = 1_700_000_000_000;
    const bob = id(1);
    const b0 = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const epkRec = core.createSignedEpkUpdate(bob, b0.secrets, 1, t0);
    expect(core.verifyEpkUpdateRecord(epkRec, bob.ikSigPub, t0, { deviceId: bob.deviceId })).toBe(true);

    // Cross-context / deviceId mismatch fails
    expect(core.verifyEpkUpdateRecord(epkRec, bob.ikSigPub, t0, { deviceId: 2 })).toBe(false);
    // Verifying EPK_UPDATE signature as IdentityBinding fails
    expect(core.verifyIdentityBinding(toTuple(bob), epkRec.sig)).toBe(false);
  });

  it("Item 8: N4 straggler in MKSKIPPED decrypts after DH turn, x25519 spy fires on new DH, N6 zeros actual decoded buffers", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const init = pqxdh.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const resp = pqxdh.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: toTuple(alice),
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs: t0,
    });
    let sA = ratchet.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    let sB = ratchet.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);

    // Alice sends msg0 (dropped/delayed) and msg1 (delivered) on chain 0
    const a0 = ratchet.ratchetEncrypt(sA, core.UTF8_ENCODER.encode("straggler-0"));
    const a1 = ratchet.ratchetEncrypt(a0.state, core.UTF8_ENCODER.encode("msg-1"));
    sA = a1.state;
    sB = ratchet.ratchetDecrypt(sB, a1.packet, { nowMs: t0 }).state; // skips msg0 into MKSKIPPED

    // Bob replies (DH turn) and Alice sends on new chain 1 (retires chain 0 DH pub)
    const b0 = ratchet.ratchetEncrypt(sB, core.UTF8_ENCODER.encode("bob-reply"));
    sB = b0.state;
    sA = ratchet.ratchetDecrypt(sA, b0.packet, { nowMs: t0 }).state;
    const a2 = ratchet.ratchetEncrypt(sA, core.UTF8_ENCODER.encode("new-chain-2"));

    const xSpy = vi.spyOn(primitives, "x25519SharedSecret");
    try {
      // Positive control: legitimate new-DH decrypt fires x25519SharedSecret
      const dec2 = ratchet.ratchetDecrypt(sB, a2.packet, { nowMs: t0 });
      expect(xSpy).toHaveBeenCalled();
      sB = dec2.state;

      // Straggler a0 from retired chain whose key is in MKSKIPPED STILL decrypts without x25519
      xSpy.mockClear();
      const dec0 = ratchet.ratchetDecrypt(sB, a0.packet, { nowMs: t0 });
      expect(core.UTF8_DECODER.decode(dec0.plaintext)).toBe("straggler-0");
      expect(xSpy).not.toHaveBeenCalled();
    } finally {
      xSpy.mockRestore();
    }

    // N6: actual decoded buffers (not just spy) are zeroed on decodeRatchetState failure
    const badCombo: core.RatchetState = { ...sB, DHr: null, CKr: new Uint8Array(32).fill(9) };
    const encoded = core.encodeRatchetState(badCombo);
    const allocated: Uint8Array[] = [];
    const origZeroize = core.zeroize;
    // Capture buffers passed to zeroize during decodeRatchetState
    const zSpy = vi.spyOn(codec, "zeroize").mockImplementation((...bufs: ReadonlyArray<Uint8Array | null | undefined>) => {
      for (const b of bufs) {
        if (b) allocated.push(b);
      }
      origZeroize(...bufs);
    });
    try {
      expect(() => core.decodeRatchetState(encoded, { nowMs: t0 })).toThrow(/INVALID_STATE/);
      expect(allocated.length).toBeGreaterThanOrEqual(2);
      for (const buf of allocated) {
        expect(buf.every((v) => v === 0)).toBe(true);
      }
    } finally {
      zSpy.mockRestore();
    }
  });
});
