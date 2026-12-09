import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

function setupPair() {
  const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
  const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
  const bobBundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });

  const init = internal.pqxdhInitiate({
    senderIdentity: alice,
    recipientBundle: bobBundle.publicBundle,
    nowMs: 1_000_000,
      tofu: true,
    });
  const resp = internal.pqxdhRespond({
    recipientIdentity: bob,
    bundleSecrets: bobBundle.secrets,
    senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
    header: init.header,
    replayCache: new core.PartitionedReplayCache(),
    nowMs: 1_000_000,
  });

  const aliceRatchet = internal.initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
  const bobRatchet = internal.initResponderRatchet(resp.sessionKey, resp.ad, bobBundle.secrets.spkPriv, bobBundle.secrets.spkPub);
  return { alice, bob, aliceRatchet, bobRatchet };
}

describe("@orbit/core property-based tests (fast-check)", () => {
  it("handles arbitrary send turns, out-of-order delivery within skip cap, drops, duplicates, and serialization", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            sender: fc.constantFrom("A" as const, "B" as const),
            msg: fc.string({ minLength: 0, maxLength: 64 }),
            deliverImmediately: fc.boolean(),
          }),
          { minLength: 1, maxLength: 30 }
        ),
        (ops) => {
          const pair = setupPair();
          let aState = pair.aliceRatchet;
          let bState = pair.bobRatchet;
          const bPending: Array<{ packet: core.RatchetPacket; expected: string }> = [];
          const aPending: Array<{ packet: core.RatchetPacket; expected: string }> = [];

          for (const op of ops) {
            if (op.sender === "A") {
              const enc = internal.ratchetEncrypt(aState, new TextEncoder().encode(op.msg));
              aState = enc.state;
              if (op.deliverImmediately) {
                const dec = internal.ratchetDecrypt(bState, enc.packet);
                bState = dec.state;
                expect(new TextDecoder().decode(dec.plaintext)).toBe(op.msg);
              } else {
                bPending.push({ packet: enc.packet, expected: op.msg });
              }
            } else if (bState.CKs !== null) {
              const enc = internal.ratchetEncrypt(bState, new TextEncoder().encode(op.msg));
              bState = enc.state;
              if (op.deliverImmediately) {
                const dec = internal.ratchetDecrypt(aState, enc.packet);
                aState = dec.state;
                expect(new TextDecoder().decode(dec.plaintext)).toBe(op.msg);
              } else {
                aPending.push({ packet: enc.packet, expected: op.msg });
              }
            }
          }

          // Deliver delayed out-of-order messages in reverse order and test serialization roundtrip
          for (const item of bPending.reverse()) {
            const dec = internal.ratchetDecrypt(bState, item.packet);
            bState = dec.state;
            expect(new TextDecoder().decode(dec.plaintext)).toBe(item.expected);
            // Duplicate delivery must fail (replayed)
            expect(() => internal.ratchetDecrypt(bState, item.packet)).toThrowError(core.OrbitCryptoError);
          }

          for (const item of aPending.reverse()) {
            const dec = internal.ratchetDecrypt(aState, item.packet);
            aState = dec.state;
            expect(new TextDecoder().decode(dec.plaintext)).toBe(item.expected);
          }

          const encodedA = core.encodeRatchetState(aState);
          const decodedA = core.decodeRatchetState(encodedA);
          expect(core.encodeRatchetState(decodedA)).toEqual(encodedA);
        }
      ),
      { numRuns: 25 }
    );
  }, 20_000);

  it("safety numbers are symmetric and stable across byte patterns", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), fc.uint8Array({ minLength: 32, maxLength: 32 }), (s1, s2) => {
        const id1 = core.deriveLongTermIdentity(s1);
        const id2 = core.deriveLongTermIdentity(s2);
        const snAB = core.computeSafetyNumber(
          { ikSigPub: id1.ikSigPub, ikDhPub: id1.ikDhPub, deviceId: id1.deviceId },
          { ikSigPub: id2.ikSigPub, ikDhPub: id2.ikDhPub, deviceId: id2.deviceId }
        );
        const snBA = core.computeSafetyNumber(
          { ikSigPub: id2.ikSigPub, ikDhPub: id2.ikDhPub, deviceId: id2.deviceId },
          { ikSigPub: id1.ikSigPub, ikDhPub: id1.ikDhPub, deviceId: id1.deviceId }
        );
        expect(snAB).toBe(snBA);
        expect(snAB).toMatch(/^\d{60}$/);
      }),
      { numRuns: 20 }
    );
  }, 20_000);
});

