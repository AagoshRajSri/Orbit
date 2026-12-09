import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

describe("@orbit/core binary parser & decrypt fuzz harness", () => {
  it("never crashes or mutates state on 2,000+ malformed/truncated/random inputs", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bundle.publicBundle, nowMs: 1_000_000, tofu: true });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bundle.secrets,
      senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
      header: init.header,
      replayCache: new core.PartitionedReplayCache(),
      nowMs: 1_000_000,
    });
    const bState = internal.initResponderRatchet(resp.sessionKey, resp.ad, bundle.secrets.spkPriv, bundle.secrets.spkPub);
    const snapshot = core.encodeRatchetState(bState);

    const rng = (len: number, seedByte: number): Uint8Array => {
      const out = new Uint8Array(len);
      const view = new DataView(out.buffer);
      for (let i = 0; i < len; i++) {
        view.setUint8(i, (seedByte * 31 + i * 17) & 0xff);
      }
      return out;
    };

    const decoders: Array<(buf: Uint8Array) => unknown> = [
      (b) => core.decodePrekeyBundle(b),
      (b) => core.decodePQXDHHeader(b),
      (b) => core.decodeRatchetPacket(b),
      (b) => core.decodeRatchetState(b),
      (b) => core.decodeSealedEnvelope(b),
      (b) => core.unpadPlaintext(b),
      (b) => core.decodeInnerPayload(b),
    ];

    let iterations = 0;
    for (let i = 0; i < 300; i++) {
      const buf = rng((i * 19) % 1600, i + 1);
      for (const fn of decoders) {
        iterations++;
        expect(() => fn(buf)).toThrowError(core.OrbitCryptoError);
      }
    }

    // Mutate valid ratchet packet bytes & valid serialized state bytes
    const aState = internal.initSenderRatchet(init.sessionKey, init.ad, bundle.publicBundle.spkPub);
    const validPacketBytes = core.encodeRatchetPacket(internal.ratchetEncrypt(aState, new Uint8Array([1, 2, 3])).packet);
    for (let pos = 0; pos < validPacketBytes.length; pos++) {
      const mutated = validPacketBytes.slice();
      const view = new DataView(mutated.buffer);
      view.setUint8(pos, (mutated.at(pos) ?? 0) ^ 0x5a);
      iterations++;
      try {
        const pkt = core.decodeRatchetPacket(mutated);
        expect(() => internal.ratchetDecrypt(bState, pkt)).toThrowError(core.OrbitCryptoError);
      } catch (e) {
        expect(e).toBeInstanceOf(core.OrbitCryptoError);
      }
    }

    expect(iterations).toBeGreaterThan(2100);
    expect(core.encodeRatchetState(bState)).toEqual(snapshot);
  });
});
