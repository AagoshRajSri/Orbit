import {
  describe,
  expect,
  it } from "vitest";
import { BinaryWriter } from "../src/codec.js";
import {
  AEAD_TAG_BYTES,
  CLOCK_SKEW_TOLERANCE_MS,
  GLARE_RETIRE_TIMEOUT_MS,
  KEY_RETENTION_GRACE_MS,
  MAX_SEALED_OUTER_FRAME,
  MAX_SKIPPED_GLOBAL,
  MAX_SKIP_PER_CALL,
  PROTOCOL_VERSION,
  SKIPPED_KEY_TTL_MS,
  SPK_GRACE_RETENTION_MS,
  SUITE_ID,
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
  pruneGlarePair,
  randomBytes,
  receiveOnGlarePair,
  resolveHandshakeGlare,
  rotatePrekeyBundle,
  unpadSealedPlaintext,
  verifyIdentityBinding,
  verifyPrekeyBundle,
  verifyRecoveryWords,
  type ContactRecord,
  type LongTermIdentity,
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

describe("M2 Mutation Killers (>= 90% target across identity, pqxdh, bundles, ratchet, sealedSender)", () => {
  // Spec rule: ORBIT_PROTOCOL.md §2.1 & §3.1 — BIP-39 24-word onboarding verification bounds, idBindingSig length, and u32 deviceId range
  it("identity.ts: recovery word bounds, identity binding sig length, and deviceId range boundaries", () => {
    const phrase = generateRecoveryPhrase();
    const words = phrase.split(" ");
    const w0 = words[0] ?? "";
    const w1 = words[1] ?? "";
    const w2 = words[2] ?? "";
    const w3 = words[3] ?? "";
    const w23 = words[23] ?? "";
    expect(
      verifyRecoveryWords(phrase, [
        { index: 0, word: w0 },
        { index: 1, word: w1 },
        { index: 23, word: w23 },
      ], [0, 1, 23])
    ).toBe(true);
    expect(
      verifyRecoveryWords(phrase, [
        { index: -1, word: "abandon" },
        { index: 1, word: w1 },
        { index: 2, word: w2 },
      ], [0, 1, 2])
    ).toBe(false);
    expect(
      verifyRecoveryWords(phrase, [
        { index: 24, word: "abandon" },
        { index: 1, word: w1 },
        { index: 2, word: w2 },
      ], [0, 1, 2])
    ).toBe(false);
    expect(
      verifyRecoveryWords(phrase, [
        { index: 1.5, word: w1 },
        { index: 2, word: w2 },
        { index: 3, word: w3 },
      ], [1, 2, 3])
    ).toBe(false);
    expect(
      verifyRecoveryWords(phrase, [
        { index: 0, word: "definitely-not-that-word" },
        { index: 1, word: w1 },
        { index: 2, word: w2 },
      ], [0, 1, 2])
    ).toBe(false);

    const alice = id(1);
    expect(verifyIdentityBinding(alice, new Uint8Array(63))).toBe(false);
    expect(() => deriveLongTermIdentity(randomBytes(32), { deviceId: 0 })).toThrow(/INVALID_LENGTH/);
    expect(() => deriveLongTermIdentity(randomBytes(32), { deviceId: 0x1_0000_0000 })).toThrow(/INVALID_LENGTH/);
    expect(() => deriveLongTermIdentity(randomBytes(32), { deviceId: 1.5 })).toThrow(/INVALID_LENGTH/);
  });

  // Spec rule: ORBIT_PROTOCOL.md §3.1 — bundle validity/skew bounds, OTK wire flags, and 18d+5m retired-key retention
  it("bundles.ts: verifyPrekeyBundle boundaries, encode/decode OTK flags, and rotation retainUntilMs boundaries", () => {
    const t0 = 1_700_000_000_000;
    const bob = id(1);
    const gen = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 2, numPqOt: 2 });

    // Roundtrip without OTKs and with each OTK individually
    const onlyOpk = { ...gen.publicBundle, pqOt: undefined };
    const decOnlyOpk = decodePrekeyBundle(encodePrekeyBundle(onlyOpk));
    expect(decOnlyOpk.opk?.id).toBe(gen.publicBundle.opk?.id);
    expect(decOnlyOpk.pqOt).toBeUndefined();

    const onlyPq = { ...gen.publicBundle, opk: undefined };
    const decOnlyPq = decodePrekeyBundle(encodePrekeyBundle(onlyPq));
    expect(decOnlyPq.pqOt?.id).toBe(gen.publicBundle.pqOt?.id);
    expect(decOnlyPq.opk).toBeUndefined();

    const neither = { ...gen.publicBundle, opk: undefined, pqOt: undefined };
    const decNeither = decodePrekeyBundle(encodePrekeyBundle(neither));
    expect(decNeither.opk).toBeUndefined();
    expect(decNeither.pqOt).toBeUndefined();

    // Verify bounds: version, suite, issuedAt/expiresAt skew, sigs, minBundleSeq
    expect(() => verifyPrekeyBundle({ ...gen.publicBundle, protocolVersion: 2 }, t0)).toThrow(/UNSUPPORTED_VERSION/);
    expect(() => verifyPrekeyBundle({ ...gen.publicBundle, suiteId: 2 }, t0)).toThrow(/UNSUPPORTED_SUITE/);
    const shortTtl = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 1 });
    expect(() => verifyPrekeyBundle(shortTtl.publicBundle, t0 + 1 + CLOCK_SKEW_TOLERANCE_MS + 1)).toThrow(/BUNDLE_EXPIRED/);

    // issuedAtMs exact skew boundary: t0 <= nowMs + CLOCK_SKEW_TOLERANCE_MS passes, +1 fails
    expect(verifyPrekeyBundle(gen.publicBundle, t0 - CLOCK_SKEW_TOLERANCE_MS).spkId).toBe(gen.publicBundle.spkId);
    expect(() => verifyPrekeyBundle(gen.publicBundle, t0 - CLOCK_SKEW_TOLERANCE_MS - 1)).toThrow(/BUNDLE_EXPIRED/);

    // expiresAtMs exact skew boundary: nowMs <= expiresAtMs + CLOCK_SKEW_TOLERANCE_MS passes, +1 fails
    expect(verifyPrekeyBundle(gen.publicBundle, gen.publicBundle.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS).spkId).toBe(
      gen.publicBundle.spkId
    );
    expect(() =>
      verifyPrekeyBundle(gen.publicBundle, gen.publicBundle.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + 1)
    ).toThrow(/BUNDLE_EXPIRED/);

    // Corrupt idBindingSig & bundleSig
    const badIdSig = gen.publicBundle.idBindingSig.slice();
    badIdSig[0] = (badIdSig[0] ?? 0) ^ 1;
    expect(() => verifyPrekeyBundle({ ...gen.publicBundle, idBindingSig: badIdSig }, t0)).toThrow(/INVALID_SIGNATURE/);

    const badBundleSig = gen.publicBundle.bundleSig.slice();
    badBundleSig[0] = (badBundleSig[0] ?? 0) ^ 1;
    expect(() => verifyPrekeyBundle({ ...gen.publicBundle, bundleSig: badBundleSig }, t0)).toThrow(/INVALID_SIGNATURE/);

    // minBundleSeq boundary
    expect(verifyPrekeyBundle(gen.publicBundle, t0, { minBundleSeq: gen.publicBundle.bundleSeq }).bundleSeq).toBe(
      gen.publicBundle.bundleSeq
    );
    expect(() =>
      verifyPrekeyBundle(gen.publicBundle, t0, { minBundleSeq: gen.publicBundle.bundleSeq + 1 })
    ).toThrow(/INVALID_PAYLOAD/);

    // Rotation retainUntilMs exact boundaries
    const rot1 = rotatePrekeyBundle(bob, gen.secrets, { nowMs: t0 + 1000, ttlMs: 10_000 });
    const retain = rot1.secrets.previousSpk?.retainUntilMs ?? 0;
    // At exact retainUntilMs -> NOT zeroized before rotation
    const rotAtExact = rotatePrekeyBundle(bob, rot1.secrets, { nowMs: retain, ttlMs: 10_000 });
    expect(rot1.secrets.previousSpk?.spkPriv.some((b) => b !== 0)).toBe(true);
    expect(rot1.secrets.previousEpk?.epkPriv.some((b) => b !== 0)).toBe(true);
    expect(rot1.secrets.previousPqLr?.pqLrPriv.some((b) => b !== 0)).toBe(true);
    expect(rotAtExact.secrets.previousSpk).toBeDefined();

    // Past retainUntilMs -> zeroized
    const rotPast = rotatePrekeyBundle(bob, rotAtExact.secrets, {
      nowMs: (rotAtExact.secrets.previousSpk?.retainUntilMs ?? 0) + 1,
      ttlMs: 10_000,
    });
    expect(rotAtExact.secrets.previousSpk?.spkPriv.every((b) => b === 0)).toBe(true);
    expect(rotAtExact.secrets.previousEpk?.epkPriv.every((b) => b === 0)).toBe(true);
    expect(rotAtExact.secrets.previousPqLr?.pqLrPriv.every((b) => b === 0)).toBe(true);
    expect(rotPast.secrets.previousSpk).toBeDefined();

    // Past expiresAtMs + SPK_GRACE_RETENTION_MS -> currentSecrets not kept as previous & zeroized
    const rotWayPast = rotatePrekeyBundle(bob, rotPast.secrets, {
      nowMs: rotPast.secrets.expiresAtMs + SPK_GRACE_RETENTION_MS + 1,
      ttlMs: 10_000,
    });
    expect(rotWayPast.secrets.previousSpk).toBeUndefined();
    expect(rotPast.secrets.spkPriv.every((b) => b === 0)).toBe(true);
    expect(rotPast.secrets.epkPriv.every((b) => b === 0)).toBe(true);
    expect(rotPast.secrets.pqLrPriv.every((b) => b === 0)).toBe(true);
  });

  // Spec rule: ORBIT_PROTOCOL.md §4.1–§4.3 — PQXDH wire flags, CLOCK_SKEW/retention bounds, and glare tie/timeout
  it("pqxdh.ts: decodePQXDHHeader flags, CLOCK_SKEW/retainUntilMs boundaries, and glare tie/timeout", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const b0 = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000, numOpks: 2, numPqOt: 2 });
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: b0.publicBundle, nowMs: t0, tofu: true });

    const enc = encodePQXDHHeader(init.header);
    expect(decodePQXDHHeader(enc).spkId).toBe(init.header.spkId);

    // Bad version / suite / hasOpk / pqIsOneTime bytes
    const badVer = enc.slice();
    badVer[0] = 0x02;
    expect(() => decodePQXDHHeader(badVer)).toThrow(/UNSUPPORTED_VERSION/);

    const badSuite = enc.slice();
    badSuite[1] = 0xff;
    expect(() => decodePQXDHHeader(badSuite)).toThrow(/UNSUPPORTED_SUITE/);

    // Offset: ver(1) + suite(2) + spkId(4) = 7 -> hasOpkByte
    const badHasOpk = enc.slice();
    badHasOpk[7] = 2;
    expect(() => decodePQXDHHeader(badHasOpk)).toThrow(/INVALID_PAYLOAD/);

    // hasOpk=1 so opkId(4) is at 8..11 -> pqOtByte is at 12
    const badPqOt = enc.slice();
    badPqOt[12] = 2;
    expect(() => decodePQXDHHeader(badPqOt)).toThrow(/INVALID_PAYLOAD/);

    // Active SPK CLOCK_SKEW boundary
    expect(
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        senderIdentityPub: alice,
        header: init.header,
        replayCache: createSeenInitCache(),
        nowMs: b0.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS,
      }).sessionKey.length
    ).toBe(32);
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b0.secrets,
        senderIdentityPub: alice,
        header: init.header,
        replayCache: createSeenInitCache(),
        nowMs: b0.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS + 1,
      })
    ).toThrow(/INVALID_PREKEY_ID/);

    // Last-resort fallback with previousSpk + previousPqLr retainUntilMs exact boundary
    const lrBundle = { ...b0.publicBundle, opk: undefined, pqOt: undefined };
    const initLr = pqxdhInitiate({ senderIdentity: alice, recipientBundle: lrBundle, nowMs: t0, allowOtkFallback: true, tofu: true });
    const b1 = rotatePrekeyBundle(bob, b0.secrets, { nowMs: t0 + 1000, ttlMs: 10_000 });
    const retain = b1.secrets.previousSpk?.retainUntilMs ?? 0;
    expect(
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b1.secrets,
        senderIdentityPub: alice,
        header: initLr.header,
        replayCache: createSeenInitCache(),
        nowMs: retain,
      }).sessionKey.length
    ).toBe(32);
    expect(() =>
      pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: b1.secrets,
        senderIdentityPub: alice,
        header: initLr.header,
        replayCache: createSeenInitCache(),
        nowMs: retain + 1,
      })
    ).toThrow(/INVALID_PREKEY_ID/);

    // Glare: identical ikSigPub fails; pruneGlarePair exact timeout boundary; receiveOnGlarePair passes nowMs
    expect(() => resolveHandshakeGlare(alice.ikSigPub, alice.ikSigPub)).toThrow(/INVALID_STATE/);

    const winInit = pqxdhInitiate({ senderIdentity: alice, recipientBundle: b1.publicBundle, nowMs: t0 + 1000, tofu: true });
    const winState = initSenderRatchet(winInit.sessionKey, winInit.ad, b1.publicBundle.spkPub);
    const loseInit = pqxdhInitiate({ senderIdentity: bob, recipientBundle: b1.publicBundle, nowMs: t0 + 1000, tofu: true });
    const loseState = initSenderRatchet(loseInit.sessionKey, loseInit.ad, b1.publicBundle.spkPub);

    const pair = createGlareSessionPair({ canonicalState: winState, losingState: loseState, createdAtMs: t0 });
    // At exact GLARE_RETIRE_TIMEOUT_MS, losingState is NOT retired yet; at +1 it IS retired
    const notRetired = pruneGlarePair(pair, t0 + GLARE_RETIRE_TIMEOUT_MS);
    expect(notRetired.pair.losingState).not.toBeNull();
    expect(notRetired.retiredStates.length).toBe(0);
    const retired = pruneGlarePair(notRetired.pair, t0 + GLARE_RETIRE_TIMEOUT_MS + 1);
    expect(retired.pair.losingState).toBeNull();
    expect(retired.retiredStates.length).toBe(1);

    // receiveOnGlarePair decrypting on canonicalState
    const responderWin = initResponderRatchet(winInit.sessionKey, winInit.ad, b1.secrets.spkPriv, b1.secrets.spkPub);
    const encWin = ratchetEncrypt(winState, new TextEncoder().encode("glare-win"));
    const pairResp = createGlareSessionPair({ canonicalState: responderWin, losingState: loseState, createdAtMs: t0 });
    const rec = receiveOnGlarePair(pairResp, encWin.packet, { nowMs: t0 + 500 });
    expect(rec.from).toBe("canonical");
    expect(new TextDecoder().decode(rec.plaintext)).toBe("glare-win");
  });

  // Spec rule: ORBIT_PROTOCOL.md §5 — Double Ratchet state isolation, NO_SENDING_CHAIN, MAX_SKIP_PER_CALL, and state wire flags
  it("ratchet.ts: cloneState isolation, NO_SENDING_CHAIN, boundary skips/pn, and decodeRatchetState flag errors", () => {
    const t0 = 1_700_000_000_000;
    const alice = id(1);
    const bob = id(1);
    const bobGen = generatePrekeyBundle(bob, { nowMs: t0 });
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: t0, tofu: true });
    const resp = pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: createSeenInitCache(),
      nowMs: t0,
    });

    const a0 = initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const b0 = initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);
    expect(a0.needsResync).toBe(false);
    expect(b0.needsResync).toBe(false);

    // Responder cannot encrypt before receiving first message (CKs === null)
    expect(() => ratchetEncrypt(b0, new Uint8Array([1]))).toThrow(/NO_SENDING_CHAIN/);

    // Initial message with pn !== 0 throws INVALID_PN
    const aMsg0 = ratchetEncrypt(a0, new TextEncoder().encode("m0"));
    expect(() =>
      ratchetDecrypt(b0, { ...aMsg0.packet, header: { ...aMsg0.packet.header, pn: 1 } }, { nowMs: t0 })
    ).toThrow(/INVALID_PN/);

    const b1 = ratchetDecrypt(b0, aMsg0.packet, { nowMs: t0 }).state;
    const b1Isolated = ratchetDecrypt(b0, aMsg0.packet, { nowMs: t0 }).state;
    // cloneState isolation: mutating b1Isolated buffers does not mutate b0
    b1Isolated.ad[0] = (b1Isolated.ad[0] ?? 0) ^ 0xff;
    expect(b0.ad[0]).not.toBe(b1Isolated.ad[0]);

    // Stale counter n < Nr
    expect(() => ratchetDecrypt(b1, aMsg0.packet, { nowMs: t0 })).toThrow(/STALE_OR_REPLAYED_COUNTER/);

    // Exact MAX_SKIP_PER_CALL boundary vs +1 (SESSION_BREAK)
    let aCur = aMsg0.state;
    for (let i = 1; i <= MAX_SKIP_PER_CALL; i++) {
      aCur = ratchetEncrypt(aCur, new TextEncoder().encode(`m${String(i)}`)).state;
    }
    const atLimit = ratchetEncrypt(aCur, new TextEncoder().encode("at-limit"));
    // n = 101 while Nr = 1 -> diff = 100 === MAX_SKIP_PER_CALL -> succeeds!
    const bSkip = ratchetDecrypt(b1, atLimit.packet, { nowMs: t0 }).state;
    expect(bSkip.skippedKeys.size).toBe(MAX_SKIP_PER_CALL);

    // Skipped key TTL exact boundary: at t0 + SKIPPED_KEY_TTL_MS still valid; at +1 pruned
    const p1 = ratchetEncrypt(aMsg0.state, new TextEncoder().encode("m1-for-ttl")).packet;
    expect(ratchetDecrypt(bSkip, p1, { nowMs: t0 + SKIPPED_KEY_TTL_MS }).plaintext).toBeInstanceOf(Uint8Array);
    // Next message at t0 + SKIPPED_KEY_TTL_MS + 1 prunes old skipped keys -> AEAD_FAILED or STALE
    const nextAfterSkip = ratchetEncrypt(atLimit.state, new TextEncoder().encode("next"));
    const bAfterPrune = ratchetDecrypt(bSkip, nextAfterSkip.packet, { nowMs: t0 + SKIPPED_KEY_TTL_MS + 1 }).state;
    expect(bAfterPrune.skippedKeys.size).toBe(0);

    // decodeRatchetPacket ciphertext length boundary (15 fails, 16 ok)
    const encPkt = encodeRatchetPacket(aMsg0.packet);
    const shortCtPkt = encodeRatchetPacket({ ...aMsg0.packet, ciphertext: new Uint8Array(AEAD_TAG_BYTES - 1) });
    expect(() => decodeRatchetPacket(shortCtPkt)).toThrow(/INVALID_LENGTH/);
    expect(decodeRatchetPacket(encPkt).header.n).toBe(0);

    // decodeRatchetState flag/cap validation
    const stateBytes = encodeRatchetState(b1);
    // Magic
    const badMagic = stateBytes.slice();
    badMagic[0] = 0x00;
    expect(() => decodeRatchetState(badMagic)).toThrow(/INVALID_STATE/);
    // State format version at offset 4, protocol version at offset 5
    const badVer = stateBytes.slice();
    badVer[4] = 0x03;
    expect(() => decodeRatchetState(badVer)).toThrow(/UNSUPPORTED_VERSION/);
    const badProto = stateBytes.slice();
    badProto[5] = 0x02;
    expect(() => decodeRatchetState(badProto)).toThrow(/UNSUPPORTED_VERSION/);
    // Suite at offset 6..7
    const badSuite = stateBytes.slice();
    badSuite[6] = 0xff;
    expect(() => decodeRatchetState(badSuite)).toThrow(/UNSUPPORTED_SUITE/);

    // Build custom state with invalid hasDHr/hasCKs/hasCKr/needsResync/skipCount
    const buildStatePrefix = (hasDHr: number, hasCKs: number, hasCKr: number, needsResync: number, skipCount: number) => {
      const w = new BinaryWriter()
        .writeFixed(new TextEncoder().encode("ORBS"))
        .writeU8(0x02)
        .writeU8(PROTOCOL_VERSION)
        .writeU16(SUITE_ID)
        .writeVarU16(b1.ad)
        .writeFixed(b1.DHsPriv)
        .writeFixed(b1.DHsPub)
        .writeFixed(b1.RK)
        .writeU32(b1.Ns)
        .writeU32(b1.Nr)
        .writeU32(b1.PN)
        .writeU8(hasDHr);
      if (hasDHr === 1 && b1.DHr) w.writeFixed(b1.DHr);
      w.writeU8(hasCKs);
      if (hasCKs === 1 && b1.CKs) w.writeFixed(b1.CKs);
      w.writeU8(hasCKr);
      if (hasCKr === 1 && b1.CKr) w.writeFixed(b1.CKr);
      w.writeU8(needsResync).writeU32(skipCount);
      return w.toBytes();
    };
    expect(() => decodeRatchetState(buildStatePrefix(2, 0, 0, 0, 0))).toThrow(/INVALID_STATE/);
    expect(() => decodeRatchetState(buildStatePrefix(0, 2, 0, 0, 0))).toThrow(/INVALID_STATE/);
    expect(() => decodeRatchetState(buildStatePrefix(0, 0, 2, 0, 0))).toThrow(/INVALID_STATE/);
    expect(() => decodeRatchetState(buildStatePrefix(0, 0, 0, 2, 0))).toThrow(/INVALID_STATE/);
    expect(() => decodeRatchetState(buildStatePrefix(0, 0, 0, 0, MAX_SKIPPED_GLOBAL + 1))).toThrow(/INVALID_STATE/);
  });

  // Spec rule: ORBIT_PROTOCOL.md §6 — sealed-box padding buckets, EPK retention/skew, and repeated-init identity pinning
  it("sealedSender.ts: pad/unpad boundaries, CLOCK_SKEW/retainUntilMs, and repeated-init identity mismatch", () => {
    const t0 = 1_700_000_000_000;
    // padSealedPlaintext max exact boundary
    const maxRaw = new Uint8Array(MAX_SEALED_OUTER_FRAME - 4);
    const paddedMax = padSealedPlaintext(maxRaw);
    expect(paddedMax.length).toBe(MAX_SEALED_OUTER_FRAME);
    expect(unpadSealedPlaintext(paddedMax).length).toBe(maxRaw.length);
    expect(() => padSealedPlaintext(new Uint8Array(MAX_SEALED_OUTER_FRAME - 3))).toThrow(/INVALID_PADDING/);

    // unpadSealedPlaintext invalid inputs
    expect(() => unpadSealedPlaintext(new Uint8Array(3))).toThrow(/INVALID_PADDING/);
    const badLen = paddedMax.slice();
    new DataView(badLen.buffer).setUint32(0, MAX_SEALED_OUTER_FRAME, false);
    expect(() => unpadSealedPlaintext(badLen)).toThrow(/INVALID_PADDING/);

    const badTrail = padSealedPlaintext(new Uint8Array(10));
    badTrail[badTrail.length - 1] = 0x55;
    expect(() => unpadSealedPlaintext(badTrail)).toThrow(/INVALID_PADDING/);

    // sealEnvelope / openSealedEnvelope boundaries
    const alice = id(1);
    const bob = id(1);
    const bobGen = generatePrekeyBundle(bob, { nowMs: t0, ttlMs: 10_000 });
    expect(() =>
      sealEnvelope({
        envelopeId: randomBytes(16),
        recipientInboxId: bob.inboxId,
        recipientEpkId: bobGen.publicBundle.epkId,
        recipientEpkPub: bobGen.publicBundle.epkEnvPub,
        recipientIdentity: bob,
        senderIdentity: alice,
        isInit: true,
        ratchetBytes: new Uint8Array(32),
      })
    ).toThrow(/INVALID_PAYLOAD/);

    const env = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: false,
      ratchetBytes: new Uint8Array(32),
    });

    // Version check & exact CLOCK_SKEW boundary on openSealedEnvelope
    expect(() =>
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: { ...env, protocolVersion: 2 },
        nowMs: t0,
      })
    ).toThrow(/UNSUPPORTED_VERSION/);

    expect(
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: env,
        nowMs: bobGen.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS,
      }).senderDeviceId
    ).toBe(1);
    expect(() =>
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        envelope: env,
        nowMs: bobGen.secrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS + 1,
      })
    ).toThrow(/ROTATION_WINDOW_EXPIRED/);

    // previousEpk exact retainUntilMs boundary
    const rot = rotatePrekeyBundle(bob, bobGen.secrets, { nowMs: t0 + 1000, ttlMs: 10_000 });
    expect(
      openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: rot.secrets,
        envelope: env,
        nowMs: rot.secrets.previousEpk?.retainUntilMs ?? 0,
      }).senderDeviceId
    ).toBe(1);

    // completeInitialHandshake: repeated initTag with mismatched identity or missing existingSession + unverified_tofu
    const seen = createSeenInitCache();
    const init = pqxdhInitiate({ senderIdentity: alice, recipientBundle: rot.publicBundle, nowMs: t0 + 1000, tofu: true });
    const aRatchet = initSenderRatchet(init.sessionKey, init.ad, rot.publicBundle.spkPub);
    const enc0 = ratchetEncrypt(aRatchet, new TextEncoder().encode("init"));
    const initEnv = sealEnvelope({
      envelopeId: randomBytes(16),
      recipientInboxId: bob.inboxId,
      recipientEpkId: rot.publicBundle.epkId,
      recipientEpkPub: rot.publicBundle.epkEnvPub,
      recipientIdentity: bob,
      senderIdentity: alice,
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc0.packetBytes,
    });

    const contacts: ContactRecord[] = [];
    const sessions = new Map<string, SessionEntry>();
    const res0 = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: rot.secrets,
      envelope: initEnv,
      seenInitCache: seen,
      contacts,
      sessionId: "s1",
      existingSessions: sessions,
      nowMs: t0 + 1000,
    });
    expect(res0.kind).toBe("message");
    if (res0.kind !== "message") throw new Error("expected message");
    expect(res0.peerVerificationStatus).toBe("unverified_tofu");

    // Missing existingSessions entry for seen initTag -> duplicate
    const dupRes = receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: rot.secrets,
      envelope: initEnv,
      seenInitCache: seen,
      contacts,
      sessionId: "s1",
      existingSessions: new Map(),
      nowMs: t0 + 1000,
    });
    expect(dupRes.kind).toBe("duplicate");

    // Mismatched identity on repeated initTag -> KEY_CHANGED
    const eve = id(1);
    const aliceHash = computeIdentityTupleHash(alice);
    const badSessions = new Map<string, SessionEntry>([
      [aliceHash, { sessionId: "s1", state: res0.state, identity: eve }],
    ]);
    expect(() =>
      receiveEnvelope({
        recipientIdentity: bob,
        bundleSecrets: rot.secrets,
        envelope: initEnv,
        seenInitCache: seen,
        contacts,
        sessionId: "s1",
        existingSessions: badSessions,
        nowMs: t0 + 1000,
      })
    ).toThrow(/KEY_CHANGED/);
  });
});
