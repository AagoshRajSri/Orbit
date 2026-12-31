import { describe, expect, it } from "vitest";
import * as core from "../src/index.js";
import * as internal from "../src/internal.js";

const encodeUtf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("Master Prompt V2 §6.8 & P1 Spec Regression Tests (Tests-First)", () => {
  it("§6.8 #1: pqxdh_blocks_changed_identity_key_until_verified", () => {
    const aliceSeed = core.generateMasterSeed();
    const bobSeed1 = core.generateMasterSeed();
    const bobSeed2 = core.generateMasterSeed();

    const alice = core.deriveLongTermIdentity(aliceSeed);
    const bob1 = core.deriveLongTermIdentity(bobSeed1);
    const bob2 = core.deriveLongTermIdentity(bobSeed2);

    const bundle1 = core.generatePrekeyBundle(bob1, { nowMs: 1_000_000 });
    const bundle2 = core.generatePrekeyBundle(bob2, { nowMs: 1_000_000 });

    // Pinned contact matches bundle1
    const okInit = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: bundle1.publicBundle,
      expectedIdentity: { ikSigPub: bob1.ikSigPub, ikDhPub: bob1.ikDhPub, deviceId: bob1.deviceId },
      expectedInboxId: bob1.inboxId,
      nowMs: 1_000_000,
    });
    expect(okInit.sessionKey.length).toBe(32);

    // Identity changed -> must hard block KEY_CHANGED
    expect(() =>
      internal.pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: bundle2.publicBundle,
        expectedIdentity: { ikSigPub: bob1.ikSigPub, ikDhPub: bob1.ikDhPub, deviceId: bob1.deviceId },
        expectedInboxId: bob1.inboxId,
        nowMs: 1_000_000,
      })
    ).toThrowError(core.OrbitCryptoError);

    try {
      internal.pqxdhInitiate({
        senderIdentity: alice,
        recipientBundle: bundle2.publicBundle,
        expectedIdentity: { ikSigPub: bob1.ikSigPub, ikDhPub: bob1.ikDhPub, deviceId: bob1.deviceId },
        expectedInboxId: bob1.inboxId,
        nowMs: 1_000_000,
      });
    } catch (err) {
      expect((err as core.OrbitCryptoError).code).toBe("KEY_CHANGED");
    }
  });

  it("§6.8 #2 & Spec Fix #2: pqxdh_rejects_replayed_initial_message_even_without_opk + partitioned cache flood", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bundle = core.generatePrekeyBundle(bob, { numOpks: 0, numPqOt: 0, nowMs: 1_000_000 });

    const replayCache = new core.PartitionedReplayCache({ maxTagsPerSpk: 3 });

    const init = internal.pqxdhInitiate({
      senderIdentity: alice,
      recipientBundle: bundle.publicBundle,
      nowMs: 1_000_000,
      tofu: true,
    });
    expect(init.header.hasOpk).toBe(false);
    expect(init.header.pqIsOneTime).toBe(false);

    // First response succeeds & records tag in spkId partition
    const resp1 = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bundle.secrets,
      senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
      header: init.header,
      replayCache,
      nowMs: 1_000_000,
    });
    expect(resp1.sessionKey).toEqual(init.sessionKey);
    replayCache.commit(init.header.spkId, resp1.initTag, { sessionId: "s1", identityHash: "id1" });

    // Replay of identical initial message without OPK must fail INITIAL_REPLAY_DETECTED
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bundle.secrets,
        senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
        header: init.header,
        replayCache,
        nowMs: 1_000_000,
      })
    ).toThrowError(/INITIAL_REPLAY_DETECTED|replay/i);

    // Flood test: fill remaining capacity (2 more -> total 3), then 4th MUST reject INIT_CACHE_FULL without evicting #1!
    for (let i = 0; i < 2; i++) {
      const m = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bundle.publicBundle, nowMs: 1_000_000, tofu: true });
      const r = internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bundle.secrets,
        senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
        header: m.header,
        replayCache,
        nowMs: 1_000_000,
      });
      replayCache.commit(m.header.spkId, r.initTag, { sessionId: `s-${String(i)}`, identityHash: "id1" });
    }

    const overflowInit = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bundle.publicBundle, nowMs: 1_000_000, tofu: true });
    expect(() =>
      internal.pqxdhRespond({
        recipientIdentity: bob,
        bundleSecrets: bundle.secrets,
        senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
        header: overflowInit.header,
        replayCache,
        nowMs: 1_000_000,
      })
    ).toThrowError(/INIT_CACHE_FULL/);

    // Partition drop when SPK expires
    replayCache.dropPartition(bundle.publicBundle.spkId);
    expect(replayCache.has(bundle.publicBundle.spkId, resp1.initTag)).toBe(false);
  });

  it("§6.8 #3: pqxdh_and_ratchet_fail_aead_if_sender_or_receiver_identity_swapped", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const mallory = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bobBundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });

    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bobBundle.publicBundle, nowMs: 1_000_000, tofu: true });
    const senderSession = internal.initSenderRatchet(init.sessionKey, init.ad, bobBundle.publicBundle.spkPub);
    const { packet } = internal.ratchetEncrypt(senderSession, encodeUtf8("secret"));

    // Responder derives under swapped sender identity (Mallory instead of Alice) -> AD mismatch -> AEAD fails!
    const badResp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bobBundle.secrets,
      senderIdentityPub: { ikSigPub: mallory.ikSigPub, ikDhPub: mallory.ikDhPub, deviceId: mallory.deviceId },
      header: init.header,
      replayCache: new core.PartitionedReplayCache(),
      nowMs: 1_000_000,
    });
    expect(badResp.ad).not.toEqual(init.ad);
    const badBobSession = internal.initResponderRatchet(badResp.sessionKey, badResp.ad, bobBundle.secrets.spkPriv, bobBundle.secrets.spkPub);
    expect(() => internal.ratchetDecrypt(badBobSession, packet)).toThrowError(core.OrbitCryptoError);
  });

  it("§6.8 #4: bundle_rejects_missing_or_unbound_id_binding_signature", () => {
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const mallory = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });

    // Replace idBindingSig with corrupted bytes
    const tampered = {
      ...bundle.publicBundle,
      idBindingSig: new Uint8Array(64).fill(0x42),
    };
    expect(() => {
      core.verifyPrekeyBundle(tampered, 1_000_000);
    }).toThrowError(core.OrbitCryptoError);

    // Swap ikDhPub to Mallory's while keeping Bob's ikSigPub
    const substituted = {
      ...bundle.publicBundle,
      ikDhPub: mallory.ikDhPub,
    };
    expect(() => {
      core.verifyPrekeyBundle(substituted, 1_000_000);
    }).toThrowError(core.OrbitCryptoError);
  });

  it("§6.8 #5: binary_codec_zero_json_and_canonical_aad_vector_match", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const ad = core.buildAssociatedData(
      { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
      { ikSigPub: bob.ikSigPub, ikDhPub: bob.ikDhPub, deviceId: bob.deviceId }
    );
    expect(new TextDecoder().decode(ad.slice(0, 11))).toBe("Orbit-AD-v1");
    expect(ad.at(11)).toBe(core.PROTOCOL_VERSION);
    expect(() => {
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(ad));
    }).toThrow();
    expect(ad.length).toBe(11 + 1 + 2 + 32 + 32 + 4 + 32 + 32 + 4);
  });

  it("§6.8 #6: ratchet_state_unchanged_on_tampered_ciphertext_or_header", () => {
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

    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bundle.publicBundle.spkPub);
    const b0 = internal.initResponderRatchet(resp.sessionKey, resp.ad, bundle.secrets.spkPriv, bundle.secrets.spkPub);
    const snapshot = core.encodeRatchetState(b0);

    const { packet } = internal.ratchetEncrypt(a0, encodeUtf8("hello"));
    const tampered = {
      ...packet,
      ciphertext: packet.ciphertext.map((v, idx) => (idx === 0 ? v ^ 0xff : v)),
    };

    expect(() => internal.ratchetDecrypt(b0, tampered)).toThrowError(core.OrbitCryptoError);
    // Original state must remain bit-for-bit identical!
    expect(core.encodeRatchetState(b0)).toEqual(snapshot);
  });

  it("§6.8 #7: ratchet_handles_initial_message_with_nonzero_pn_without_crash", () => {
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

    const a0 = internal.initSenderRatchet(init.sessionKey, init.ad, bundle.publicBundle.spkPub);
    const b0 = internal.initResponderRatchet(resp.sessionKey, resp.ad, bundle.secrets.spkPriv, bundle.secrets.spkPub);
    const { packet } = internal.ratchetEncrypt(a0, encodeUtf8("first"));
    const spoofedPn = {
      ...packet,
      header: { ...packet.header, pn: 5 },
    };

    try {
      internal.ratchetDecrypt(b0, spoofedPn);
      expect.unreachable("Expected rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(core.OrbitCryptoError);
      expect((err as core.OrbitCryptoError).code).toMatch(/INVALID_PN|AEAD_FAILED/);
    }
  });

  it("§6.8 #8 & Spec Fix #1: ratchet_rejects_stale_counter_evicts_at_cap_and_signals_SESSION_BREAK", () => {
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

    let a = internal.initSenderRatchet(init.sessionKey, init.ad, bundle.publicBundle.spkPub);
    let b = internal.initResponderRatchet(resp.sessionKey, resp.ad, bundle.secrets.spkPriv, bundle.secrets.spkPub);

    const enc0 = internal.ratchetEncrypt(a, encodeUtf8("m0"));
    a = enc0.state;
    const enc1 = internal.ratchetEncrypt(a, encodeUtf8("m1"));
    a = enc1.state;

    // Receive m0, m1 in order -> Nr = 2
    b = internal.ratchetDecrypt(b, enc0.packet).state;
    b = internal.ratchetDecrypt(b, enc1.packet).state;

    // Replay m0 (n=0 < Nr=2, not in skipped) -> explicit STALE_OR_REPLAYED_COUNTER
    try {
      internal.ratchetDecrypt(b, enc0.packet);
      expect.unreachable("Should reject stale counter");
    } catch (err) {
      expect((err as core.OrbitCryptoError).code).toBe("STALE_OR_REPLAYED_COUNTER");
    }

    // Advance Alice 105 messages without delivery -> gap > MAX_SKIP_PER_CALL (100) -> explicit SESSION_BREAK
    for (let i = 0; i < 105; i++) {
      a = internal.ratchetEncrypt(a, encodeUtf8(`lost-${String(i)}`)).state;
    }
    const afterGap = internal.ratchetEncrypt(a, encodeUtf8("after-gap")).packet;
    try {
      internal.ratchetDecrypt(b, afterGap);
      expect.unreachable("Expected SESSION_BREAK");
    } catch (err) {
      expect((err as core.OrbitCryptoError).code).toBe("SESSION_BREAK");
    }
  });

  it("§6.8 #9 & Seed Isolation: zeroizes temp keys & exposes NO seed derivation path for prekeys/ratchet", () => {
    // Verify no seed derivation exports exist for SPK, OPK, EPK, PQ prekeys, ephemerals, or Ratchet keys
    const exportedKeys = Object.keys(core);
    for (const k of exportedKeys) {
      expect(k.toLowerCase()).not.toMatch(/derive.*(prekey|spk|opk|epk|pq(?:pk|lr|ot)|ephemeral|ratchet)/);
      expect(k.toLowerCase()).not.toMatch(/seed.*(prekey|spk|opk|epk|pq(?:pk|lr|ot)|ephemeral|ratchet)/);
    }

    const phrase = core.generateRecoveryPhrase();
    const words = phrase.split(" ");
    expect(words.length).toBe(24);
    expect(core.validateRecoveryPhrase(phrase)).toBe(true);

    // Onboarding 3-word verification requirement
    const indices = core.pickRecoveryVerificationIndices(3);
    expect(indices.length).toBe(3);
    expect(new Set(indices).size).toBe(3);
    const checks = indices.map((idx) => ({ index: idx, word: words.at(idx) ?? "" }));
    expect(core.verifyRecoveryWords(phrase, checks, indices)).toBe(true);
    expect(
      core.verifyRecoveryWords(phrase, checks.map((c, pos) => (pos === 0 ? { ...c, word: "wrongword" } : c)), indices)
    ).toBe(false);

    const seed = core.mnemonicToMasterSeed(phrase);

    // Derive twice -> identical long-term IDs; bump inboxEpoch -> rotates inbox without changing IK
    const id0 = core.deriveLongTermIdentity(seed, { inboxEpoch: 0 });
    const id0Again = core.deriveLongTermIdentity(seed, { inboxEpoch: 0 });
    const id1 = core.deriveLongTermIdentity(seed, { inboxEpoch: 1 });
    expect(id0.ikSigPub).toEqual(id0Again.ikSigPub);
    expect(id0.inboxId).toEqual(id0Again.inboxId);
    expect(id1.ikSigPub).toEqual(id0.ikSigPub);
    expect(id1.ikDhPub).toEqual(id0.ikDhPub);
    expect(id1.inboxId).not.toEqual(id0.inboxId);
    expect(id1.receiveSecret).not.toEqual(id0.receiveSecret);

    // Random prekey bundles from same identity must always be distinct (never deterministic from seed)
    const bA = core.generatePrekeyBundle(id0);
    const bB = core.generatePrekeyBundle(id0);
    expect(bA.publicBundle.spkPub).not.toEqual(bB.publicBundle.spkPub);
    expect(bA.publicBundle.epkEnvPub).not.toEqual(bB.publicBundle.epkEnvPub);
    expect(bA.publicBundle.pqLrPub).not.toEqual(bB.publicBundle.pqLrPub);

    // Zeroize helper scrubs array
    const buf = new Uint8Array([1, 2, 3, 4]);
    core.zeroize(buf);
    expect(buf).toEqual(new Uint8Array(4));
  });

  it("§6.8 #10: bundle_enforces_spk_expiry_retains_prev_and_uses_last_resort_pq", () => {
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const t0 = 1_700_000_000_000;
    const bundle1 = core.generatePrekeyBundle(bob, { numOpks: 0, numPqOt: 0, nowMs: t0 });

    // Expires after 14d (BUNDLE_VALIDITY_MS) + 5min clock skew
    const afterExpiry = t0 + core.BUNDLE_VALIDITY_MS + core.CLOCK_SKEW_TOLERANCE_MS + 1000;
    expect(() => {
      core.verifyPrekeyBundle(bundle1.publicBundle, afterExpiry);
    }).toThrowError(/BUNDLE_EXPIRED/);

    // Rotate bundle at t0 + 7d -> keeps previous SPK & EPK secrets for 7d grace window
    const tRotate = t0 + core.SPK_ROTATION_INTERVAL_MS;
    const bundle2 = core.rotatePrekeyBundle(bob, bundle1.secrets, { nowMs: tRotate });
    expect(bundle2.secrets.previousSpk?.spkId).toBe(bundle1.publicBundle.spkId);
    expect(bundle2.secrets.previousEpk?.epkId).toBe(bundle1.publicBundle.epkId);

    // Alice using bundle1 shortly after rotation still succeeds on Bob's rotated secrets (grace retention)
    const init = internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: bundle1.publicBundle, nowMs: t0, tofu: true });
    const resp = internal.pqxdhRespond({
      recipientIdentity: bob,
      bundleSecrets: bundle2.secrets,
      senderIdentityPub: { ikSigPub: alice.ikSigPub, ikDhPub: alice.ikDhPub, deviceId: alice.deviceId },
      header: init.header,
      replayCache: new core.PartitionedReplayCache(),
      nowMs: tRotate + 1000,
    });
    expect(resp.sessionKey).toEqual(init.sessionKey);
  });

  it("§6.8 #12: pqxdh_fails_closed_on_mlkem_error_never_falls_back_classical", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });

    // Corrupt last-resort ML-KEM-768 public key -> must throw MLKEM_FAILURE, never classical fallback
    const badPqBundle = {
      ...bundle.publicBundle,
      pqLrPub: new Uint8Array(100), // wrong length
    };
    expect(() => internal.pqxdhInitiate({ senderIdentity: alice, recipientBundle: badPqBundle, nowMs: 1_000_000, tofu: true })).toThrowError(
      core.OrbitCryptoError
    );
  });

  it("§6.8 #13 & Spec Fix #3: sealed_sender_hides_sender_uses_rotating_epk_env_and_isolates_ik_dh", () => {
    const alice = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bob = core.deriveLongTermIdentity(core.generateMasterSeed());
    const bundle = core.generatePrekeyBundle(bob, { nowMs: 1_000_000 });
    const envelopeId = new Uint8Array(16).fill(0xab);
    const ratchetBytes = encodeUtf8("opaque-ratchet-packet-placeholder");

    const sealed = internal.sealEnvelope({
      senderIdentity: alice,
      recipientIdentity: bob,
      recipientInboxId: bob.inboxId,
      recipientEpkId: bundle.publicBundle.epkId,
      recipientEpkPub: bundle.publicBundle.epkEnvPub,
      envelopeId,
      isInit: false,
      ratchetBytes,
    });

    // Wire shell contains epkId, destInboxId, envelopeId, NOT alice.inboxId or alice.ikSigPub
    expect(sealed.destInboxId).toEqual(bob.inboxId);
    expect(sealed.epkId).toBe(bundle.publicBundle.epkId);

    // Recipient opens using bundle secrets (EPK_env)
    const opened = internal.openSealedEnvelope({
      recipientIdentity: bob,
      bundleSecrets: bundle.secrets,
      envelope: sealed,
      nowMs: 1_000_000,
    });
    expect(opened.senderInboxId).toEqual(alice.inboxId);
    expect(opened.senderIkSigPub).toEqual(alice.ikSigPub);
    expect(opened.ratchetBytes).toEqual(ratchetBytes);

    // If Bob's EPK_env expires past 7d grace window & is pruned -> old outer box fails cleanly (ROTATION_WINDOW_EXPIRED), even though Bob still has his IK_dh!
    const rotated1 = core.rotatePrekeyBundle(bob, bundle.secrets, { nowMs: 1_000_000 + core.SPK_ROTATION_INTERVAL_MS });
    const rotated2 = core.rotatePrekeyBundle(bob, rotated1.secrets, { nowMs: 1_000_000 + 3 * core.SPK_ROTATION_INTERVAL_MS });
    expect(() =>
      internal.openSealedEnvelope({
        recipientIdentity: bob,
        bundleSecrets: rotated2.secrets,
        envelope: sealed,
      })
    ).toThrowError(/ROTATION_WINDOW_EXPIRED/);
  });

  it("Spec Fix #4: Delivery receipt user setting & outbox retry decoupling", () => {
    const targetId = new Uint8Array(16).fill(0x77);
    const textPayload = core.encodeTextPayload("hi there", 1_700_000_000_000);
    const receiptPayload = core.encodeDeliveryReceiptPayload(targetId, 1_700_000_000_500);

    // Padding bucket sizes
    const paddedText = core.padPlaintext(textPayload);
    const paddedReceipt = core.padPlaintext(receiptPayload);
    expect(paddedText.length).toBe(256);
    expect(paddedReceipt.length).toBe(256);

    const decodedReceipt = core.decodeInnerPayload(core.unpadPlaintext(paddedReceipt));
    expect(decodedReceipt.type).toBe("DELIVERY_RECEIPT");

    // Receipt must only be generated for TEXT messages AND when sendDeliveryReceipts is true
    expect(core.shouldEmitDeliveryReceipt({ type: "TEXT", sendDeliveryReceipts: true })).toBe(true);
    expect(core.shouldEmitDeliveryReceipt({ type: "TEXT", sendDeliveryReceipts: false })).toBe(false);
    expect(core.shouldEmitDeliveryReceipt({ type: "DELIVERY_RECEIPT", sendDeliveryReceipts: true })).toBe(false);
  });

  it("Spec §5: Enforces MAX_SKIPPED_GLOBAL=1000 FIFO eviction and 7d skipped-key TTL expiry", () => {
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

    let a = internal.initSenderRatchet(init.sessionKey, init.ad, bundle.publicBundle.spkPub);
    let b = internal.initResponderRatchet(resp.sessionKey, resp.ad, bundle.secrets.spkPriv, bundle.secrets.spkPub);

    // Trigger 11 turns skipping 95 keys per turn -> accumulates 1045 skipped keys -> capped cleanly at 1000!
    let earliestPacket: core.RatchetPacket | null = null;
    for (let turn = 0; turn < 11; turn++) {
      const skippedMsgs: core.RatchetPacket[] = [];
      for (let i = 0; i < 95; i++) {
        const enc = internal.ratchetEncrypt(a, encodeUtf8(`t${String(turn)}-${String(i)}`));
        a = enc.state;
        skippedMsgs.push(enc.packet);
      }
      earliestPacket ??= skippedMsgs[0] ?? null;
      const delivered = internal.ratchetEncrypt(a, encodeUtf8(`deliver-${String(turn)}`));
      a = delivered.state;

      const decB = internal.ratchetDecrypt(b, delivered.packet, { nowMs: 1_000_000 + turn * 1000 });
      b = decB.state;

      // Bob responds to advance DH ratchet turn
      const bReply = internal.ratchetEncrypt(b, encodeUtf8(`reply-${String(turn)}`));
      b = bReply.state;
      a = internal.ratchetDecrypt(a, bReply.packet, { nowMs: 1_000_000 + turn * 1000 }).state;
    }

    expect(b.skippedKeys.size).toBe(core.MAX_SKIPPED_GLOBAL);
    // Earliest skipped key (turn 0, n=0) was evicted at global cap -> rejects cleanly!
    expect(earliestPacket).not.toBeNull();
    if (earliestPacket) {
      expect(() => internal.ratchetDecrypt(b, earliestPacket, { nowMs: 1_020_000 })).toThrowError(core.OrbitCryptoError);
    }

    // Advance clock > SKIPPED_KEY_TTL_MS (7d) + decrypt one more packet -> expired skipped keys pruned to 0!
    const finalMsg = internal.ratchetEncrypt(a, encodeUtf8("after-ttl"));
    const afterTtl = internal.ratchetDecrypt(b, finalMsg.packet, {
      nowMs: 1_000_000 + core.SKIPPED_KEY_TTL_MS + 100_000,
    });
    expect(afterTtl.state.skippedKeys.size).toBe(0);
  });
});
