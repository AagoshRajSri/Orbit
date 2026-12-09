import {
  BUNDLE_VALIDITY_MS,
  CLOCK_SKEW_TOLERANCE_MS,
  DEFAULT_OPK_POOL_SIZE,
  DEFAULT_PQ_OT_POOL_SIZE,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  INBOX_ID_BYTES,
  KEY_RETENTION_GRACE_MS,
  MAX_BUNDLE_EXPIRY_MS,
  MAX_SEQ_FUTURE_MS,
  MLKEM768_PK_BYTES,
  PROTOCOL_VERSION,
  SUITE_ID,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity, assertValidDeviceId, verifyIdentityBinding } from "./identity.js";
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
const OTK_AUTH_PREFIX = lengthPrefixLabel("Orbit-OTK-v1");

export interface PublicOneTimeX25519 {
  readonly id: number;
  readonly pub: Uint8Array;
  readonly sig: Uint8Array;
}

export interface PublicOneTimeKem {
  readonly id: number;
  readonly pub: Uint8Array;
  readonly sig: Uint8Array;
}

export interface PublicPrekeyBundle {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly deviceId: number;
  readonly inboxId: Uint8Array;
  readonly bundleSeq: number;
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

export interface RetiredSpk {
  readonly spkId: number;
  readonly spkPriv: Uint8Array;
  readonly spkPub: Uint8Array;
  readonly retainUntilMs: number;
}

export interface RetiredEpk {
  readonly epkId: number;
  readonly epkPriv: Uint8Array;
  readonly epkPub: Uint8Array;
  readonly retainUntilMs: number;
}

export interface RetiredPqLr {
  readonly pqLrId: number;
  readonly pqLrPriv: Uint8Array;
  readonly pqLrPub: Uint8Array;
  readonly retainUntilMs: number;
}

export interface BundleSecrets {
  readonly bundleSeq: number;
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
  readonly retiredSpks?: readonly RetiredSpk[] | undefined;
  readonly retiredEpks?: readonly RetiredEpk[] | undefined;
  readonly retiredPqLrs?: readonly RetiredPqLr[] | undefined;
  readonly previousSpk?: RetiredSpk | undefined;
  readonly previousEpk?: RetiredEpk | undefined;
  readonly previousPqLr?: RetiredPqLr | undefined;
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
  readonly bundleSeq?: number;
}

function nextRandomU32Id(): number {
  const view = new DataView(randomBytes(4).buffer);
  return view.getUint32(0, false);
}

export function encodeOneTimePrekeyAuthBytes(options: {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly deviceId: number;
  readonly inboxId: Uint8Array;
  readonly ikSigPub: Uint8Array;
  readonly ikDhPub: Uint8Array;
  readonly kind: 0x01 | 0x02;
  readonly keyId: number;
  readonly keyPub: Uint8Array;
  readonly expiresAtMs: number;
}): Uint8Array {
  const expectedPubLen = options.kind === 0x01 ? X25519_KEY_BYTES : MLKEM768_PK_BYTES;
  return new BinaryWriter()
    .writeFixed(OTK_AUTH_PREFIX)
    .writeU8(options.protocolVersion)
    .writeU16(options.suiteId)
    .writeU32(options.deviceId)
    .writeFixed(options.inboxId, INBOX_ID_BYTES, "inboxId")
    .writeFixed(options.ikSigPub, ED25519_KEY_BYTES, "ikSigPub")
    .writeFixed(options.ikDhPub, X25519_KEY_BYTES, "ikDhPub")
    .writeU8(options.kind)
    .writeU32(options.keyId)
    .writeFixed(options.keyPub, expectedPubLen, "otk.pub")
    .writeU64(options.expiresAtMs)
    .toBytes();
}

export function signOneTimePrekey(
  identity: LongTermIdentity,
  kind: 0x01 | 0x02,
  keyId: number,
  keyPub: Uint8Array,
  expiresAtMs: number
): Uint8Array {
  const authBytes = encodeOneTimePrekeyAuthBytes({
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    deviceId: assertValidDeviceId(identity.deviceId),
    inboxId: identity.inboxId,
    ikSigPub: identity.ikSigPub,
    ikDhPub: identity.ikDhPub,
    kind,
    keyId,
    keyPub,
    expiresAtMs,
  });
  return ed25519Sign(authBytes, identity.ikSigPriv);
}

export function verifyOneTimePrekeySignature(
  bundle: PublicPrekeyBundle,
  kind: 0x01 | 0x02,
  otk: PublicOneTimeX25519 | PublicOneTimeKem
): boolean {
  const expectedPubLen = kind === 0x01 ? X25519_KEY_BYTES : MLKEM768_PK_BYTES;
  if (otk.pub.length !== expectedPubLen || otk.sig.length !== ED25519_SIG_BYTES) {
    return false;
  }
  const authBytes = encodeOneTimePrekeyAuthBytes({
    protocolVersion: bundle.protocolVersion,
    suiteId: bundle.suiteId,
    deviceId: bundle.deviceId,
    inboxId: bundle.inboxId,
    ikSigPub: bundle.ikSigPub,
    ikDhPub: bundle.ikDhPub,
    kind,
    keyId: otk.id,
    keyPub: otk.pub,
    expiresAtMs: bundle.expiresAtMs,
  });
  return ed25519Verify(otk.sig, authBytes, bundle.ikSigPub);
}

export function encodeBundleAuthBytes(bundle: Omit<PublicPrekeyBundle, "bundleSig" | "opk" | "pqOt">): Uint8Array {
  return new BinaryWriter()
    .writeFixed(BUNDLE_AUTH_PREFIX)
    .writeU8(bundle.protocolVersion)
    .writeU16(bundle.suiteId)
    .writeU32(bundle.deviceId)
    .writeFixed(bundle.inboxId, INBOX_ID_BYTES, "inboxId")
    .writeU64(bundle.bundleSeq)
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

/** Monotonic restore-safe sequence helper: max(prevSeq + 1, floor(nowMs)). */
export function nextMonotonicSeq(prevSeq: number, nowMs: number = Date.now()): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "nowMs must be a non-negative finite timestamp");
  }
  return Math.max(prevSeq + 1, Math.floor(nowMs));
}

/** Generate a fresh CSPRNG prekey bundle (never derived from seed). */
export function generatePrekeyBundle(
  identity: LongTermIdentity,
  options: GenerateBundleOptions = {}
): GeneratedBundleResult {
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = Math.min(options.ttlMs ?? BUNDLE_VALIDITY_MS, MAX_BUNDLE_EXPIRY_MS);
  const expiresAtMs = nowMs + ttlMs;
  const numOpks = options.numOpks ?? DEFAULT_OPK_POOL_SIZE;
  const numPqOt = options.numPqOt ?? DEFAULT_PQ_OT_POOL_SIZE;
  const bundleSeq = options.bundleSeq ?? 1;
  if (!Number.isInteger(bundleSeq) || bundleSeq < 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "bundleSeq must be a positive integer");
  }

  const baseId = nextRandomU32Id();
  const spkId = (baseId + 1) >>> 0;
  const epkId = (baseId + 2) >>> 0;
  const pqLrId = (baseId + 3) >>> 0;

  const spk = generateRandomX25519KeyPair();
  const epk = generateRandomX25519KeyPair();
  const pqLr = generateRandomMlKem768KeyPair();

  const opks = new Map<number, X25519KeyPair>();
  let firstOpk: PublicOneTimeX25519 | undefined;
  for (const i of Array.from({ length: numOpks }, (_, idx) => idx)) {
    const id = (baseId + 100 + i) >>> 0;
    const kp = generateRandomX25519KeyPair();
    opks.set(id, kp);
    if (i === 0) {
      firstOpk = {
        id,
        pub: kp.pub,
        sig: signOneTimePrekey(identity, 0x01, id, kp.pub, expiresAtMs),
      };
    }
  }

  const pqOts = new Map<number, MlKemKeyPair>();
  let firstPqOt: PublicOneTimeKem | undefined;
  for (const i of Array.from({ length: numPqOt }, (_, idx) => idx)) {
    const id = (baseId + 10_000 + i) >>> 0;
    const kp = generateRandomMlKem768KeyPair();
    pqOts.set(id, kp);
    if (i === 0) {
      firstPqOt = {
        id,
        pub: kp.pub,
        sig: signOneTimePrekey(identity, 0x02, id, kp.pub, expiresAtMs),
      };
    }
  }

  const unsigned = {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    deviceId: assertValidDeviceId(identity.deviceId),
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
    publicBundle: {
      ...unsigned,
      bundleSig,
      opk: firstOpk,
      pqOt: firstPqOt,
    },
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

/** Restore-safe bundle generation after recovery-phrase wipe: uses nextMonotonicSeq(minBundleSeq, nowMs). */
export function restorePrekeyBundle(
  identity: LongTermIdentity,
  options: GenerateBundleOptions & { readonly minBundleSeq?: number | undefined } = {}
): GeneratedBundleResult {
  const nowMs = options.nowMs ?? Date.now();
  const bundleSeq = nextMonotonicSeq(options.minBundleSeq ?? 0, nowMs);
  return generatePrekeyBundle(identity, { ...options, nowMs, bundleSeq });
}

/**
 * Rotate SPK, EPK_env, and PQ_PK_lr on schedule (7 days), keeping previous keys
 * only inside their 7-day grace retention window, zeroizing expired prior keys,
 * and advertising existing pool one-time prekeys (never discarding generated pools).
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
    numOpks: 0,
    numPqOt: 0,
    bundleSeq: options.bundleSeq ?? currentSecrets.bundleSeq + 1,
  });

  // Retain prior retired generations until each key's own retainUntilMs (expiresAtMs + CLOCK_SKEW_TOLERANCE_MS),
  // zeroizing any expired keys. Supports >= 2 concurrent retired generations across 7d rotations of 14d bundles.
  const priorSpks = currentSecrets.retiredSpks ?? (currentSecrets.previousSpk ? [currentSecrets.previousSpk] : []);
  const keptSpks: RetiredSpk[] = [];
  for (const prev of priorSpks) {
    if (nowMs <= prev.retainUntilMs) {
      keptSpks.push(prev);
    } else {
      zeroize(prev.spkPriv);
    }
  }

  const priorEpks = currentSecrets.retiredEpks ?? (currentSecrets.previousEpk ? [currentSecrets.previousEpk] : []);
  const keptEpks: RetiredEpk[] = [];
  for (const prev of priorEpks) {
    if (nowMs <= prev.retainUntilMs) {
      keptEpks.push(prev);
    } else {
      zeroize(prev.epkPriv);
    }
  }

  const priorPqLrs = currentSecrets.retiredPqLrs ?? (currentSecrets.previousPqLr ? [currentSecrets.previousPqLr] : []);
  const keptPqLrs: RetiredPqLr[] = [];
  for (const prev of priorPqLrs) {
    if (nowMs <= prev.retainUntilMs) {
      keptPqLrs.push(prev);
    } else {
      zeroize(prev.pqLrPriv);
    }
  }

  const currentRetainUntilMs = currentSecrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS;
  const keepCurrentAsPrevious = nowMs <= currentRetainUntilMs;

  if (keepCurrentAsPrevious) {
    keptSpks.unshift({
      spkId: currentSecrets.spkId,
      spkPriv: currentSecrets.spkPriv,
      spkPub: currentSecrets.spkPub,
      retainUntilMs: currentRetainUntilMs,
    });
    keptEpks.unshift({
      epkId: currentSecrets.epkId,
      epkPriv: currentSecrets.epkPriv,
      epkPub: currentSecrets.epkPub,
      retainUntilMs: currentRetainUntilMs,
    });
    keptPqLrs.unshift({
      pqLrId: currentSecrets.pqLrId,
      pqLrPriv: currentSecrets.pqLrPriv,
      pqLrPub: currentSecrets.pqLrPub,
      retainUntilMs: currentRetainUntilMs,
    });
  } else {
    zeroize(currentSecrets.spkPriv, currentSecrets.epkPriv, currentSecrets.pqLrPriv);
  }

  const firstOpkEntry = currentSecrets.opks.entries().next().value;
  const advertisedOpk: PublicOneTimeX25519 | undefined = firstOpkEntry
    ? {
      id: firstOpkEntry[0],
      pub: firstOpkEntry[1].pub,
      sig: signOneTimePrekey(identity, 0x01, firstOpkEntry[0], firstOpkEntry[1].pub, next.publicBundle.expiresAtMs),
    }
    : undefined;

  const firstPqEntry = currentSecrets.pqOts.entries().next().value;
  const advertisedPqOt: PublicOneTimeKem | undefined = firstPqEntry
    ? {
      id: firstPqEntry[0],
      pub: firstPqEntry[1].pub,
      sig: signOneTimePrekey(identity, 0x02, firstPqEntry[0], firstPqEntry[1].pub, next.publicBundle.expiresAtMs),
    }
    : undefined;

  const clonedOpks = new Map<number, X25519KeyPair>();
  for (const [id, kp] of currentSecrets.opks) {
    clonedOpks.set(id, { pub: kp.pub.slice(), priv: kp.priv.slice() });
  }
  const clonedPqOts = new Map<number, MlKemKeyPair>();
  for (const [id, kp] of currentSecrets.pqOts) {
    clonedPqOts.set(id, { pub: kp.pub.slice(), priv: kp.priv.slice() });
  }

  return {
    publicBundle: {
      ...next.publicBundle,
      opk: advertisedOpk,
      pqOt: advertisedPqOt,
    },
    secrets: {
      ...next.secrets,
      retiredSpks: keptSpks,
      retiredEpks: keptEpks,
      retiredPqLrs: keptPqLrs,
      previousSpk: keptSpks[0],
      previousEpk: keptEpks[0],
      previousPqLr: keptPqLrs[0],
      opks: clonedOpks,
      pqOts: clonedPqOts,
    },
  };
}

export interface VerifyBundleOptions {
  readonly minBundleSeq?: number | undefined;
  readonly allowOtkFallback?: boolean | undefined;
}

/** Verify identity binding, bundle Ed25519 signature, bundleSeq, clock bounds, and OTK signatures. */
export function verifyPrekeyBundle(
  bundle: PublicPrekeyBundle,
  nowMs: number = Date.now(),
  options: VerifyBundleOptions = {}
): PublicPrekeyBundle {
  if (bundle.protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported bundle protocol version ${String(bundle.protocolVersion)}`);
  }
  if (bundle.suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported bundle suite ${String(bundle.suiteId)}`);
  }
  if (bundle.expiresAtMs - bundle.issuedAtMs > MAX_BUNDLE_EXPIRY_MS || bundle.expiresAtMs < bundle.issuedAtMs) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "Bundle expiry bounds invalid");
  }
  if (bundle.issuedAtMs > nowMs + CLOCK_SKEW_TOLERANCE_MS) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "Prekey bundle issuedAtMs is too far in the future");
  }
  if (nowMs > bundle.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "Prekey bundle has expired");
  }
  if (bundle.bundleSeq > nowMs + MAX_SEQ_FUTURE_MS) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", `Bundle sequence implausible (${String(bundle.bundleSeq)} > now + 1d)`);
  }
  if (options.minBundleSeq !== undefined && bundle.bundleSeq < options.minBundleSeq) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", `Bundle sequence rollback rejected (${String(bundle.bundleSeq)} < ${String(options.minBundleSeq)})`);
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

  let verifiedOpk = bundle.opk;
  if (bundle.opk) {
    assertExactLength(bundle.opk.pub, X25519_KEY_BYTES, "opk.pub");
    if (!verifyOneTimePrekeySignature(bundle, 0x01, bundle.opk)) {
      if (options.allowOtkFallback) {
        verifiedOpk = undefined;
      } else {
        throw new OrbitCryptoError("INVALID_SIGNATURE", "One-time OPK signature verification failed");
      }
    }
  }

  let verifiedPqOt = bundle.pqOt;
  if (bundle.pqOt) {
    if (bundle.pqOt.pub.length !== MLKEM768_PK_BYTES) {
      if (options.allowOtkFallback) {
        verifiedPqOt = undefined;
      } else {
        throw new OrbitCryptoError("MLKEM_FAILURE", "Invalid one-time ML-KEM-768 public key length");
      }
    } else if (!verifyOneTimePrekeySignature(bundle, 0x02, bundle.pqOt)) {
      if (options.allowOtkFallback) {
        verifiedPqOt = undefined;
      } else {
        throw new OrbitCryptoError("INVALID_SIGNATURE", "One-time PQ_OT signature verification failed");
      }
    }
  }

  return {
    ...bundle,
    opk: verifiedOpk,
    pqOt: verifiedPqOt,
  };
}

export function encodePrekeyBundle(bundle: PublicPrekeyBundle): Uint8Array {
  const writer = new BinaryWriter()
    .writeU8(bundle.protocolVersion)
    .writeU16(bundle.suiteId)
    .writeU32(bundle.deviceId)
    .writeFixed(bundle.inboxId, INBOX_ID_BYTES, "inboxId")
    .writeU64(bundle.bundleSeq)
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
    writer
      .writeU8(1)
      .writeU32(bundle.opk.id)
      .writeFixed(bundle.opk.pub, X25519_KEY_BYTES, "opk.pub")
      .writeFixed(bundle.opk.sig, ED25519_SIG_BYTES, "opk.sig");
  } else {
    writer.writeU8(0);
  }

  if (bundle.pqOt) {
    writer
      .writeU8(1)
      .writeU32(bundle.pqOt.id)
      .writeFixed(bundle.pqOt.pub, MLKEM768_PK_BYTES, "pqOt.pub")
      .writeFixed(bundle.pqOt.sig, ED25519_SIG_BYTES, "pqOt.sig");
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
  const inboxId = reader.readFixed(INBOX_ID_BYTES);
  const bundleSeq = reader.readU64Number();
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
    opk = { id: reader.readU32(), pub: reader.readFixed(X25519_KEY_BYTES), sig: reader.readFixed(ED25519_SIG_BYTES) };
  } else if (hasOpk !== 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed opk flag in prekey bundle");
  }

  const hasPqOt = reader.readU8();
  let pqOt: PublicOneTimeKem | undefined;
  if (hasPqOt === 1) {
    pqOt = { id: reader.readU32(), pub: reader.readFixed(MLKEM768_PK_BYTES), sig: reader.readFixed(ED25519_SIG_BYTES) };
  } else if (hasPqOt !== 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Malformed pqOt flag in prekey bundle");
  }

  reader.assertEnd();

  return {
    protocolVersion,
    suiteId,
    deviceId,
    inboxId,
    bundleSeq,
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

