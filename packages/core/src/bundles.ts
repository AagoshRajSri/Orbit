import {
  CLOCK_SKEW_TOLERANCE_MS,
  DEFAULT_DEVICE_ID,
  DEFAULT_OPK_POOL_SIZE,
  DEFAULT_PQ_OT_POOL_SIZE,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  MAX_BUNDLE_EXPIRY_MS,
  MLKEM768_PK_BYTES,
  PROTOCOL_VERSION,
  SPK_GRACE_RETENTION_MS,
  SPK_ROTATION_INTERVAL_MS,
  SUITE_ID,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity, verifyIdentityBinding } from "./identity.js";
import {
  ed25519Sign,
  ed25519Verify,
  generateRandomMlKem768KeyPair,
  generateRandomX25519KeyPair,
  type MlKemKeyPair,
  randomBytes,
  type X25519KeyPair,
} from "./primitives.js";

const BUNDLE_AUTH_PREFIX = UTF8_ENCODER.encode("Orbit-Bundle-v1");

export interface PublicOneTimeX25519 {
  readonly id: number;
  readonly pub: Uint8Array;
}

export interface PublicOneTimeKem {
  readonly id: number;
  readonly pub: Uint8Array;
}

export interface PublicPrekeyBundle {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly deviceId: number;
  readonly ikSigPub: Uint8Array;
  readonly ikDhPub: Uint8Array;
  readonly idBindingSig: Uint8Array;
  readonly spkId: number;
  readonly spkPub: Uint8Array;
  readonly epkId: number;
  readonly epkEnvPub: Uint8Array;
  readonly pqLrId: number;
  readonly pqLrPub: Uint8Array;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly bundleSig: Uint8Array;
  readonly opk?: PublicOneTimeX25519 | undefined;
  readonly pqOt?: PublicOneTimeKem | undefined;
}

export interface BundleSecrets {
  readonly spkId: number;
  readonly spkPriv: Uint8Array;
  readonly spkPub: Uint8Array;
  readonly epkId: number;
  readonly epkPriv: Uint8Array;
  readonly epkPub: Uint8Array;
  readonly pqLrId: number;
  readonly pqLrPriv: Uint8Array;
  readonly pqLrPub: Uint8Array;
  readonly expiresAtMs: number;
  readonly previousSpk?: { readonly spkId: number; readonly spkPriv: Uint8Array; readonly spkPub: Uint8Array; readonly retainUntilMs: number } | undefined;
  readonly previousEpk?: { readonly epkId: number; readonly epkPriv: Uint8Array; readonly epkPub: Uint8Array; readonly retainUntilMs: number } | undefined;
  readonly previousPqLr?: { readonly pqLrId: number; readonly pqLrPriv: Uint8Array; readonly pqLrPub: Uint8Array; readonly retainUntilMs: number } | undefined;
  readonly opks: Map<number, X25519KeyPair>;
  readonly pqOts: Map<number, MlKemKeyPair>;
}

export interface GeneratedBundleResult {
  readonly publicBundle: PublicPrekeyBundle;
  readonly secrets: BundleSecrets;
}

export interface GenerateBundleOptions {
  readonly nowMs?: number;
  readonly ttlMs?: number;
  readonly numOpks?: number;
  readonly numPqOt?: number;
  readonly startingId?: number;
}

function nextU32Id(fallback?: number): number {
  if (fallback !== undefined) return fallback >>> 0;
  const view = new DataView(randomBytes(4).buffer);
  return view.getUint32(0, false);
}

export function encodeBundleAuthBytes(bundle: Omit<PublicPrekeyBundle, "bundleSig" | "opk" | "pqOt">): Uint8Array {
  return new BinaryWriter()
    .writeFixed(BUNDLE_AUTH_PREFIX)
    .writeU8(bundle.protocolVersion)
    .writeU16(bundle.suiteId)
    .writeU32(bundle.deviceId)
    .writeFixed(bundle.ikSigPub, ED25519_KEY_BYTES, "ikSigPub")
    .writeFixed(bundle.ikDhPub, X25519_KEY_BYTES, "ikDhPub")
    .writeFixed(bundle.idBindingSig, ED25519_SIG_BYTES, "idBindingSig")
    .writeU32(bundle.spkId)
    .writeFixed(bundle.spkPub, X25519_KEY_BYTES, "spkPub")
    .writeU32(bundle.epkId)
    .writeFixed(bundle.epkEnvPub, X25519_KEY_BYTES, "epkEnvPub")
    .writeU32(bundle.pqLrId)
    .writeFixed(bundle.pqLrPub, MLKEM768_PK_BYTES, "pqLrPub")
    .writeU64(bundle.issuedAtMs)
    .writeU64(bundle.expiresAtMs)
    .toBytes();
}

/** Generate a fresh CSPRNG prekey bundle (never derived from seed). */
export function generatePrekeyBundle(
  identity: LongTermIdentity,
  options: GenerateBundleOptions = {}
): GeneratedBundleResult {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.min(options.ttlMs ?? SPK_ROTATION_INTERVAL_MS, MAX_BUNDLE_EXPIRY_MS);
  const expiresAtMs = nowMs + ttlMs;
  const numOpks = options.numOpks ?? DEFAULT_OPK_POOL_SIZE;
  const numPqOt = options.numPqOt ?? DEFAULT_PQ_OT_POOL_SIZE;

  const baseId = nextU32Id(options.startingId);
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
    if (i === 0) firstOpk = { id, pub: kp.pub };
  }

  const pqOts = new Map<number, MlKemKeyPair>();
  let firstPqOt: PublicOneTimeKem | undefined;
  for (let i = 0; i < numPqOt; i++) {
    const id = (baseId + 10_000 + i) >>> 0;
    const kp = generateRandomMlKem768KeyPair();
    pqOts.set(id, kp);
    if (i === 0) firstPqOt = { id, pub: kp.pub };
  }

  const unsigned = {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    deviceId: identity.deviceId || DEFAULT_DEVICE_ID,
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
    publicBundle: {
      ...unsigned,
      bundleSig,
      opk: firstOpk,
      pqOt: firstPqOt,
    },
    secrets: {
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
 * Rotate SPK, EPK_env, and PQ_PK_lr on schedule (7 days), keeping previous keys
 * only inside their 7-day grace retention window and zeroizing expired prior keys.
 */
export function rotatePrekeyBundle(
  identity: LongTermIdentity,
  currentSecrets: BundleSecrets,
  options: GenerateBundleOptions = {}
): GeneratedBundleResult {
  const nowMs = options.nowMs ?? Date.now();
  const next = generatePrekeyBundle(identity, {
    ...options,
    nowMs,
    startingId: ((Math.max(currentSecrets.spkId, currentSecrets.epkId, currentSecrets.pqLrId) + 20_000) >>> 0),
  });

  // Zeroize any grandparent secrets that exceeded retention
  if (currentSecrets.previousSpk && nowMs > currentSecrets.previousSpk.retainUntilMs) {
    zeroize(currentSecrets.previousSpk.spkPriv);
  }
  if (currentSecrets.previousEpk && nowMs > currentSecrets.previousEpk.retainUntilMs) {
    zeroize(currentSecrets.previousEpk.epkPriv);
  }
  if (currentSecrets.previousPqLr && nowMs > currentSecrets.previousPqLr.retainUntilMs) {
    zeroize(currentSecrets.previousPqLr.pqLrPriv);
  }

  const retainUntilMs = nowMs + SPK_GRACE_RETENTION_MS;
  const keepCurrentAsPrevious = nowMs <= currentSecrets.expiresAtMs + SPK_GRACE_RETENTION_MS;

  if (!keepCurrentAsPrevious) {
    zeroize(currentSecrets.spkPriv, currentSecrets.epkPriv, currentSecrets.pqLrPriv);
  }

  return {
    publicBundle: next.publicBundle,
    secrets: {
      ...next.secrets,
      previousSpk: keepCurrentAsPrevious
        ? { spkId: currentSecrets.spkId, spkPriv: currentSecrets.spkPriv, spkPub: currentSecrets.spkPub, retainUntilMs }
        : undefined,
      previousEpk: keepCurrentAsPrevious
        ? { epkId: currentSecrets.epkId, epkPriv: currentSecrets.epkPriv, epkPub: currentSecrets.epkPub, retainUntilMs }
        : undefined,
      previousPqLr: keepCurrentAsPrevious
        ? { pqLrId: currentSecrets.pqLrId, pqLrPriv: currentSecrets.pqLrPriv, pqLrPub: currentSecrets.pqLrPub, retainUntilMs }
        : undefined,
      opks: currentSecrets.opks,
      pqOts: currentSecrets.pqOts,
    },
  };
}

/** Verify identity binding, bundle Ed25519 signature, protocol suite, and expiry. */
export function verifyPrekeyBundle(bundle: PublicPrekeyBundle, nowMs: number = Date.now()): void {
  if (bundle.protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported bundle protocol version ${String(bundle.protocolVersion)}`);
  }
  if (bundle.suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported bundle suite ${String(bundle.suiteId)}`);
  }
  if (bundle.expiresAtMs - bundle.issuedAtMs > MAX_BUNDLE_EXPIRY_MS || bundle.expiresAtMs < bundle.issuedAtMs) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "Bundle expiry bounds invalid");
  }
  if (nowMs > bundle.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "Prekey bundle has expired");
  }

  const idOk = verifyIdentityBinding(
    { ikSigPub: bundle.ikSigPub, ikDhPub: bundle.ikDhPub, deviceId: bundle.deviceId },
    bundle.idBindingSig
  );
  if (!idOk) {
    throw new OrbitCryptoError("INVALID_SIGNATURE", "Identity cross-binding signature verification failed");
  }

  const authBytes = encodeBundleAuthBytes(bundle);
  if (!ed25519Verify(bundle.bundleSig, authBytes, bundle.ikSigPub)) {
    throw new OrbitCryptoError("INVALID_SIGNATURE", "Prekey bundle Ed25519 signature verification failed");
  }

  if (bundle.opk) {
    assertExactLength(bundle.opk.pub, X25519_KEY_BYTES, "opk.pub");
  }
  if (bundle.pqOt) {
    if (bundle.pqOt.pub.length !== MLKEM768_PK_BYTES) {
      throw new OrbitCryptoError("MLKEM_FAILURE", "Invalid one-time ML-KEM-768 public key length");
    }
  }
}

export function encodePrekeyBundle(bundle: PublicPrekeyBundle): Uint8Array {
  const writer = new BinaryWriter()
    .writeU8(bundle.protocolVersion)
    .writeU16(bundle.suiteId)
    .writeU32(bundle.deviceId)
    .writeFixed(bundle.ikSigPub, ED25519_KEY_BYTES, "ikSigPub")
    .writeFixed(bundle.ikDhPub, X25519_KEY_BYTES, "ikDhPub")
    .writeFixed(bundle.idBindingSig, ED25519_SIG_BYTES, "idBindingSig")
    .writeU32(bundle.spkId)
    .writeFixed(bundle.spkPub, X25519_KEY_BYTES, "spkPub")
    .writeU32(bundle.epkId)
    .writeFixed(bundle.epkEnvPub, X25519_KEY_BYTES, "epkEnvPub")
    .writeU32(bundle.pqLrId)
    .writeFixed(bundle.pqLrPub, MLKEM768_PK_BYTES, "pqLrPub")
    .writeU64(bundle.issuedAtMs)
    .writeU64(bundle.expiresAtMs)
    .writeFixed(bundle.bundleSig, ED25519_SIG_BYTES, "bundleSig");

  if (bundle.opk) {
    writer.writeU8(1).writeU32(bundle.opk.id).writeFixed(bundle.opk.pub, X25519_KEY_BYTES, "opk.pub");
  } else {
    writer.writeU8(0);
  }

  if (bundle.pqOt) {
    writer.writeU8(1).writeU32(bundle.pqOt.id).writeFixed(bundle.pqOt.pub, MLKEM768_PK_BYTES, "pqOt.pub");
  } else {
    writer.writeU8(0);
  }

  return writer.toBytes();
}

export function decodePrekeyBundle(bytes: Uint8Array): PublicPrekeyBundle {
  const reader = new BinaryReader(bytes);
  const protocolVersion = reader.readU8();
  const suiteId = reader.readU16();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported protocol version ${String(protocolVersion)}`);
  }
  if (suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported suite ${String(suiteId)}`);
  }
  const deviceId = reader.readU32();
  const ikSigPub = reader.readFixed(ED25519_KEY_BYTES);
  const ikDhPub = reader.readFixed(X25519_KEY_BYTES);
  const idBindingSig = reader.readFixed(ED25519_SIG_BYTES);
  const spkId = reader.readU32();
  const spkPub = reader.readFixed(X25519_KEY_BYTES);
  const epkId = reader.readU32();
  const epkEnvPub = reader.readFixed(X25519_KEY_BYTES);
  const pqLrId = reader.readU32();
  const pqLrPub = reader.readFixed(MLKEM768_PK_BYTES);
  const issuedAtMs = reader.readU64Number();
  const expiresAtMs = reader.readU64Number();
  const bundleSig = reader.readFixed(ED25519_SIG_BYTES);

  const hasOpk = reader.readU8();
  let opk: PublicOneTimeX25519 | undefined;
  if (hasOpk === 1) {
    opk = { id: reader.readU32(), pub: reader.readFixed(X25519_KEY_BYTES) };
  } else if (hasOpk !== 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed opk flag in prekey bundle");
  }

  const hasPqOt = reader.readU8();
  let pqOt: PublicOneTimeKem | undefined;
  if (hasPqOt === 1) {
    pqOt = { id: reader.readU32(), pub: reader.readFixed(MLKEM768_PK_BYTES) };
  } else if (hasPqOt !== 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed pqOt flag in prekey bundle");
  }

  reader.assertEnd();

  return {
    protocolVersion,
    suiteId,
    deviceId,
    ikSigPub,
    ikDhPub,
    idBindingSig,
    spkId,
    spkPub,
    epkId,
    epkEnvPub,
    pqLrId,
    pqLrPub,
    issuedAtMs,
    expiresAtMs,
    bundleSig,
    opk,
    pqOt,
  };
}

