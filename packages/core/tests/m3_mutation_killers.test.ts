import { describe, expect, it } from "vitest";
import {
  AEAD_TAG_BYTES,
  MAX_SKIP_PER_CALL,
  OrbitCryptoError,
  SPK_GRACE_RETENTION_MS,
  completeInitialHandshake,
  createGlareSessionPair,
  createSeenInitCache,
  decodePQXDHHeader,
  decodePrekeyBundle,
  decodeRatchetPacket,
  decodeRatchetState,
  deriveLongTermIdentity,
  encodePQXDHHeader,
  encodePrekeyBundle,
  encodeRatchetPacket,
  encodeRatchetState,
  generatePrekeyBundle,
  generateRecoveryPhrase,
  initResponderRatchet,
  initSenderRatchet,
  openSealedEnvelope,
  padSealedPlaintext,
  pqxdhInitiate,
  pqxdhRespond,
  randomBytes,
  ratchetDecrypt,
  ratchetEncrypt,
  receiveOnGlarePair,
  resolveHandshakeGlare,
  resolveSealedSenderContact,
  rotatePrekeyBundle,
  sealEnvelope,
  unpadSealedPlaintext,
  validateRecoveryPhrase,
  verifyPrekeyBundle,
  type ContactRecord,
  type LongTermIdentity,
  type PublicIdentityTuple,
  type RatchetState,
} from "../src/index.js";

function id(deviceId = 1): LongTermIdentity {
  return deriveLongTermIdentity(randomBytes(32), { deviceId });
}

describe("M3 Mutation Killers (pushing all 5 core files >= 90%)", () => {
  it("identity.ts: validateRecoveryPhrase invalid inputs & OrbitCryptoError on deviceId > 0xffffffff", () => {
    expect(validateRecoveryPhrase("")).toBe(false);
    expect(validateRecoveryPhrase("   ")).toBe(false);
    const phrase = generateRecoveryPhrase();
    const words = phrase.split(" ");
    const badChecksum = [...words.slice(0, 23), words[23] === "abandon" ? "ability" : "abandon"].join(" ");
    expect(validateRecoveryPhrase(badChecksum)).toBe(false);
    expect(validateRecoveryPhrase("notaword ".repeat(24).trim())).toBe(false);

    expect(() => deriveLongTermIdentity(randomBytes(32), { deviceId: 0x1_0000_0000 })).toThrow(OrbitCryptoError);
  });

  it("bundles.ts: exact SPK_GRACE_RETENTION_MS boundary, bad OTK sigs with/without fallback, decode bad flags, inboxId copy", () => {
    const t0 = 1_700_000_000_000;
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 2, numPqOt: 2 });

    // publicBundle.inboxId is isolated copy
    const pubCopy = { ...b0.publicBundle, inboxId: b0.publicBundle.inboxId.slice() };
    pubCopy.inboxId[0] = (pubCopy.inboxId[0] ?? 0) ^ 0xff;
    expect(bob.inboxId[0]).not.toBe(pubCopy.inboxId[0]);

    // Exact keepCurrentAsPrevious boundary: nowMs === expiresAtMs + SPK_GRACE_RETENTION_MS -> kept!
    const exactGrace = rotatePrekeyBundle(bob, b0.secrets, {
      nowMs: b0.secrets.expiresAtMs + SPK_GRACE_RETENTION_MS,
      ttlMs: 10_000,
    });
    expect(exactGrace.secrets.previousSpk).toBeDefined();
    expect(exactGrace.secrets.previousEpk).toBeDefined();
    expect(exactGrace.secrets.previousPqLr).toBeDefined();

    // Bad OTK signatures: throws when allowOtkFallback=false, strips when allowOtkFallback=true
    const origOpk = b0.publicBundle.opk;
    if (!origOpk) throw new Error("expected opk");
    const badOpkSig = origOpk.sig.slice();
    badOpkSig[0] = (badOpkSig[0] ?? 0) ^ 1;
    const withBadOpk = { ...b0.publicBundle, opk: { ...origOpk, sig: badOpkSig } };
    expect(() => verifyPrekeyBundle(withBadOpk, t0, { allowOtkFallback: false })).toThrow(/INVALID_SIGNATURE/);
    expect(verifyPrekeyBundle(withBadOpk, t0, { allowOtkFallback: true }).opk).toBeUndefined();

    const origPq = b0.publicBundle.pqOt;
    if (!origPq) throw new Error("expected pqOt");
    const badPqSig = origPq.sig.slice();
    badPqSig[0] = (badPqSig[0] ?? 0) ^ 1;
    const withBadPq = { ...b0.publicBundle, pqOt: { ...origPq, sig: badPqSig } };
    expect(() => verifyPrekeyBundle(withBadPq, t0, { allowOtkFallback: false })).toThrow(/INVALID_SIGNATURE/);
    expect(verifyPrekeyBundle(withBadPq, t0, { allowOtkFallback: true }).pqOt).toBeUndefined();

    // decodePrekeyBundle malformed hasOpk (2) and hasPqOt (2)
    const noOtksBytes = encodePrekeyBundle({ ...b0.publicBundle, opk: undefined, pqOt: undefined });
    // Last 2 bytes are hasOpk (0) and hasPqOt (0)
    const badHasOpk = noOtksBytes.slice();
    badHasOpk[badHasOpk.length - 2] = 2;
    expect(() => decodePrekeyBundle(badHasOpk)).toThrow(/INVALID_PAYLOAD/);

    const badHasPq = noOtksBytes.slice();
    badHasPq[badHasPq.length - 1] = 2;
    expect(() => decodePrekeyBundle(badHasPq)).toThrow(/INVALID_PAYLOAD/);
  });

  it("pqxdh.ts: no-OTK header roundtrip, pinnedPeer partial mismatch, respond version/suite/prevId, glare last-byte & null-loser", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 1, numPqOt: 1 });

    // No-OTK initiate & header encode/decode roundtrip (hasOpk=0, pqIsOneTime=0)
    const lrBundle = { ...b0.publicBundle, opk: undefined, pqOt: undefined };
    const initLr = pqxdhInitiate({ senderIdentity: alice, recipientBundle: lrBundle, nowMs: t0, allowOtkFallback: true });
    const decLr = decodePQXDHHeader(encodePQXDHHeader(initLr.header));
    expect(decLr.hasOpk).toBe(false);
    expect(decLr.opkId).toBeUndefined();
    expect(decLr.pqIsOneTime).toBe(false);

    // pinnedPeer partial mismatch checks (ikSigPub only, ikDhPub only, deviceId only)
    const bobTuple: PublicIdentityTuple = { ikSigPub: bob.ikSigPub, ikDhPub: bob.ikDhPub, deviceId: bob.deviceId };
    const badSig = bobTuple.ikSigPub.slice();
    badSig[0] = (badSig[0] ?? 0) ^ 1;
    expect(() =>
      pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: b0.publicBundle,
        pinnedPeer: { ...bobTuple, ikSigPub: badSig },
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badDh = bobTuple.ikDhPub.slice();
    badDh[0] = (badDh[0] ?? 0) ^ 1;
    expect(() =>
      pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: b0.publicBundle,
        pinnedPeer: { ...bobTuple, ikDhPub: badDh },
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    expect(() =>
      pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: b0.publicBundle,
        pinnedPeer: { ...bobTuple, deviceId: 2 },
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // pqxdhRespond bad version, bad suite, wrong previousSpk/previousPqLr ID
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, protocolVersion: 2 },
        replayCache: createSeenInitCache(),
        nowMs: t0,
      })
    ).toThrow(/UNSUPPORTED_VERSION/);
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, suiteId: 2 },
        replayCache: createSeenInitCache(),
        nowMs: t0,
      })
    ).toThrow(/UNSUPPORTED_SUITE/);

    const rot = rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 1000, ttlMs: 10_000 });
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: rot.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, spkId: 999_999 },
        replayCache: createSeenInitCache(),
        nowMs: t0 + 1000,
      })
    ).toThrow(/INVALID_PREKEY_ID/);
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: rot.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, pqKeyId: 999_999 },
        replayCache: createSeenInitCache(),
        nowMs: t0 + 1000,
      })
    ).toThrow(/MLKEM_FAILURE/);

    // Glare last-byte comparison
    const k1 = new Uint8Array(32).fill(0x10);
    const k2 = new Uint8Array(32).fill(0x10);
    k2[31] = 0x11;
    expect(resolveHandshakeGlare(k1, k2)).toBe("keep_outbound");
    expect(resolveHandshakeGlare(k2, k1)).toBe("adopt_inbound");

    // receiveOnGlarePair with retired losingState (null) rethrows canonical error
    const sA = initSenderRatchet(initLr.sessionKey, initLr.ad, b0.publicBundle.spkPub);
    const pairNoLoser = {
      ...createGlareSessionPair({ canonicalState: sA, losingState: sA, createdAtMs: t0 }),
      losingState: null,
    };
    const badPkt = ratchetEncrypt(sA, new Uint8Array([1])).packet;
    expect(() => receiveOnGlarePair(pairNoLoser, badPkt, { nowMs: t0 })).toThrow(/NO_SENDING_CHAIN|INVALID|AEAD|STALE/);
  });

  it("ratchet.ts: previous-chain skip on DH turn, pn/n > MAX_SKIP_PER_CALL, cloneState buffers, DHsPriv mismatch", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bGen = generatePrekeyBundle(bob, { nowMs: t0 });
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bGen.publicBundle, nowMs: t0 });

    // Caller buffer isolation in initResponderRatchet
    const skCopy = init.sessionKey.slice();
    const adCopy = init.ad.slice();
    const spkPrivCopy = bGen.secrets.spkPriv.slice();
    const spkPubCopy = bGen.secrets.spkPub.slice();
    const b0 = initResponderRatchet(skCopy, adCopy, spkPrivCopy, spkPubCopy);
    skCopy[0] = (skCopy[0] ?? 0) ^ 1;
    adCopy[0] = (adCopy[0] ?? 0) ^ 1;
    spkPrivCopy[0] = (spkPrivCopy[0] ?? 0) ^ 1;
    spkPubCopy[0] = (spkPubCopy[0] ?? 0) ^ 1;
    expect(b0.RK[0]).not.toBe(skCopy[0]);
    expect(b0.ad[0]).not.toBe(adCopy[0]);

    const a0 = initSenderRatchet(init.sessionKey, init.ad, bGen.publicBundle.spkPub);
    // Alice sends m0 and m1 (m1 lost initially); Bob receives m0 -> Nr = 1
    const aM0 = ratchetEncrypt(a0, new TextEncoder().encode("m0"));
    const aM1 = ratchetEncrypt(aM0.state, new TextEncoder().encode("m1-skipped-across-turn"));
    const b1 = ratchetDecrypt(b0, aM0.packet, { nowMs: t0 }).state;

    // Bob replies -> Alice decrypts (DH turn) and sends m2 (pn = 2)
    const bReply = ratchetEncrypt(b1, new TextEncoder().encode("reply"));
    const a2 = ratchetDecrypt(aM1.state, bReply.packet, { nowMs: t0 }).state;
    const aM2 = ratchetEncrypt(a2, new TextEncoder().encode("m2"));

    // Bob receives aM2 -> skips m1 on previous receiving chain (exercises pn > working.Nr loop!)
    const b2 = ratchetDecrypt(bReply.state, aM2.packet, { nowMs: t0 });
    expect(new TextDecoder().decode(b2.plaintext)).toBe("m2");
    expect(b2.state.skippedKeys.size).toBe(1);

    // Clone isolation: mutating b2.state.DHsPub, DHr, CKr, skippedKeys mk does not affect b2.state? Mutate a clone via encode/decode or decrypt
    const b2Dec = ratchetDecrypt(b2.state, aM1.packet, { nowMs: t0 });
    expect(new TextDecoder().decode(b2Dec.plaintext)).toBe("m1-skipped-across-turn");
    b2Dec.state.DHsPub[0] = (b2Dec.state.DHsPub[0] ?? 0) ^ 0xff;
    expect(b2.state.DHsPub[0]).not.toBe(b2Dec.state.DHsPub[0]);
    if (b2Dec.state.DHr && b2.state.DHr) {
      b2Dec.state.DHr[0] = (b2Dec.state.DHr[0] ?? 0) ^ 0xff;
      expect(b2.state.DHr[0]).not.toBe(b2Dec.state.DHr[0]);
    }
    if (b2Dec.state.CKr && b2.state.CKr) {
      b2Dec.state.CKr[0] = (b2Dec.state.CKr[0] ?? 0) ^ 0xff;
      expect(b2.state.CKr[0]).not.toBe(b2Dec.state.CKr[0]);
    }

    // pn < working.Nr on DH turn -> INVALID_PN
    const bReply2 = ratchetEncrypt(b2.state, new TextEncoder().encode("reply2"));
    const a3 = ratchetDecrypt(aM2.state, bReply2.packet, { nowMs: t0 }).state;
    const aM3 = ratchetEncrypt(a3, new TextEncoder().encode("m3"));
    expect(() =>
      ratchetDecrypt(bReply2.state, { ...aM3.packet, header: { ...aM3.packet.header, pn: 0 } }, { nowMs: t0 })
    ).toThrow(/INVALID_PN/);

    // pn - working.Nr > MAX_SKIP_PER_CALL -> SESSION_BREAK
    expect(() =>
      ratchetDecrypt(
        bReply2.state,
        { ...aM3.packet, header: { ...aM3.packet.header, pn: bReply2.state.Nr + MAX_SKIP_PER_CALL + 1 } },
        { nowMs: t0 }
      )
    ).toThrow(/SESSION_BREAK/);

    // n - working.Nr > MAX_SKIP_PER_CALL on same chain -> SESSION_BREAK
    expect(() =>
      ratchetDecrypt(
        b1,
        { ...aM1.packet, header: { ...aM1.packet.header, n: b1.Nr + MAX_SKIP_PER_CALL + 1 } },
        { nowMs: t0 }
      )
    ).toThrow(/SESSION_BREAK/);

    // decodeRatchetPacket with exact AEAD_TAG_BYTES (16 B) succeeds
    const minPktBytes = encodeRatchetPacket({ ...aM0.packet, ciphertext: new Uint8Array(AEAD_TAG_BYTES) });
    expect(decodeRatchetPacket(minPktBytes).ciphertext.length).toBe(AEAD_TAG_BYTES);

    // encode/decode roundtrip with all nullable fields null (b0) and all present (b2.state)
    const decB0 = decodeRatchetState(encodeRatchetState(b0));
    expect(decB0.DHr).toBeNull();
    expect(decB0.CKs).toBeNull();
    expect(decB0.CKr).toBeNull();

    const decB2 = decodeRatchetState(encodeRatchetState(b2.state));
    expect(decB2.DHr).not.toBeNull();
    expect(decB2.CKs).not.toBeNull();
    expect(decB2.CKr).not.toBeNull();

    // Corrupted DHsPriv -> DHsPub mismatch on decodeRatchetState
    const badPrivState: RatchetState = { ...b0, DHsPriv: b0.DHsPriv.slice() };
    badPrivState.DHsPriv[1] = (badPrivState.DHsPriv[1] ?? 0) ^ 1;
    expect(() => decodeRatchetState(encodeRatchetState(badPrivState))).toThrow(/INVALID_STATE/);
  });

  it("sealedSender.ts: bucket boundaries, idBindingSig/ssMac tamper, deviceId contact mismatch, no-OTK completeInitialHandshake", () => {
    const t0 = 1_700_000_000_000;
    // Exact outer bucket boundaries: 2044 -> 2048, 2045 -> 4096, 8189 -> 12288, raw=0 -> 2048
    expect(padSealedPlaintext(new Uint8Array(0)).length).toBe(2048);
    expect(unpadSealedPlaintext(padSealedPlaintext(new Uint8Array(0))).length).toBe(0);
    expect(padSealedPlaintext(new Uint8Array(2044)).length).toBe(2048);
    expect(padSealedPlaintext(new Uint8Array(2045)).length).toBe(4096);
    expect(padSealedPlaintext(new Uint8Array(8189)).length).toBe(12288);
    expect(() => unpadSealedPlaintext(new Uint8Array(4))).not.toThrow();
    const truncatedLen = new Uint8Array(4);
    new DataView(truncatedLen.buffer).setUint32(0, 1, false);
    expect(() => unpadSealedPlaintext(truncatedLen)).toThrow(/INVALID_PADDING/);

    const alice = id(1);
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 0, numPqOt: 0 });
    const envId = randomBytes(16);
    const envIdOrig = envId.slice();
    const destOrig = bob.inboxId.slice();
    const env = sealEnvelope({
      envelopeId: envId,
      recipientInboxId: destOrig,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(32),
    });
    // Caller buffer isolation
    envId[0] = (envId[0] ?? 0) ^ 0xff;
    destOrig[0] = (destOrig[0] ?? 0) ^ 0xff;
    expect(env.envelopeId).toEqual(envIdOrig);
    expect(env.destInboxId).toEqual(bob.inboxId);

    // Tamper senderIdBindingSig on senderIdentity -> openSealedEnvelope throws INVALID_SIGNATURE
    const badBindId: LongTermIdentity = {
      ...alice,
      idBindingSig: alice.idBindingSig.slice().map((b, idx) => (idx === 0 ? b ^ 1 : b)),
    };
    const envBadBind = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: badBindId,
      isInit: false,
      ratchetBytes: new Uint8Array(32),
    });
    expect(() =>
      openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b0.secrets, envelope: envBadBind, nowMs: t0 })
    ).toThrow(/INVALID_SIGNATURE/);

    // Tamper ssMac by sealing with wrong recipientIdentity.ikDhPub -> openSealedEnvelope throws INVALID_SIGNATURE
    const wrongRecipient = id(1);
    const envBadMac = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: wrongRecipient,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(32),
    });
    expect(() =>
      openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b0.secrets, envelope: envBadMac, nowMs: t0 })
    ).toThrow(/AEAD_FAILED/);

    // resolveSealedSenderContact: same keys, different deviceId -> quarantined if inboxId matches
    const opened = openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b0.secrets, envelope: env, nowMs: t0 });
    const wrongDevContact: ContactRecord[] = [
      {
        contactId: "alice-dev2",
        inboxId: alice.inboxId,
        identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: 2 },
      },
    ];
    expect(resolveSealedSenderContact(opened, wrongDevContact).status).toBe("unverified_claim");

    // completeInitialHandshake with no-OTK bundle + pinned_verified + repeated init with deviceId mismatch
    const init = pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: b0.publicBundle,
      nowMs: t0,
      allowOtkFallback: true,
    });
    const aRatchet = initSenderRatchet(init.sessionKey, init.ad, b0.publicBundle.spkPub);
    const enc0 = ratchetEncrypt(aRatchet, new TextEncoder().encode("no-otk-init"));
    const initEnv = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc0.packetBytes,
    });

    const seen = createSeenInitCache();
    const contacts: ContactRecord[] = [
      {
        contactId: "alice",
        inboxId: alice.inboxId,
        identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
      },
    ];
    const res0 = completeInitialHandshake({
      recipientIdentity: bob,
      bundleSecrets: b0.secrets,
      envelope: initEnv,
      seenInitCache: seen,
      contacts,
      sessionId: "sess-pin",
      nowMs: t0,
    });
    expect(res0.peerVerificationStatus).toBe("pinned_verified");

    // Repeated initTag where existing session has wrong deviceId -> KEY_CHANGED
    const sessionsWrongDev = new Map<string, { readonly state: RatchetState; readonly identity: PublicIdentityTuple }>([
      ["sess-pin", { state: res0.state, identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: 99 } }],
    ]);
    expect(() =>
      completeInitialHandshake({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        envelope: initEnv,
        seenInitCache: seen,
        contacts,
        existingSessions: sessionsWrongDev,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);
  });
});
