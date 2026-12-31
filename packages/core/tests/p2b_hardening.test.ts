import {
  readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe,
  expect,
  it } from "vitest";
import * as core from "../src/index.js";
import {
  mlKem768EncapsulateDeterministic,
  mlKem768KeygenFromSeed,
  } from "../src/testing.js";
import {
  DEFAULT_DEVICE_ID,
  MAX_SKIP_PER_CALL,
  bytesToHex,
  commitRatchetTransitionAsync,
  receiveEnvelope,
  type SessionEntry,
  createSeenInitCache,
  decodeRatchetState,
  decodeSealedEnvelope,
  deriveLongTermIdentity,
  encodeRatchetState,
  encodeSealedEnvelope,
  generatePrekeyBundle,
  generateRecoveryPhrase,
  hexToBytes,
  markSessionNeedsResync,
  mlKem768Decapsulate,
  padSealedPlaintext,
  pickRecoveryVerificationIndices,
  randomBytes,
  resolveHandshakeGlare,
  resolveSealedSenderContact,
  unpadSealedPlaintext,
} from "../src/index.js";
import {
  initSenderRatchet,
  initResponderRatchet,
  openSealedEnvelope,
  pqxdhInitiate,
  pqxdhRespond,
  ratchetDecrypt,
  ratchetEncrypt,
  sealEnvelope,
} from "../src/internal.js";

describe("P2b Hardening Suite (Tests First)", () => {
  it("1. SESSION_BREAK on unauthenticated counter gap preserves old state and supports non-destructive needsResync", () => {
    const aliceSeed = randomBytes(32);
    const bobSeed = randomBytes(32);
    const alice = deriveLongTermIdentity(aliceSeed);
    const bob = deriveLongTermIdentity(bobSeed);
    const { publicBundle, secrets } = generatePrekeyBundle(bob);

    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    let aliceState = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const enc1 = ratchetEncrypt(aliceState, new TextEncoder().encode("msg-1"));
    aliceState = enc1.state;

    const seenCache = createSeenInitCache();
    const resp = pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: seenCache,
    });
    let bobState = initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);
    const dec1 = ratchetDecrypt(bobState, enc1.packet);
    bobState = dec1.state;

    // Attacker sends forged packet with huge counter gap > MAX_SKIP_PER_CALL (100)
    const forgedPacket = {
      header: {
        dhPub: enc1.packet.header.dhPub,
        pn: enc1.packet.header.pn,
        n: MAX_SKIP_PER_CALL + 50,
      },
      nonce: randomBytes(24),
      ciphertext: randomBytes(64),
    };

    const rkBefore = bobState.RK.slice();
    const dhsBefore = bobState.DHsPriv.slice();
    expect(() => ratchetDecrypt(bobState, forgedPacket)).toThrow(/SESSION_BREAK/);

    // Original bobState keys must remain completely intact (not destroyed/mutated)
    expect(bobState.RK).toEqual(rkBefore);
    expect(bobState.DHsPriv).toEqual(dhsBefore);

    // Non-destructive needsResync flag preserves old keys so legitimate in-flight messages still decrypt
    const resyncMarked = markSessionNeedsResync(bobState);
    expect(resyncMarked.needsResync).toBe(true);
    expect(resyncMarked.RK).toEqual(rkBefore);

    const enc2 = ratchetEncrypt(aliceState, new TextEncoder().encode("in-flight-legit"));
    const dec2 = ratchetDecrypt(resyncMarked, enc2.packet);
    expect(new TextDecoder().decode(dec2.plaintext)).toBe("in-flight-legit");
  });

  it("2. Sealed init carries and verifies idBindingSig, and enforces receiver-side KEY_CHANGED pinning", () => {
    const alice = deriveLongTermIdentity(randomBytes(32));
    const bob = deriveLongTermIdentity(randomBytes(32));
    const { publicBundle } = generatePrekeyBundle(bob);
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    const aliceState = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const { packetBytes } = ratchetEncrypt(aliceState, new TextEncoder().encode("hello"));

    const envelopeId = randomBytes(16);
    const wire = encodeSealedEnvelope(
      sealEnvelope({
        senderIdentity: alice,
        recipientIdentity: bob,
        recipientInboxId: bob.inboxId,
        recipientEpkId: publicBundle.epkId,
        recipientEpkPub: publicBundle.epkEnvPub,
        envelopeId,
        isInit: true,
        pqxdhHeader: init.header,
        ratchetBytes: packetBytes,
      })
    );

    const decoded = decodeSealedEnvelope(wire);
    expect(decoded.epkId).toBe(publicBundle.epkId);

    // Real receiver bundle secrets:
    const bob2 = deriveLongTermIdentity(randomBytes(32));
    const bundle2 = generatePrekeyBundle(bob2);
    const init2 = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bundle2.publicBundle, tofu: true });
    const aliceState2 = initSenderRatchet(init2.sessionKey, init2.ad, bundle2.publicBundle.spkPub);
    const enc2 = ratchetEncrypt(aliceState2, new TextEncoder().encode("pinned-check"));

    const env2 = sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob2,
      recipientInboxId: bob2.inboxId,
      recipientEpkId: bundle2.publicBundle.epkId,
      recipientEpkPub: bundle2.publicBundle.epkEnvPub,
      envelopeId: randomBytes(16),
      isInit: true,
      pqxdhHeader: init2.header,
      ratchetBytes: enc2.packetBytes,
    });

    // Open envelope (no pre-open pinnedSender), then verify contact pinning via resolveSealedSenderContact
    const opened = openSealedEnvelope({
      recipientIdentity: bob2,
      bundleSecrets: bundle2.secrets,
      envelope: env2,
    });
    expect(opened.senderIdBindingSig.length).toBe(64);
    expect(opened.isInit).toBe(true);

    // Receiver has Alice's inbox pinned to a DIFFERENT identity key -> resolver quarantines as unverified_claim
    const wrongPinnedKey = randomBytes(32);
    const mismatchRes = resolveSealedSenderContact(opened, [
      {
        contactId: "alice",
        inboxId: alice.inboxId,
        identity: {
          ikSigPub: wrongPinnedKey,
          ikDhPub: alice.ikDhPub,
          deviceId: alice.deviceId,
        },
      },
    ]);
    expect(mismatchRes.status).toBe("unverified_claim");
    expect(mismatchRes.quarantined).toBe(true);

    // Matching pinned key resolves as pinned_verified
    const matchRes = resolveSealedSenderContact(opened, [
      {
        contactId: "alice",
        inboxId: alice.inboxId,
        identity: {
          ikSigPub: alice.ikSigPub,
          ikDhPub: alice.ikDhPub,
          deviceId: alice.deviceId,
        },
      },
    ]);
    expect(matchRes.status).toBe("pinned_verified");
    expect(matchRes.quarantined).toBe(false);
  });

  it("3. Outer sealed-box padding puts init and normal envelopes in identical 2048 B bucket", () => {
    const alice = deriveLongTermIdentity(randomBytes(32));
    const bob = deriveLongTermIdentity(randomBytes(32));
    const { publicBundle } = generatePrekeyBundle(bob);

    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    let aliceState = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const msg1 = ratchetEncrypt(aliceState, new TextEncoder().encode("short init"));
    aliceState = msg1.state;
    const msg2 = ratchetEncrypt(aliceState, new TextEncoder().encode("short normal"));

    const initEnv = sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: msg1.packetBytes,
    });

    const normalEnv = sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: randomBytes(16),
      isInit: false,
      ratchetBytes: msg2.packetBytes,
    });

    // Both must have identical outer ciphertext length (2048 B bucket + 16 B Poly1305 tag = 2064 B)
    expect(initEnv.sealedCiphertext.length).toBe(2048 + 16);
    expect(normalEnv.sealedCiphertext.length).toBe(2048 + 16);

    // Roundtrip outer padding helper
    const raw = randomBytes(300);
    const padded = padSealedPlaintext(raw);
    expect(padded.length).toBe(2048);
    expect(unpadSealedPlaintext(padded)).toEqual(raw);
  });

  it("4. Public index exports no caller-supplied nonce override or deterministic test RNG", () => {
    expect((core as Record<string, unknown>)["ratchetEncryptWithRng"]).toBeUndefined();
    expect((core as Record<string, unknown>)["sealEnvelopeWithRng"]).toBeUndefined();
    expect((core as Record<string, unknown>)["withDeterministicRng"]).toBeUndefined();
  });

  it("6. pqxdhRespond returns key copies and completeInitialHandshake commits replay/OTK atomically only after AEAD", () => {
    const alice = deriveLongTermIdentity(randomBytes(32));
    const bob = deriveLongTermIdentity(randomBytes(32));
    const { publicBundle, secrets } = generatePrekeyBundle(bob, { numOpks: 2, numPqOt: 2 });

    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    const aliceState = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const enc = ratchetEncrypt(aliceState, new TextEncoder().encode("atomic-hello"));

    // Key copies check: zeroing returned usedSpkPriv must NOT mutate secrets.spkPriv
    const spkCopyBefore = secrets.spkPriv.slice();
    const seenCache = createSeenInitCache();
    const directResp = pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: seenCache,
    });
    directResp.usedSpkPriv.fill(0);
    expect(secrets.spkPriv).toEqual(spkCopyBefore);

    // Tampered sealed/ratchet payload must NOT commit replay tag or delete OPK/PQ_PK_ot
    const opkCountBefore = secrets.opks.size;
    const pqOtCountBefore = secrets.pqOts.size;

    const badEnv = sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: randomBytes(enc.packetBytes.length), // invalid ratchet AEAD
    });

    expect(() =>
      receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: secrets,
        envelope: badEnv,
        seenInitCache: seenCache,
        contacts: [],
        sessionId: "sess-atomic-bad",
        existingSessions: new Map(),
      })
    ).toThrow();
    expect(secrets.opks.size).toBe(opkCountBefore);
    expect(secrets.pqOts.size).toBe(pqOtCountBefore);

    // Valid envelope commits replay tag & deletes consumed one-time prekeys atomically
    const goodEnv = sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: publicBundle.epkId,
      recipientEpkPub: publicBundle.epkEnvPub,
      envelopeId: randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc.packetBytes,
    });

    const completed = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      envelope: goodEnv,
      seenInitCache: seenCache,
      contacts: [],
      sessionId: "sess-atomic-good",
      existingSessions: new Map(),
    });
    expect(completed.kind).toBe("message");
    if (completed.kind !== "message") throw new Error("expected message");
    expect(new TextDecoder().decode(completed.plaintext)).toBe("atomic-hello");
    expect(secrets.opks.size).toBe(opkCountBefore - 1);
    expect(secrets.pqOts.size).toBe(pqOtCountBefore - 1);

    // Replay of exact same goodEnv without existingSessions returns duplicate
    const dupRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: secrets,
      envelope: goodEnv,
      seenInitCache: seenCache,
      contacts: [],
      sessionId: "sess-atomic-dup",
      existingSessions: new Map<string, SessionEntry>(),
    });
    expect(dupRes.kind).toBe("duplicate");
  });

  it("7. Transactional state lifecycle: persist -> zeroizeOld, with crash-before-persist preserving old state", async () => {
    const alice = deriveLongTermIdentity(randomBytes(32));
    const bob = deriveLongTermIdentity(randomBytes(32));
    const { publicBundle } = generatePrekeyBundle(bob);
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    const s0 = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const s0RkCopy = s0.RK.slice();
    const s0DhsCopy = s0.DHsPriv.slice();

    const step1 = ratchetEncrypt(s0, new TextEncoder().encode("step-1"));
    const s1 = step1.state;

    // Crash before persist: old state MUST survive intact; new state zeroized
    await expect(
      commitRatchetTransitionAsync(s0, s1, async () => {
        await Promise.resolve();
        throw new Error("DISK_CRASH");
      })
    ).rejects.toThrow(/DISK_CRASH/);
    expect(s0.RK).toEqual(s0RkCopy);
    expect(s0.DHsPriv).toEqual(s0DhsCopy);
    expect(s1.RK.every((b) => b === 0)).toBe(true);

    // Successful persist: old state zeroized AFTER persist succeeds
    const step2 = ratchetEncrypt(s0, new TextEncoder().encode("step-1-retry"));
    let persisted = false;
    await commitRatchetTransitionAsync(s0, step2.state, async () => {
      await Promise.resolve();
      // During persist, old state is still intact; only after persist does zeroize happen
      expect(s0.RK).toEqual(s0RkCopy);
      persisted = true;
    });
    expect(persisted).toBe(true);
    expect(s0.RK.every((b) => b === 0)).toBe(true);
    expect(s0.DHsPriv.every((b) => b === 0)).toBe(true);
  });

  it("9. Glare tie-breaker picks lexicographically smaller IK_sig_pub deterministically", () => {
    const smaller = new Uint8Array(32).fill(0x01);
    const larger = new Uint8Array(32).fill(0x02);
    expect(resolveHandshakeGlare(smaller, larger)).toBe("keep_outbound");
    expect(resolveHandshakeGlare(larger, smaller)).toBe("adopt_inbound");
    expect(() => resolveHandshakeGlare(smaller, smaller)).toThrow();
  });

  it("10. Minor checks: DHsPub mismatch on decodeRatchetState, rejection sampling, explicit sealEnvelope token/pow", () => {
    const alice = deriveLongTermIdentity(randomBytes(32));
    const bob = deriveLongTermIdentity(randomBytes(32));
    const { publicBundle } = generatePrekeyBundle(bob);
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: publicBundle, tofu: true });
    const state = initSenderRatchet(init.sessionKey, init.ad, publicBundle.spkPub);
    const corruptedState = {
      ...state,
      DHsPub: randomBytes(32),
    };
    const encoded = encodeRatchetState(corruptedState);
    expect(() => decodeRatchetState(encoded)).toThrow(/INVALID_STATE/);

    // Rejection sampling returns 3 unique indices in [0, 24)
    const phrase = generateRecoveryPhrase();
    expect(phrase.split(" ").length).toBe(24);
    expect(DEFAULT_DEVICE_ID).toBe(1);
    for (let i = 0; i < 20; i++) {
      const idxs = pickRecoveryVerificationIndices(3);
      expect(idxs.length).toBe(3);
      expect(new Set(idxs).size).toBe(3);
      for (const idx of idxs) {
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(24);
      }
    }

    // sealEnvelope requires explicit envelopeId (single source of truth: relay SEND frame carries token/powNonce)
    expect(() =>
      sealEnvelope({
        senderIdentity: alice,
        recipientIdentity: bob,
        recipientInboxId: bob.inboxId,
        recipientEpkId: publicBundle.epkId,
        recipientEpkPub: publicBundle.epkEnvPub,
        isInit: false,
        ratchetBytes: new Uint8Array(40),
      } as unknown as Parameters<typeof sealEnvelope>[0])
    ).toThrow();
  });

  it("11. Official NIST ACVP FIPS 203 ML-KEM-768 vectors (KeyGen, Encap, Decap)", () => {
    const vecPath = resolve(import.meta.dirname, "vectors", "nist_fips203_mlkem768.json");
    const vectors = JSON.parse(readFileSync(vecPath, "utf8")) as {
      keyGen768: Array<{ tcId: number; z: string; d: string; ek: string; dk: string }>;
      encap768: Array<{ tcId: number; ek: string; dk: string; c: string; k: string; m: string }>;
      decapsulationDk: string;
      decapsulation768: Array<{ tcId: number; c: string; k: string }>;
    };

    expect(vectors.keyGen768.length).toBeGreaterThanOrEqual(3);
    for (const tc of vectors.keyGen768) {
      const seed64 = new Uint8Array(64);
      seed64.set(hexToBytes(tc.d), 0);
      seed64.set(hexToBytes(tc.z), 32);
      const kp = mlKem768KeygenFromSeed(seed64);
      expect(bytesToHex(kp.pub)).toBe(tc.ek.toLowerCase());
      expect(bytesToHex(kp.priv)).toBe(tc.dk.toLowerCase());
    }

    expect(vectors.encap768.length).toBeGreaterThanOrEqual(3);
    for (const tc of vectors.encap768) {
      const ek = hexToBytes(tc.ek);
      const dk = hexToBytes(tc.dk);
      const m = hexToBytes(tc.m);
      const enc = mlKem768EncapsulateDeterministic(ek, m);
      expect(bytesToHex(enc.cipherText)).toBe(tc.c.toLowerCase());
      expect(bytesToHex(enc.sharedSecret)).toBe(tc.k.toLowerCase());
      const dec = mlKem768Decapsulate(enc.cipherText, dk);
      expect(bytesToHex(dec)).toBe(tc.k.toLowerCase());
    }

    for (const tc of vectors.decapsulation768 as Array<{ dk: string; c: string; k: string }>) {
      const dec = mlKem768Decapsulate(hexToBytes(tc.c), hexToBytes(tc.dk));
      expect(bytesToHex(dec)).toBe(tc.k.toLowerCase());
    }
  });
});
