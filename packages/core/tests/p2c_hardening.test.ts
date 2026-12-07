// @ts-nocheck
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
import { describe, expect, it } from "vitest";
import { BinaryWriter } from "../src/codec.js";
import * as core from "../src/index.js";
import * as coreTesting from "../src/testing.js";

const DUMMY_TOKEN = new Uint8Array(32).fill(0xaa);
const DUMMY_POW = new Uint8Array(8).fill(0xbb);

describe("P2c Hardening Suite (Tests First)", () => {
  it("ADR 0003 Option B: static-DH ss_mac authenticates inner+outer fields and checks KEY_CHANGED before ML-KEM decap", () => {
    const alice = core.deriveLongTermIdentity(core.randomBytes(32));
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const { publicBundle, secrets } = core.generatePrekeyBundle(bob);

    const init = core.pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle });
    const aliceState = core.initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const enc = core.ratchetEncrypt(aliceState, new TextEncoder().encode("option-b-mac"));

    const env = core.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: { ikSigPub: bob.ikSigPub, ikDhPub: bob.ikDhPub, deviceId: bob.deviceId },
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      tokenType: 0x01,
      token: DUMMY_TOKEN,
      powNonce: DUMMY_POW,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc.packetBytes,
    });

    // Opened via Bob's LongTermIdentity (static DH with Alice's IK_dh)
    const opened = core.openSealedEnvelope({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      envelope: env,
    });
    expect(opened.ssMac.length).toBe(32);

    // Tampering outer envelopeId must fail ss_mac verification
    const tamperedEnv = { ...env, envelopeId: core.randomBytes(16) };
    expect(() =>
      core.openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: secrets,
        envelope: tamperedEnv,
      })
    ).toThrow(/AEAD_FAILED|INVALID_SIGNATURE/);

    // Pinning check MUST run BEFORE ML-KEM decapsulation: corrupting ctKem with mismatched pinnedSender must throw KEY_CHANGED
    const corruptInitHeader = { ...init.header, ctKem: new Uint8Array(init.header.ctKem.length).fill(0xff) };
    const envCorruptKem = core.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: { ikSigPub: bob.ikSigPub, ikDhPub: bob.ikDhPub, deviceId: bob.deviceId },
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      tokenType: 0x01,
      token: DUMMY_TOKEN,
      powNonce: DUMMY_POW,
      isInit: true,
      pqxdhHeader: corruptInitHeader,
      ratchetBytes: enc.packetBytes,
    });

    expect(() =>
      core.completeInitialHandshake({
        recipientIdentity: bob,
        bundleSecrets: secrets,
        envelope: envCorruptKem,
        seenInitCache: core.createSeenInitCache(),
        contacts: [
          {
            contactId: "alice",
            inboxId: alice.inboxId,
            identity: { ikSigPub: core.randomBytes(32), ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
          },
        ],
      })
    ).toThrow(/KEY_CHANGED/);
  });

  it("H1: one-time prekeys (opk, pqOt) are individually signed; invalid sigs are rejected and fallback uses signed last-resort keys", () => {
    const alice = core.deriveLongTermIdentity(core.randomBytes(32));
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const { publicBundle } = core.generatePrekeyBundle(bob);

    expect(publicBundle.opk?.sig.length).toBe(64);
    expect(publicBundle.pqOt?.sig.length).toBe(64);
    if (!publicBundle.pqOt) throw new Error("Expected pqOt");

    // Attacker substitutes pqOt.pub with attacker-controlled ML-KEM key
    const attackerKem = core.generateRandomMlKem768KeyPair();
    const tamperedBundle: core.PublicPrekeyBundle = {
      ...publicBundle,
      pqOt: {
        id: publicBundle.pqOt.id,
        pub: attackerKem.pub,
        sig: publicBundle.pqOt.sig,
      },
    };

    // Strict verifyPrekeyBundle MUST reject substituted pqOt
    expect(() => core.verifyPrekeyBundle(tamperedBundle)).toThrow(/INVALID_SIGNATURE/);

    // With fallback enabled, handshake MUST NOT encapsulate to attackerKem.pub — falls back to Bob's signed PQ_PK_lr
    const initFallback = core.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: tamperedBundle,
      allowOtkFallback: true,
    });
    expect(initFallback.header.pqIsOneTime).toBe(false);
    expect(initFallback.header.pqKeyId).toBe(publicBundle.pqLrId);
  });

  it("H2: rotatePrekeyBundle advertises only one-time keys present in returned secrets and succeeds in full handshake", () => {
    const alice = core.deriveLongTermIdentity(core.randomBytes(32));
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const initial = core.generatePrekeyBundle(bob, { numOpks: 4, numPqOt: 4 });
    const rotated = core.rotatePrekeyBundle(bob, initial.secrets);

    if (rotated.publicBundle.opk) {
      expect(rotated.secrets.opks.has(rotated.publicBundle.opk.id)).toBe(true);
    }
    if (rotated.publicBundle.pqOt) {
      expect(rotated.secrets.pqOts.has(rotated.publicBundle.pqOt.id)).toBe(true);
    }

    const init = core.pqxdhInitiate({ senderIdentity: alice, recipientBundle: rotated.publicBundle });
    const aliceState = core.initSenderRatchet(init.sessionKey, init.ad, rotated.publicBundle.spkPub);
    const enc = core.ratchetEncrypt(aliceState, new TextEncoder().encode("after-rotate"));

    const resp = core.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: rotated.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: core.createSeenInitCache(),
    });
    const bobState = core.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);
    const dec = core.ratchetDecrypt(bobState, enc.packet);
    expect(new TextDecoder().decode(dec.plaintext)).toBe("after-rotate");
  });

  it("M1b-c: cross-context signature separation prevents replaying signatures across IdBind, Bundle, and OTK", () => {
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const { publicBundle } = core.generatePrekeyBundle(bob);
    if (!publicBundle.pqOt || !publicBundle.opk) throw new Error("Expected OTKs");

    // Try using idBindingSig as bundleSig
    expect(() =>
      core.verifyPrekeyBundle({ ...publicBundle, bundleSig: publicBundle.idBindingSig })
    ).toThrow(/INVALID_SIGNATURE/);

    // Try using bundleSig as pqOt.sig
    expect(() =>
      core.verifyPrekeyBundle({
        ...publicBundle,
        pqOt: { ...publicBundle.pqOt, sig: publicBundle.bundleSig },
      })
    ).toThrow(/INVALID_SIGNATURE/);

    // Try swapping opk.sig onto pqOt.sig
    expect(() =>
      core.verifyPrekeyBundle({
        ...publicBundle,
        pqOt: { ...publicBundle.pqOt, sig: publicBundle.opk.sig },
      })
    ).toThrow(/INVALID_SIGNATURE/);
  });

  it("M2: deterministic randomness helpers live ONLY in @orbit/core/testing, not in package index", () => {
    expect((core as Record<string, unknown>)["mlKem768KeygenFromSeed"]).toBeUndefined();
    expect(core.mlKem768Encapsulate.length).toBe(1);
    expect(typeof coreTesting.mlKem768KeygenFromSeed).toBe("function");
    expect(typeof coreTesting.mlKem768EncapsulateDeterministic).toBe("function");
    expect(typeof coreTesting.generatePrekeyBundleDeterministic).toBe("function");
  });

  it("M3: monotonic bundleSeq pinning rejects rollbacks and issuedAtMs rejects future-dated bundles", () => {
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const b1 = core.generatePrekeyBundle(bob, { bundleSeq: 10, nowMs: 1_000_000 });
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets, { nowMs: 1_000_100 });
    expect(b2.publicBundle.bundleSeq).toBe(11);

    // Pinned minBundleSeq = 11 must reject b1 (seq 10)
    expect(() =>
      core.verifyPrekeyBundle(b1.publicBundle, 1_000_200, { minBundleSeq: 11 })
    ).toThrow(/INVALID_PAYLOAD|BUNDLE_EXPIRED/);

    // Future-dated issuedAtMs > now + CLOCK_SKEW_TOLERANCE_MS must be rejected
    expect(() =>
      core.verifyPrekeyBundle(b1.publicBundle, 1_000_000 - core.CLOCK_SKEW_TOLERANCE_MS - 10_000)
    ).toThrow(/BUNDLE_EXPIRED/);
  });

  it("M4: Ed25519 enforces strict RFC 8032 (zip215: false) and rejects small-order public keys", () => {
    const msg = new TextEncoder().encode("strict-rfc8032");
    const kp = core.ed25519FromSeed(core.randomBytes(32));
    const sig = core.ed25519Sign(msg, kp.priv);
    expect(core.ed25519Verify(sig, msg, kp.pub)).toBe(true);

    // Non-canonical S >= L: add curve order L (little-endian) or set high bit on S[63]
    const nonCanonS = sig.slice();
    nonCanonS[63] = (nonCanonS[63] ?? 0) | 0x80;
    expect(core.ed25519Verify(nonCanonS, msg, kp.pub)).toBe(false);

    // Small-order public key (Ed25519 identity point 0x01 || 0x00*31)
    const smallOrderPub = new Uint8Array(32);
    smallOrderPub[0] = 0x01;
    const zeroSig = new Uint8Array(64);
    zeroSig[0] = 0x01;
    expect(core.ed25519Verify(zeroSig, msg, smallOrderPub)).toBe(false);
  });

  it("Low: validates deviceId, wraps writeU64 errors, copies BinaryWriter inputs, binds inboxId into bundles", () => {
    expect(() => core.deriveLongTermIdentity(core.randomBytes(32), { deviceId: 0 })).toThrow();
    expect(() => core.deriveLongTermIdentity(core.randomBytes(32), { deviceId: -1 })).toThrow();
    expect(() => core.deriveLongTermIdentity(core.randomBytes(32), { deviceId: 1.5 })).toThrow();

    const w = new BinaryWriter();
    expect(() => w.writeU64(Number.NaN)).toThrow(core.OrbitCryptoError);

    const buf = new Uint8Array([1, 2, 3, 4]);
    w.writeFixed(buf);
    buf.fill(0xff);
    expect(w.toBytes()).toEqual(new Uint8Array([1, 2, 3, 4]));

    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const { publicBundle } = core.generatePrekeyBundle(bob);
    expect(publicBundle.inboxId).toEqual(bob.inboxId);
    expect(() =>
      core.verifyPrekeyBundle({ ...publicBundle, inboxId: core.randomBytes(16) })
    ).toThrow(/INVALID_SIGNATURE/);
  });
});
