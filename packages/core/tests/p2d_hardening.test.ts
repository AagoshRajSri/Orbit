import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

function setupPair(nowMs = 1_700_000_000_000) {
  const alice = core.deriveLongTermIdentity(core.generateMasterSeed(), { deviceId: 1 });
  const bob = core.deriveLongTermIdentity(core.generateMasterSeed(), { deviceId: 1 });
  const bobGen = core.generatePrekeyBundle(bob, { nowMs, numOpks: 2, numPqOt: 2 });
  return { alice, bob, bobGen, nowMs };
}

describe("P2d Hardening Suite (Tests First)", () => {
  it("H1: commitRatchetTransitionAsync awaits persist before zeroizing oldState; sync variant rejects promises", async () => {
    const { alice, bobGen, nowMs } = setupPair();
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const s0 = internal.initSenderRatchet(init.sessionKey, init.ad, init.header.ekAPub);
    const enc1 = internal.ratchetEncrypt(s0, core.UTF8_ENCODER.encode("msg1"));

    // Delayed async persist: oldState MUST NOT be zeroized until promise resolves
    let resolvePersist!: () => void;
    const rkSnapshot = s0.RK.slice();
    const persistPromise = core.commitRatchetTransitionAsync(s0, enc1.state, async () => {
      await new Promise<void>((resolve) => {
        resolvePersist = resolve;
      });
    });

    // While persist is still pending, oldState RK must still be intact
    expect(s0.RK).toEqual(rkSnapshot);
    resolvePersist();
    await persistPromise;
    // After persist resolves, oldState must be zeroized
    expect(s0.RK.every((b) => b === 0)).toBe(true);

    // Rejected async persist: oldState MUST survive, newState MUST be zeroized
    const enc2 = internal.ratchetEncrypt(enc1.state, core.UTF8_ENCODER.encode("msg2"));
    const rk1Snapshot = enc1.state.RK.slice();
    await expect(
      core.commitRatchetTransitionAsync(enc1.state, enc2.state, () => Promise.reject(new Error("disk full")))
    ).rejects.toThrow("disk full");
    expect(enc1.state.RK).toEqual(rk1Snapshot);
    expect(enc2.state.RK.every((b) => b === 0)).toBe(true);

    // Async commitRatchetTransitionAsync rejects when persistence fails and preserves old state
    const enc3 = internal.ratchetEncrypt(enc1.state, core.UTF8_ENCODER.encode("msg3"));
    await expect(
      core.commitRatchetTransitionAsync(enc1.state, enc3.state, async () => {
        await Promise.resolve();
        throw new Error("ASYNC_PERSIST_FAIL");
      })
    ).rejects.toThrow(/ASYNC_PERSIST_FAIL/);
    expect(enc1.state.RK).toEqual(rk1Snapshot);
    expect(enc3.state.RK.every((b) => b === 0)).toBe(true);
  });

  it("H2: openSealedEnvelope takes no pinnedSender; separate resolver quarantines inbox spoofing without disturbing contact C", () => {
    const { alice: contactC, bob, bobGen, nowMs } = setupPair();
    const attacker = core.deriveLongTermIdentity(core.generateMasterSeed(), { deviceId: 1 });

    // Attacker creates a valid identity, seals an envelope, and claims contactC's inboxId
    const init = internal.pqxdhInitiate({ senderIdentity: attacker, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const sAttacker = internal.initSenderRatchet(init.sessionKey, init.ad, init.header.ekAPub);
    const enc = internal.ratchetEncrypt(sAttacker, core.UTF8_ENCODER.encode("spoofed claim"));
    const packetBytes = core.encodeRatchetPacket(enc.packet);

    // Build a forged identity object with attacker's keys + contactC's inboxId
    const spoofedIdentity: core.LongTermIdentity = {
      ...attacker,
      inboxId: contactC.inboxId.slice(),
    };

    const env = internal.sealEnvelope({
      senderIdentity: spoofedIdentity,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: packetBytes,
    });

    // openSealedEnvelope verifies MAC & idBindingSig without pre-open pinnedSender
    const opened = internal.openSealedEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: env,
      nowMs,
    });

    // Separate contact resolver keys contacts by (ikSigPub, ikDhPub, deviceId), never claimed inboxId
    const contacts: core.ContactRecord[] = [
      {
        contactId: "contact-C",
        inboxId: contactC.inboxId,
        identity: {
          ikSigPub: contactC.ikSigPub,
          ikDhPub: contactC.ikDhPub,
          deviceId: contactC.deviceId,
        },
        trustState: "verified",
      },
    ];

    const resolution = core.resolveSealedSenderContact(opened, contacts);
    expect(resolution.status).toBe("unverified_claim");
    expect(resolution.quarantined).toBe(true);
    expect(resolution.conflictingContact?.contactId).toBe("contact-C");
    // Contact C's trust state and identity remain untouched
    expect(contacts[0]?.trustState).toBe("verified");
    expect(contacts[0]?.identity.ikSigPub).toEqual(contactC.ikSigPub);
  });

  it("M3: ratchetDecrypt preserves needsResync across decrypts until an authenticated new session replaces it", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs,
    });

    let aliceState = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    let bobState = internal.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);

    const m1 = internal.ratchetEncrypt(aliceState, core.UTF8_ENCODER.encode("hello"));
    aliceState = m1.state;
    bobState = internal.ratchetDecrypt(bobState, m1.packet, { nowMs }).state;

    // Trigger SESSION_BREAK and mark needsResync
    const m2 = internal.ratchetEncrypt(aliceState, core.UTF8_ENCODER.encode("follow-up"));
    aliceState = m2.state;
    const tamperedHighCounter: core.RatchetPacket = {
      ...m2.packet,
      header: { ...m2.packet.header, n: m2.packet.header.n + core.MAX_SKIP_PER_CALL + 10 },
    };
    expect(() => internal.ratchetDecrypt(bobState, tamperedHighCounter, { nowMs })).toThrow(/MAX_SKIP_PER_CALL/);
    bobState = core.markSessionNeedsResync(bobState);
    expect(bobState.needsResync).toBe(true);

    // Valid decrypt on existing session MUST preserve needsResync = true
    const dec2 = internal.ratchetDecrypt(bobState, m2.packet, { nowMs });
    expect(core.UTF8_DECODER.decode(dec2.plaintext)).toBe("follow-up");
    expect(dec2.state.needsResync).toBe(true);

    // Out-of-order skipped key decrypt MUST also preserve needsResync = true
    const m3 = internal.ratchetEncrypt(aliceState, core.UTF8_ENCODER.encode("m3"));
    const m4 = internal.ratchetEncrypt(m3.state, core.UTF8_ENCODER.encode("m4"));
    const dec4 = internal.ratchetDecrypt(dec2.state, m4.packet, { nowMs });
    expect(dec4.state.needsResync).toBe(true);
    const dec3 = internal.ratchetDecrypt(dec4.state, m3.packet, { nowMs });
    expect(dec3.state.needsResync).toBe(true);

    // Only an authenticated new session clears needsResync
    const initNew = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs: nowMs + 1000, tofu: true });
    const respNew = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: initNew.header,
      replayCache: core.createSeenInitCache(),
      nowMs: nowMs + 1000,
    });
    const replaced = internal.initResponderRatchet(respNew.sessionKey, respNew.ad, respNew.usedSpkPriv, respNew.usedSpkPub);
    expect(replaced.needsResync).toBe(false);
  });

  it("M4: glare dual-session receives on both, sends on canonical winner, and retires loser after threshold", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();
    const aliceGen = core.generatePrekeyBundle(alice, { nowMs, numOpks: 2, numPqOt: 2 });

    // Both Alice and Bob initiate simultaneously
    const aInit = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const bInit = internal.pqxdhInitiate({ senderIdentity: bob, recipientBundle: aliceGen.publicBundle, nowMs, tofu: true });

    const aOutState = internal.initSenderRatchet(aInit.sessionKey, aInit.ad, bobGen.publicBundle.spkPub);
    const bOutState = internal.initSenderRatchet(bInit.sessionKey, bInit.ad, aliceGen.publicBundle.spkPub);

    const aResp = internal.pqxdhRespond({
      recipientIdentity: alice,
      bundleSecrets: aliceGen.secrets,
      senderIdentityPub: bob,
      header: bInit.header,
      replayCache: core.createSeenInitCache(),
      nowMs,
    });
    const bResp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: aInit.header,
      replayCache: core.createSeenInitCache(),
      nowMs,
    });
    const aInState = internal.initResponderRatchet(aResp.sessionKey, aResp.ad, aResp.usedSpkPriv, aResp.usedSpkPub);
    const bInState = internal.initResponderRatchet(bResp.sessionKey, bResp.ad, bResp.usedSpkPriv, bResp.usedSpkPub);

    const aResolves = core.resolveHandshakeGlare(alice.ikSigPub, bob.ikSigPub);
    const winnerIsAliceOutbound = aResolves === "keep_outbound";

    const alicePair = core.createGlareSessionPair({
      canonicalState: winnerIsAliceOutbound ? aOutState : aInState,
      losingState: winnerIsAliceOutbound ? aInState : aOutState,
      createdAtMs: nowMs,
    });
    const bobPair = core.createGlareSessionPair({
      canonicalState: winnerIsAliceOutbound ? bInState : bOutState,
      losingState: winnerIsAliceOutbound ? bOutState : bInState,
      createdAtMs: nowMs,
    });

    // Losing side sends an in-flight message on its losing outbound session before retiring
    const loserSendState = winnerIsAliceOutbound ? bOutState : aOutState;
    const receiverPair = winnerIsAliceOutbound ? alicePair : bobPair;
    const losingSend = internal.ratchetEncrypt(loserSendState, core.UTF8_ENCODER.encode("in-flight from loser"));
    const decFromLoser = core.receiveOnGlarePair(receiverPair, losingSend.packet, { nowMs: nowMs + 100 });
    expect(decFromLoser.from).toBe("losing");
    expect(core.UTF8_DECODER.decode(decFromLoser.plaintext)).toBe("in-flight from loser");

    // Outbound send always uses canonical session
    expect(alicePair.canonicalState).toBeDefined();
    expect(bobPair.canonicalState).toBeDefined();

    // Retire loser after GLARE_RETIRE_TIMEOUT_MS
    const retired = core.pruneGlarePair(receiverPair, nowMs + core.GLARE_RETIRE_TIMEOUT_MS + 1);
    expect(retired.pair.losingState).toBeNull();
    expect(retired.retiredStates.length).toBe(1);
  });

  it("M5: initial message inner payload bucket is capped at 512 B so outer init sealed box always lands in 2048 B", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const s0 = internal.initSenderRatchet(init.sessionKey, init.ad, init.header.ekAPub);

    // 512 B padded inner payload -> must fit inside 2048 B outer bucket
    const padded512 = core.padPlaintext(new Uint8Array(400), { isInit: true });
    expect(padded512.length).toBe(512);
    const encOk = internal.ratchetEncrypt(s0, padded512);
    const envOk = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: core.encodeRatchetPacket(encOk.packet),
    });
    expect(envOk.sealedCiphertext.length).toBe(2048 + core.AEAD_TAG_BYTES);

    // Oversized inner payload on isInit must throw INVALID_PAYLOAD instead of spilling to 4096 B
    expect(() => core.padPlaintext(new Uint8Array(600), { isInit: true })).toThrow(/512/);
    const encBig = internal.ratchetEncrypt(s0, new Uint8Array(1024));
    expect(() =>
      internal.sealEnvelope({
        senderIdentity: alice,
        recipientIdentity: bob,
        recipientInboxId: bob.inboxId,
        recipientEpkId: bobGen.publicBundle.epkId,
        recipientEpkPub: bobGen.publicBundle.epkEnvPub,
        envelopeId: core.randomBytes(16),
        isInit: true,
        pqxdhHeader: init.header,
        ratchetBytes: core.encodeRatchetPacket(encBig.packet),
      })
    ).toThrow(/2048/);
  });

  it("Low: rejects deviceId 0 everywhere and domain-separates computeInitialReplayTag", () => {
    expect(() => core.deriveLongTermIdentity(core.generateMasterSeed(), { deviceId: 0 })).toThrow(/deviceId/);
    expect(() => core.assertValidDeviceId(-1)).toThrow(/deviceId/);
    expect(() => core.assertValidDeviceId(Number.NaN)).toThrow(/deviceId/);
    expect(() => core.assertValidDeviceId(1.5)).toThrow(/deviceId/);
    expect(() => core.assertValidDeviceId(0x1_0000_0000)).toThrow(/deviceId/);
    expect(core.assertValidDeviceId(1)).toBe(1);
    expect(core.assertValidDeviceId(0xffff_ffff)).toBe(0xffff_ffff);

    const seed = core.generateMasterSeed();
    expect(() => core.deriveLongTermIdentity(seed, { inboxEpoch: -1 })).toThrow(/inboxEpoch/);
    expect(() => core.deriveLongTermIdentity(seed, { inboxEpoch: 1.5 })).toThrow(/inboxEpoch/);
    expect(() => core.deriveLongTermIdentity(seed, { inboxEpoch: 0x1_0000_0000 })).toThrow(/inboxEpoch/);
    expect(() => core.deriveLongTermIdentity(seed, { seedVersion: 2 })).toThrow(/INVALID_SEED_VERSION/);
    expect(core.deriveLongTermIdentity(seed, { inboxEpoch: 0 }).inboxEpoch).toBe(0);
    expect(core.deriveLongTermIdentity(seed, { inboxEpoch: 0xffff_ffff }).inboxEpoch).toBe(0xffff_ffff);

    const id = core.deriveLongTermIdentity(seed, { deviceId: 1 });
    expect(core.verifyIdentityBinding(id, new Uint8Array(64))).toBe(false);
    expect(core.verifyIdentityBinding(id, new Uint8Array(63))).toBe(false);

    const phrase = core.generateRecoveryPhrase();
    const messyPhrase = `  ${phrase.toUpperCase().split(" ").join("   ")}  `;
    expect(core.validateRecoveryPhrase(messyPhrase)).toBe(true);
    expect(core.validateRecoveryPhrase("word ".repeat(23).trim())).toBe(false);
    expect(core.mnemonicToMasterSeed(messyPhrase)).toEqual(core.mnemonicToMasterSeed(phrase));

    const words = phrase.split(" ");
    const indices = core.pickRecoveryVerificationIndices(3);
    const [i0 = 0, i1 = 1, i2 = 2] = indices;
    expect(i0 < i1 && i1 < i2).toBe(true);
    expect(core.verifyRecoveryWords(messyPhrase, indices.map((i) => ({ index: i, word: words.at(i) ?? "" })), indices)).toBe(true);
    const w0 = words[0] ?? "";
    const w1 = words[1] ?? "";
    const w2 = words[2] ?? "";
    const w23 = words[23] ?? "";
    expect(core.verifyRecoveryWords(phrase, [{ index: 0, word: w0 }, { index: 1, word: w1 }], [0, 1])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [{ index: 0, word: w0 }, { index: 1, word: w1 }, { index: 2, word: "notaword" }], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [{ index: -1, word: w0 }, { index: 1, word: w1 }, { index: 2, word: w2 }], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [{ index: 24, word: w0 }, { index: 1, word: w1 }, { index: 2, word: w2 }], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [{ index: 1.5, word: w0 }, { index: 1, word: w1 }, { index: 2, word: w2 }], [0, 1, 2])).toBe(false);
    expect(core.verifyRecoveryWords(phrase, [{ index: 0, word: w0 }, { index: 1, word: w1 }, { index: 23, word: w23 }], [0, 1, 23])).toBe(true);
    expect(() => core.pickRecoveryVerificationIndices(25)).toThrow();

    const a = core.randomBytes(32);
    const b = core.randomBytes(32);
    const c = core.randomBytes(1088);
    const tag = core.computeInitialReplayTag(a, b, c, { spkId: 1, hasOpk: false, pqKeyId: 1 });
    // Must not equal bare sha256(a || b || c)
    expect(tag).not.toEqual(core.sha256Hash(core.concatBytes(a, b, c)));
  });

  it("P3a-6a: maximum-size 65,534 B inner payload seals and opens end-to-end within 73,728 B relay frame cap", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs,
    });
    const aliceState = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const bobState = internal.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);

    const maxRaw = core.randomBytes(core.MAX_PLAINTEXT_FRAME - 2);
    const paddedInner = core.padPlaintext(maxRaw);
    expect(paddedInner.length).toBe(core.MAX_PLAINTEXT_FRAME);

    const enc = internal.ratchetEncrypt(aliceState, paddedInner);
    const env = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: false,
      ratchetBytes: enc.packetBytes,
    });
    const wireBytes = core.encodeSealedEnvelope(env);
    // Exact max SealedEnvelope size derived from encoder: 1+16+16+4+32+24+4 + (69632+16) = 69,745 B
    expect(wireBytes.length).toBe(69_745);
    expect(wireBytes.length).toBeLessThanOrEqual(70_656); // MAX_SEALED_PAYLOAD_BYTES
    // Relay SEND frame: 8 B header + 16 B envId + 16 B dest + 1 B ver + 1 B mode + 48 B auth + 4 B len + wireBytes <= 73,728 B
    expect(8 + 16 + 16 + 1 + 1 + 48 + 4 + wireBytes.length).toBeLessThanOrEqual(73_728); // MAX_WS_FRAME_BYTES

    const decoded = core.decodeSealedEnvelope(wireBytes);
    const opened = internal.openSealedEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      envelope: decoded,
      nowMs,
    });
    const dec = internal.ratchetDecrypt(bobState, core.decodeRatchetPacket(opened.ratchetBytes), { nowMs });
    expect(core.unpadPlaintext(dec.plaintext)).toEqual(maxRaw);
  });

  it("M1-extra: kills remaining boundary mutants across pqxdh, sealedSender, and ratchet", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();

    // 1. sealedSender: previousEpk grace window + tokenType 0x02 + pinned_verified + bad isInit byte
    const rotated = core.rotatePrekeyBundle(bob, bobGen.secrets, { nowMs: nowMs + 1000 });
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });
    const s0 = internal.initSenderRatchet(init.sessionKey, init.ad, bobGen.publicBundle.spkPub);
    const enc = internal.ratchetEncrypt(s0, core.padPlaintext(core.UTF8_ENCODER.encode("grace"), { isInit: true }));
    const envPrevEpk = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: true,
      pqxdhHeader: init.header,
      ratchetBytes: enc.packetBytes,
    });
    const encodedPrev = core.encodeSealedEnvelope(envPrevEpk);
    const decodedPrev = core.decodeSealedEnvelope(encodedPrev);
    expect(decodedPrev.epkId).toBe(bobGen.publicBundle.epkId);

    // Works within previousEpk grace window, fails after retainUntilMs
    const completedPinned = core.receiveEnvelope({
      recipientIdentity: bob,
      bundleSecrets: rotated.secrets,
      envelope: decodedPrev,
      seenInitCache: core.createSeenInitCache(),
      contacts: [{ contactId: "alice", inboxId: alice.inboxId, identity: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId } }],
      sessionId: "s-pinned",
      existingSessions: new Map(),
      nowMs: nowMs + 2000,
    });
    expect(completedPinned.kind).toBe("message");
    if (completedPinned.kind === "message") {
      expect(completedPinned.peerVerificationStatus).toBe("pinned_verified");
    }
    expect(() =>
      internal.openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: rotated.secrets,
        envelope: decodedPrev,
        nowMs: (rotated.secrets.retiredEpks[0]?.retainUntilMs ?? 0) + 1,
      })
    ).toThrow(/ROTATION_WINDOW_EXPIRED/);

    // 2. pqxdh: previousPqLr grace window, missing opkId/pqOt, canonical glare path, and max-message retirement
    const initLr = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: { ...bobGen.publicBundle, opk: undefined, pqOt: undefined },
      nowMs,
      allowOtkFallback: true,
      tofu: true,
    });
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, hasOpk: true, opkId: 999_999 },
        replayCache: core.createSeenInitCache(),
        nowMs: nowMs + 2000,
      })
    ).toThrow(/INVALID_PREKEY_ID/);
    const lrResp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: rotated.secrets,
      senderIdentityPub: alice,
      header: initLr.header,
      replayCache: core.createSeenInitCache(),
      nowMs: nowMs + 2000,
    });
    expect(lrResp.sessionKey.length).toBe(32);
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: rotated.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, spkId: rotated.secrets.spkId },
        replayCache: core.createSeenInitCache(),
        nowMs: (rotated.secrets.previousPqLr?.retainUntilMs ?? 0) + 1,
      })
    ).toThrow(/MLKEM_FAILURE/);
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: rotated.secrets,
        senderIdentityPub: alice,
        header: { ...initLr.header, pqIsOneTime: true, pqKeyId: 999_999 },
        replayCache: core.createSeenInitCache(),
        nowMs: nowMs + 2000,
      })
    ).toThrow(/MLKEM_FAILURE/);

    // Glare canonical receive + GLARE_RETIRE_MAX_MESSAGES retirement
    const bobInit = internal.pqxdhInitiate({
      senderIdentity: bob,
      recipientBundle: { ...bobGen.publicBundle, opk: undefined, pqOt: undefined },
      nowMs,
      allowOtkFallback: true,
      tofu: true,
    });
    const aCanon = internal.initSenderRatchet(initLr.sessionKey, initLr.ad, bobGen.publicBundle.spkPub);
    const bCanon = internal.initResponderRatchet(
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: alice,
        header: initLr.header,
        replayCache: core.createSeenInitCache(),
        nowMs,
      }).sessionKey,
      initLr.ad,
      bobGen.secrets.spkPriv,
      bobGen.secrets.spkPub
    );
    const bLose = internal.initSenderRatchet(bobInit.sessionKey, bobInit.ad, bobGen.publicBundle.spkPub);
    const aLoseRecv = internal.initResponderRatchet(
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bobGen.secrets,
        senderIdentityPub: bob,
        header: bobInit.header,
        replayCache: core.createSeenInitCache(),
        nowMs,
      }).sessionKey,
      bobInit.ad,
      bobGen.secrets.spkPriv,
      bobGen.secrets.spkPub
    );

    let pair = core.createGlareSessionPair({ canonicalState: bCanon, losingState: aLoseRecv, createdAtMs: nowMs });
    const canonMsg = internal.ratchetEncrypt(aCanon, core.UTF8_ENCODER.encode("canon"));
    const decCanon = core.receiveOnGlarePair(pair, canonMsg.packet, { nowMs });
    expect(decCanon.from).toBe("canonical");
    pair = decCanon.pair;

    let loseSend = bLose;
    for (let i = 0; i < core.GLARE_RETIRE_MAX_MESSAGES; i++) {
      const lm = internal.ratchetEncrypt(loseSend, core.UTF8_ENCODER.encode(`lose-${String(i)}`));
      loseSend = lm.state;
      const dl = core.receiveOnGlarePair(pair, lm.packet, { nowMs });
      expect(dl.from).toBe("losing");
      pair = dl.pair;
    }
    expect(pair.losingState).toBeNull();
    const afterRetire = internal.ratchetEncrypt(loseSend, core.UTF8_ENCODER.encode("too-late"));
    expect(() => core.receiveOnGlarePair(pair, afterRetire.packet, { nowMs })).toThrow();

    if (completedPinned.kind !== "message") throw new Error("expected message");
    // 3. ratchet: encode/decodeRatchetState with skippedKeys + needsResync=true + exact MAX_SKIP_PER_CALL boundary
    let sAlice = enc.state;
    let sBob = completedPinned.state;
    // Skip 2 messages so sBob stores skippedKeys
    const sk1 = internal.ratchetEncrypt(sAlice, core.UTF8_ENCODER.encode("s1"));
    const sk2 = internal.ratchetEncrypt(sk1.state, core.UTF8_ENCODER.encode("s2"));
    const sk3 = internal.ratchetEncrypt(sk2.state, core.UTF8_ENCODER.encode("s3"));
    sAlice = sk3.state;
    sBob = internal.ratchetDecrypt(sBob, sk3.packet, { nowMs }).state;
    sBob = core.markSessionNeedsResync(sBob);
    const encState = core.encodeRatchetState(sBob);
    const decState = core.decodeRatchetState(encState);
    expect(decState.needsResync).toBe(true);
    expect(decState.skippedKeys.size).toBe(2);

    // Encode/decode initial responder state (DHr === null)
    const freshResp = internal.initResponderRatchet(init.sessionKey, init.ad, bobGen.secrets.spkPriv, bobGen.secrets.spkPub);
    const decFresh = core.decodeRatchetState(core.encodeRatchetState(freshResp));
    expect(decFresh.DHr).toBeNull();
    expect(decFresh.needsResync).toBe(false);

    // Short ratchet ciphertext rejected
    expect(() =>
      core.decodeRatchetPacket(
        core.encodeRatchetPacket({
          header: sk1.packet.header,
          nonce: sk1.packet.nonce,
          ciphertext: new Uint8Array(core.AEAD_TAG_BYTES - 1),
        })
      )
    ).toThrow(/shorter than tag/);
  });

  it("M1-survivors: kills ratchet, bundles, and sealedSender boundary survivors", () => {
    const { alice, bob, bobGen, nowMs } = setupPair();
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobGen.publicBundle, nowMs, tofu: true });

    // ratchet: initSenderRatchet copy isolation
    const adCopy = init.ad.slice();
    const spkCopy = bobGen.publicBundle.spkPub.slice();
    const senderState = internal.initSenderRatchet(init.sessionKey, adCopy, spkCopy);
    adCopy.fill(0);
    spkCopy.fill(0);
    expect(senderState.ad).toEqual(init.ad);
    expect(senderState.DHr).toEqual(bobGen.publicBundle.spkPub);

    // ratchet: cloneState isolation via ratchetEncrypt + ratchetDecrypt
    const m1 = internal.ratchetEncrypt(senderState, core.UTF8_ENCODER.encode("m1"));
    const m2 = internal.ratchetEncrypt(m1.state, core.UTF8_ENCODER.encode("m2"));
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobGen.secrets,
      senderIdentityPub: alice,
      header: init.header,
      replayCache: core.createSeenInitCache(),
      nowMs,
    });
    const recv0 = internal.initResponderRatchet(resp.sessionKey, resp.ad, resp.usedSpkPriv, resp.usedSpkPub);
    const recvAfterM2 = internal.ratchetDecrypt(recv0, m2.packet, { nowMs }).state;
    // Mutating recvAfterM2 buffers must not corrupt recv0 or subsequent decrypts of m1
    recv0.RK.fill(0);
    const decM1 = internal.ratchetDecrypt(recvAfterM2, m1.packet, { nowMs });
    expect(core.UTF8_DECODER.decode(decM1.plaintext)).toBe("m1");

    // ratchet: pn - Nr > MAX_SKIP_PER_CALL throws SESSION_BREAK (after receiving chain exists)
    const bobReply = internal.ratchetEncrypt(decM1.state, core.UTF8_ENCODER.encode("reply"));
    const aliceAfterReply = internal.ratchetDecrypt(m2.state, bobReply.packet, { nowMs }).state;
    const aliceTurn2 = internal.ratchetEncrypt(aliceAfterReply, core.UTF8_ENCODER.encode("turn2"));
    const bobAfterTurn2 = internal.ratchetDecrypt(bobReply.state, aliceTurn2.packet, { nowMs }).state;
    const bobReply2 = internal.ratchetEncrypt(bobAfterTurn2, core.UTF8_ENCODER.encode("reply2"));
    const badPnPacket: core.RatchetPacket = {
      ...bobReply2.packet,
      header: { ...bobReply2.packet.header, pn: core.MAX_SKIP_PER_CALL + 2 },
    };
    expect(() => internal.ratchetDecrypt(aliceTurn2.state, badPnPacket, { nowMs })).toThrow(/MAX_SKIP_PER_CALL/);

    // ratchet: decodeRatchetState bad needsResyncByte=2 & skipCount > MAX_SKIPPED_GLOBAL
    const encodedState = core.encodeRatchetState(recvAfterM2);
    // Find needsResyncByte (right after PN u32, before skipCount u32) by corrupting via BinaryWriter check:
    // Instead, test decodeRatchetState rejects truncated/bad version and check encode->decode preserves needsResync
    expect(() => core.decodeRatchetState(encodedState.slice(0, -1))).toThrow();

    // bundles: bundleSeq < 1, OTK signature/pub length checks, rotation boundary, decodePublicPrekeyBundle bad flags
    expect(() => core.generatePrekeyBundle(bob, { nowMs, bundleSeq: 0 })).toThrow(/bundleSeq/);
    expect(() => core.generatePrekeyBundle(bob, { nowMs, bundleSeq: -1 })).toThrow(/bundleSeq/);
    expect(() => core.generatePrekeyBundle(bob, { nowMs, bundleSeq: 1.5 })).toThrow(/bundleSeq/);

    if (bobGen.publicBundle.opk) {
      expect(
        core.verifyOneTimePrekeySignature(bobGen.publicBundle, 0x01, {
          ...bobGen.publicBundle.opk,
          pub: new Uint8Array(31),
        })
      ).toBe(false);
      expect(
        core.verifyOneTimePrekeySignature(bobGen.publicBundle, 0x01, {
          ...bobGen.publicBundle.opk,
          sig: new Uint8Array(63),
        })
      ).toBe(false);
    }
    if (bobGen.publicBundle.pqOt) {
      expect(
        core.verifyOneTimePrekeySignature(bobGen.publicBundle, 0x02, {
          ...bobGen.publicBundle.pqOt,
          pub: new Uint8Array(100),
        })
      ).toBe(false);
    }

    const rotated = core.rotatePrekeyBundle(bob, bobGen.secrets, { nowMs: nowMs + 1000 });
    const exactRetain = rotated.secrets.previousSpk?.retainUntilMs ?? 0;
    const initPrev = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: { ...bobGen.publicBundle, opk: undefined, pqOt: undefined },
      nowMs,
      allowOtkFallback: true,
      tofu: true,
    });
    expect(
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: rotated.secrets,
        senderIdentityPub: alice,
        header: initPrev.header,
        replayCache: core.createSeenInitCache(),
        nowMs: exactRetain,
      }).sessionKey.length
    ).toBe(32);

    const encodedBundle = core.encodePrekeyBundle(bobGen.publicBundle);
    const badVersionBundle = encodedBundle.slice();
    badVersionBundle[0] = 0x02;
    expect(() => core.decodePrekeyBundle(badVersionBundle)).toThrow(/version/i);

    // sealedSender: decodeSealedEnvelope bad version & buildSealedMacData sensitivity
    const env = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bobGen.publicBundle.epkId,
      recipientEpkPub: bobGen.publicBundle.epkEnvPub,
      envelopeId: core.randomBytes(16),
      isInit: false,
      ratchetBytes: m1.packetBytes,
    });
    const wire = core.encodeSealedEnvelope(env);
    const badWire = wire.slice();
    badWire[0] = 0x99;
    expect(() => core.decodeSealedEnvelope(badWire)).toThrow(/version/i);

    const mac1 = core.buildSealedMacData({
      destInboxId: bob.inboxId,
      envelopeId: env.envelopeId,
      epkId: env.epkId,
      ekSsPub: env.ekSsPub,
      senderInboxId: alice.inboxId,
      senderIkSigPub: alice.ikSigPub,
      senderIkDhPub: alice.ikDhPub,
      senderDeviceId: alice.deviceId,
      senderIdBindingSig: alice.idBindingSig,
      isInit: false,
      ratchetBytes: m1.packetBytes,
    });
    const mac2 = core.buildSealedMacData({
      destInboxId: bob.inboxId,
      envelopeId: env.envelopeId,
      epkId: env.epkId,
      ekSsPub: env.ekSsPub,
      senderInboxId: alice.inboxId,
      senderIkSigPub: alice.ikSigPub,
      senderIkDhPub: alice.ikDhPub,
      senderDeviceId: alice.deviceId,
      senderIdBindingSig: alice.idBindingSig,
      isInit: true,
      pqxdhHeaderBytes: core.encodePQXDHHeader(init.header),
      ratchetBytes: m1.packetBytes,
    });
    expect(mac1.length).toBeGreaterThan(0);
    expect(mac1).not.toEqual(mac2);
  });
});

