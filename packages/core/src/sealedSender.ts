import { type BundleSecrets } from "./bundles.js";
import {
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  INBOX_ID_BYTES,
  POW_NONCE_BYTES,
  PROTOCOL_VERSION,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  TOKEN_BYTES,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity } from "./identity.js";
import { decodePQXDHHeader, encodePQXDHHeader, type PQXDHHeader } from "./pqxdh.js";
import {
  aeadOpen,
  aeadSeal,
  ed25519Sign,
  ed25519Verify,
  generateRandomX25519KeyPair,
  hkdfSha256,
  randomBytes,
  x25519SharedSecret,
} from "./primitives.js";

const SS_KDF_PREFIX = UTF8_ENCODER.encode("Orbit-SealedSender-v1");
const SS_SIG_PREFIX = UTF8_ENCODER.encode("Orbit-SS-Sig-v1");

export type RelayTokenType = 0x01 | 0x02; // 0x01 = delivery token, 0x02 = request token

export interface SealedEnvelope {
  readonly protocolVersion: number;
  readonly envelopeId: Uint8Array;
  readonly destInboxId: Uint8Array;
  readonly tokenType: RelayTokenType;
  readonly token: Uint8Array;
  readonly powNonce: Uint8Array;
  readonly epkId: number;
  readonly ekSsPub: Uint8Array;
  readonly nonce: Uint8Array;
  readonly sealedCiphertext: Uint8Array;
}

export interface SealEnvelopeOptions {
  readonly senderIdentity: LongTermIdentity;
  readonly recipientInboxId: Uint8Array;
  readonly recipientEpkId: number;
  readonly recipientEpkPub: Uint8Array;
  readonly envelopeId: Uint8Array;
  readonly tokenType?: RelayTokenType | undefined;
  readonly token?: Uint8Array | undefined;
  readonly powNonce?: Uint8Array | undefined;
  readonly isInit: boolean;
  readonly pqxdhHeader?: PQXDHHeader | undefined;
  readonly ratchetBytes: Uint8Array;
  readonly nonce24?: Uint8Array | undefined;
}

export interface OpenedSealedEnvelope {
  readonly senderInboxId: Uint8Array;
  readonly senderIkSigPub: Uint8Array;
  readonly senderIkDhPub: Uint8Array;
  readonly senderDeviceId: number;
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

function buildSealedSigData(
  destInboxId: Uint8Array,
  envelopeId: Uint8Array,
  epkId: number,
  ekSsPub: Uint8Array,
  ratchetBytes: Uint8Array
): Uint8Array {
  return new BinaryWriter()
    .writeFixed(SS_SIG_PREFIX)
    .writeFixed(destInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeFixed(envelopeId, ENVELOPE_ID_BYTES, "envelopeId")
    .writeU32(epkId)
    .writeFixed(ekSsPub, X25519_KEY_BYTES, "ekSsPub")
    .writeVarU32(ratchetBytes)
    .toBytes();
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

  const tokenType: RelayTokenType = options.tokenType ?? 0x01;
  const token = options.token ?? new Uint8Array(TOKEN_BYTES);
  const powNonce = options.powNonce ?? new Uint8Array(POW_NONCE_BYTES);
  assertExactLength(token, TOKEN_BYTES, "token");
  assertExactLength(powNonce, POW_NONCE_BYTES, "powNonce");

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

  const ssSig = ed25519Sign(
    buildSealedSigData(options.recipientInboxId, options.envelopeId, options.recipientEpkId, ekSs.pub, options.ratchetBytes),
    options.senderIdentity.ikSigPriv
  );

  const pw = new BinaryWriter()
    .writeFixed(options.senderIdentity.inboxId, INBOX_ID_BYTES, "senderInboxId")
    .writeFixed(options.senderIdentity.ikSigPub, ED25519_KEY_BYTES, "senderIkSigPub")
    .writeFixed(options.senderIdentity.ikDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(options.senderIdentity.deviceId)
    .writeFixed(ssSig, ED25519_SIG_BYTES, "ssSig")
    .writeU8(options.isInit ? 1 : 0);

  if (options.isInit && options.pqxdhHeader) {
    pw.writeVarU16(encodePQXDHHeader(options.pqxdhHeader));
  }
  pw.writeVarU32(options.ratchetBytes);

  const nonce = options.nonce24 ? options.nonce24.slice() : randomBytes(XCHACHA_NONCE_BYTES);
  const aad = buildSealedAAD(options.recipientInboxId, options.recipientEpkId, ekSs.pub);
  const sealedCiphertext = aeadSeal(kSs, nonce, pw.toBytes(), aad);
  zeroize(kSs);

  return {
    protocolVersion: PROTOCOL_VERSION,
    envelopeId: options.envelopeId.slice(),
    destInboxId: options.recipientInboxId.slice(),
    tokenType,
    token: token.slice(),
    powNonce: powNonce.slice(),
    epkId: options.recipientEpkId,
    ekSsPub: ekSs.pub,
    nonce,
    sealedCiphertext,
  };
}

/** Open and verify a Sealed Sender envelope using active or grace-retained EPK_env. */
export function openSealedEnvelope(options: {
  readonly recipientInboxId: Uint8Array;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly nowMs?: number | undefined;
}): OpenedSealedEnvelope {
  const { recipientInboxId, bundleSecrets, envelope } = options;
  const nowMs = options.nowMs ?? Date.now();
  assertExactLength(recipientInboxId, INBOX_ID_BYTES, "recipientInboxId");

  if (envelope.protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported envelope version ${String(envelope.protocolVersion)}`);
  }

  let epkPriv: Uint8Array | null = null;
  if (envelope.epkId === bundleSecrets.epkId) {
    epkPriv = bundleSecrets.epkPriv;
  } else if (
    bundleSecrets.previousEpk &&
    envelope.epkId === bundleSecrets.previousEpk.epkId &&
    nowMs <= bundleSecrets.previousEpk.retainUntilMs
  ) {
    epkPriv = bundleSecrets.previousEpk.epkPriv;
  }

  if (!epkPriv) {
    throw new OrbitCryptoError(
      "ROTATION_WINDOW_EXPIRED",
      `Envelope epkId ${String(envelope.epkId)} not found or outside grace window`
    );
  }

  const kSs = deriveSealedKey(epkPriv, envelope.ekSsPub, recipientInboxId, envelope.epkId, envelope.ekSsPub);
  const aad = buildSealedAAD(recipientInboxId, envelope.epkId, envelope.ekSsPub);
  let plainBytes: Uint8Array;
  try {
    plainBytes = aeadOpen(kSs, envelope.nonce, envelope.sealedCiphertext, aad);
  } finally {
    zeroize(kSs);
  }

  const r = new BinaryReader(plainBytes);
  const senderInboxId = r.readFixed(INBOX_ID_BYTES);
  const senderIkSigPub = r.readFixed(ED25519_KEY_BYTES);
  const senderIkDhPub = r.readFixed(X25519_KEY_BYTES);
  const senderDeviceId = r.readU32();
  const ssSig = r.readFixed(ED25519_SIG_BYTES);
  const isInitByte = r.readU8();
  if (isInitByte !== 0 && isInitByte !== 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed isInit flag in sealed plaintext");
  }
  const isInit = isInitByte === 1;
  const pqxdhHeader = isInit ? decodePQXDHHeader(r.readVarU16(4096)) : undefined;
  const ratchetBytes = r.readVarU32(128 * 1024);
  r.assertEnd();

  const sigValid = ed25519Verify(
    ssSig,
    buildSealedSigData(recipientInboxId, envelope.envelopeId, envelope.epkId, envelope.ekSsPub, ratchetBytes),
    senderIkSigPub
  );
  if (!sigValid) {
    throw new OrbitCryptoError("INVALID_SIGNATURE", "Sealed sender inner Ed25519 signature invalid");
  }

  return {
    senderInboxId,
    senderIkSigPub,
    senderIkDhPub,
    senderDeviceId,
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
    .writeU8(env.tokenType)
    .writeFixed(env.token, TOKEN_BYTES, "token")
    .writeFixed(env.powNonce, POW_NONCE_BYTES, "powNonce")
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
  const rawTokenType = r.readU8();
  if (rawTokenType !== 0x01 && rawTokenType !== 0x02) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid relay token type");
  }
  const token = r.readFixed(TOKEN_BYTES);
  const powNonce = r.readFixed(POW_NONCE_BYTES);
  const epkId = r.readU32();
  const ekSsPub = r.readFixed(X25519_KEY_BYTES);
  const nonce = r.readFixed(XCHACHA_NONCE_BYTES);
  const sealedCiphertext = r.readVarU32(128 * 1024);
  r.assertEnd();

  return {
    protocolVersion,
    envelopeId,
    destInboxId,
    tokenType: rawTokenType,
    token,
    powNonce,
    epkId,
    ekSsPub,
    nonce,
    sealedCiphertext,
  };
}

