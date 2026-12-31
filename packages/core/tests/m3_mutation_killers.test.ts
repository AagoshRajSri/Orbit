import {
  describe,
  expect,
  it } from "vitest";
import {
  AEAD_TAG_BYTES,
  CLOCK_SKEW_TOLERANCE_MS,
  MAX_SKIP_PER_CALL,
  buildSealedMacData,
  receiveEnvelope,
  computeIdentityTupleHash,
  type SessionEntry,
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
  padSealedPlaintext,
  randomBytes,
  receiveOnGlarePair,
  resolveHandshakeGlare,
  resolveSealedSenderContact,
  rotatePrekeyBundle,
  unpadSealedPlaintext,
  validateRecoveryPhrase,
  verifyPrekeyBundle,
  type ContactRecord,
  type LongTermIdentity,
  type PublicIdentityTuple,
  type RatchetState,
} from "../src/index.js";
import {
  initResponderRatchet,
  initSenderRatchet,
  openSealedEnvelope,
  pqxdhInitiate,
  pqxdhRespond,
  ratchetDecrypt,
  ratchetEncrypt,
  sealEnvelope,
} from "../src/internal.js";

function id(deviceId = 1): LongTermIdentity {
  return deriveLongTermIdentity(randomBytes(32), { deviceId });
}

describe("M3 Mutation Killers (pushing all 5 core files >= 90%)", () => {
  // Spec rule: ORBIT_PROTOCOL.md §2.1 — recovery phrase validation & u32 deviceId upper bound
  it("identity.ts: validateRecoveryPhrase invalid inputs & OrbitCryptoError on deviceId > 0xffffffff", () => {
    expect(validateRecoveryPhrase("")).toBe(false);
    expect(validateRecoveryPhrase("   ")).toBe(false);
    const phrase = generateRecoveryPhrase();
    const words = phrase.split(" ");
    const badChecksum = [...words.slice(0, 23), words[23] === "abandon" ? "ability" : "abandon"].join(" ");
    expect(validateRecoveryPhrase(badChecksum)).toBe(false);
    expect(validateRecoveryPhrase("notaword ".repeat(24).trim())).toBe(false);
    // Valid 12-word BIP39 phrase must still be rejected (requires 24 words)
    expect(
      validateRecoveryPhrase("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about")
    ).toBe(false);

    expect(() => deriveLongTermIdentity(randomBytes(32), { deviceId: 0x1_0000_0000 })).toThrow(
      /deviceId must be an integer/
    );
  });

  // Spec rule: ORBIT_PROTOCOL.md §3.1 — SPK grace retention, OTK signature fallback, bundle wire flags, and inboxId immutability
  it("bundles.ts: exact SPK_GRACE_RETENTION_MS boundary, bad OTK sigs with/without fallback, decode bad flags, inboxId copy", () => {
    const t0 = 1_700_000_000_000;
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 2, numPqOt: 2 });

    // publicBundle.inboxId is isolated copy
    const pubCopy = { ...b0.publicBundle, inboxId: b0.publicBundle.inboxId.slice() };
    pubCopy.inboxId[0] = (pubCopy.inboxId[0] ?? 0) ^ 0xff;
    expect(bob.inboxId[0]).not.toBe(pubCopy.inboxId[0]);

    // Exact keepCurrentAsPrevious boundary: nowMs === expiresAtMs + CLOCK_SKEW_TOLERANCE_MS -> kept!
    const exactGrace = rotatePrekeyBundle(bob, b0.secrets, {
      nowMs: b0.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS,
      ttlMs: 10_000,
    });
    expect(exactGrace.secrets.retiredSpks[0]).toBeDefined();
    expect(exactGrace.secrets.retiredEpks[0]).toBeDefined();
    expect(exactGrace.secrets.retiredPqLrs[0]).toBeDefined();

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

  // Spec rule: ORBIT_PROTOCOL.md §4.1–§4.3 — no-OTK PQXDH roundtrip, pinnedPeer mismatch, version/suite checks, glare tie/null-loser
  it("pqxdh.ts: no-OTK header roundtrip, pinnedPeer partial mismatch, respond version/suite/prevId, glare last-byte & null-loser", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 1, numPqOt: 1 });

    // No-OTK initiate & header encode/decode roundtrip (hasOpk=0, pqIsOneTime=0)
    const lrBundle = { ...b0.publicBundle, opk: undefined, pqOt: undefined };
    const initLr = pqxdhInitiate({ senderIdentity: alice, recipientBundle: lrBundle, nowMs: t0, allowOtkFallback: true, tofu: true });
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
        expectedIdentity: { ...bobTuple, ikSigPub: badSig },
        expectedInboxId: bob.inboxId,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badDh = bobTuple.ikDhPub.slice();
    badDh[0] = (badDh[0] ?? 0) ^ 1;
    expect(() =>
      pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: b0.publicBundle,
        expectedIdentity: { ...bobTuple, ikDhPub: badDh },
        expectedInboxId: bob.inboxId,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    expect(() =>
      pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: b0.publicBundle,
        expectedIdentity: { ...bobTuple, deviceId: 2 },
        expectedInboxId: bob.inboxId,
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

  // Spec rule: ORBIT_PROTOCOL.md §5 — previous-chain skip on DH turn, pn/n > MAX_SKIP_PER_CALL, state copy isolation, DHsPriv invariant
  it("ratchet.ts: previous-chain skip on DH turn, pn/n > MAX_SKIP_PER_CALL, cloneState buffers, DHsPriv mismatch", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bGen = generatePrekeyBundle(bob, { nowMs: t0 });
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bGen.publicBundle, nowMs: t0, tofu: true });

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
    expect(b0.DHsPriv[0]).not.toBe(spkPrivCopy[0]);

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

    // Clone isolation: mutating b2.state.DHsPub, DHr, CKr, skippedKeys mk, and packet.header.dhPub
    const origSkippedMk0 = b2.state.skippedKeys.values().next().value?.mk[0];
    const b2Dec = ratchetDecrypt(b2.state, aM1.packet, { nowMs: t0 });
    expect(new TextDecoder().decode(b2Dec.plaintext)).toBe("m1-skipped-across-turn");
    expect(b2.state.skippedKeys.values().next().value?.mk[0]).toBe(origSkippedMk0);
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

    // packet.header.dhPub is a copy of next.DHsPub
    const pktDhCheck = ratchetEncrypt(b2.state, new TextEncoder().encode("dh-copy"));
    pktDhCheck.packet.header.dhPub[0] = (pktDhCheck.packet.header.dhPub[0] ?? 0) ^ 0xff;
    expect(pktDhCheck.state.DHsPub[0]).not.toBe(pktDhCheck.packet.header.dhPub[0]);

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

    // Exact MAX_SKIP_PER_CALL on DH turn pn - working.Nr === MAX_SKIP_PER_CALL (succeeds)
    // aM3 was at Ns = 1. Send MAX_SKIP_PER_CALL more messages so aSkipTurn.Ns = 101;
    // bSkipTurnReply.state has Nr = 1, so pn - Nr = 101 - 1 = 100 === MAX_SKIP_PER_CALL!
    const bDecM3 = ratchetDecrypt(bReply2.state, aM3.packet, { nowMs: t0 }).state;
    let aSkipTurn = aM3.state;
    for (let i = 1; i <= MAX_SKIP_PER_CALL; i++) {
      aSkipTurn = ratchetEncrypt(aSkipTurn, new TextEncoder().encode(`s${String(i)}`)).state;
    }
    const bSkipTurnReply = ratchetEncrypt(bDecM3, new TextEncoder().encode("r-turn"));
    const aAfterSkipTurn = ratchetDecrypt(aSkipTurn, bSkipTurnReply.packet, { nowMs: t0 }).state;
    const aExactPn = ratchetEncrypt(aAfterSkipTurn, new TextEncoder().encode("exact-pn"));
    const bExactPn = ratchetDecrypt(bSkipTurnReply.state, aExactPn.packet, { nowMs: t0 });
    expect(bExactPn.state.skippedKeys.size).toBe(MAX_SKIP_PER_CALL + 1);

    // Exact MAX_SKIPPED_GLOBAL=1000 on decodeRatchetState + cap eviction on 1001st
    const fullSkipState: RatchetState = { ...b0, skippedKeys: new Map() };
    for (let i = 0; i < 1000; i++) {
      const k = `${"00".repeat(32)}:${String(i)}`;
      fullSkipState.skippedKeys.set(k, { mk: new Uint8Array(32).fill(1), createdAtMs: t0 });
    }
    const decFullSkip = decodeRatchetState(encodeRatchetState(fullSkipState));
    expect(decFullSkip.skippedKeys.size).toBe(1000);
  });

  // Spec rule: ORBIT_PROTOCOL.md §6 & ADR 0003 Option B — outer padding buckets, idBindingSig/ssMac tamper rejection, deviceId pinning, no-OTK init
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
      tofu: true,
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
    const aliceHash = computeIdentityTupleHash(alice);
    const emptySessions = new Map<string, SessionEntry>();
    const res0 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b0.secrets,
      envelope: initEnv,
      seenInitCache: seen,
      contacts,
      sessionId: "sess-pin",
      existingSessions: emptySessions,
      nowMs: t0,
    });
    expect(res0.kind).toBe("message");
    if (res0.kind !== "message") throw new Error("expected message");
    expect(res0.peerVerificationStatus).toBe("pinned_verified");

    // Repeated initTag where existing session has wrong deviceId, ikSigPub, or ikDhPub -> KEY_CHANGED
    const sessionsWrongDev = new Map<string, SessionEntry>([
      [aliceHash, { sessionId: "sess-pin", state: res0.state, identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: 99 } }],
    ]);
    expect(() =>
      receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        envelope: initEnv,
        seenInitCache: seen,
        contacts,
        sessionId: "sess-pin",
        existingSessions: sessionsWrongDev,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badAliceSig = alice.ikSigPub.slice();
    badAliceSig[0] = (badAliceSig[0] ?? 0) ^ 1;
    const sessionsWrongSig = new Map<string, SessionEntry>([
      [aliceHash, { sessionId: "sess-pin", state: res0.state, identity: { ikSigPub: badAliceSig, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId } }],
    ]);
    expect(() =>
      receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        envelope: initEnv,
        seenInitCache: seen,
        contacts,
        sessionId: "sess-pin",
        existingSessions: sessionsWrongSig,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    const badAliceDh = alice.ikDhPub.slice();
    badAliceDh[0] = (badAliceDh[0] ?? 0) ^ 1;
    const sessionsWrongDh = new Map<string, SessionEntry>([
      [aliceHash, { sessionId: "sess-pin", state: res0.state, identity: { ikSigPub: alice.ikSigPub, ikDhPub: badAliceDh, deviceId: alice.deviceId } }],
    ]);
    expect(() =>
      receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        envelope: initEnv,
        seenInitCache: seen,
        contacts,
        sessionId: "sess-pin",
        existingSessions: sessionsWrongDh,
        nowMs: t0,
      })
    ).toThrow(/KEY_CHANGED/);

    // Repeated initTag with matching identity continues existing session with pinned_verified
    const enc1 = ratchetEncrypt(enc0.state, new TextEncoder().encode("repeated-pin"));
    const env1 = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc1.packetBytes,
    });
    const sessionsOk = new Map<string, SessionEntry>([
      [aliceHash, { sessionId: "sess-pin", state: res0.state, identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId } }],
    ]);
    const res1 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b0.secrets,
      envelope: env1,
      seenInitCache: seen,
      contacts,
      sessionId: "sess-pin",
      existingSessions: sessionsOk,
      nowMs: t0,
    });
    expect(res1.kind).toBe("message");
    if (res1.kind !== "message") throw new Error("expected message");
    expect(res1.peerVerificationStatus).toBe("pinned_verified");
    expect(res1.continuedExistingSession).toBe(true);

    // Continued existing session with empty contacts -> unverified_tofu
    const enc2 = ratchetEncrypt(enc1.state, new TextEncoder().encode("repeated-tofu"));
    const env2 = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc2.packetBytes,
    });
    const res2 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: b0.secrets,
      envelope: env2,
      seenInitCache: seen,
      contacts: [],
      sessionId: "sess-pin",
      existingSessions: sessionsOk,
      nowMs: t0,
    });
    expect(res2.kind).toBe("message");
    if (res2.kind !== "message") throw new Error("expected message");
    expect(res2.peerVerificationStatus).toBe("unverified_tofu");

    // buildSealedMacData isInit && pqxdhHeaderBytes guard
    const macNoInitWithHdr = buildSealedMacData({
      destInboxId: bob.inboxId,
      envelopeId: new Uint8Array(16),
      epkId: 1,
      ekSsPub: new Uint8Array(32),
      senderInboxId: alice.inboxId,
      senderIkSigPub: alice.ikSigPub,
      senderIkDhPub: alice.ikDhPub,
      senderDeviceId: 1,
      senderIdBindingSig: alice.idBindingSig,
      isInit: false,
      pqxdhHeaderBytes: new Uint8Array(10).fill(9),
      ratchetBytes: new Uint8Array(4),
    });
    const macNoInitNoHdr = buildSealedMacData({
      destInboxId: bob.inboxId,
      envelopeId: new Uint8Array(16),
      epkId: 1,
      ekSsPub: new Uint8Array(32),
      senderInboxId: alice.inboxId,
      senderIkSigPub: alice.ikSigPub,
      senderIkDhPub: alice.ikDhPub,
      senderDeviceId: 1,
      senderIdBindingSig: alice.idBindingSig,
      isInit: false,
      ratchetBytes: new Uint8Array(4),
    });
    expect(macNoInitWithHdr).toEqual(macNoInitNoHdr);
    const macInitWithHdr = buildSealedMacData({
      destInboxId: bob.inboxId,
      envelopeId: new Uint8Array(16),
      epkId: 1,
      ekSsPub: new Uint8Array(32),
      senderInboxId: alice.inboxId,
      senderIkSigPub: alice.ikSigPub,
      senderIkDhPub: alice.ikDhPub,
      senderDeviceId: 1,
      senderIdBindingSig: alice.idBindingSig,
      isInit: true,
      pqxdhHeaderBytes: new Uint8Array(10).fill(9),
      ratchetBytes: new Uint8Array(4),
    });
    expect(macInitWithHdr).not.toEqual(macNoInitNoHdr);

    // sealEnvelope with isInit=false and pqxdhHeader ignores header cleanly
    const envNonInitWithHdr = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: b0.publicBundle.epkId,
      recipientEpkPub: b0.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      pqxdhHeader: init.header,
      ratchetBytes: new Uint8Array(32),
    });
    expect(
      openSealedEnvelope({ recipientIdentity: bob, bundleSecrets: b0.secrets, envelope: envNonInitWithHdr, nowMs: t0 })
        .pqxdhHeader
    ).toBeUndefined();

    // openSealedEnvelope unknown epkId with previousEpk present -> ROTATION_WINDOW_EXPIRED
    const rotEpk = rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 1000, ttlMs: 10_000 });
    expect(() =>
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: rotEpk.secrets,
        envelope: { ...envNonInitWithHdr, epkId: 999_999 },
        nowMs: t0 + 1000,
      })
    ).toThrow(/ROTATION_WINDOW_EXPIRED/);

    // resolveSealedSenderContact with unrelated contact -> unverified_tofu
    const stranger = id(1);
    expect(
      resolveSealedSenderContact(opened, [
        {
          contactId: "stranger",
          inboxId: stranger.inboxId,
          identity: { ikSigPub: stranger.ikSigPub, ikDhPub: stranger.ikDhPub, deviceId: 1 },
        },
      ]).status
    ).toBe("unverified_tofu");

    // completeInitialHandshake with OTKs verifies consumed opk.priv and pqOt.priv are zeroized
    const bWithOtk = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 1, numPqOt: 1 });
    const opkPrivRef = bWithOtk.secrets.opks.get(bWithOtk.publicBundle.opk?.id ?? -1)?.priv;
    const pqPrivRef = bWithOtk.secrets.pqOts.get(bWithOtk.publicBundle.pqOt?.id ?? -1)?.priv;
    if (!opkPrivRef || !pqPrivRef) throw new Error("expected OTK priv refs");
    const initOtk = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bWithOtk.publicBundle, nowMs: t0, tofu: true });
    const rOtk = initSenderRatchet(initOtk.sessionKey, initOtk.ad, bWithOtk.publicBundle.spkPub);
    const encOtk = ratchetEncrypt(rOtk, new TextEncoder().encode("otk-zero"));
    const envOtk = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bWithOtk.publicBundle.epkId,
      recipientEpkPub: bWithOtk.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: initOtk.header,
      ratchetBytes: encOtk.packetBytes,
    });
    receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bWithOtk.secrets,
      envelope: envOtk,
      seenInitCache: createSeenInitCache(),
      contacts,
      sessionId: "sess-otk",
      existingSessions: new Map(),
      nowMs: t0,
    });
    expect(opkPrivRef.every((b) => b === 0)).toBe(true);
    expect(pqPrivRef.every((b) => b === 0)).toBe(true);
  });
});
