import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

describe("M1 Mutation Killers (identity, bundles, pqxdh, ratchet, sealedSender)", () => {
  it("identity: mnemonic validation, recovery words, bounds, and sorting", () => {
    const seed = core.generateMasterSeed();
    const phrase = core.masterSeedToRecoveryPhrase(seed);
    expect(core.validateRecoveryPhrase(`  ${phrase.toUpperCase()}  `)).toBe(true);
    expect(core.validateRecoveryPhrase("abandon abandon abandon")).toBe(false);
    expect(() => core.mnemonicToMasterSeed("invalid phrase")).toThrow(/INVALID_SEED_PHRASE/);
    expect(core.mnemonicToMasterSeed(phrase)).toEqual(seed);

    const words = phrase.split(" ");
    const idxs = core.pickRecoveryVerificationIndices(3);
    const [i0, i1, i2] = idxs;
    if (i0 === undefined || i1 === undefined || i2 === undefined) throw new Error("Expected 3 indices");
    expect(i0).toBeLessThan(i1);
    expect(i1).toBeLessThan(i2);
    expect(
      core.verifyRecoveryWords(
        phrase,
        idxs.map((i) => ({ index: i, word: ` ${(words.at(i) ?? "").toUpperCase()} ` })), idxs
      )
    ).toBe(true);
    const w0 = words.at(0) ?? "";
    const w1 = words.at(1) ?? "";
    const w2 = words.at(2) ?? "";
    expect(core.verifyRecoveryWords(phrase, [{ index: 0, word: w0 }], [0])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [      { index: -1, word: w0 },
      { index: 1, word: w1 },
      { index: 2, word: w2 },
    ], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [      { index: 24, word: w0 },
      { index: 1, word: w1 },
      { index: 2, word: w2 },
    ], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [      { index: 0, word: "wrongword" },
      { index: 1, word: w1 },
      { index: 2, word: w2 },
    ], [0, 1, 2])).toBe(false);

    expect(core.verifyIdentityBinding(
      core.deriveLongTermIdentity(seed),
      new Uint8Array(63)
    )).toBe(false);

    expect(() => core.deriveLongTermIdentity(seed, { seedVersion: 2 })).toThrow(/INVALID_SEED_VERSION/);
    expect(() => core.deriveLongTermIdentity(seed, { inboxEpoch: -1 })).toThrow(/INVALID_LENGTH/);
    expect(() => core.deriveLongTermIdentity(seed, { inboxEpoch: 0x1_0000_0000 })).toThrow(/INVALID_LENGTH/);
    expect(() => core.deriveLongTermIdentity(seed, { deviceId: 0x1_0000_0000 })).toThrow(/INVALID_LENGTH/);

    const maxValid = core.deriveLongTermIdentity(seed, { inboxEpoch: 0xffff_ffff, deviceId: 0xffff_ffff });
    expect(maxValid.inboxEpoch).toBe(0xffff_ffff);
    expect(maxValid.deviceId).toBe(0xffff_ffff);
  });

  it("bundles: encode/decode roundtrips, expiry bounds, OTK fallback, and rotation zeroization", () => {
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const now = 10_000_000;
    const res = core.generatePrekeyBundle(bob, { nowMs: now, numOpks: 1, numPqOt: 1, bundleSeq: 2 });

    const encoded = core.encodePrekeyBundle(res.publicBundle);
    const decoded = core.decodePrekeyBundle(encoded);
    expect(decoded.bundleSeq).toBe(2);
    expect(decoded.opk?.id).toBe(res.publicBundle.opk?.id);
    expect(decoded.pqOt?.id).toBe(res.publicBundle.pqOt?.id);

    // Without OTKs
    const noOtk = core.generatePrekeyBundle(bob, { nowMs: now, numOpks: 0, numPqOt: 0 });
    expect(core.decodePrekeyBundle(core.encodePrekeyBundle(noOtk.publicBundle)).opk).toBeUndefined();

    // Bad version / suite / flags in decodePrekeyBundle
    const badVer = encoded.slice();
    badVer[0] = 0x99;
    expect(() => core.decodePrekeyBundle(badVer)).toThrow(/UNSUPPORTED_VERSION/);
    const badSuite = encoded.slice();
    badSuite[2] = 0x99;
    expect(() => core.decodePrekeyBundle(badSuite)).toThrow(/UNSUPPORTED_SUITE/);

    // Invalid expiry bounds
    expect(() =>
      core.verifyPrekeyBundle({ ...res.publicBundle, expiresAtMs: res.publicBundle.issuedAtMs - 1 }, now)
    ).toThrow(/BUNDLE_EXPIRED/);
    expect(() =>
      core.verifyPrekeyBundle(
        { ...res.publicBundle, expiresAtMs: res.publicBundle.issuedAtMs + core.MAX_BUNDLE_EXPIRY_MS + 1 },
        now
      )
    ).toThrow(/BUNDLE_EXPIRED/);
    expect(() => {
      core.verifyPrekeyBundle(res.publicBundle, now, { minBundleSeq: 2 });
    }).not.toThrow();

    // Fallback strips invalid opk/pqOt
    if (!res.publicBundle.opk || !res.publicBundle.pqOt) throw new Error("Expected OTKs");
    const badOtk = {
      ...res.publicBundle,
      opk: { id: res.publicBundle.opk.id, pub: res.publicBundle.opk.pub, sig: new Uint8Array(64) },
      pqOt: { id: res.publicBundle.pqOt.id, pub: new Uint8Array(10), sig: new Uint8Array(64) },
    };
    const sanitized = core.verifyPrekeyBundle(badOtk, now, { allowOtkFallback: true });
    expect(sanitized.opk).toBeUndefined();
    expect(sanitized.pqOt).toBeUndefined();

    // Rotation past grace window zeroizes expired keys
    const rot1 = core.rotatePrekeyBundle(bob, res.secrets, { nowMs: now + 1000 });
    expect(rot1.secrets.previousSpk).toBeDefined();
    const rot2 = core.rotatePrekeyBundle(bob, rot1.secrets, { nowMs: now + core.MAX_BUNDLE_EXPIRY_MS * 2 });
    expect(rot2.secrets.previousSpk).toBeUndefined();
    expect(rot1.secrets.spkPriv.every((b) => b === 0)).toBe(true);
  });

  it("pqxdh: replay cache lifecycle, header errors, retained keys, and glare bounds", () => {
    const cache = core.createSeenInitCache({ maxTagsPerSpk: 1 });
    const tag1 = core.randomBytes(32);
    const tag2 = core.randomBytes(32);
    expect(cache.has(1, tag1)).toBe(false);
    cache.commit(1, tag1, { sessionId: "s1", identityHash: "id1" });
    expect(cache.has(1, tag1)).toBe(true);
    expect(cache.partitionSize(1)).toBe(1);
    expect(() => {
      cache.checkWritable(1, tag2);
    }).toThrow(/INIT_CACHE_FULL/);
    cache.dropPartition(1);
    expect(cache.partitionSize(1)).toBe(0);

    const alice = core.deriveLongTermIdentity(core.randomBytes(32));
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const now = 20_000_000;
    const b1 = core.generatePrekeyBundle(bob, { nowMs: now });
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: b1.publicBundle, nowMs: now, tofu: true });

    // Retained SPK + PQ_LR works after rotation within grace window
    const b2 = core.rotatePrekeyBundle(bob, b1.secrets, { nowMs: now + 1000 });
    const respRetained = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: b2.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: cache,
      nowMs: now + 2000,
    });
    expect(respRetained.sessionKey).toEqual(init.sessionKey);

    // Expired retained SPK rejects
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b2.secrets,
        senderIdentityPub: alice,
        header: init.header,
        replayCache: core.createSeenInitCache(),
        nowMs: b1.secrets.expiresAtMs + core.CLOCK_SKEW_TOLERANCE_MS + core.KEY_RETENTION_GRACE_MS + 1,
      })
    ).toThrow(/INVALID_PREKEY_ID/);

    // Glare length validation
    expect(() => core.resolveHandshakeGlare(new Uint8Array(31), new Uint8Array(32))).toThrow(/INVALID_LENGTH/);
  });

  it("ratchet & sealedSender: outer padding buckets, state decode errors, and non-init handshake guard", () => {
    // Outer padding buckets: 4096 and 8192 and 12288
    const p4096 = core.padSealedPlaintext(core.randomBytes(2045));
    expect(p4096.length).toBe(4096);
    expect(core.unpadSealedPlaintext(p4096).length).toBe(2045);

    const p8192 = core.padSealedPlaintext(core.randomBytes(4093));
    expect(p8192.length).toBe(8192);
    expect(core.unpadSealedPlaintext(p8192).length).toBe(4093);

    const p12288 = core.padSealedPlaintext(core.randomBytes(8189));
    expect(p12288.length).toBe(12288);
    expect(core.unpadSealedPlaintext(p12288).length).toBe(8189);

    // Non-zero padding byte rejected
    const badPad = p4096.slice();
    badPad[badPad.length - 1] = 0x01;
    expect(() => core.unpadSealedPlaintext(badPad)).toThrow(/INVALID_PADDING/);

    // Oversized plaintext rejected
    expect(() => core.padSealedPlaintext(new Uint8Array(core.MAX_SEALED_OUTER_FRAME))).toThrow(/INVALID_PADDING/);

    // Non-init envelope returns needs_handshake from receiveEnvelope
    const alice = core.deriveLongTermIdentity(core.randomBytes(32));
    const bob = core.deriveLongTermIdentity(core.randomBytes(32));
    const { publicBundle, secrets } = core.generatePrekeyBundle(bob);
    const nonInit = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: false,
      ratchetBytes: core.randomBytes(48),
    });
    const nonInitRes = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      envelope: nonInit,
      seenInitCache: core.createSeenInitCache(),
      contacts: [],
      sessionId: "s-noninit",
      existingSessions: new Map(),
    });
    expect(nonInitRes.kind).toBe("needs_handshake");
  });
});
