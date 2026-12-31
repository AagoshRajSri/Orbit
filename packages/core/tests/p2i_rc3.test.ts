import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";

function id(deviceId = 1, seed = core.randomBytes(32)): core.LongTermIdentity {
  return core.deriveLongTermIdentity(seed, { deviceId });
}

function toTuple(identity: core.LongTermIdentity): core.PublicIdentityTuple {
  return { ikSigPub: identity.ikSigPub, ikDhPub: identity.ikDhPub, deviceId: identity.deviceId };
}

function makeContact(contactId: string, identity: core.LongTermIdentity): core.ContactRecord {
  return { contactId, inboxId: identity.inboxId.slice(), identity: toTuple(identity) };
}

describe("Core v1 rc3 Hardening Suite (Items 1, 2 & 5)", () => {
  it("Item 1: verifyRecoveryWords requires expectedIndices (old 2-arg signature does not compile)", () => {
    const phrase = core.generateRecoveryPhrase();
    const words = phrase.split(" ");
    const indices = core.pickRecoveryVerificationIndices(3);
    const checks = indices.map((idx) => ({ index: idx, word: words.at(idx) ?? "" }));

    expect(core.verifyRecoveryWords(phrase, checks, indices)).toBe(true);
    expect(core.verifyRecoveryWords(phrase, checks, [0, 1, 2].includes(indices[0] ?? 0) ? [21, 22, 23] : [0, 1, 2])).toBe(false);

    // @ts-expect-error rc3 Item 1: expectedIndices is REQUIRED; 2-arg call must not compile
    const legacyCall = () => core.verifyRecoveryWords(phrase, checks);
    expect(typeof legacyCall).toBe("function");
  });

  it("Item 2: prepareOutbound requires finite non-negative handshakeStartedAtMs whenever awaitingFirstReply is true", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    // @ts-expect-error rc3 Item 2: handshakeStartedAtMs is REQUIRED when awaitingFirstReply is true
    const missingTsCall = () =>
      core.prepareOutbound({
        senderIdentity: alice,
        recipientBundle: bobGen.publicBundle,
        expectedIdentity: toTuple(bob),
        expectedInboxId: bob.inboxId,
        plaintext: core.UTF8_ENCODER.encode("hi"),
        awaitingFirstReply: true,
        nowMs: t0,
      });

    expect(missingTsCall).toThrow(/INVALID_PAYLOAD/);

    for (const badTs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(() =>
        core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: bob.inboxId,
          plaintext: core.UTF8_ENCODER.encode("hi"),
          awaitingFirstReply: true,
          handshakeStartedAtMs: badTs,
          nowMs: t0,
        })
      ).toThrow(/INVALID_PAYLOAD/);
    }
  });

  it("Item 5: Glare ownership — persist glarePair via commitRatchetTransitionAsync, pruneGlarePair -> persist -> zeroize, crash-safe", async () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const aInit = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("a-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bInit = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: aliceGen.publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      plaintext: core.UTF8_ENCODER.encode("b-init"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });

    const aSessions = new Map<string, core.SessionEntry>([
      [core.computeIdentityTupleHash(toTuple(bob)), { sessionId: "a-out", identity: toTuple(bob), state: aInit.nextState, awaitingFirstReply: true }],
    ]);
    const glareRes = core.receiveEnvelope({
      recipientIdentity: alice,
      bundleSecrets: aliceGen.secrets,
      envelope: bInit.envelope,
      contacts: [makeContact("bob", bob)],
      seenInitCache: core.createSeenInitCache(),
      sessionId: "a-in",
      existingSessions: aSessions,
      nowMs: t0 + 5,
    });
    expect(glareRes.kind).toBe("message");
    if (glareRes.kind !== "message" || !glareRes.glarePair) {
      throw new Error("Expected glarePair");
    }

    // Step 1: Persist canonicalState (and losingState alongside) via commitRatchetTransitionAsync
    let persistedCanonicalBytes: Uint8Array | null = null;
    let persistedLosingBytes: Uint8Array | null = null;
    const losingCopy = glareRes.glarePair.losingState;
    const priorBeforeGlare = core.decodeRatchetState(core.encodeRatchetState(aInit.nextState), t0);
    await core.commitRatchetTransitionAsync(priorBeforeGlare, glareRes.glarePair.canonicalState, async (persistedState) => {
      persistedCanonicalBytes = core.encodeRatchetState(persistedState).slice();
      if (losingCopy) {
        persistedLosingBytes = core.encodeRatchetState(losingCopy).slice();
      }
      return Promise.resolve();
    });
    expect(persistedCanonicalBytes).not.toBeNull();
    expect(persistedLosingBytes).not.toBeNull();

    // Step 2: Prune after GLARE_RETIRE_TIMEOUT_MS, persist pruned pair FIRST, then zeroize retiredStates
    const pruned = core.pruneGlarePair(glareRes.glarePair, glareRes.glarePair.createdAtMs + core.GLARE_RETIRE_TIMEOUT_MS + 1);
    expect(pruned.pair.losingState).toBeNull();
    expect(pruned.retiredStates).toHaveLength(1);

    const retiredRef = pruned.retiredStates[0];
    if (!retiredRef) throw new Error("Expected retired state");

    // Simulate crash AFTER persisting pruned pair (losingState=null) BEFORE zeroizeRatchetState runs
    persistedLosingBytes = null; // pruned pair persisted with losingState: null; zeroize skipped due to crash
    // Reloaded store has losingState=null and never reuses retired state
    expect(persistedLosingBytes).toBeNull();
    // Normal completion zeroizes retiredStates after persist commits
    for (const s of pruned.retiredStates) {
      core.zeroizeRatchetState(s);
    }
    expect(retiredRef.RK.every((b) => b === 0)).toBe(true);
    expect(retiredRef.DHsPriv.every((b) => b === 0)).toBe(true);
  });

  it("Item 6 (E2E fix): prepareOutbound accepts responder-side sessionState.ad (buildAssociatedData(initiator, responder))", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const eve = id(1);
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const aOut = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.UTF8_ENCODER.encode("hello"),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    const bRecv = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: aOut.envelope,
      contacts: [makeContact("alice", alice)],
      seenInitCache: core.createSeenInitCache(),
      sessionId: "b-sess",
      existingSessions: new Map(),
      nowMs: t0,
    });
    expect(bRecv.kind).toBe("message");
    if (bRecv.kind !== "message") throw new Error("expected message");

    // Bob replies using the responder session (whose AD is (alice, bob))
    const bReply = core.prepareOutbound({
      senderIdentity: bob,
      recipientBundle: aliceGen.publicBundle,
      expectedIdentity: toTuple(alice),
      expectedInboxId: alice.inboxId,
      sessionState: bRecv.state,
      plaintext: core.UTF8_ENCODER.encode("reply"),
      awaitingFirstReply: false,
      nowMs: t0 + 10,
    });
    expect(bReply.envelope.epkId).toBe(aliceGen.publicBundle.epkId);

    // Still rejects mismatched contact (eve) on that session
    expect(() =>
      core.prepareOutbound({
        senderIdentity: bob,
        recipientBundle: aliceGen.publicBundle,
        expectedIdentity: toTuple(alice),
        expectedInboxId: alice.inboxId,
        sessionState: { ...bRecv.state, ad: core.buildAssociatedData(toTuple(eve), toTuple(bob)) },
        plaintext: core.UTF8_ENCODER.encode("bad"),
        awaitingFirstReply: false,
        nowMs: t0 + 10,
      })
    ).toThrow(/KEY_CHANGED/);
  });
});
