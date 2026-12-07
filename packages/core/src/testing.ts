// @ts-nocheck
// 
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  type GeneratedBundleResult,
  type GenerateBundleOptions,
  type PublicOneTimeKem,
  type PublicOneTimeX25519,
  encodeBundleAuthBytes,
  signOneTimePrekey,
} from "./bundles.js";
import {
  DEFAULT_DEVICE_ID,
  DEFAULT_OPK_POOL_SIZE,
  DEFAULT_PQ_OT_POOL_SIZE,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  HMAC_SHA256_BYTES,
  INBOX_ID_BYTES,
  MAX_BUNDLE_EXPIRY_MS,
  MLKEM768_CT_BYTES,
  MLKEM768_PK_BYTES,
  MLKEM768_SS_BYTES,
  POW_NONCE_BYTES,
  PROTOCOL_VERSION,
  SPK_ROTATION_INTERVAL_MS,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  TOKEN_BYTES,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryWriter, assertExactLength, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity } from "./identity.js";
import { encodePQXDHHeader } from "./pqxdh.js";
import {
  type MlKemKeyPair,
  type X25519KeyPair,
  aeadSeal,
  ed25519Sign,
  generateRandomMlKem768KeyPair,
  generateRandomX25519KeyPair,
  hkdfSha256,
  hmacSha256,
  x25519SharedSecret,
} from "./primitives.js";
import {
  type RatchetHeader,
  type RatchetPacket,
  type RatchetState,
  buildRatchetAAD,
  encodeRatchetPacket,
  kdfCK,
} from "./ratchet.js";
import {
  type RelayTokenType,
  type SealEnvelopeOptions,
  type SealedEnvelope,
  buildSealedMacData,
  deriveSealedMacKey,
  padSealedPlaintext,
} from "./sealedSender.js";

const SS_KDF_PREFIX = lengthPrefixLabel("Orbit-SealedSender-v1");

/**
 * Test-only deterministic ML-KEM-768 keypair generation from 64-byte seed.
 * NEVER exported from @orbit/core's main package index.
 */
export function mlKem768KeygenFromSeed(seed64: Uint8Array): MlKemKeyPair {
  assertExactLength(seed64, 64, "ml-kem-768 keygen seed");
  const kp = ml_kem768.keygen(seed64);
  return { pub: kp.publicKey, priv: kp.secretKey };
}

/**
 * Test-only deterministic ML-KEM-768 encapsulation with 32-byte seed.
 * NEVER exported from @orbit/core's main package index.
 */
export function mlKem768EncapsulateDeterministic(
  recipientPub: Uint8Array,
  seed32: Uint8Array
): { readonly cipherText: Uint8Array; readonly sharedSecret: Uint8Array } {
  if (recipientPub.length !== MLKEM768_PK_BYTES) {
    throw new OrbitCryptoError("MLKEM_FAILURE", "Invalid ML-KEM-768 public key length");
  }
  assertExactLength(seed32, 32, "ml-kem-768 encap seed");
  const res = ml_kem768.encapsulate(recipientPub, seed32);
  if (res.cipherText.length !== MLKEM768_CT_BYTES || res.sharedSecret.length !== MLKEM768_SS_BYTES) {
    throw new OrbitCryptoError("MLKEM_FAILURE", "Unexpected ML-KEM-768 output lengths");
  }
  return { cipherText: res.cipherText, sharedSecret: res.sharedSecret };
}

/**
 * Test-only bundle generation with deterministic startingId.
 * NEVER exported from @orbit/core's main package index.
 */
export function generatePrekeyBundleDeterministic(
  identity: LongTermIdentity,
  options: GenerateBundleOptions & { readonly startingId: number }
): GeneratedBundleResult {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.min(options.ttlMs ?? SPK_ROTATION_INTERVAL_MS, MAX_BUNDLE_EXPIRY_MS);
  const expiresAtMs = nowMs + ttlMs;
  const numOpks = options.numOpks ?? DEFAULT_OPK_POOL_SIZE;
  const numPqOt = options.numPqOt ?? DEFAULT_PQ_OT_POOL_SIZE;
  const bundleSeq = options.bundleSeq ?? 1;
  const baseId = options.startingId >>> 0;

  const spkId = (baseId + 1) >>> 0;
  const epkId = (baseId + 2) >>> 0;
  const pqLrId = (baseId + 3) >>> 0;

  const spk = generateRandomX25519KeyPair();
  const epk = generateRandomX25519KeyPair();
  const pqLr = generateRandomMlKem768KeyPair();

  const opks = new Map<number, X25519KeyPair>();
  let firstOpk: PublicOneTimeX25519 | undefined;
  for (let i = 0; i < numOpks; i++) {
    const id = (baseId + 100 + i) >>> 0;
    const kp = generateRandomX25519KeyPair();
    opks.set(id, kp);
    if (i === 0) {
      firstOpk = { id, pub: kp.pub, sig: signOneTimePrekey(identity, 0x01, id, kp.pub, expiresAtMs) };
    }
  }

  const pqOts = new Map<number, MlKemKeyPair>();
  let firstPqOt: PublicOneTimeKem | undefined;
  for (let i = 0; i < numPqOt; i++) {
    const id = (baseId + 10_000 + i) >>> 0;
    const kp = generateRandomMlKem768KeyPair();
    pqOts.set(id, kp);
    if (i === 0) {
      firstPqOt = { id, pub: kp.pub, sig: signOneTimePrekey(identity, 0x02, id, kp.pub, expiresAtMs) };
    }
  }

  const unsigned = {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    deviceId: identity.deviceId || DEFAULT_DEVICE_ID,
    inboxId: identity.inboxId.slice(),
    bundleSeq,
    ikSigPub: identity.ikSigPub,
    ikDhPub: identity.ikDhPub,
    idBindingSig: identity.idBindingSig,
    spkId,
    spkPub: spk.pub,
    epkId,
    epkEnvPub: epk.pub,
    pqLrId,
    pqLrPub: pqLr.pub,
    issuedAtMs: nowMs,
    expiresAtMs,
  };
  const bundleSig = ed25519Sign(encodeBundleAuthBytes(unsigned), identity.ikSigPriv);

  return {
    publicBundle: { ...unsigned, bundleSig, opk: firstOpk, pqOt: firstPqOt },
    secrets: {
      bundleSeq,
      spkId,
      spkPriv: spk.priv,
      spkPub: spk.pub,
      epkId,
      epkPriv: epk.priv,
      epkPub: epk.pub,
      pqLrId,
      pqLrPriv: pqLr.priv,
      pqLrPub: pqLr.pub,
      expiresAtMs,
      opks,
      pqOts,
    },
  };
}

/**
 * Test-only deterministic Double Ratchet encryption with caller-supplied nonce24.
 * NEVER exported from @orbit/core's main package index.
 */
export function ratchetEncryptWithNonce(
  state: RatchetState,
  plaintext: Uint8Array,
  nonce24: Uint8Array
): { readonly packet: RatchetPacket; readonly packetBytes: Uint8Array; readonly state: RatchetState } {
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "nonce24");
  if (!state.CKs) {
    throw new OrbitCryptoError("NO_SENDING_CHAIN", "Ratchet has no active sending chain");
  }
  const skippedCopy = new Map(
    [...state.skippedKeys.entries()].map(([k, v]) => [k, { mk: v.mk.slice(), createdAtMs: v.createdAtMs }])
  );
  const { newCK, mk } = kdfCK(state.CKs);
  const header: RatchetHeader = {
    dhPub: state.DHsPub.slice(),
    pn: state.PN,
    n: state.Ns,
  };
  const nonce = nonce24.slice();
  const aad = buildRatchetAAD(state.ad, header);
  const ciphertext = aeadSeal(mk, nonce, plaintext, aad);
  zeroize(mk);

  const packet: RatchetPacket = { header, nonce, ciphertext };
  return {
    packet,
    packetBytes: encodeRatchetPacket(packet),
    state: {
      protocolVersion: state.protocolVersion,
      suiteId: state.suiteId,
      ad: state.ad.slice(),
      DHsPriv: state.DHsPriv.slice(),
      DHsPub: state.DHsPub.slice(),
      DHr: state.DHr ? state.DHr.slice() : null,
      RK: state.RK.slice(),
      CKs: newCK,
      CKr: state.CKr ? state.CKr.slice() : null,
      Ns: state.Ns + 1,
      Nr: state.Nr,
      PN: state.PN,
      skippedKeys: skippedCopy,
      needsResync: state.needsResync,
    },
  };
}

/**
 * Test-only deterministic Sealed Sender sealing with caller-supplied nonce24.
 * NEVER exported from @orbit/core's main package index.
 */
export function sealEnvelopeWithNonce(options: SealEnvelopeOptions, nonce24: Uint8Array): SealedEnvelope {
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "nonce24");
  assertExactLength(options.recipientInboxId, INBOX_ID_BYTES, "recipientInboxId");
  assertExactLength(options.envelopeId, ENVELOPE_ID_BYTES, "envelopeId");
  assertExactLength(options.recipientEpkPub, X25519_KEY_BYTES, "recipientEpkPub");
  assertExactLength(options.token, TOKEN_BYTES, "token");
  assertExactLength(options.powNonce, POW_NONCE_BYTES, "powNonce");

  const tokenType: RelayTokenType = options.tokenType;
  if (options.isInit && !options.pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "isInit requires pqxdhHeader");
  }

  const ekSs = generateRandomX25519KeyPair();
  const dh = x25519SharedSecret(ekSs.priv, options.recipientEpkPub);
  const info = new BinaryWriter()
    .writeFixed(SS_KDF_PREFIX)
    .writeU16(SUITE_ID)
    .writeFixed(options.recipientInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(options.recipientEpkId)
    .writeFixed(ekSs.pub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
  const kSs = hkdfSha256(dh, ZERO_SALT_32, info, SYMMETRIC_KEY_BYTES);
  zeroize(ekSs.priv, dh);

  const pqxdhHeaderBytes = options.isInit && options.pqxdhHeader ? encodePQXDHHeader(options.pqxdhHeader) : undefined;
  const kMac = deriveSealedMacKey(
    options.senderIdentity.ikDhPriv,
    options.recipientIdentity.ikDhPub,
    ekSs.pub,
    options.senderIdentity,
    options.recipientIdentity
  );
  let ssMac: Uint8Array;
  try {
    ssMac = hmacSha256(
      kMac,
      buildSealedMacData({
        destInboxId: options.recipientInboxId,
        envelopeId: options.envelopeId,
        epkId: options.recipientEpkId,
        ekSsPub: ekSs.pub,
        senderInboxId: options.senderIdentity.inboxId,
        senderIkSigPub: options.senderIdentity.ikSigPub,
        senderIkDhPub: options.senderIdentity.ikDhPub,
        senderDeviceId: options.senderIdentity.deviceId,
        senderIdBindingSig: options.senderIdentity.idBindingSig,
        isInit: options.isInit,
        pqxdhHeaderBytes,
        ratchetBytes: options.ratchetBytes,
      })
    );
  } finally {
    zeroize(kMac);
  }

  const pw = new BinaryWriter()
    .writeFixed(options.senderIdentity.inboxId, INBOX_ID_BYTES, "senderInboxId")
    .writeFixed(options.senderIdentity.ikSigPub, ED25519_KEY_BYTES, "senderIkSigPub")
    .writeFixed(options.senderIdentity.ikDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(options.senderIdentity.deviceId)
    .writeFixed(options.senderIdentity.idBindingSig, ED25519_SIG_BYTES, "senderIdBindingSig")
    .writeFixed(ssMac, HMAC_SHA256_BYTES, "ssMac")
    .writeU8(options.isInit ? 1 : 0);
  if (pqxdhHeaderBytes) pw.writeVarU16(pqxdhHeaderBytes);
  pw.writeVarU32(options.ratchetBytes);

  const paddedPlain = padSealedPlaintext(pw.toBytes());
  const aad = new BinaryWriter()
    .writeU8(PROTOCOL_VERSION)
    .writeFixed(options.recipientInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(options.recipientEpkId)
    .writeFixed(ekSs.pub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
  const nonce = nonce24.slice();
  const sealedCiphertext = aeadSeal(kSs, nonce, paddedPlain, aad);
  zeroize(kSs, paddedPlain);

  return {
    protocolVersion: PROTOCOL_VERSION,
    envelopeId: options.envelopeId.slice(),
    destInboxId: options.recipientInboxId.slice(),
    tokenType,
    token: options.token.slice(),
    powNonce: options.powNonce.slice(),
    epkId: options.recipientEpkId,
    ekSsPub: ekSs.pub,
    nonce,
    sealedCiphertext,
  };
}
