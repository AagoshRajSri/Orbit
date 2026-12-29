import fc from "fast-check";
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

describe("Core v1 rc4 Symmetry & Model-Based Simulation (Item 2)", () => {
  it("supports >= 4 alternating DH ratchet turns in both initiator and responder roles via prepareOutbound/receiveEnvelope", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs: t0 });
    const bobGen = core.generatePrekeyBundle(bob, { nowMs: t0 });

    const aliceContacts = [makeContact("bob", bob)];
    const bobContacts = [makeContact("alice", alice)];
    const aliceSeen = core.createSeenInitCache();
    const bobSeen = core.createSeenInitCache();
    const aliceDedupe = new Set<string>();
    const bobDedupe = new Set<string>();
    const aliceSessions = new Map<string, core.SessionEntry>();
    const bobSessions = new Map<string, core.SessionEntry>();

    const alicePeerHash = core.computeIdentityTupleHash(toTuple(bob));
    const bobPeerHash = core.computeIdentityTupleHash(toTuple(alice));

    // Turn 0: Alice -> Bob (init)
    const m0 = core.prepareOutbound({
      senderIdentity: alice,
      recipientBundle: bobGen.publicBundle,
      expectedIdentity: toTuple(bob),
      expectedInboxId: bob.inboxId,
      plaintext: core.encodeTextPayload("turn-0-alice", t0),
      awaitingFirstReply: true,
      handshakeStartedAtMs: t0,
      nowMs: t0,
    });
    let aState = m0.nextState;
    const r0 = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: m0.envelope,
      contacts: bobContacts,
      seenInitCache: bobSeen,
      sessionId: "b-1",
      existingSessions: bobSessions,
      seenEnvelopeIds: bobDedupe,
      nowMs: t0 + 1,
    });
    expect(r0.kind).toBe("message");
    if (r0.kind !== "message") throw new Error("expected message");
    let bState = r0.state;
    bobSessions.set(bobPeerHash, { sessionId: "b-1", identity: toTuple(alice), state: bState });

    // Turns 1..4: alternating replies (Bob -> Alice -> Bob -> Alice -> Bob), each triggering a DH turn
    for (let turn = 1; turn <= 4; turn += 1) {
      const now = t0 + turn * 1000;
      if (turn % 2 === 1) {
        // Bob -> Alice (responder replying!)
        const out = core.prepareOutbound({
          senderIdentity: bob,
          recipientBundle: aliceGen.publicBundle,
          expectedIdentity: toTuple(alice),
          expectedInboxId: alice.inboxId,
          sessionState: bState,
          plaintext: core.encodeTextPayload(`turn-${String(turn)}-bob`, now),
          awaitingFirstReply: false,
          nowMs: now,
        });
        bState = out.nextState;
        bobSessions.set(bobPeerHash, { sessionId: "b-1", identity: toTuple(alice), state: bState });

        const rec = core.receiveEnvelope({
          recipientIdentity: alice,
          bundleSecrets: aliceGen.secrets,
          envelope: out.envelope,
          contacts: aliceContacts,
          seenInitCache: aliceSeen,
          sessionId: "a-1",
          existingSessions: new Map([[alicePeerHash, { sessionId: "a-1", identity: toTuple(bob), state: aState }]]),
          seenEnvelopeIds: aliceDedupe,
          nowMs: now + 1,
        });
        expect(rec.kind).toBe("message");
        if (rec.kind !== "message") throw new Error("expected message");
        expect(rec.continuedExistingSession).toBe(true);
        const inner = core.decodeInnerPayload(core.unpadPlaintext(rec.plaintext));
        expect(inner.type === "TEXT" && inner.text).toBe(`turn-${String(turn)}-bob`);
        aState = rec.state;
        aliceSessions.set(alicePeerHash, { sessionId: "a-1", identity: toTuple(bob), state: aState });
      } else {
        // Alice -> Bob (initiator continuing!)
        const out = core.prepareOutbound({
          senderIdentity: alice,
          recipientBundle: bobGen.publicBundle,
          expectedIdentity: toTuple(bob),
          expectedInboxId: bob.inboxId,
          sessionState: aState,
          plaintext: core.encodeTextPayload(`turn-${String(turn)}-alice`, now),
          awaitingFirstReply: false,
          nowMs: now,
        });
        aState = out.nextState;
        aliceSessions.set(alicePeerHash, { sessionId: "a-1", identity: toTuple(bob), state: aState });

        const rec = core.receiveEnvelope({
          recipientIdentity: bob,
          bundleSecrets: bobGen.secrets,
          envelope: out.envelope,
          contacts: bobContacts,
          seenInitCache: bobSeen,
          sessionId: "b-1",
          existingSessions: bobSessions,
          seenEnvelopeIds: bobDedupe,
          nowMs: now + 1,
        });
        expect(rec.kind).toBe("message");
        if (rec.kind !== "message") throw new Error("expected message");
        expect(rec.continuedExistingSession).toBe(true);
        const inner = core.decodeInnerPayload(core.unpadPlaintext(rec.plaintext));
        expect(inner.type === "TEXT" && inner.text).toBe(`turn-${String(turn)}-alice`);
        bState = rec.state;
        bobSessions.set(bobPeerHash, { sessionId: "b-1", identity: toTuple(alice), state: bState });
      }
    }
  });

  it("fast-check stateful model simulation: loss, dup, reorder, delay, rotation, restart, glare via prepareOutbound/receiveEnvelope only", () => {
    interface PartyState {
      readonly identity: core.LongTermIdentity;
      secrets: core.BundleSecrets;
      pubBundle: core.PublicPrekeyBundle;
      session: core.RatchetState | null;
      glarePair: core.GlareSessionPair | null;
      latestPeerSentAtMs?: number | undefined;
      awaitingFirstReply: boolean;
      handshakeStartedAtMs: number;
      initCountSent: number;
      pqxdhHeader?: core.PQXDHHeader | undefined;
      readonly seenInitCache: core.PartitionedReplayCache;
      readonly dedupe: Set<string>;
      readonly pendingNonInit: core.PendingNonInitBuffer;
      readonly deliveredAppIds: Set<string>;
    }

    interface WireMsg {
      readonly from: "A" | "B";
      readonly to: "A" | "B";
      readonly envelope: core.SealedEnvelope;
      readonly expectedText: string;
      readonly idHex: string;
    }

    const createParty = (t0: number, identity: core.LongTermIdentity): PartyState => {
      const gen = core.generatePrekeyBundle(identity, { nowMs: t0 });
      return {
        identity,
        secrets: gen.secrets,
        pubBundle: gen.publicBundle,
        session: null,
        glarePair: null,
        awaitingFirstReply: false,
        handshakeStartedAtMs: t0,
        initCountSent: 0,
        seenInitCache: core.createSeenInitCache(),
        dedupe: new Set(),
        pendingNonInit: core.createPendingNonInitBuffer(),
        deliveredAppIds: new Set(),
      };
    };

    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({ op: fc.constant("sendA" as const), text: fc.string({ minLength: 1, maxLength: 40 }) }),
            fc.record({ op: fc.constant("sendB" as const), text: fc.string({ minLength: 1, maxLength: 40 }) }),
            fc.record({ op: fc.constant("deliver" as const), idxSeed: fc.nat(20), dup: fc.boolean() }),
            fc.record({ op: fc.constant("drop" as const), idxSeed: fc.nat(20) }),
            fc.record({ op: fc.constant("rotate" as const), who: fc.constantFrom("A" as const, "B" as const) }),
            fc.record({ op: fc.constant("restart" as const), who: fc.constantFrom("A" as const, "B" as const) }),
            fc.record({ op: fc.constant("delay" as const), ms: fc.integer({ min: 50, max: 2_000 }) })
          ),
          { minLength: 6, maxLength: 20 }
        ),
        fc.boolean(),
        (cmds, reverseGlareOrder) => {
          let now = 1_700_000_000_000;
          const identities = [id(1, new Uint8Array(32).fill(1)), id(1, new Uint8Array(32).fill(2))].sort((a, b) =>
            core.bytesToHex(b.ikSigPub).localeCompare(core.bytesToHex(a.ikSigPub)));
          if (reverseGlareOrder) identities.reverse();
          const [first, second] = identities;
          if (!first || !second) throw new Error("Missing test identities");
          const a = createParty(now, first);
          const b = createParty(now, second);
          const network: WireMsg[] = [];
          const sentById = new Map<string, WireMsg>();
          let msgSeq = 0;

          const deliverOne = (target: PartyState, peer: PartyState, msg: WireMsg): void => {
            const peerHash = core.computeIdentityTupleHash(toTuple(peer.identity));
            const existing = new Map<string, core.SessionEntry>();
            if (target.session) {
              existing.set(peerHash, {
                sessionId: "sess",
                identity: toTuple(peer.identity),
                state: target.session,
                awaitingFirstReply: target.awaitingFirstReply,
                glarePair: target.glarePair ?? undefined,
                latestPeerSentAtMs: target.latestPeerSentAtMs,
              });
            }
            const res = core.receiveEnvelope({
              recipientIdentity: target.identity,
              bundleSecrets: target.secrets,
              envelope: msg.envelope,
              contacts: [makeContact("peer", peer.identity)],
              seenInitCache: target.seenInitCache,
              sessionId: "sess",
              existingSessions: existing,
              seenEnvelopeIds: target.dedupe,
              pendingNonInitBuffer: target.pendingNonInit,
              nowMs: now,
            });

            if (res.kind === "message") {
              target.latestPeerSentAtMs = res.latestPeerSentAtMs;
              // At-most-once delivery to app invariant
              expect(target.deliveredAppIds.has(msg.idHex)).toBe(false);
              target.deliveredAppIds.add(msg.idHex);
              const inner = core.decodeInnerPayload(core.unpadPlaintext(res.plaintext));
              expect(inner.type).toBe("TEXT");
              if (inner.type === "TEXT") {
                expect(inner.text).toBe(msg.expectedText);
              }
              if (res.glarePair) {
                const pruned = core.pruneGlarePair(res.glarePair, now);
                target.glarePair = pruned.pair;
                target.session = pruned.pair.canonicalState;
                // Keep awaitingFirstReply=true if keep_outbound so our next message still carries isInit until peer replies on our canonical session
                if (res.glareResolution !== "keep_outbound") {
                  target.awaitingFirstReply = false;
                  target.initCountSent = 0;
                }
              } else {
                target.glarePair = null;
                target.session = res.state;
                target.awaitingFirstReply = false;
                target.initCountSent = 0;
              }

              const drained = target.pendingNonInit.drain(peerHash, now);
              for (const dEnv of drained) {
                const dIdHex = core.bytesToHex(dEnv.envelopeId);
                const orig = sentById.get(dIdHex);
                if (orig) {
                  deliverOne(target, peer, orig);
                }
              }
            } else if (res.kind === "duplicate") {
              expect(target.deliveredAppIds.has(msg.idHex)).toBe(true);
            }
          };

          const trySend = (sender: PartyState, receiver: PartyState, from: "A" | "B", to: "A" | "B", text: string): void => {
            if (sender.session && !sender.session.CKs) {
              // Responder hasn't turned the ratchet yet? Actually responder always gets CKs on first receive!
              return;
            }
            const awaiting = sender.session === null ? true : sender.awaitingFirstReply;
            if (awaiting && sender.initCountSent >= core.DEFAULT_MAX_INIT_MESSAGES) {
              return; // bounded init window reached; wait for reply
            }
            const startedAt = sender.session === null ? now : sender.handshakeStartedAtMs;
            const out = core.prepareOutbound({
              senderIdentity: sender.identity,
              recipientBundle: receiver.pubBundle,
              expectedIdentity: toTuple(receiver.identity),
              expectedInboxId: receiver.identity.inboxId,
              sessionState: sender.session ?? undefined,
              pqxdhHeader: sender.pqxdhHeader,
              ...(awaiting
                ? { awaitingFirstReply: true as const, handshakeStartedAtMs: startedAt }
                : { awaitingFirstReply: false as const }),
              initCountSent: sender.initCountSent,
              plaintext: core.encodeTextPayload(text, now),
              nowMs: now,
            });
            sender.session = out.nextState;
            if (sender.glarePair) {
              sender.glarePair = { ...sender.glarePair, canonicalState: out.nextState };
            }
            sender.awaitingFirstReply = awaiting;
            sender.handshakeStartedAtMs = startedAt;
            sender.initCountSent = awaiting ? sender.initCountSent + 1 : 0;
            if (out.pqxdhHeader) sender.pqxdhHeader = out.pqxdhHeader;
            const wireMsg: WireMsg = {
              from,
              to,
              envelope: out.envelope,
              expectedText: text,
              idHex: core.bytesToHex(out.envelopeId),
            };
            sentById.set(wireMsg.idHex, wireMsg);
            network.push(wireMsg);
          };

          for (const cmd of cmds) {
            now += 50;
            if (cmd.op === "sendA") {
              msgSeq += 1;
              trySend(a, b, "A", "B", `${String(msgSeq)}:${cmd.text}`);
            } else if (cmd.op === "sendB") {
              msgSeq += 1;
              trySend(b, a, "B", "A", `${String(msgSeq)}:${cmd.text}`);
            } else if (cmd.op === "deliver" && network.length > 0) {
              const idx = cmd.idxSeed % network.length;
              const msg = cmd.dup ? network.at(idx) : network.splice(idx, 1).at(0);
              if (msg) {
                const target = msg.to === "A" ? a : b;
                const peer = msg.to === "A" ? b : a;
                deliverOne(target, peer, msg);
              }
            } else if (cmd.op === "drop" && network.length > 0) {
              network.splice(cmd.idxSeed % network.length, 1);
            } else if (cmd.op === "rotate") {
              const p = cmd.who === "A" ? a : b;
              const rot = core.rotatePrekeyBundle(p.identity, p.secrets, { nowMs: now, numOpks: 2, numPqOt: 2 });
              p.secrets = rot.secrets;
              p.pubBundle = rot.publicBundle;
            } else if (cmd.op === "restart") {
              const p = cmd.who === "A" ? a : b;
              if (p.session) {
                p.session = core.decodeRatchetState(core.encodeRatchetState(p.session), { nowMs: now });
              }
            } else if (cmd.op === "delay") {
              now += cmd.ms;
            }
          }

          // Drain remaining in-flight messages and verify convergence on a fresh message if a session exists
          for (const msg of network) {
            const target = msg.to === "A" ? a : b;
            const peer = msg.to === "A" ? b : a;
            deliverOne(target, peer, msg);
          }
          if (a.session && !a.awaitingFirstReply && b.session && !b.awaitingFirstReply) {
            const conv = core.prepareOutbound({
              senderIdentity: a.identity,
              recipientBundle: b.pubBundle,
              expectedIdentity: toTuple(b.identity),
              expectedInboxId: b.identity.inboxId,
              sessionState: a.session,
              awaitingFirstReply: false,
              plaintext: core.encodeTextPayload("converged", now),
              nowMs: now,
            });
            const bHash = core.computeIdentityTupleHash(toTuple(a.identity));
            const res = core.receiveEnvelope({
              recipientIdentity: b.identity,
              bundleSecrets: b.secrets,
              envelope: conv.envelope,
              contacts: [makeContact("a", a.identity)],
              seenInitCache: b.seenInitCache,
              sessionId: "sess",
              existingSessions: new Map([[bHash, { sessionId: "sess", identity: toTuple(a.identity), state: b.session }]]),
              seenEnvelopeIds: b.dedupe,
              nowMs: now,
            });
            expect(res.kind).toBe("message");
          }
        }
      ),
      {
        numRuns: 10,
        examples: [[[
          { op: "sendA", text: " " }, { op: "sendB", text: " " },
          { op: "deliver", idxSeed: 3, dup: false }, { op: "sendA", text: " " },
          { op: "deliver", idxSeed: 3, dup: false }, { op: "sendA", text: "." },
          { op: "deliver", idxSeed: 8, dup: false },
        ], false]],
      }
    );
  }, 30_000);
});

