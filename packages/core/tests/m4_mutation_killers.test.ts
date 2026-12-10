import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";
import { BinaryWriter } from "../src/codec.js";
import { openSealedEnvelope, sealEnvelope } from "../src/sealedSender.js";
import { computeInitialReplayTag, receiveOnGlarePair } from "../src/pqxdh.js";

function id(deviceId = 1): core.LongTermIdentity {
  return core.deriveLongTermIdentity(core.randomBytes(32), { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

describe("M4 Mutation Killers (ratchet.ts & sealedSender.ts >= 90%)", () => {
  // Spec rule: ORBIT_PROTOCOL.md §5 & ADR 0011 — decodeRatchetState invariants, 64-entry retiredRemoteDhPubs cap, and CLOCK_SKEW
  it("ratchet.ts: assertRatchetInvariants branches, retiredRemoteDhPubs roundtrip & 64-cap eviction, CLOCK_SKEW boundary", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const init = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: toTuple(alice),
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs: t0,
    });

    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const b0 = internal.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);

    // Every invalid invariant branch in assertRatchetInvariants
    expect(() => { core.assertRatchetInvariants({ ...a0, DHr: null, CKr: new Uint8Array(32).fill(1) }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, DHr: null, Nr: 1 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, DHr: null, PN: 1 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, Ns: -1 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, Nr: -1 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, PN: -1 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => { core.assertRatchetInvariants({ ...a0, Ns: 1.5 }, t0); }).toThrow(/INVALID_STATE/);
    expect(() => {
      core.assertRatchetInvariants(
        {
          ...a0,
          skippedKeys: new Map([["11".repeat(32) + ":0", { mk: new Uint8Array(32).fill(1), createdAtMs: -1 }]]),
        },
        t0
      );
    }).toThrow(/INVALID_STATE/);

    // Exact CLOCK_SKEW_TOLERANCE_MS boundary on skipped key timestamp
    const atBoundary: core.RatchetState = {
      ...a0,
      skippedKeys: new Map([
        ["11".repeat(32) + ":0", { mk: new Uint8Array(32).fill(1), createdAtMs: t0 + core.CLOCK_SKEW_TOLERANCE_MS }],
      ]),
    };
    const decBoundary = core.decodeRatchetState(core.encodeRatchetState(atBoundary), { nowMs: t0 });
    expect(decBoundary.skippedKeys.size).toBe(1);

    const pastBoundary: core.RatchetState = {
      ...a0,
      skippedKeys: new Map([
        ["11".repeat(32) + ":0", { mk: new Uint8Array(32).fill(1), createdAtMs: t0 + core.CLOCK_SKEW_TOLERANCE_MS + 1 }],
      ]),
    };
    expect(() => core.decodeRatchetState(core.encodeRatchetState(pastBoundary), { nowMs: t0 })).toThrow(/INVALID_STATE/);

    // retiredRemoteDhPubs encode/decode roundtrip + > MAX_RETIRED_DH_PUBS rejection
    const withRetired: core.RatchetState = {
      ...a0,
      retiredRemoteDhPubs: ["aa".repeat(32), "bb".repeat(32)],
    };
    const decRetired = core.decodeRatchetState(core.encodeRatchetState(withRetired), { nowMs: t0 });
    expect(decRetired.retiredRemoteDhPubs).toEqual(["aa".repeat(32), "bb".repeat(32)]);

    const baseNoRetired = core.encodeRatchetState(a0);
    const w = new BinaryWriter();
    w.writeFixed(baseNoRetired.subarray(0, baseNoRetired.length - 4)).writeU32(core.MAX_RETIRED_DH_PUBS + 1);
    expect(() => core.decodeRatchetState(w.toBytes(), { nowMs: t0 })).toThrow(/INVALID_STATE/);

    // 66 DH turns -> retiredRemoteDhPubs stays bounded at MAX_RETIRED_DH_PUBS (64)
    let sA = a0;
    let sB = b0;
    for (let turn = 0; turn < 66; turn++) {
      const eA = internal.ratchetEncrypt(sA, core.UTF8_ENCODER.encode(`a-${String(turn)}`));
      sA = eA.state;
      sB = internal.ratchetDecrypt(sB, eA.packet, { nowMs: t0 }).state;

      const eB = internal.ratchetEncrypt(sB, core.UTF8_ENCODER.encode(`b-${String(turn)}`));
      sB = eB.state;
      sA = internal.ratchetDecrypt(sA, eB.packet, { nowMs: t0 }).state;
    }
    expect(sB.retiredRemoteDhPubs.length).toBe(core.MAX_RETIRED_DH_PUBS);
  }, 15_000);

  // Spec rule: ORBIT_PROTOCOL.md §4.2 & §6 — receiveEnvelope discriminated outcomes (SESSION_BREAK, duplicate, undecryptable, wrappers)
  it("sealedSender.ts: receiveEnvelope branches (SESSION_BREAK, duplicate, non-init on existing, wrappers) & prepareOutbound/buffers", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const epkRec = core.createSignedEpkUpdate(bob, bobGen.secrets, 1, t0);
    const bobContacts: core.ContactRecord[] = [
      { contactId: "alice", inboxId: alice.inboxId.slice(), identity: toTuple(alice) },
    ];
    const seen = core.createSeenInitCache();
    const sessions = new Map<string, core.SessionEntry>();

    // Missing sessionId / existingSessions -> INVALID_STATE
    const out0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("tofu-0"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    expect(() =>
      core.receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: out0.envelope,
        seenInitCache: seen,
        contacts: bobContacts,
        sessionId: "",
        existingSessions: sessions,
        nowMs: t0,
      })
    ).toThrow(/INVALID_STATE/);

    const r0 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out0.envelope,
      seenInitCache: seen,
      contacts: bobContacts,
      sessionId: "s-0",
      existingSessions: sessions,
      nowMs: t0,
    });
    expect(r0.kind).toBe("message");
    if (r0.kind !== "message") throw new Error("expected message");
    sessions.set(r0.identityHash, { sessionId: r0.sessionId, state: r0.state, identity: toTuple(alice) });

    // Duplicate on existing session (non-init replay of packet with N=0)
    const out1 = core.prepareOutbound({
      senderIdentity: alice,
      sessionState: out0.nextState,
      recipientIdentity: toTuple(bob),
      recipientInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("msg-1"),
      awaitingFirstReply: false,
      nowMs: t0 + 100,
    });
    const r1 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: seen,
      contacts: bobContacts,
      sessionId: "s-0",
      existingSessions: sessions,
      nowMs: t0 + 100,
    });
    expect(r1.kind).toBe("message");
    if (r1.kind !== "message") throw new Error("expected message");
    expect(r1.continuedExistingSession).toBe(true);
    sessions.set(r1.identityHash, { sessionId: r1.sessionId, state: r1.state, identity: toTuple(alice) });

    const rDup = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: out1.envelope,
      seenInitCache: seen,
      contacts: bobContacts,
      sessionId: "s-0",
      existingSessions: sessions,
      nowMs: t0 + 200,
    });
    expect(rDup.kind).toBe("undecryptable");

    // SESSION_BREAK on existing session (skip > MAX_SKIP_PER_CALL)
    let sJump = out1.nextState;
    for (let i = 0; i < core.MAX_SKIP_PER_CALL + 2; i++) {
      sJump = internal.ratchetEncrypt(sJump, core.UTF8_ENCODER.encode("skip")).state;
    }
    const outBreak = core.prepareOutbound({
      senderIdentity: alice,
      sessionState: sJump,
      recipientIdentity: toTuple(bob),
      recipientInboxId: bob.inboxId,
      latestEpkUpdate: epkRec,
      plaintext: core.UTF8_ENCODER.encode("break"),
      awaitingFirstReply: false,
      nowMs: t0 + 300,
    });
    const rBreak = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: outBreak.envelope,
      seenInitCache: seen,
      contacts: bobContacts,
      sessionId: "s-0",
      existingSessions: sessions,
      nowMs: t0 + 300,
    });
    expect(rBreak.kind).toBe("session_break");
    if (rBreak.kind === "session_break") {
      expect(rBreak.state.needsResync).toBe(true);
    }

    // openSealedEnvelopeOrThrow & receiveEnvelopeOrThrow collapse errors into OrbitEnvelopeError
    const badWire = core.encodeSealedEnvelope(out0.envelope);
    badWire[badWire.length - 1] = (badWire[badWire.length - 1] ?? 0) ^ 0xff;
    const badEnv = core.decodeSealedEnvelope(badWire);
    expect(() =>
      core.openSealedEnvelopeOrThrow({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: badEnv,
        nowMs: t0,
      })
    ).toThrowError(core.OrbitEnvelopeError);
    expect(() =>
      core.receiveEnvelopeOrThrow({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: badEnv,
        seenInitCache: seen,
        contacts: bobContacts,
        sessionId: "s-0",
        existingSessions: sessions,
        nowMs: t0,
      })
    ).toThrowError(core.OrbitEnvelopeError);

    // prepareOutbound error branches: expired EPK_UPDATE, mismatched EPK_UPDATE inbox, missing pqxdhHeader
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        sessionState: out1.nextState,
        recipientIdentity: toTuple(bob),
        recipientInboxId: bob.inboxId,
        latestEpkUpdate: epkRec,
        plaintext: core.UTF8_ENCODER.encode("exp"),
        awaitingFirstReply: false,
        nowMs: epkRec.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + 1,
      })
    ).toThrow(/BUNDLE_EXPIRED/);

    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        sessionState: out1.nextState,
        recipientIdentity: toTuple(bob),
        recipientInboxId: alice.inboxId,
        latestEpkUpdate: epkRec,
        plaintext: core.UTF8_ENCODER.encode("wrong-inbox"),
        awaitingFirstReply: false,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        tofu: true,
        sessionState: out1.nextState,
        plaintext: core.UTF8_ENCODER.encode("missing-hdr"),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    // PendingNonInitBuffer cap + TTL drain + QuarantineStore exact uiRateLimitMs boundary
    const buf = core.createPendingNonInitBuffer({ maxPerIdentity: 2, ttlMs: 1000 });
    buf.add("idX", out1.envelope, t0);
    buf.add("idX", out1.envelope, t0 + 100);
    buf.add("idX", out1.envelope, t0 + 200);
    expect(buf.countForIdentity("idX", t0 + 200)).toBe(2);
    expect(buf.drain("idX", t0 + 200).length).toBe(2);
    expect(buf.countForIdentity("idX", t0 + 200)).toBe(0);
    buf.add("idY", out1.envelope, t0);
    expect(buf.countForIdentity("idY", t0 + 1001)).toBe(0);

    const qs = core.createQuarantineStore({ maxEntries: 2, uiRateLimitMs: 1000 });
    expect(qs.record("in1", "h1", t0).notifyUi).toBe(true);
    expect(qs.record("in1", "h1", t0 + 999).notifyUi).toBe(false);
    expect(qs.record("in1", "h2", t0 + 1000).notifyUi).toBe(true);
    expect(qs.size).toBe(2);
  });

  // Spec rule: ORBIT_PROTOCOL.md §4.2–§4.3 — partitioned replay cache quotas, bounded non-init/quarantine buffers, prepareOutbound guards
  it("pqxdh.ts & sealedSender.ts: replay cache quotas/getSessionId, PendingNonInitBuffer byte/TTL bounds, QuarantineStore sweep, prepareOutbound & glare", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const eve = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });
    const epkBob = core.createSignedEpkUpdate(bob, bobGen.secrets, 1, t0);

    // pqxdh: getSessionId, empty-sessionId/identityHash commit guards, checkWritable on empty partition, missing target guard
    const cache = core.createSeenInitCache({ maxTagsPerSpk: 4, reservedKnownContacts: 2, maxTagsPerUnknownIdentityPerSpk: 2 });
    const tag1 = core.randomBytes(32);
    expect(cache.getSessionId(99, tag1)).toBeUndefined();
    expect(() => { cache.checkWritable(99, tag1, "h1", false); }).not.toThrow();
    expect(() => { cache.commit(1, tag1, { sessionId: "", identityHash: "h1" }); }).toThrow(/INVALID_STATE/);
    expect(() => { cache.commit(1, tag1, { sessionId: "s1", identityHash: "" }); }).toThrow(/INVALID_STATE/);
    cache.commit(1, tag1, { sessionId: "s1", identityHash: "h1" });
    expect(cache.getSessionId(1, tag1)).toBe("s1");
    expect(() =>
      // @ts-expect-error missing expectedIdentity/expectedInboxId or tofu
      internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: t0 })
    ).toThrow(/INVALID_STATE/);

    // pqxdhRespond exact active-SPK retention boundary: expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS
    const initExact = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const maxRetain = bobGen.secrets.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + core.KEY_RETENTION_GRACE_MS;
    expect(
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: toTuple(alice),
        header: initExact.header,
        replayCache: core.createSeenInitCache(),
        nowMs: maxRetain,
      }).sessionKey.length
    ).toBe(32);
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: toTuple(alice),
        header: initExact.header,
        replayCache: core.createSeenInitCache(),
        nowMs: maxRetain + 1,
      })
    ).toThrow(/INVALID_PREKEY_ID/);

    // prepareOutbound: initCountSent vs maxInitMessages, exact 512 B boundary, exact timeout boundary, recipientBundle + sessionState
    {
      const callerEnvId = new Uint8Array(16).fill(0xab);
      const outInitExact = core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        latestEpkUpdate: epkBob,
        plaintext: new Uint8Array(510), // 512 B padded exact boundary
        envelopeId: callerEnvId,
        awaitingFirstReply: true,
        initCountSent: 3,
        maxInitMessages: 4,
        handshakeStartedAtMs: t0,
        nowMs: t0 + core.INIT_HANDSHAKE_TIMEOUT_MS,
      });
      callerEnvId[0] ^= 0xff;
      expect(outInitExact.envelopeId[0]).toBe(0xab);
      expect(outInitExact.pqxdhHeader).toBeDefined();
      expect(outInitExact.envelope.epkId).toBe(epkBob.epkId);

      // Oversized by 1 byte -> throws INVALID_PAYLOAD
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: bob.inboxId,
          sessionState: outInitExact.nextState,
          pqxdhHeader: outInitExact.pqxdhHeader,
          plaintext: new Uint8Array(511), // > 512 B padded -> 1024 B bucket
          awaitingFirstReply: true,
          handshakeStartedAtMs: t0,
          initCountSent: 0,
          nowMs: t0,
        })
      ).toThrow(/INVALID_PAYLOAD/);

      // initCountSent === maxInitMessages -> sends as non-init (no pqxdhHeader, >512 B allowed!)
      const outNonInit = core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: outInitExact.nextState,
        pqxdhHeader: outInitExact.pqxdhHeader,
        plaintext: new Uint8Array(700),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        initCountSent: 4,
        maxInitMessages: 4,
        nowMs: t0,
      });
      expect(outNonInit.pqxdhHeader).toBeUndefined();

      // recipientBundle + latestEpkUpdate error paths
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: bob.inboxId,
          latestEpkUpdate: epkBob,
          plaintext: new Uint8Array(10),
          awaitingFirstReply: true,
          handshakeStartedAtMs: t0,
          nowMs: epkBob.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + 1,
        })
      ).toThrow(/BUNDLE_EXPIRED/);
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: eve.inboxId,
          plaintext: new Uint8Array(10),
          awaitingFirstReply: true,
          handshakeStartedAtMs: t0,
          nowMs: t0,
        })
      ).toThrow(/KEY_CHANGED/);
      const epkEve = core.createSignedEpkUpdate(eve, core.generatePrekeyBundle(eve, { nowMs: t0 }).secrets, 1, t0);
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: bob.inboxId,
          latestEpkUpdate: epkEve,
          plaintext: new Uint8Array(10),
          awaitingFirstReply: true,
          handshakeStartedAtMs: t0,
          nowMs: t0,
        })
      ).toThrow(/BUNDLE_EXPIRED|INVALID_SIGNATURE/);
    }
    const outInit = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("base"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    // PendingNonInitBuffer: global maxTotalBytes eviction, exact TTL boundary, empty drain
    const envSize = outInit.envelope.sealedCiphertext.length + 96;
    const pBuf = core.createPendingNonInitBuffer({
      maxPerIdentity: 5,
      maxTotalEntries: 10,
      maxTotalBytes: envSize * 2,
      ttlMs: 1000,
    });
    expect(pBuf.drain("missing", t0)).toEqual([]);
    pBuf.add("a", outInit.envelope, t0);
    pBuf.add("b", outInit.envelope, t0 + 10);
    expect(pBuf.totalBytes(t0 + 10)).toBe(envSize * 2);
    pBuf.add("c", outInit.envelope, t0 + 20); // exceeds maxTotalBytes -> evicts "a"
    expect(pBuf.totalEntries(t0 + 20)).toBe(2);
    expect(pBuf.countForIdentity("a", t0 + 20)).toBe(0);
    // Exact TTL boundary: (t0 + 1010) - (t0 + 10) === 1000 -> kept; +1 -> swept
    expect(pBuf.countForIdentity("b", t0 + 1010)).toBe(1);
    expect(pBuf.countForIdentity("b", t0 + 1011)).toBe(0);

    // QuarantineStore: same-key update does not evict, maxUiNotifyEntries evicts oldest & resets notifyUi
    const q2 = core.createQuarantineStore({ maxEntries: 2, maxUiNotifyEntries: 2, uiRateLimitMs: 5000 });
    expect(q2.record("inA", "h1", t0).notifyUi).toBe(true);
    expect(q2.record("inB", "h2", t0 + 100).notifyUi).toBe(true);
    expect(q2.record("inA", "h1", t0 + 200).size).toBe(2); // same key
    expect(q2.record("inC", "h3", t0 + 300).notifyUi).toBe(true); // evicts inA from notify map
    expect(q2.uiNotifyMapSize(t0 + 300)).toBe(2);
    expect(q2.record("inA", "h4", t0 + 400).notifyUi).toBe(true); // inA was evicted, so notifies again
    // Exact uiRateLimitMs boundary sweep
    expect(q2.uiNotifyMapSize(t0 + 400 + 5000)).toBe(0);

    // receiveEnvelope: quarantineStore integration + seenEnvelopeIds duplicate when no existingSession + both glare directions
    const qRecv = core.createQuarantineStore();
    const spoofedAlice: core.LongTermIdentity = { ...eve, inboxId: alice.inboxId.slice() };
    const spoofOut = core.prepareOutbound({
      senderIdentity: spoofedAlice,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      plaintext: core.UTF8_ENCODER.encode("spoof"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const qRes = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: spoofOut.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [{ contactId: "alice", inboxId: alice.inboxId.slice(), identity: toTuple(alice) }],
      sessionId: "s-q",
      existingSessions: new Map(),
      quarantineStore: qRecv,
      nowMs: t0,
    });
    expect(qRes.kind).toBe("quarantined");
    expect(qRecv.size).toBe(1);

    // Glare both directions (keep_outbound vs adopt_inbound)
    const aOut = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("a-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bOut = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: aliceGen.publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      plaintext: core.UTF8_ENCODER.encode("b-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const gA = core.receiveEnvelope({
      recipientIdentity: alice,
      bundleSecrets: aliceGen.secrets,
      envelope: bOut.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [{ contactId: "bob", inboxId: bob.inboxId.slice(), identity: toTuple(bob) }],
      sessionId: "ga",
      existingSessions: new Map([
        [core.computeIdentityTupleHash(toTuple(bob)), { sessionId: "ga", state: aOut.nextState, identity: toTuple(bob), awaitingFirstReply: true }],
      ]),
      nowMs: t0,
    });
    const gB = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: aOut.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [{ contactId: "alice", inboxId: alice.inboxId.slice(), identity: toTuple(alice) }],
      sessionId: "gb",
      existingSessions: new Map([
        [core.computeIdentityTupleHash(toTuple(alice)), { sessionId: "gb", state: bOut.nextState, identity: toTuple(alice), awaitingFirstReply: true }],
      ]),
      nowMs: t0,
    });
    if (gA.kind !== "message" || gB.kind !== "message") throw new Error("expected glare messages");
    expect(gA.glareResolution).not.toBe(gB.glareResolution);
    expect(gA.glarePair?.losingState).not.toBeNull();
    expect(gB.glarePair?.losingState).not.toBeNull();

    // Additional kills for PendingNonInitBuffer per-identity byte accounting, partial TTL sweep, and out-of-order global eviction
    const p2 = core.createPendingNonInitBuffer({ maxPerIdentity: 1, maxTotalEntries: 10, ttlMs: 1000 });
    p2.add("x", outInit.envelope, t0);
    p2.add("x", outInit.envelope, t0 + 10);
    expect(p2.totalEntries(t0 + 10)).toBe(1);
    expect(p2.totalBytes(t0 + 10)).toBe(envSize);
    expect(p2.drain("x", t0 + 10).length).toBe(1);
    expect(p2.totalEntries(t0 + 10)).toBe(0);
    expect(p2.totalBytes(t0 + 10)).toBe(0);

    const p3 = core.createPendingNonInitBuffer({ maxPerIdentity: 5, maxTotalEntries: 2, ttlMs: 1000 });
    p3.add("y", outInit.envelope, t0);
    p3.add("y", outInit.envelope, t0 + 600);
    expect(p3.countForIdentity("y", t0 + 1100)).toBe(1);
    expect(p3.totalBytes(t0 + 1100)).toBe(envSize);

    const p4 = core.createPendingNonInitBuffer({ maxPerIdentity: 5, maxTotalEntries: 2, ttlMs: 5000 });
    p4.add("firstLater", outInit.envelope, t0 + 50);
    p4.add("secondOlder", outInit.envelope, t0 + 10);
    p4.add("thirdMid", outInit.envelope, t0 + 30);
    expect(p4.countForIdentity("secondOlder", t0 + 60)).toBe(0);
    expect(p4.countForIdentity("firstLater", t0 + 60)).toBe(1);
    expect(p4.countForIdentity("thirdMid", t0 + 60)).toBe(1);

    // seenEnvelopeIds fallback sessionId when existingSession absent
    const dupSet = new Set<string>([core.bytesToHex(outInit.envelopeId)]);
    const dupFallback = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: outInit.envelope,
      seenInitCache: core.createSeenInitCache(),
      contacts: [],
      sessionId: "fallback-sid",
      existingSessions: new Map(),
      seenEnvelopeIds: dupSet,
      nowMs: t0,
    });
    expect(dupFallback.kind).toBe("duplicate");
    if (dupFallback.kind === "duplicate") {
      expect(dupFallback.sessionId).toBe("fallback-sid");
    }

    // prepareOutbound: expectedInboxId short length, partial expectedIdentity mismatches, recipientBundle + sessionState
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: new Uint8Array(15),
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badBobSig = bob.ikSigPub.slice();
    badBobSig[0] = (badBobSig[0] ?? 0) ^ 1;
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: { ...toTuple(bob), ikSigPub: badBobSig },
        expectedInboxId: bob.inboxId,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badBobDh = bob.ikDhPub.slice();
    badBobDh[0] = (badBobDh[0] ?? 0) ^ 1;
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: { ...toTuple(bob), ikDhPub: badBobDh },
        expectedInboxId: bob.inboxId,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: { ...toTuple(bob), deviceId: 2 },
        expectedInboxId: bob.inboxId,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // recipientBundle + existing sessionState with matching identity succeeds
    const outFollow = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: outInit.nextState,
      plaintext: new Uint8Array(20),
      awaitingFirstReply: false,
      nowMs: t0,
    });
    expect(outFollow.pqxdhHeader).toBeUndefined();

    // expectedInboxId wrong length -> KEY_CHANGED
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: new Uint8Array(10),
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // recipientBundle + latestEpkUpdate with wrong inboxId -> KEY_CHANGED
    const carol = id(1);
    const forgedInboxEpk = core.createSignedEpkUpdate({ ...bob, inboxId: carol.inboxId }, bobGen.secrets, 1, t0);
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        latestEpkUpdate: forgedInboxEpk,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // recipientBundle + existing sessionState with mismatched AD -> KEY_CHANGED
    const carolGen = core.generatePrekeyBundle(carol, { nowMs: t0 });
    const carolInit = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: carolGen.publicBundle,
      expectedIdentity: toTuple(carol),
      expectedInboxId: carol.inboxId,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: carolInit.nextState,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: false,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // awaitingFirstReply timeout & pqxdhHeader boundaries
    const oldFollow = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: outInit.nextState,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: false,
      handshakeStartedAtMs: t0 - core.INIT_HANDSHAKE_TIMEOUT_MS - 10_000,
      nowMs: t0,
    });
    expect(oldFollow.pqxdhHeader).toBeUndefined();

    const noStartTime = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: outInit.nextState,
      pqxdhHeader: outInit.pqxdhHeader,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    expect(noStartTime.pqxdhHeader).toBeDefined();

    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: outInit.nextState,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);
  });

  // Spec rule: ORBIT_PROTOCOL.md §4.2 — PendingNonInitBuffer global/per-identity caps & QuarantineStore UI rate-limit sweep
  it("sealedSender.ts: PendingNonInitBuffer & QuarantineStore eviction, sweep, and rate-limit boundaries", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const out = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const envByteLen = out.envelope.sealedCiphertext.length + 96;

    // 1. Per-identity eviction decrements totalEntries and totalBytes
    const buf1 = core.createPendingNonInitBuffer({ maxPerIdentity: 2, maxTotalEntries: 10, maxTotalBytes: 100_000, ttlMs: 1000 });
    buf1.add("idA", out.envelope, t0);
    buf1.add("idA", out.envelope, t0 + 100);
    buf1.add("idA", out.envelope, t0 + 200);
    expect(buf1.countForIdentity("idA", t0 + 200)).toBe(2);
    expect(buf1.totalEntries(t0 + 200)).toBe(2);
    expect(buf1.totalBytes(t0 + 200)).toBe(envByteLen * 2);

    // Partial sweep (1 expired, 1 kept) + full sweep
    buf1.sweep(t0 + 1150);
    expect(buf1.countForIdentity("idA", t0 + 1150)).toBe(1);
    expect(buf1.totalEntries(t0 + 1150)).toBe(1);
    expect(buf1.totalBytes(t0 + 1150)).toBe(envByteLen);
    buf1.sweep(t0 + 1300);
    expect(buf1.totalEntries(t0 + 1300)).toBe(0);
    expect(buf1.totalBytes(t0 + 1300)).toBe(0);

    // 2. Global eviction picks oldest receivedAtMs regardless of insertion order & handles maxTotalBytes
    const buf2 = core.createPendingNonInitBuffer({
      maxPerIdentity: 5,
      maxTotalEntries: 10,
      maxTotalBytes: envByteLen * 2 + 10,
      ttlMs: 10_000,
    });
    buf2.add("idA", out.envelope, t0 + 100); // newer
    buf2.add("idB", out.envelope, t0 + 50);  // oldest
    buf2.add("idB", out.envelope, t0 + 150); // triggers maxTotalBytes eviction -> evicts idB@50, leaving idB@150
    expect(buf2.countForIdentity("idA", t0 + 150)).toBe(1);
    expect(buf2.countForIdentity("idB", t0 + 150)).toBe(1);
    buf2.add("idC", out.envelope, t0 + 200); // triggers maxTotalBytes eviction -> evicts idA@100 (list empty -> deleted)
    expect(buf2.countForIdentity("idA", t0 + 200)).toBe(0);
    expect(buf2.totalEntries(t0 + 200)).toBe(2);
    expect(buf2.drain("idB", t0 + 200)).toHaveLength(1);
    expect(buf2.totalEntries(t0 + 200)).toBe(1);

    // 3. QuarantineStore rate-limit exact boundary, maxUiNotifyEntries cap, and sweep
    const q = core.createQuarantineStore({ maxEntries: 5, maxUiNotifyEntries: 2, uiRateLimitMs: 1000 });
    expect(q.record("in1", "s1", t0).notifyUi).toBe(true);
    expect(q.record("in1", "s2", t0 + 999).notifyUi).toBe(false);
    expect(q.record("in1", "s3", t0 + 1000).notifyUi).toBe(true);
    // Evict oldest inbox from lastUiNotifyByInbox (cap = 2)
    expect(q.record("in2", "s1", t0 + 1100).notifyUi).toBe(true);
    expect(q.record("in3", "s1", t0 + 1200).notifyUi).toBe(true);
    // in1 was evicted from lastUiNotifyByInbox when in3 was added, so notifyUi is true again even within 1000ms
    expect(q.record("in1", "s4", t0 + 1250).notifyUi).toBe(true);
    q.sweep(t0 + 2500);
    expect(q.record("in3", "s2", t0 + 2500).notifyUi).toBe(true);
  });

  // Spec rule: ORBIT_PROTOCOL.md §4.2–§4.3 — symmetric glare tie-breaking, non-SESSION_BREAK rethrow, and initTag identityHash pinning
  it("sealedSender.ts: receiveEnvelope glare both sides, non-SESSION_BREAK rethrow, and initTag identityHash mismatch", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const aliceOut = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: new TextEncoder().encode("alice-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bobOut = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: aliceGen.publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      plaintext: new TextEncoder().encode("bob-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    const expectedAliceResolution = core.resolveHandshakeGlare(alice.ikSigPub, bob.ikSigPub);
    const expectedBobResolution = core.resolveHandshakeGlare(bob.ikSigPub, alice.ikSigPub);
    expect(expectedAliceResolution).not.toBe(expectedBobResolution);

    // Glare when Bob receives Alice's init while awaitingFirstReply
    const bobSessions = new Map<string, core.SessionEntry>([
      [core.computeIdentityTupleHash(toTuple(alice)), { sessionId: "bob-out", identity: toTuple(alice), state: bobOut.nextState, awaitingFirstReply: true }],
    ]);
    const bobGlare = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: aliceOut.envelope,
      contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
      seenInitCache: core.createSeenInitCache(),
      sessionId: "bob-in",
      existingSessions: bobSessions,
      nowMs: t0,
    });
    expect(bobGlare.kind).toBe("message");
    if (bobGlare.kind === "message") {
      expect(bobGlare.glareResolution).toBe(expectedBobResolution);
      expect(bobGlare.glarePair).toBeDefined();
      const gp = bobGlare.glarePair;
      if (!gp) throw new Error("missing glarePair");
      if (expectedBobResolution === "keep_outbound") {
        expect(gp.canonicalState.RK).toEqual(bobOut.nextState.RK);
        expect(gp.losingState?.RK).toEqual(bobGlare.state.RK);
      } else {
        expect(gp.canonicalState.RK).toEqual(bobGlare.state.RK);
        expect(gp.losingState?.RK).toEqual(bobOut.nextState.RK);
      }
    }

    // Glare when Alice receives Bob's init while awaitingFirstReply (opposite resolution!)
    const aliceSessions = new Map<string, core.SessionEntry>([
      [core.computeIdentityTupleHash(toTuple(bob)), { sessionId: "alice-out", identity: toTuple(bob), state: aliceOut.nextState, awaitingFirstReply: true }],
    ]);
    const aliceGlare = core.receiveEnvelope({
      recipientIdentity: alice,
      bundleSecrets: aliceGen.secrets,
      envelope: bobOut.envelope,
      contacts: [{ contactId: "bob", inboxId: bob.inboxId, identity: toTuple(bob) }],
      seenInitCache: core.createSeenInitCache(),
      sessionId: "alice-in",
      existingSessions: aliceSessions,
      nowMs: t0,
    });
    expect(aliceGlare.kind).toBe("message");
    if (aliceGlare.kind === "message") {
      expect(aliceGlare.glareResolution).toBe(expectedAliceResolution);
      expect(aliceGlare.glarePair).toBeDefined();
      const gp = aliceGlare.glarePair;
      if (!gp) throw new Error("missing glarePair");
      if (expectedAliceResolution === "keep_outbound") {
        expect(gp.canonicalState.RK).toEqual(aliceOut.nextState.RK);
        expect(gp.losingState?.RK).toEqual(aliceGlare.state.RK);
      } else {
        expect(gp.canonicalState.RK).toEqual(aliceGlare.state.RK);
        expect(gp.losingState?.RK).toEqual(aliceOut.nextState.RK);
      }
    }

    // Non-SESSION_BREAK OrbitCryptoError (DECRYPTION_FAILED) rethrows instead of returning session_break
    if (bobGlare.kind === "message") {
      const follow = core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        sessionState: aliceOut.nextState,
        plaintext: new TextEncoder().encode("follow-up"),
        awaitingFirstReply: false,
        nowMs: t0,
      });
      const openedFollow = openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: bobGen.secrets, envelope: follow.envelope, nowMs: t0 });
      const tamperedRatchet = openedFollow.ratchetBytes.slice();
      tamperedRatchet[tamperedRatchet.length - 1] = (tamperedRatchet[tamperedRatchet.length - 1] ?? 0) ^ 0xff;
      const reSealed = sealEnvelope({
        senderIdentity: alice,
        recipientIdentity: toTuple(bob),
        recipientInboxId: bob.inboxId,
        recipientEpkId: bobGen.publicBundle.epkId,
        recipientEpkPub: bobGen.publicBundle.epkEnvPub,
        envelopeId: follow.envelope.envelopeId,
        isInit: false,
        ratchetBytes: tamperedRatchet,
      });
      expect(() =>
        core.receiveEnvelope({
          recipientIdentity: bob,
          bundleSecrets: bobGen.secrets,
          envelope: reSealed,
          contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
          seenInitCache: core.createSeenInitCache(),
          sessionId: "s-normal",
          existingSessions: new Map([
            [core.computeIdentityTupleHash(toTuple(alice)), { sessionId: "s-normal", identity: toTuple(alice), state: bobGlare.state }],
          ]),
          nowMs: t0,
        })
      ).toThrow(/AEAD_FAILED/);
    }

    // cachedEntry.identityHash !== identityHash throws KEY_CHANGED
    const openedAlice = openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: bobGen.secrets, envelope: aliceOut.envelope, nowMs: t0 });
    const hdr = openedAlice.pqxdhHeader;
    if (!hdr) throw new Error("missing pqxdhHeader");
    const tag = computeInitialReplayTag(alice.ikDhPub, hdr.ekAPub, hdr.ctKem, {
      spkId: hdr.spkId,
      hasOpk: hdr.hasOpk,
      opkId: hdr.opkId,
      pqKeyId: hdr.pqKeyId,
    });
    const poisonedCache = core.createSeenInitCache();
    poisonedCache.commit(hdr.spkId, tag, {
      sessionId: "other",
      identityHash: "deadbeef",
      isKnownContact: true,
    });
    expect(() =>
      core.receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: aliceOut.envelope,
        contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
        seenInitCache: poisonedCache,
        sessionId: "s-poison",
        existingSessions: new Map(),
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);
  });

  // Spec rule: ORBIT_PROTOCOL.md §4.2 & §5.1 — prepareOutbound existing-session identity/inbox/EPK_UPDATE pinning, runtime arg checks, OPK/PQ zeroization
  it("sealedSender.ts: prepareOutbound with existing sessionState guards, deviceId=2 EPK_UPDATE, runtime arg checks, and OPK/PQ zeroization", () => {
    const t0 = 1_000_000;
    const alice = id(1);
    const bob2 = id(2);
    const bobGen = core.generatePrekeyBundle(bob2, { nowMs: t0, opkCount: 2, pqOtCount: 2 });
    const bobEpk = core.createSignedEpkUpdate(bob2, bobGen.secrets, 1, t0);

    // Valid prepareOutbound with deviceId=2 EPK_UPDATE
    const out0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob2),
      expectedInboxId: bob2.inboxId,
      latestEpkUpdate: bobEpk,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    // Existing sessionState + recipientBundle with mismatched expectedInboxId / ikSigPub / ikDhPub / deviceId
    const badInboxLen = bob2.inboxId.slice(0, 10);
    const badInboxVal = bob2.inboxId.slice();
    badInboxVal[0] = (badInboxVal[0] ?? 0) ^ 1;
    const badSig = bob2.ikSigPub.slice();
    badSig[0] = (badSig[0] ?? 0) ^ 1;
    const badDh = bob2.ikDhPub.slice();
    badDh[0] = (badDh[0] ?? 0) ^ 1;

    for (const badOpts of [
      { expectedInboxId: badInboxLen, expectedIdentity: toTuple(bob2) },
      { expectedInboxId: badInboxVal, expectedIdentity: toTuple(bob2) },
      { expectedInboxId: bob2.inboxId, expectedIdentity: { ...toTuple(bob2), ikSigPub: badSig } },
      { expectedInboxId: bob2.inboxId, expectedIdentity: { ...toTuple(bob2), ikDhPub: badDh } },
      { expectedInboxId: bob2.inboxId, expectedIdentity: { ...toTuple(bob2), deviceId: 9 } },
    ]) {
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          ...badOpts,
          sessionState: out0.nextState,
          plaintext: new Uint8Array(10),
          awaitingFirstReply: false,
          nowMs: t0,
        })
      ).toThrow(/KEY_CHANGED/);
    }

    // minBundleSeq & allowOtkFallback passed through on recipientBundle
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob2),
        expectedInboxId: bob2.inboxId,
        minBundleSeq: bobGen.publicBundle.bundleSeq + 1,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    const baseOpk = bobGen.publicBundle.opk;
    if (!baseOpk) throw new Error("missing opk");
    const badOtkBundle = {
      ...bobGen.publicBundle,
      opk: { ...baseOpk, sig: new Uint8Array(64) },
    };
    const fallbackRes = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: badOtkBundle,
      expectedIdentity: toTuple(bob2),
      expectedInboxId: bob2.inboxId,
      allowOtkFallback: true,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    expect(fallbackRes.pqxdhHeader?.hasOpk).toBe(false);

    // Else branch (sessionState without recipientBundle) with deviceId=2 EPK_UPDATE succeeds
    const outElse = core.prepareOutbound({
      senderIdentity: alice,
      sessionState: out0.nextState,
      recipientIdentity: toTuple(bob2),
      recipientInboxId: bob2.inboxId,
      latestEpkUpdate: bobEpk,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: false,
      nowMs: t0,
    });
    expect(outElse.envelope.epkId).toBe(bobEpk.epkId);

    // Exact error message for missing pqxdhHeader while awaitingFirstReply
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob2),
        expectedInboxId: bob2.inboxId,
        sessionState: out0.nextState,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/pqxdhHeader is required/);

    // >512 B plaintext while isInit=true -> INVALID_PAYLOAD
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob2),
        expectedInboxId: bob2.inboxId,
        plaintext: new Uint8Array(600),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    // Runtime validation of sessionId and existingSessions in receiveEnvelope
    for (const badArgs of [
      { sessionId: "" as unknown as string, existingSessions: new Map() },
      { sessionId: 123 as unknown as string, existingSessions: new Map() },
      { sessionId: "s1", existingSessions: {} as unknown as Map<string, core.SessionEntry> },
      { sessionId: "s1", existingSessions: undefined as unknown as Map<string, core.SessionEntry> },
    ]) {
      expect(() =>
        core.receiveEnvelope({
          recipientIdentity: bob2,
          bundleSecrets: bobGen.secrets,
          envelope: out0.envelope,
          contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
          seenInitCache: core.createSeenInitCache(),
          ...badArgs,
          nowMs: t0,
        })
      ).toThrow();
    }

    // OPK and PQ-OTK consumption & zeroization in completeInitialHandshake
    const hdr0 = out0.pqxdhHeader;
    if (!hdr0 || hdr0.opkId === undefined) throw new Error("missing opkId");
    const usedOpkId = hdr0.opkId;
    const usedPqId = hdr0.pqKeyId;
    const opkEntry = bobGen.secrets.opks.get(usedOpkId);
    const pqEntry = bobGen.secrets.pqOts.get(usedPqId);
    if (!opkEntry || !pqEntry) throw new Error("missing key entry");
    const opkPrivRef = opkEntry.priv;
    const pqPrivRef = pqEntry.priv;
    const resInit = core.receiveEnvelope({
      recipientIdentity: bob2,
      bundleSecrets: bobGen.secrets,
      envelope: out0.envelope,
      contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
      seenInitCache: core.createSeenInitCache(),
      sessionId: "s-opk",
      existingSessions: new Map(),
      nowMs: t0,
    });
    expect(resInit.kind).toBe("message");
    expect(bobGen.secrets.opks.has(usedOpkId)).toBe(false);
    expect(bobGen.secrets.pqOts.has(usedPqId)).toBe(false);
    expect(opkPrivRef.every((b) => b === 0)).toBe(true);
    expect(pqPrivRef.every((b) => b === 0)).toBe(true);

    // Out-of-order decrypt at t0=1_000_000 (kills { nowMs } -> {} in decryptOnExisting)
    if (resInit.kind === "message") {
      const m1 = core.prepareOutbound({
        senderIdentity: alice,
        sessionState: out0.nextState,
        recipientIdentity: toTuple(bob2),
        recipientInboxId: bob2.inboxId,
        latestEpkUpdate: bobEpk,
        plaintext: new TextEncoder().encode("m1"),
        awaitingFirstReply: false,
        nowMs: t0,
      });
      const m2 = core.prepareOutbound({
        senderIdentity: alice,
        sessionState: m1.nextState,
        recipientIdentity: toTuple(bob2),
        recipientInboxId: bob2.inboxId,
        latestEpkUpdate: bobEpk,
        plaintext: new TextEncoder().encode("m2"),
        awaitingFirstReply: false,
        nowMs: t0,
      });
      const sessions = new Map<string, core.SessionEntry>([
        [core.computeIdentityTupleHash(toTuple(alice)), { sessionId: "s-opk", identity: toTuple(alice), state: resInit.state }],
      ]);
      const r2 = core.receiveEnvelope({
        recipientIdentity: bob2,
        bundleSecrets: bobGen.secrets,
        envelope: m2.envelope,
        contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
        seenInitCache: core.createSeenInitCache(),
        sessionId: "s-opk",
        existingSessions: sessions,
        nowMs: t0,
      });
      expect(r2.kind).toBe("message");
      if (r2.kind === "message") {
        sessions.set(core.computeIdentityTupleHash(toTuple(alice)), { sessionId: "s-opk", identity: toTuple(alice), state: r2.state });
        const r1 = core.receiveEnvelope({
          recipientIdentity: bob2,
          bundleSecrets: bobGen.secrets,
          envelope: m1.envelope,
          contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
          seenInitCache: core.createSeenInitCache(),
          sessionId: "s-opk",
          existingSessions: sessions,
          nowMs: t0 + 1000,
        });
        expect(r1.kind).toBe("message");
      }
    }
  });

  // Spec rule: ORBIT_PROTOCOL.md §3.1, §4.1 & ADR 0010 — nextMonotonicSeq bounds, deterministic key ID offsets, verifyPrekeyBundle & glare boundaries
  it("bundles.ts & pqxdh.ts: nextMonotonicSeq bounds, exact baseId offsets, verifyPrekeyBundle boundaries, and pqxdhRespond/glare boundaries", () => {
    const alice = id(1);
    const bob = id(1);

    // bundles.ts: nextMonotonicSeq nowMs validation & prevSeq + 1
    expect(() => core.nextMonotonicSeq(0, -1)).toThrow(/INVALID_PAYLOAD/);
    expect(() => core.nextMonotonicSeq(0, Number.NaN)).toThrow(/INVALID_PAYLOAD/);
    expect(core.nextMonotonicSeq(-1, 0)).toBe(0);
    expect(core.nextMonotonicSeq(1000, 1000)).toBe(1001);
    const zeroGen = core.generatePrekeyBundle(bob, { nowMs: 0 });
    expect(zeroGen.publicBundle.issuedAtMs).toBe(0);

    // bundles.ts: exact baseId offsets (+1, +2, +3, +100+i, +10_000+i)
    const idGen = core.generatePrekeyBundle(bob, { nowMs: 5000, opkCount: 2, pqOtCount: 2 });
    const spkId = idGen.publicBundle.spkId;
    expect(idGen.publicBundle.epkId).toBe((spkId + 1) >>> 0);
    expect(idGen.publicBundle.pqLrId).toBe((spkId + 2) >>> 0);
    expect(idGen.publicBundle.opk?.id).toBe((spkId + 99) >>> 0);
    expect(Array.from(idGen.secrets.opks.keys()).slice(0, 2)).toEqual([(spkId + 99) >>> 0, (spkId + 100) >>> 0]);
    expect(idGen.publicBundle.pqOt?.id).toBe((spkId + 9999) >>> 0);
    expect(Array.from(idGen.secrets.pqOts.keys()).slice(0, 2)).toEqual([(spkId + 9999) >>> 0, (spkId + 10000) >>> 0]);

    const t0 = 1_700_000_000_000;
    const baseGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const maxSeqGen = core.generatePrekeyBundle(bob, {
      nowMs: t0,
      bundleSeq: t0 + core.MAX_SEQ_FUTURE_MS,
    });
    expect(maxSeqGen.publicBundle.bundleSeq).toBe(t0 + core.MAX_SEQ_FUTURE_MS);
    expect(core.verifyPrekeyBundle(maxSeqGen.publicBundle, t0).bundleSeq).toBe(t0 + core.MAX_SEQ_FUTURE_MS);

    // bundles.ts: invalid pqOt.pub length with allowOtkFallback: false vs true
    const basePqOt = baseGen.publicBundle.pqOt;
    if (!basePqOt) throw new Error("missing pqOt");
    const badPqOtBundle = {
      ...baseGen.publicBundle,
      pqOt: { ...basePqOt, pub: new Uint8Array(10) },
    };
    expect(() => core.verifyPrekeyBundle(badPqOtBundle, t0, { allowOtkFallback: false })).toThrow(/MLKEM_FAILURE/);
    expect(core.verifyPrekeyBundle(badPqOtBundle, t0, { allowOtkFallback: true }).pqOt).toBeUndefined();

    // pqxdh.ts: missing expectedIdentity or expectedInboxId throws
    expect(() =>
      internal.pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: baseGen.publicBundle,
        expectedIdentity: toTuple(bob),
        nowMs: t0,
      } as unknown as Parameters<typeof internal.pqxdhInitiate>[0])
    ).toThrow();
    expect(() =>
      internal.pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: baseGen.publicBundle,
        expectedInboxId: bob.inboxId,
        nowMs: t0,
      } as unknown as Parameters<typeof internal.pqxdhInitiate>[0])
    ).toThrow();

    // pqxdh.ts: exact retention boundary on pqxdhRespond (expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS)
    const init = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: baseGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      nowMs: t0,
    });
    const exactRetainEnd =
      baseGen.secrets.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + core.KEY_RETENTION_GRACE_MS;
    const respAtEdge = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: baseGen.secrets,
      senderIdentityPub: toTuple(alice),
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs: exactRetainEnd,
    });
    expect(respAtEdge.sessionKey).toHaveLength(32);

    // pqxdh.ts: resolveHandshakeGlare equal ikSigPub throws; getSessionId missing returns undefined; maxTagsPerUnknownIdentityPerSpk=1
    expect(() => core.resolveHandshakeGlare(bob.ikSigPub, bob.ikSigPub)).toThrow();
    const cache1 = core.createSeenInitCache({ maxTagsPerSpk: 50, maxTagsPerUnknownIdentityPerSpk: 1 });
    expect(cache1.getSessionId(1, new Uint8Array(32))).toBeUndefined();
    const t1 = core.randomBytes(32);
    const t2 = core.randomBytes(32);
    cache1.commit(1, t1, { sessionId: "u1", identityHash: "unk1", isKnownContact: false });
    expect(() => { cache1.commit(1, t2, { sessionId: "u2", identityHash: "unk1", isKnownContact: false }); }).toThrow(/IDENTITY_INIT_QUOTA_EXCEEDED/);

    // pqxdh.ts: isKnownContact defaults to true (does NOT increment unknownCounts)
    const cacheDefault = core.createSeenInitCache({ maxTagsPerSpk: 10, maxTagsPerUnknownIdentityPerSpk: 1, reservedKnownContacts: 6 });
    for (let i = 0; i < 5; i++) {
      cacheDefault.commit(1, core.randomBytes(32), { sessionId: `k${String(i)}`, identityHash: `kh${String(i)}` });
    }
    // Unknown contact still succeeds because the 5 known contacts did not increment unknownCounts
    cacheDefault.commit(1, core.randomBytes(32), { sessionId: "u-after", identityHash: "uh-after", isKnownContact: false });

    // pqxdh.ts: pruneGlarePair exact GLARE_RETIRE_TIMEOUT_MS boundary & glareDecrypt retiredStates forwarding
    const b0 = internal.initResponderRatchet(respAtEdge.sessionKey, respAtEdge.ad, respAtEdge.usedSpkPriv, respAtEdge.usedSpkPub);
    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, baseGen.publicBundle.spkPub);
    const pair = core.createGlareSessionPair({ canonicalState: a0, losingState: b0, createdAtMs: t0 });
    const atBoundary = t0 + core.GLARE_RETIRE_TIMEOUT_MS;
    const notYet = core.pruneGlarePair(pair, atBoundary);
    expect(notYet.retiredStates).toHaveLength(0);
    const retiredNow = core.pruneGlarePair(pair, atBoundary + 1);
    expect(retiredNow.retiredStates).toHaveLength(1);
    expect(retiredNow.pair.losingState).toBeNull();

    // receiveOnGlarePair at atBoundary + 1 preserves pruned0.retiredStates (length 1)
    const encFromA = internal.ratchetEncrypt(a0, new TextEncoder().encode("glare-msg"));
    const glareDec = receiveOnGlarePair(
      core.createGlareSessionPair({ canonicalState: b0, losingState: a0, createdAtMs: t0 }),
      encFromA.packet,
      { nowMs: atBoundary + 1 }
    );
    expect(glareDec.from).toBe("canonical");
    expect(glareDec.retiredStates).toHaveLength(1);
  });

  // Spec rule: ORBIT_PROTOCOL.md §3–§6 — rc3/rc4 survivor killers (PQXDH hasOpk flags, handshakeStartedAtMs=0/type, TOFU quota, buffer zeroization)
  it("rc4 survivor killers: pqxdh hasOpk=false/2/missing, handshakeStartedAtMs=0 & non-number, TOFU quota, and buffer-ref zeroization", async () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    // pqxdh.ts L249/L301: buildTranscriptHash & computeInitialReplayTag with hasOpk=false vs hasOpk=true(opkId=0)
    const ekA = core.randomBytes(32);
    const ctKem = core.randomBytes(core.MLKEM768_CT_BYTES);
    const hdrNoOpk: core.PQXDHHeader = {
      protocolVersion: core.PROTOCOL_VERSION,
      suiteId: core.SUITE_ID,
      spkId: 1,
      hasOpk: false,
      pqIsOneTime: false,
      pqKeyId: 2,
      ekAPub: ekA,
      ctKem,
    };
    const hdrOpk0: core.PQXDHHeader = { ...hdrNoOpk, hasOpk: true, opkId: 0 };
    expect(core.buildTranscriptHash(toTuple(alice), toTuple(bob), hdrNoOpk)).not.toEqual(
      core.buildTranscriptHash(toTuple(alice), toTuple(bob), hdrOpk0)
    );
    expect(computeInitialReplayTag(alice.ikDhPub, ekA, ctKem, { spkId: 1, hasOpk: false, pqKeyId: 2 })).not.toEqual(
      computeInitialReplayTag(alice.ikDhPub, ekA, ctKem, { spkId: 1, hasOpk: true, opkId: 0, pqKeyId: 2 })
    );

    // pqxdh.ts L339: decodePQXDHHeader rejects hasOpkByte=2
    const encodedHdr = core.encodePQXDHHeader(hdrNoOpk);
    const badHasOpk = encodedHdr.slice();
    badHasOpk[7] = 2; // version(1)+suite(2)+spkId(4) = offset 7
    expect(() => core.decodePQXDHHeader(badHasOpk)).toThrow(/INVALID_PAYLOAD/);

    // pqxdh.ts L530: pqxdhRespond rejects hasOpk=true with opkId=undefined
    const badOpkHdr: core.PQXDHHeader = {
      ...hdrNoOpk,
      spkId: bobGen.publicBundle.spkId,
      pqKeyId: bobGen.publicBundle.pqLrId,
      hasOpk: true,
      opkId: undefined,
    };
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: toTuple(alice),
        header: badOpkHdr,
        replayCache: core.createSeenInitCache(),
        nowMs: t0,
      })
    ).toThrow(/INVALID_PREKEY_ID/);

    // sealedSender.ts L154: unpadSealedPlaintext rejects > MAX_SEALED_OUTER_FRAME
    expect(() => core.unpadSealedPlaintext(new Uint8Array(core.MAX_SEALED_OUTER_FRAME + 1))).toThrow(/INVALID_PADDING/);

    // sealedSender.ts L1194 & L1196: handshakeStartedAtMs non-number throws; handshakeStartedAtMs=0 succeeds
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        plaintext: new Uint8Array(10),
        awaitingFirstReply: true,
        handshakeStartedAtMs: "0" as unknown as number,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    const genAtZero = core.generatePrekeyBundle(bob, { nowMs: 0 });
    const outAtZero = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: genAtZero.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: new Uint8Array(10),
      awaitingFirstReply: true,
      handshakeStartedAtMs: 0,
      nowMs: 0,
    });
    expect(outAtZero.envelope.protocolVersion).toBe(core.PROTOCOL_VERSION);

    // sealedSender.ts L981: receiveEnvelope TOFU uses unknown quota (1) while pinned contact is not capped by unknown quota
    const seen = core.createSeenInitCache({ maxTagsPerSpk: 20, maxTagsPerUnknownIdentityPerSpk: 1, reservedKnownContacts: 10 });
    const eve = id(1);
    const e1 = core.prepareOutbound({
      senderIdentity: eve,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      plaintext: new Uint8Array(5),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const e2 = core.prepareOutbound({
      senderIdentity: eve,
      recipientBundle: bobGen.publicBundle,
      tofu: true,
      plaintext: new Uint8Array(5),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const rEve1 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: e1.envelope,
      contacts: [],
      seenInitCache: seen,
      sessionId: "eve-1",
      existingSessions: new Map(),
      nowMs: t0,
    });
    expect(rEve1.kind).toBe("message");
    expect(() =>
      core.receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: e2.envelope,
        contacts: [],
        seenInitCache: seen,
        sessionId: "eve-2",
        existingSessions: new Map(),
        nowMs: t0,
      })
    ).toThrow(/IDENTITY_INIT_QUOTA_EXCEEDED/);

    // Buffer-ref zeroization check on commitRatchetTransitionAsync
    const rkRef = outAtZero.nextState.RK;
    const dhsRef = outAtZero.nextState.DHsPriv;
    const cksRef = outAtZero.nextState.CKs;
    const nextDummy = core.decodeRatchetState(core.encodeRatchetState(outAtZero.nextState), { nowMs: 0 });
    await core.commitRatchetTransitionAsync(outAtZero.nextState, nextDummy, async () => Promise.resolve());
    expect(rkRef.every((b) => b === 0)).toBe(true);
    expect(dhsRef.every((b) => b === 0)).toBe(true);
    expect(cksRef?.every((b) => b === 0)).toBe(true);

    // identity.ts: verifyRecoveryWords rejects empty expectedIndices
    const phrase = core.generateRecoveryPhrase();
    const words = phrase.split(" ");
    expect(
      core.verifyRecoveryWords(
        phrase,
        [0, 1, 2].map((i) => ({ index: i, word: words.at(i) ?? "" })),
        []
      )
    ).toBe(false);

    // sealedSender/receive.ts L971-976: awaitingFirstReply=true buffers reordered non-init on AEAD_FAILED
    const bobOut1 = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: core.generatePrekeyBundle(alice, { nowMs: t0 }).publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      plaintext: new Uint8Array([1, 2, 3]),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const aliceToBobNonInit = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: outAtZero.nextState,
      plaintext: new Uint8Array([9, 8, 7]),
      awaitingFirstReply: false,
      nowMs: t0,
    });
    const bobSessions = new Map<string, core.SessionEntry>([
      [
        core.computeIdentityTupleHash(toTuple(alice)),
        {
          sessionId: "bob-out-awaiting",
          state: bobOut1.nextState,
          identity: toTuple(alice),
          awaitingFirstReply: true,
        },
      ],
    ]);
    const pendingBuf = core.createPendingNonInitBuffer();
    const resBuffered = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: aliceToBobNonInit.envelope,
      contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
      seenInitCache: new core.PartitionedReplayCache(),
      sessionId: "bob-in-1",
      existingSessions: bobSessions,
      pendingNonInitBuffer: pendingBuf,
      nowMs: t0,
    });
    expect(resBuffered.kind).toBe("needs_handshake");
    expect(pendingBuf.totalEntries(t0)).toBe(1);

    // sealedSender/buffers.ts L609-621: PendingNonInitBuffer evictOldestGlobal removes empty identity & respects timestamp order
    const pBuf2 = core.createPendingNonInitBuffer({ maxPerIdentity: 5, maxTotalEntries: 2, maxTotalBytes: 100_000, ttlMs: 10_000 });
    pBuf2.add("id-new", aliceToBobNonInit.envelope, t0 + 100);
    pBuf2.add("id-old", aliceToBobNonInit.envelope, t0);
    pBuf2.add("id-third", aliceToBobNonInit.envelope, t0 + 200);
    expect(pBuf2.countForIdentity("id-old", t0 + 200)).toBe(0);
    expect(pBuf2.countForIdentity("id-new", t0 + 200)).toBe(1);
    expect(pBuf2.countForIdentity("id-third", t0 + 200)).toBe(1);

    // sealedSender/buffers.ts L674 & L678: QuarantineStore exact uiRateLimitMs boundary + maxUiNotifyEntries cap
    const qStore = core.createQuarantineStore({ maxEntries: 4, maxUiNotifyEntries: 2, uiRateLimitMs: 1000 });
    expect(qStore.record("inbox1", "sender1", t0).notifyUi).toBe(true);
    expect(qStore.record("inbox1", "sender2", t0 + 999).notifyUi).toBe(false);
    expect(qStore.record("inbox1", "sender3", t0 + 1000).notifyUi).toBe(true);
    expect(qStore.record("inbox2", "sender4", t0 + 1001).notifyUi).toBe(true);
    expect(qStore.record("inbox3", "sender5", t0 + 1002).notifyUi).toBe(true);
    expect(qStore.uiNotifyMapSize(t0 + 1002)).toBe(2);

    // sealedSender/outbound.ts L1244: prepareOutbound passes { isInit: true } to padPlaintext (>512 B fails in padPlaintext, not outer 2048 B)
    expect(() =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        plaintext: new Uint8Array(513),
        awaitingFirstReply: true,
        handshakeStartedAtMs: t0,
        nowMs: t0,
      })
    ).toThrow(/INVALID_PAYLOAD/);

    // sealedSender/receive.ts L914-925: decryptOnExisting uses sess.glarePair when present
    const bobGenT0 = core.generatePrekeyBundle(bob, { nowMs: t0 });
    const aliceOutT0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGenT0.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: new Uint8Array([1, 2, 3]),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const aliceFollowT0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGenT0.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      sessionState: aliceOutT0.nextState,
      plaintext: new Uint8Array([4, 5, 6]),
      awaitingFirstReply: false,
      nowMs: t0,
    });
    const glareRes = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGenT0.secrets,
      envelope: aliceOutT0.envelope,
      contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
      seenInitCache: new core.PartitionedReplayCache(),
      sessionId: "bob-glare-1",
      existingSessions: bobSessions,
      nowMs: t0,
    });
    expect(glareRes.kind).toBe("message");
    if (glareRes.kind === "message" && glareRes.glarePair) {
      const bobGlareSessions = new Map<string, core.SessionEntry>([
        [
          core.computeIdentityTupleHash(toTuple(alice)),
          {
            sessionId: "bob-glare-1",
            state: glareRes.state,
            identity: toTuple(alice),
            glarePair: glareRes.glarePair,
          },
        ],
      ]);
      const seenIds = new Set<string>();
      const resOnGlare = core.receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGenT0.secrets,
        envelope: aliceFollowT0.envelope,
        contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: toTuple(alice) }],
        seenInitCache: new core.PartitionedReplayCache(),
        sessionId: "bob-glare-1",
        existingSessions: bobGlareSessions,
        seenEnvelopeIds: seenIds,
        nowMs: t0,
      });
      expect(resOnGlare.kind).toBe("message");
      if (resOnGlare.kind === "message") {
        expect(resOnGlare.continuedExistingSession).toBe(true);
        expect(resOnGlare.glarePair).toBeDefined();
      }
      expect(seenIds.size).toBe(1);
    }
  });
});
