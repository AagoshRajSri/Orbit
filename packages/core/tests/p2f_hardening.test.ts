import { describe, expect, it, vi } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";
import * as primitives from "../src/primitives.js";
import * as codec from "../src/codec.js";

function id(deviceId = 1): core.LongTermIdentity {
  return core.deriveLongTermIdentity(core.randomBytes(32), { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

function makeContact(contactId: string, identity: core.LongTermIdentity): core.ContactRecord {
  return {
    contactId,
    inboxId: identity.inboxId,
    identity: toTuple(identity),
    trustState: "verified",
  };
}

describe("P2f Hardening Suite (N1–N10, Tests First)", () => {
  it("N1: EPK_UPDATE signed record rotation while online, 3 offline rotations, stale/forged rejection, no OTK consumed", () => {
    const t0 = 1_700_000_000_000;
    const bob = id(1);
    const alice = id(1);
    const b0 = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS, numOpks: 2, numPqOt: 2 });

    // Bob rotates while online (seq 1 -> seq 2)
    const b1 = core.rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 1000, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const upd2 = core.createSignedEpkUpdate(bob, b1.secrets, 2, t0 + 1000);
    const encoded2 = core.encodeEpkUpdatePayload(upd2, t0 + 1000);
    const decoded2 = core.decodeInnerPayload(encoded2);
    expect(decoded2.type).toBe("EPK_UPDATE");

    // Alice verifies and stores latest EPK_UPDATE
    const store = new Map<string, core.SignedEpkUpdate>();
    const applied2 = core.applyEpkUpdate(store, upd2, bob.ikSigPub, t0 + 1000);
    expect(applied2.epkId).toBe(b1.secrets.epkId);

    // Three rotations while Alice is offline (seq 3, 4, 5): Alice skips 3 & 4, receives seq 5 -> accepted
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets, { nowMs: t0 + 2000, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const b3 = core.rotatePrekeyBundle(bob, b2.secrets, { nowMs: t0 + 3000, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const b4 = core.rotatePrekeyBundle(bob, b3.secrets, { nowMs: t0 + 4000, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const upd5 = core.createSignedEpkUpdate(bob, b4.secrets, 5, t0 + 4000);
    const applied5 = core.applyEpkUpdate(store, upd5, bob.ikSigPub, t0 + 4000);
    expect(applied5.epkId).toBe(b4.secrets.epkId);

    // Lower seq (seq 4 <= 5) is rejected
    const upd4 = core.createSignedEpkUpdate(bob, b3.secrets, 4, t0 + 3000);
    expect(() => core.applyEpkUpdate(store, upd4, bob.ikSigPub, t0 + 4000)).toThrow(/INVALID_PAYLOAD/);

    // Stale/expired record rejected
    expect(() =>
      core.applyEpkUpdate(store, upd5, bob.ikSigPub, upd5.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + 1)
    ).toThrow(/BUNDLE_EXPIRED/);

    // Forged record rejected
    const eve = id(1);
    const forged = core.createSignedEpkUpdate(eve, b4.secrets, 6, t0 + 4000);
    expect(() => core.applyEpkUpdate(store, forged, bob.ikSigPub, t0 + 4000)).toThrow(/INVALID_SIGNATURE/);

    // No one-time keys were consumed on Bob during EPK_UPDATE generation/rotation
    expect(b4.secrets.opks.size).toBe(2);
    expect(b4.secrets.pqOts.size).toBe(2);
    expect(core.verifyEpkUpdateRecord(upd5, bob.ikSigPub, t0 + 4000)).toBe(true);
    expect(alice.deviceId).toBe(1);
  });

  it("N2 & N3: receiveEnvelope discriminated results, identity-tuple hash keying, required sessionId & existingSessions", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const eve = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const bobContacts: core.ContactRecord[] = [makeContact("alice", alice)];
    const seen = core.createSeenInitCache();
    const sessions = new Map<string, core.SessionEntry>();

    // completeInitialHandshake is no longer exported from public index
    expect((core as Record<string, unknown>).completeInitialHandshake).toBeUndefined();

    // 1. Normal initial handshake -> kind: "message", keyed by identityHash
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: t0, tofu: true });
    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const enc0 = internal.ratchetEncrypt(a0, new TextEncoder().encode("hello-n2"));
    const env0 = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc0.packetBytes,
    });

    const seenEnvelopeIds = new Set<string>();
    const r0 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: env0,
      seenInitCache: seen,
      contacts: bobContacts,
      existingSessions: sessions,
      sessionId: "sess-alice",
      seenEnvelopeIds,
      nowMs: t0,
    });
    expect(r0.kind).toBe("message");
    if (r0.kind !== "message") throw new Error("expected message");
    expect(r0.sessionId).toBe("sess-alice");
    expect(r0.identityHash).toBe(core.computeIdentityTupleHash(toTuple(alice)));
    expect(new TextDecoder().decode(r0.plaintext)).toBe("hello-n2");
    sessions.set(r0.identityHash, { sessionId: r0.sessionId, state: r0.state, identity: toTuple(alice) });

    // N3: compile-time + runtime error if sessionId or existingSessions is omitted
    expect(() =>
      // @ts-expect-error sessionId and existingSessions are required
      core.receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: env0,
        seenInitCache: seen,
        contacts: bobContacts,
        nowMs: t0,
      })
    ).toThrow(/INVALID_STATE/);

    // 2. Duplicate delivery -> kind: "duplicate"
    const rDup = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: env0,
      seenInitCache: seen,
      contacts: bobContacts,
      existingSessions: sessions,
      sessionId: "sess-alice",
      seenEnvelopeIds,
      nowMs: t0,
    });
    expect(rDup.kind).toBe("duplicate");

    // 3. Attacker claiming Alice's inboxId -> kind: "quarantined"
    const forgedSender: core.LongTermIdentity = { ...eve, inboxId: alice.inboxId.slice() };
    const atkInit = internal.pqxdhInitiate({ senderIdentity: forgedSender, recipientBundle: bobGen.publicBundle, nowMs: t0, tofu: true });
    const atkR = internal.initSenderRatchet(atkInit.sessionKey, atkInit.ad, bobGen.publicBundle.spkPub);
    const atkEnc = internal.ratchetEncrypt(atkR, new TextEncoder().encode("atk"));
    const atkEnv = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: forgedSender,
      isInit: true,
      pqxdhHeader: atkInit.header,
      ratchetBytes: atkEnc.packetBytes,
    });
    const rQuar = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: atkEnv,
      seenInitCache: seen,
      contacts: bobContacts,
      existingSessions: sessions,
      sessionId: "sess-atk",
      nowMs: t0,
    });
    expect(rQuar.kind).toBe("quarantined");

    // 4. Non-init message without a session (unknown sender charlie) -> kind: "needs_handshake"
    const charlie = id(1);
    const nonInitEnv = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: charlie,
      isInit: false,
      ratchetBytes: new Uint8Array(64),
    });
    const rNeeds = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: nonInitEnv,
      seenInitCache: seen,
      contacts: bobContacts,
      existingSessions: sessions,
      sessionId: "sess-charlie",
      nowMs: t0,
    });
    expect(rNeeds.kind).toBe("needs_handshake");

    // 5. Session break (> MAX_SKIP_PER_CALL gap) -> kind: "session_break"
    let aCur = enc0.state;
    for (let i = 0; i <= core.MAX_SKIP_PER_CALL + 1; i++) {
      aCur = internal.ratchetEncrypt(aCur, new TextEncoder().encode(`skip-${String(i)}`)).state;
    }
    const encBreak = internal.ratchetEncrypt(aCur, new TextEncoder().encode("way-ahead"));
    const envBreak = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: encBreak.packetBytes,
    });
    const rBreak = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: envBreak,
      seenInitCache: seen,
      contacts: bobContacts,
      existingSessions: sessions,
      sessionId: "sess-alice",
      nowMs: t0,
    });
    expect(rBreak.kind).toBe("session_break");
    if (rBreak.kind !== "session_break") throw new Error("expected session_break");
    expect(rBreak.state.needsResync).toBe(true);
  });

  it("N4: retired remote DH public keys rejected before any X25519 DH work in ratchetDecrypt", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: t0, tofu: true });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs: t0,
    });
    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const b0 = internal.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);

    // Turn 1: Alice -> Bob (DH_A0)
    const aM0 = internal.ratchetEncrypt(a0, new TextEncoder().encode("t1"));
    const b1 = internal.ratchetDecrypt(b0, aM0.packet, { nowMs: t0 }).state;
    // Turn 2: Bob -> Alice
    const bM0 = internal.ratchetEncrypt(b1, new TextEncoder().encode("t2"));
    const a1 = internal.ratchetDecrypt(aM0.state, bM0.packet, { nowMs: t0 }).state;
    // Turn 3: Alice -> Bob (new DH_A1 -> DH_A0 becomes retired!)
    const aM1 = internal.ratchetEncrypt(a1, new TextEncoder().encode("t3"));
    const b2 = internal.ratchetDecrypt(bM0.state, aM1.packet, { nowMs: t0 }).state;

    // Replay old-chain packet aM0 (with retired DH_A0): must fail BEFORE any x25519SharedSecret call!
    const dhSpy = vi.spyOn(primitives, "x25519SharedSecret");
    try {
      expect(() => internal.ratchetDecrypt(b2, aM0.packet, { nowMs: t0 })).toThrow(/STALE_OR_REPLAYED_COUNTER/);
      expect(dhSpy).not.toHaveBeenCalled();
    } finally {
      dhSpy.mockRestore();
    }
  });

  it("N5: synchronous commitRatchetTransition is removed; only commitRatchetTransitionAsync exists", () => {
    expect((core as Record<string, unknown>).commitRatchetTransition).toBeUndefined();
    expect(typeof core.commitRatchetTransitionAsync).toBe("function");
  });

  it("N6: decodeRatchetState enforces assertRatchetInvariants and wipes partially decoded secrets on failure", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: t0, tofu: true });
    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);

    // Invalid combination: DHr === null while CKr !== null
    const badCombo: core.RatchetState = { ...a0, DHr: null, CKr: new Uint8Array(32).fill(5) };
    expect(() => {
      core.assertRatchetInvariants(badCombo, t0);
    }).toThrow(/INVALID_STATE/);
    const badComboBytes = core.encodeRatchetState(badCombo);
    const zeroSpy = vi.spyOn(codec, "zeroize");
    try {
      expect(() => {
        core.decodeRatchetState(badComboBytes, { nowMs: t0 });
      }).toThrow(/INVALID_STATE/);
      expect(zeroSpy).toHaveBeenCalled();
    } finally {
      zeroSpy.mockRestore();
    }

    // Future skipped-key timestamp beyond nowMs + CLOCK_SKEW_TOLERANCE_MS
    const futureSkipped: core.RatchetState = {
      ...a0,
      skippedKeys: new Map([["00".repeat(32) + ":0", { mk: new Uint8Array(32).fill(3), createdAtMs: t0 + core.CLOCK_SKEW_TOLERANCE_MS + 10_000 }]]),
    };
    expect(() => core.decodeRatchetState(core.encodeRatchetState(futureSkipped), { nowMs: t0 })).toThrow(/INVALID_STATE/);
  });

  it("N7: single outward OrbitEnvelopeError hides internal failure stages", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    const env = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(32),
    });

    const stage1 = { ...env, protocolVersion: 99 };
    const stage2 = { ...env, epkId: 999_999 };
    let e1: unknown;
    let e2: unknown;
    try {
      core.openSealedEnvelopeOrThrow({ recipientIdentity: bob, bundleSecrets: bobGen.secrets, envelope: stage1, nowMs: t0 });
    } catch (err) {
      e1 = err;
    }
    try {
      core.openSealedEnvelopeOrThrow({ recipientIdentity: bob, bundleSecrets: bobGen.secrets, envelope: stage2, nowMs: t0 });
    } catch (err) {
      e2 = err;
    }
    expect(e1).toBeInstanceOf(core.OrbitEnvelopeError);
    expect(e2).toBeInstanceOf(core.OrbitEnvelopeError);
    expect((e1 as Error).message).toBe((e2 as Error).message);
    expect((e1 as core.OrbitEnvelopeError).code).toBe("ENVELOPE_REJECTED");
  });

  it("N9: 14-day bundle validity, 7-day rotation, and >= 2 retired key generations kept until bundle expiry + skew", () => {
    const DAY = 24 * 60 * 60 * 1000;
    expect(core.MAX_BUNDLE_EXPIRY_MS).toBe(14 * DAY);

    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);

    // Gen 0 created at t0 (expires at t0 + 14d)
    const b0 = core.generatePrekeyBundle(bob, { nowMs: t0, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    expect(core.verifyPrekeyBundle(b0.publicBundle, t0).bundleSeq).toBe(1);
    expect(core.verifyPrekeyBundle(b0.publicBundle, t0 + 13 * DAY).bundleSeq).toBe(1);
    expect(() => core.verifyPrekeyBundle(b0.publicBundle, t0 + 15 * DAY)).toThrow(/BUNDLE_EXPIRED/);

    // Rotation 1 at day 7 -> b1 (gen 0 retired, expires at t0 + 14d + skew)
    const b1 = core.rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 7 * DAY, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });
    // Rotation 2 at day 10 -> b2 (both gen 0 AND gen 1 retired keys still within t0+14d / t0+21d!)
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets, { nowMs: t0 + 10 * DAY, ttlMs: core.MAX_BUNDLE_EXPIRY_MS });

    // Alice sends using b0 (gen 0) and b1 (gen 1) at day 13 — BOTH still open against b2.secrets!
    const env0 = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(16),
    });
    const env1 = internal.sealEnvelope({
      envelopeId: core.randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b1.publicBundle.epkId,
      recipientEpkPub: b1.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(16),
    });
    expect(
      internal.openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b2.secrets, envelope: env0, nowMs: t0 + 13 * DAY })
        .senderDeviceId
    ).toBe(1);
    expect(
      internal.openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b2.secrets, envelope: env1, nowMs: t0 + 13 * DAY })
        .senderDeviceId
    ).toBe(1);

    // Past gen 0's expiry + skew + KEY_RETENTION_GRACE_MS (day 19), gen 0 fails while gen 1 still succeeds!
    const tGen0Expired = t0 + 14 * DAY + core.CLOCK_SKEW_TOLERANCE_MS + core.KEY_RETENTION_GRACE_MS + 1000;
    expect(() =>
      internal.openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b2.secrets, envelope: env0, nowMs: tGen0Expired })
    ).toThrow(/ROTATION_WINDOW_EXPIRED/);
    expect(
      internal.openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b2.secrets, envelope: env1, nowMs: tGen0Expired })
        .senderDeviceId
    ).toBe(1);
  });

  it("N10: computeInitialReplayTag binds spkId, opkId, and pqKeyId", () => {
    const ik = core.randomBytes(32);
    const ek = core.randomBytes(32);
    const ct = core.randomBytes(1088);
    const base = core.computeInitialReplayTag(ik, ek, ct, { spkId: 1, hasOpk: true, opkId: 10, pqKeyId: 20 });
    const diffSpk = core.computeInitialReplayTag(ik, ek, ct, { spkId: 2, hasOpk: true, opkId: 10, pqKeyId: 20 });
    const diffOpk = core.computeInitialReplayTag(ik, ek, ct, { spkId: 1, hasOpk: true, opkId: 11, pqKeyId: 20 });
    const diffPq = core.computeInitialReplayTag(ik, ek, ct, { spkId: 1, hasOpk: true, opkId: 10, pqKeyId: 21 });
    expect(base).not.toEqual(diffSpk);
    expect(base).not.toEqual(diffOpk);
    expect(base).not.toEqual(diffPq);
  });
});
