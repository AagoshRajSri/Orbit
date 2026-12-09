import { describe, expect, it } from "vitest";
import vectors from "./vectors/orbit_v1_vectors.json" with { type: "json" };
import * as core from "../src/index.js";
import * as coreTesting from "../src/testing.js";

describe("@orbit/core Known-Answer Test Vectors (orbit_v1_vectors.json)", () => {
  it("matches every committed KAT vector byte-for-byte", () => {
    const aliceSeed = core.hexToBytes(vectors.identity.aliceSeedHex);
    const bobSeed = core.hexToBytes(vectors.identity.bobSeedHex);
    const alice0 = core.deriveLongTermIdentity(aliceSeed, { inboxEpoch: 0 });
    const alice1 = core.deriveLongTermIdentity(aliceSeed, { inboxEpoch: 1 });
    const bob0 = core.deriveLongTermIdentity(bobSeed, { inboxEpoch: 0 });

    expect(core.bytesToHex(alice0.ikSigPub)).toBe(vectors.identity.aliceEpoch0.ikSigPubHex);
    expect(core.bytesToHex(alice0.ikDhPub)).toBe(vectors.identity.aliceEpoch0.ikDhPubHex);
    expect(core.bytesToHex(alice0.idBindingSig)).toBe(vectors.identity.aliceEpoch0.idBindingSigHex);
    expect(core.bytesToHex(alice0.inboxId)).toBe(vectors.identity.aliceEpoch0.inboxIdHex);
    expect(core.bytesToHex(alice0.receiveSecret)).toBe(vectors.identity.aliceEpoch0.receiveSecretHex);
    expect(core.bytesToHex(alice1.inboxId)).toBe(vectors.identity.aliceEpoch1.inboxIdHex);
    expect(core.bytesToHex(alice1.receiveSecret)).toBe(vectors.identity.aliceEpoch1.receiveSecretHex);

    const spk = core.x25519FromSeed(core.hexToBytes(vectors.bundle.spkSeedHex));
    const epk = core.x25519FromSeed(core.hexToBytes(vectors.bundle.epkSeedHex));
    const opk = core.x25519FromSeed(core.hexToBytes(vectors.bundle.opkSeedHex));
    const pqLr = coreTesting.mlKem768KeygenFromSeed(core.hexToBytes(vectors.bundle.pqSeed64Hex));
    const ekA = core.x25519FromSeed(core.hexToBytes(vectors.pqxdh.ekASeedHex));

    expect(core.bytesToHex(spk.pub)).toBe(vectors.bundle.spkPubHex);
    expect(core.bytesToHex(epk.pub)).toBe(vectors.bundle.epkPubHex);
    expect(core.bytesToHex(opk.pub)).toBe(vectors.bundle.opkPubHex);
    expect(core.bytesToHex(pqLr.pub)).toBe(vectors.bundle.pqLrPubHex);

    const authBytes = core.encodeBundleAuthBytes({
      protocolVersion: core.PROTOCOL_VERSION,
      suiteId: core.SUITE_ID,
      deviceId: bob0.deviceId,
      inboxId: bob0.inboxId,
      bundleSeq: vectors.bundle.bundleSeq,
      ikSigPub: bob0.ikSigPub,
      ikDhPub: bob0.ikDhPub,
      idBindingSig: bob0.idBindingSig,
      spkId: vectors.bundle.spkId,
      spkPub: spk.pub,
      epkId: vectors.bundle.epkId,
      epkEnvPub: epk.pub,
      pqLrId: vectors.bundle.pqLrId,
      pqLrPub: pqLr.pub,
      issuedAtMs: vectors.bundle.issuedAtMs,
      expiresAtMs: vectors.bundle.expiresAtMs,
    });
    expect(core.bytesToHex(authBytes)).toBe(vectors.bundle.bundleAuthBytesHex);
    expect(
      core.ed25519Verify(core.hexToBytes(vectors.bundle.bundleSigHex), authBytes, bob0.ikSigPub)
    ).toBe(true);

    const kem = coreTesting.mlKem768EncapsulateDeterministic(pqLr.pub, core.hexToBytes(vectors.pqxdh.mlkemEncapSeed32Hex));
    expect(core.bytesToHex(kem.cipherText)).toBe(vectors.pqxdh.ctKemHex);
    expect(core.bytesToHex(kem.sharedSecret)).toBe(vectors.pqxdh.ssKemHex);
    expect(
      core.bytesToHex(core.mlKem768Decapsulate(kem.cipherText, pqLr.priv))
    ).toBe(vectors.pqxdh.ssKemHex);

    const header = {
      protocolVersion: core.PROTOCOL_VERSION,
      suiteId: core.SUITE_ID,
      spkId: vectors.bundle.spkId,
      hasOpk: true,
      opkId: vectors.bundle.opkId,
      pqIsOneTime: false,
      pqKeyId: vectors.bundle.pqLrId,
      ekAPub: ekA.pub,
      ctKem: kem.cipherText,
    };
    expect(core.bytesToHex(core.encodePQXDHHeader(header))).toBe(vectors.pqxdh.headerBytesHex);

    const tHash = core.buildTranscriptHash(alice0, bob0, header);
    expect(core.bytesToHex(tHash)).toBe(vectors.pqxdh.transcriptHashHex);

    const dh1 = core.x25519SharedSecret(alice0.ikDhPriv, spk.pub);
    const dh2 = core.x25519SharedSecret(ekA.priv, bob0.ikDhPub);
    const dh3 = core.x25519SharedSecret(ekA.priv, spk.pub);
    const dh4 = core.x25519SharedSecret(ekA.priv, opk.pub);
    const sk = core.derivePQXDHKey(dh1, dh2, dh3, dh4, kem.sharedSecret, tHash, core.SUITE_ID);
    expect(core.bytesToHex(sk)).toBe(vectors.pqxdh.sessionKeyHex);
    expect(core.bytesToHex(core.buildAssociatedData(alice0, bob0))).toBe(vectors.pqxdh.adHex);
    const replayTag = core.computeInitialReplayTag(alice0.ikDhPub, ekA.pub, kem.cipherText, {
      spkId: header.spkId,
      hasOpk: header.hasOpk,
      opkId: header.opkId,
      pqKeyId: header.pqKeyId,
    });
    expect(core.bytesToHex(replayTag)).toBe(vectors.pqxdh.initReplayTagHex);

    const dhsA = core.x25519FromSeed(core.hexToBytes(vectors.ratchet.dhsASeedHex));
    const dhStep = core.x25519SharedSecret(dhsA.priv, spk.pub);
    const { newRK, ck } = core.kdfRK(sk, dhStep);
    expect(core.bytesToHex(newRK)).toBe(vectors.ratchet.newRKHex);
    expect(core.bytesToHex(ck)).toBe(vectors.ratchet.cksHex);

    const { newCK, mk } = core.kdfCK(ck);
    expect(core.bytesToHex(newCK)).toBe(vectors.ratchet.nextCksHex);
    expect(core.bytesToHex(mk)).toBe(vectors.ratchet.mkHex);

    const aad = core.buildRatchetAAD(core.hexToBytes(vectors.pqxdh.adHex), { dhPub: dhsA.pub, pn: 0, n: 0 });
    expect(core.bytesToHex(aad)).toBe(vectors.ratchet.ratchetAadHex);

    const ct = core.aeadSeal(
      mk,
      core.hexToBytes(vectors.ratchet.nonce24Hex),
      core.hexToBytes(vectors.ratchet.paddedPlaintextHex),
      aad
    );
    expect(core.bytesToHex(ct)).toBe(vectors.ratchet.ciphertextHex);
    expect(core.computeSafetyNumber(alice0, bob0)).toBe(vectors.safetyNumber.digits60);

    // OTK signature (Orbit-OTK-v1)
    const opkAuth = core.encodeOneTimePrekeyAuthBytes({
      protocolVersion: vectors.constants.protocolVersion,
      suiteId: vectors.constants.suiteId,
      deviceId: vectors.constants.deviceId,
      inboxId: bob0.inboxId,
      ikSigPub: bob0.ikSigPub,
      ikDhPub: bob0.ikDhPub,
      kind: 0x01,
      keyId: vectors.bundle.opkId,
      keyPub: opk.pub,
      expiresAtMs: vectors.bundle.expiresAtMs,
    });
    expect(core.ed25519Verify(core.hexToBytes(vectors.bundle.opkSigHex), opkAuth, bob0.ikSigPub)).toBe(true);

    // Sealed-box KDF (Orbit-SealedSender-v1)
    const ekSs = core.x25519FromSeed(core.hexToBytes(vectors.sealedSender.ekSsSeedHex));
    const dhSs = core.x25519SharedSecret(ekSs.priv, epk.pub);
    const ssInfo = new Uint8Array([
      ...core.UTF8_ENCODER.encode("\x15Orbit-SealedSender-v1"),
      0x00,
      vectors.constants.suiteId,
      ...bob0.inboxId,
      (vectors.bundle.epkId >>> 24) & 0xff,
      (vectors.bundle.epkId >>> 16) & 0xff,
      (vectors.bundle.epkId >>> 8) & 0xff,
      vectors.bundle.epkId & 0xff,
      ...ekSs.pub,
    ]);
    expect(core.bytesToHex(core.hkdfSha256(dhSs, core.ZERO_SALT_32, ssInfo, 32))).toBe(vectors.sealedSender.kSsHex);

    // EPK_UPDATE signed record (Orbit-EpkUpdate-v1)
    const epkUpdBytes = core.encodeEpkUpdateSignBytes(
      {
        inboxId: bob0.inboxId,
        epkId: vectors.bundle.epkId,
        epkPub: epk.pub,
        expiresAtMs: vectors.bundle.expiresAtMs,
        recordSeq: vectors.epkUpdate.recordSeq,
      },
      {
        protocolVersion: vectors.constants.protocolVersion,
        suiteId: vectors.constants.suiteId,
        deviceId: vectors.constants.deviceId,
      }
    );
    expect(core.bytesToHex(epkUpdBytes)).toBe(vectors.epkUpdate.signBytesHex);
    expect(
      core.verifyEpkUpdateRecord(
        {
          inboxId: bob0.inboxId,
          epkId: vectors.bundle.epkId,
          epkPub: epk.pub,
          expiresAtMs: vectors.bundle.expiresAtMs,
          recordSeq: vectors.epkUpdate.recordSeq,
          sig: core.hexToBytes(vectors.epkUpdate.sigHex),
        },
        bob0.ikSigPub,
        vectors.bundle.issuedAtMs,
        {
          protocolVersion: vectors.constants.protocolVersion,
          suiteId: vectors.constants.suiteId,
          deviceId: vectors.constants.deviceId,
        }
      )
    ).toBe(true);

    // BIP-39 phrase -> 32-byte master seed
    expect(core.bytesToHex(core.mnemonicToMasterSeed(vectors.bip39.phrase))).toBe(vectors.bip39.seedHex);

    // pqOt signature (Orbit-OTK-v1, kind = 0x02)
    const pqOtAuth = core.encodeOneTimePrekeyAuthBytes({
      protocolVersion: vectors.constants.protocolVersion,
      suiteId: vectors.constants.suiteId,
      deviceId: vectors.constants.deviceId,
      inboxId: bob0.inboxId,
      ikSigPub: bob0.ikSigPub,
      ikDhPub: bob0.ikDhPub,
      kind: 0x02,
      keyId: vectors.bundle.pqOtId,
      keyPub: core.hexToBytes(vectors.bundle.pqOtPubHex),
      expiresAtMs: vectors.bundle.expiresAtMs,
    });
    expect(core.ed25519Verify(core.hexToBytes(vectors.bundle.pqOtSigHex), pqOtAuth, bob0.ikSigPub)).toBe(true);

    // Second ratchet message after DH turn (Bob -> Alice)
    const dhsB = core.x25519FromSeed(core.hexToBytes(vectors.ratchetTurn2.dhsBSeedHex));
    const dhTurn2 = core.x25519SharedSecret(dhsB.priv, dhsA.pub);
    const { newRK: rk2, ck: cksB } = core.kdfRK(newRK, dhTurn2);
    expect(core.bytesToHex(rk2)).toBe(vectors.ratchetTurn2.rk2Hex);
    expect(core.bytesToHex(cksB)).toBe(vectors.ratchetTurn2.cksBHex);
    const { newCK: cksBNext, mk: mk2 } = core.kdfCK(cksB);
    expect(core.bytesToHex(cksBNext)).toBe(vectors.ratchetTurn2.cksBNextHex);
    expect(core.bytesToHex(mk2)).toBe(vectors.ratchetTurn2.mk2Hex);
    const aad2 = core.buildRatchetAAD(core.hexToBytes(vectors.pqxdh.adHex), { dhPub: dhsB.pub, pn: 0, n: 0 });
    expect(core.bytesToHex(aad2)).toBe(vectors.ratchetTurn2.aad2Hex);
    const ct2 = core.aeadSeal(mk2, core.hexToBytes(vectors.ratchetTurn2.nonce2Hex), core.hexToBytes(vectors.ratchetTurn2.pt2Hex), aad2);
    expect(core.bytesToHex(ct2)).toBe(vectors.ratchetTurn2.ct2Hex);

    // Skipped-key path (advance chain at N=1)
    const { newCK: skipNextCk, mk: mkSkip1 } = core.kdfCK(core.hexToBytes(vectors.ratchetSkipped.inputCkHex));
    expect(core.bytesToHex(skipNextCk)).toBe(vectors.ratchetSkipped.nextCkHex);
    expect(core.bytesToHex(mkSkip1)).toBe(vectors.ratchetSkipped.mkSkipped1Hex);

    // Full sealed envelope decode + openSealedEnvelopeOrThrow roundtrip
    const wireEnv = core.decodeSealedEnvelope(core.hexToBytes(vectors.fullSealedEnvelope.wireHex));
    const fullBundle = core.generatePrekeyBundle(bob0, { nowMs: vectors.bundle.issuedAtMs });
    const fullSecrets = { ...fullBundle.secrets, epkId: vectors.bundle.epkId, epkPriv: epk.priv, epkPub: epk.pub };
    const openedFull = core.openSealedEnvelopeOrThrow({
      recipientIdentity: bob0,
      bundleSecrets: fullSecrets,
      envelope: wireEnv,
      nowMs: vectors.bundle.issuedAtMs,
    });
    expect(openedFull.senderDeviceId).toBe(1);
    const decPkt = core.decodeRatchetPacket(openedFull.ratchetBytes);
    expect(core.bytesToHex(core.aeadOpen(mk2, decPkt.nonce, decPkt.ciphertext, aad2))).toBe(vectors.ratchetTurn2.pt2Hex);
  });
});

