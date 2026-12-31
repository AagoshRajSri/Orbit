import { type BundleSecrets } from "./bundles.js";
import {
  AEAD_TAG_BYTES,
  CLOCK_SKEW_TOLERANCE_MS,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  HMAC_SHA256_BYTES,
  INBOX_ID_BYTES,
  KEY_RETENTION_GRACE_MS,
  MAX_SEALED_OUTER_FRAME,
  PROTOCOL_VERSION,
  SEALED_INIT_OUTER_BUCKET,
  SEALED_OUTER_BUCKETS,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, constantTimeEqual, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity, type PublicIdentityTuple, assertValidDeviceId, verifyIdentityBinding } from "./identity.js";
import { type PQXDHHeader, decodePQXDHHeader, encodePQXDHHeader } from "./pqxdh.js";
import {
  aeadOpen,
  aeadSeal,
  generateRandomX25519KeyPair,
  hkdfSha256,
  hmacSha256,
  randomBytes,
  x25519SharedSecret,
} from "./primitives.js";

const SS_KDF_PREFIX = lengthPrefixLabel("Orbit-SealedSender-v1");
const SS_MAC_KDF_PREFIX = lengthPrefixLabel("Orbit-SS-MAC-v1");
const SS_MAC_TAG_PREFIX = lengthPrefixLabel("Orbit-SS-MacTag-v1");

export interface SealedEnvelope {
  readonly protocolVersion: number;
  readonly envelopeId: Uint8Array;
  readonly destInboxId: Uint8Array;
  readonly epkId: number;
  readonly ekSsPub: Uint8Array;
  readonly nonce: Uint8Array;
  readonly sealedCiphertext: Uint8Array;
}

export interface SealEnvelopeOptions {
  readonly senderIdentity: LongTermIdentity;
  readonly recipientIdentity: PublicIdentityTuple;
  readonly recipientInboxId: Uint8Array;
  readonly recipientEpkId: number;
  readonly recipientEpkPub: Uint8Array;
  readonly envelopeId: Uint8Array;
  readonly isInit: boolean;
  readonly pqxdhHeader?: PQXDHHeader | undefined;
  readonly ratchetBytes: Uint8Array;
}

export interface OpenedSealedEnvelope {
  readonly senderInboxId: Uint8Array;
  readonly senderIkSigPub: Uint8Array;
  readonly senderIkDhPub: Uint8Array;
  readonly senderDeviceId: number;
  readonly senderIdBindingSig: Uint8Array;
  readonly ssMac: Uint8Array;
  readonly isInit: boolean;
  readonly pqxdhHeader?: PQXDHHeader | undefined;
  readonly ratchetBytes: Uint8Array;
}

function deriveSealedKey(
  ekSsPriv: Uint8Array,
  recipientEpkPub: Uint8Array,
  destInboxId: Uint8Array,
  epkId: number,
  ekSsPub: Uint8Array
): Uint8Array {
  const dh = x25519SharedSecret(ekSsPriv, recipientEpkPub);
  const info = new BinaryWriter()
    .writeFixed(SS_KDF_PREFIX)
    .writeU16(SUITE_ID)
    .writeFixed(destInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(epkId)
    .writeFixed(ekSsPub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
  try {
    return hkdfSha256(dh, ZERO_SALT_32, info, SYMMETRIC_KEY_BYTES);
  } finally {
    zeroize(dh);
  }
}

export function padSealedPlaintext(raw: Uint8Array): Uint8Array {
  const needed = 4 + raw.length;
  if (needed > MAX_SEALED_OUTER_FRAME) {
    throw new OrbitCryptoError("INVALID_PADDING", `Sealed plaintext exceeds max outer frame (${String(needed)} > ${String(MAX_SEALED_OUTER_FRAME)})`);
  }
  let targetSize = 0;
  for (const bucket of SEALED_OUTER_BUCKETS) {
    if (needed <= bucket) {
      targetSize = bucket;
      break;
    }
  }
  if (targetSize === 0) {
    targetSize = Math.ceil(needed / 4096) * 4096;
  }
  const out = new Uint8Array(targetSize);
  new DataView(out.buffer).setUint32(0, raw.length, false);
  out.set(raw, 4);
  return out;
}

export function unpadSealedPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.length < 4 || padded.length > MAX_SEALED_OUTER_FRAME) {
    throw new OrbitCryptoError("INVALID_PADDING", "Invalid padded sealed plaintext length");
  }
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0, false);
  if (4 + len > padded.length) {
    throw new OrbitCryptoError("INVALID_PADDING", "Truncated sealed plaintext frame");
  }
  if (!padded.subarray(4 + len).every((b) => b === 0)) {
    throw new OrbitCryptoError("INVALID_PADDING", "Non-zero outer sealed padding byte");
  }
  return padded.slice(4, 4 + len);
}

export function deriveSealedMacKey(
  localIkDhPriv: Uint8Array,
  peerIkDhPub: Uint8Array,
  ekSsPub: Uint8Array,
  sender: PublicIdentityTuple,
  recipient: PublicIdentityTuple
): Uint8Array {
  const kStatic = x25519SharedSecret(localIkDhPriv, peerIkDhPub);
  const info = new BinaryWriter()
    .writeFixed(SS_MAC_KDF_PREFIX)
    .writeU8(PROTOCOL_VERSION)
    .writeU16(SUITE_ID)
    .writeFixed(sender.ikSigPub, ED25519_KEY_BYTES, "sender.ikSigPub")
    .writeFixed(sender.ikDhPub, X25519_KEY_BYTES, "sender.ikDhPub")
    .writeU32(sender.deviceId)
    .writeFixed(recipient.ikSigPub, ED25519_KEY_BYTES, "recipient.ikSigPub")
    .writeFixed(recipient.ikDhPub, X25519_KEY_BYTES, "recipient.ikDhPub")
    .writeU32(recipient.deviceId)
    .toBytes();
  try {
    return hkdfSha256(ekSsPub, kStatic, info, SYMMETRIC_KEY_BYTES);
  } finally {
    zeroize(kStatic);
  }
}

export function buildSealedMacData(options: {
  readonly destInboxId: Uint8Array;
  readonly envelopeId: Uint8Array;
  readonly epkId: number;
  readonly ekSsPub: Uint8Array;
  readonly senderInboxId: Uint8Array;
  readonly senderIkSigPub: Uint8Array;
  readonly senderIkDhPub: Uint8Array;
  readonly senderDeviceId: number;
  readonly senderIdBindingSig: Uint8Array;
  readonly isInit: boolean;
  readonly pqxdhHeaderBytes?: Uint8Array | undefined;
  readonly ratchetBytes: Uint8Array;
}): Uint8Array {
  const w = new BinaryWriter()
    .writeFixed(SS_MAC_TAG_PREFIX)
    .writeFixed(options.destInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeFixed(options.envelopeId, ENVELOPE_ID_BYTES, "envelopeId")
    .writeU32(options.epkId)
    .writeFixed(options.ekSsPub, X25519_KEY_BYTES, "ekSsPub")
    .writeFixed(options.senderInboxId, INBOX_ID_BYTES, "senderInboxId")
    .writeFixed(options.senderIkSigPub, ED25519_KEY_BYTES, "senderIkSigPub")
    .writeFixed(options.senderIkDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(options.senderDeviceId)
    .writeFixed(options.senderIdBindingSig, ED25519_SIG_BYTES, "senderIdBindingSig")
    .writeU8(options.isInit ? 1 : 0);
  if (options.isInit && options.pqxdhHeaderBytes) {
    w.writeVarU16(options.pqxdhHeaderBytes);
  }
  w.writeVarU32(options.ratchetBytes);
  return w.toBytes();
}

function buildSealedAAD(destInboxId: Uint8Array, epkId: number, ekSsPub: Uint8Array): Uint8Array {
  return new BinaryWriter()
    .writeU8(PROTOCOL_VERSION)
    .writeFixed(destInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(epkId)
    .writeFixed(ekSsPub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
}

/**
 * Seal an outbound Double Ratchet packet + sender identity into an outer box
 * encrypted to the recipient's rotating signed envelope key EPK_env (ADR 0002).
 */
export function sealEnvelope(options: SealEnvelopeOptions): SealedEnvelope {
  assertExactLength(options.recipientInboxId, INBOX_ID_BYTES, "recipientInboxId");
  assertExactLength(options.envelopeId, ENVELOPE_ID_BYTES, "envelopeId");
  assertExactLength(options.recipientEpkPub, X25519_KEY_BYTES, "recipientEpkPub");

  if (options.isInit && !options.pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "isInit requires pqxdhHeader");
  }

  const ekSs = generateRandomX25519KeyPair();
  const kSs = deriveSealedKey(
    ekSs.priv,
    options.recipientEpkPub,
    options.recipientInboxId,
    options.recipientEpkId,
    ekSs.pub
  );
  zeroize(ekSs.priv);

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

  if (pqxdhHeaderBytes) {
    pw.writeVarU16(pqxdhHeaderBytes);
  }
  pw.writeVarU32(options.ratchetBytes);

  const paddedPlain = padSealedPlaintext(pw.toBytes());
  if (options.isInit && paddedPlain.length > SEALED_INIT_OUTER_BUCKET) {
    zeroize(kSs, paddedPlain);
    throw new OrbitCryptoError(
      "INVALID_PAYLOAD",
      `Initial sealed plaintext (${String(paddedPlain.length)} B) exceeds ${String(SEALED_INIT_OUTER_BUCKET)}-byte outer init bucket`
    );
  }
  const nonce = randomBytes(XCHACHA_NONCE_BYTES);
  const aad = buildSealedAAD(options.recipientInboxId, options.recipientEpkId, ekSs.pub);
  const sealedCiphertext = aeadSeal(kSs, nonce, paddedPlain, aad);
  zeroize(kSs, paddedPlain);

  return {
    protocolVersion: PROTOCOL_VERSION,
    envelopeId: options.envelopeId.slice(),
    destInboxId: options.recipientInboxId.slice(),
    epkId: options.recipientEpkId,
    ekSsPub: ekSs.pub,
    nonce,
    sealedCiphertext,
  };
}

/**
 * Open and verify a Sealed Sender envelope using active/grace EPK_env and static-DH ss_mac (ADR 0003 Option B).
 * Does NOT accept a pre-open pinnedSender; callers must resolve the verified identity tuple via
 * `resolveSealedSenderContact` after MAC verification.
 */
export function openSealedEnvelope(options: {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly nowMs?: number | undefined;
}): OpenedSealedEnvelope {
  const { recipientIdentity, bundleSecrets, envelope } = options;
  const recipientInboxId = recipientIdentity.inboxId;
  const nowMs = options.nowMs ?? Date.now();
  assertExactLength(recipientInboxId, INBOX_ID_BYTES, "recipientInboxId");

  if (envelope.protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported envelope version ${String(envelope.protocolVersion)}`);
  }

  let epkPriv: Uint8Array | null = null;
  if (
    envelope.epkId === bundleSecrets.epkId &&
    nowMs <= bundleSecrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS
  ) {
    epkPriv = bundleSecrets.epkPriv;
  } else {
    const retiredEpks = bundleSecrets.retiredEpks ?? (bundleSecrets.previousEpk ? [bundleSecrets.previousEpk] : []);
    for (const prev of retiredEpks) {
      if (envelope.epkId === prev.epkId && nowMs <= prev.retainUntilMs) {
        epkPriv = prev.epkPriv;
        break;
      }
    }
  }

  if (!epkPriv) {
    throw new OrbitCryptoError(
      "ROTATION_WINDOW_EXPIRED",
      `Envelope epkId ${String(envelope.epkId)} not found or outside grace window`
    );
  }

  const kSs = deriveSealedKey(epkPriv, envelope.ekSsPub, recipientInboxId, envelope.epkId, envelope.ekSsPub);
  const aad = buildSealedAAD(recipientInboxId, envelope.epkId, envelope.ekSsPub);
  const paddedPlain = aeadOpen(kSs, envelope.nonce, envelope.sealedCiphertext, aad);
  zeroize(kSs);
  const plainBytes = unpadSealedPlaintext(paddedPlain);

  const r = new BinaryReader(plainBytes);
  const senderInboxId = r.readFixed(INBOX_ID_BYTES);
  const senderIkSigPub = r.readFixed(ED25519_KEY_BYTES);
  const senderIkDhPub = r.readFixed(X25519_KEY_BYTES);
  const senderDeviceId = assertValidDeviceId(r.readU32());
  const senderIdBindingSig = r.readFixed(ED25519_SIG_BYTES);
  const ssMac = r.readFixed(HMAC_SHA256_BYTES);
  const isInitByte = r.readU8();
  if (isInitByte !== 0 && isInitByte !== 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed isInit flag in sealed plaintext");
  }
  const isInit = isInitByte === 1;
  const pqxdhHeaderBytes = isInit ? r.readVarU16(4096) : undefined;
  const pqxdhHeader = pqxdhHeaderBytes ? decodePQXDHHeader(pqxdhHeaderBytes) : undefined;
  const ratchetBytes = r.readVarU32(128 * 1024);
  r.assertEnd();

  const senderTuple: PublicIdentityTuple = {
    ikSigPub: senderIkSigPub,
    ikDhPub: senderIkDhPub,
    deviceId: senderDeviceId,
  };

  if (!verifyIdentityBinding(senderTuple, senderIdBindingSig)) {
    throw new OrbitCryptoError("INVALID_SIGNATURE", "Sealed sender idBindingSig invalid");
  }

  const kMac = deriveSealedMacKey(
    recipientIdentity.ikDhPriv,
    senderIkDhPub,
    envelope.ekSsPub,
    senderTuple,
    recipientIdentity
  );
  let expectedMac: Uint8Array;
  try {
    expectedMac = hmacSha256(
      kMac,
      buildSealedMacData({
        destInboxId: recipientInboxId,
        envelopeId: envelope.envelopeId,
        epkId: envelope.epkId,
        ekSsPub: envelope.ekSsPub,
        senderInboxId,
        senderIkSigPub,
        senderIkDhPub,
        senderDeviceId,
        senderIdBindingSig,
        isInit,
        pqxdhHeaderBytes,
        ratchetBytes,
      })
    );
  } finally {
    zeroize(kMac);
  }
  if (!constantTimeEqual(ssMac, expectedMac)) {
    throw new OrbitCryptoError("AEAD_FAILED", "Sealed sender static-DH MAC verification failed");
  }

  return {
    senderInboxId,
    senderIkSigPub,
    senderIkDhPub,
    senderDeviceId,
    senderIdBindingSig,
    ssMac,
    isInit,
    pqxdhHeader,
    ratchetBytes,
  };
}

export function encodeSealedEnvelope(env: SealedEnvelope): Uint8Array {
  return new BinaryWriter()
    .writeU8(env.protocolVersion)
    .writeFixed(env.envelopeId, ENVELOPE_ID_BYTES, "envelopeId")
    .writeFixed(env.destInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(env.epkId)
    .writeFixed(env.ekSsPub, X25519_KEY_BYTES, "ekSsPub")
    .writeFixed(env.nonce, XCHACHA_NONCE_BYTES, "nonce")
    .writeVarU32(env.sealedCiphertext)
    .toBytes();
}

export function decodeSealedEnvelope(bytes: Uint8Array): SealedEnvelope {
  const r = new BinaryReader(bytes);
  const protocolVersion = r.readU8();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", "Unsupported sealed envelope version");
  }
  const envelopeId = r.readFixed(ENVELOPE_ID_BYTES);
  const destInboxId = r.readFixed(INBOX_ID_BYTES);
  const epkId = r.readU32();
  const ekSsPub = r.readFixed(X25519_KEY_BYTES);
  const nonce = r.readFixed(XCHACHA_NONCE_BYTES);
  const sealedCiphertext = r.readVarU32(MAX_SEALED_OUTER_FRAME + AEAD_TAG_BYTES);
  r.assertEnd();

  return {
    protocolVersion,
    envelopeId,
    destInboxId,
    epkId,
    ekSsPub,
    nonce,
    sealedCiphertext,
  };
}

