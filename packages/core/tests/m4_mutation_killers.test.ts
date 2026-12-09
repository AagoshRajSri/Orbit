import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";
import { BinaryWriter } from "../src/codec.js";

function id(deviceId = 1): core.LongTermIdentity {
  return core.deriveLongTermIdentity(core.randomBytes(32), { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

describe("M4 Mutation Killers (ratchet.ts & sealedSender.ts >= 90%)", () => {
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
  });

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
    expect(rDup.kind).toBe("duplicate");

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
});
