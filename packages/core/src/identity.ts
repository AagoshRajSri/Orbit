import { entropyToMnemonic, generateMnemonic, mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist as englishWordlist } from "@scure/bip39/wordlists/english.js";
import {
  DEFAULT_DEVICE_ID,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  INBOX_ID_BYTES,
  MASTER_SEED_BYTES,
  PROTOCOL_VERSION,
  RECEIVE_SECRET_BYTES,
  SEED_VERSION,
  SUITE_ID,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryWriter, assertExactLength, concatBytes, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import {
  ed25519FromSeed,
  ed25519Sign,
  ed25519Verify,
  hkdfSha256,
  randomBytes,
  x25519FromSeed,
} from "./primitives.js";

const SEED_INFO_PREFIX = lengthPrefixLabel("Orbit-Seed-v1");
const ID_BIND_PREFIX = UTF8_ENCODER.encode("Orbit-IdBind-v1");
const LP_IK_SIG = lengthPrefixLabel("IK_sig");
const LP_IK_DH = lengthPrefixLabel("IK_dh");
const LP_INBOX_ID = lengthPrefixLabel("inbox_id");
const LP_RECV_SECRET = lengthPrefixLabel("receive_secret");

export interface PublicIdentityTuple {
  readonly ikSigPub: Uint8Array;
  readonly ikDhPub: Uint8Array;
  readonly deviceId: number;
}

export interface LongTermIdentity extends PublicIdentityTuple {
  readonly seedVersion: number;
  readonly inboxEpoch: number;
  readonly ikSigPriv: Uint8Array;
  readonly ikDhPriv: Uint8Array;
  readonly idBindingSig: Uint8Array;
  readonly inboxId: Uint8Array;
  readonly receiveSecret: Uint8Array;
}

export interface DeriveIdentityOptions {
  readonly inboxEpoch?: number;
  readonly seedVersion?: number;
  readonly deviceId?: number;
}

/** Validate that deviceId is an integer in [1..0xffffffff] (rejecting 0). */
export function assertValidDeviceId(deviceId: number): number {
  if (!Number.isInteger(deviceId) || deviceId < 1 || deviceId > 0xffff_ffff) {
    throw new OrbitCryptoError("INVALID_LENGTH", "deviceId must be an integer in [1..0xffffffff]");
  }
  return deviceId;
}

/** Generate 256-bit CSPRNG master seed. */
export function generateMasterSeed(): Uint8Array {
  return randomBytes(MASTER_SEED_BYTES);
}

/** Generate a 24-word (256-bit) BIP-39 recovery phrase. */
export function generateRecoveryPhrase(): string {
  return generateMnemonic(englishWordlist, 256);
}

/** Encode a 32-byte master seed into a 24-word BIP-39 recovery phrase. */
export function masterSeedToRecoveryPhrase(masterSeed: Uint8Array): string {
  assertExactLength(masterSeed, MASTER_SEED_BYTES, "masterSeed");
  return entropyToMnemonic(masterSeed, englishWordlist);
}

/** Validate a 24-word English BIP-39 phrase and checksum. */
export function validateRecoveryPhrase(phrase: string): boolean {
  const normalized = phrase.trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized.split(" ").length !== 24) return false;
  return validateMnemonic(normalized, englishWordlist);
}

/** Recover the 32-byte master seed from a validated 24-word recovery phrase. */
export function mnemonicToMasterSeed(phrase: string): Uint8Array {
  const normalized = phrase.trim().toLowerCase().replace(/\s+/g, " ");
  if (!validateRecoveryPhrase(normalized)) {
    throw new OrbitCryptoError("INVALID_SEED_PHRASE", "Invalid 24-word BIP-39 recovery phrase");
  }
  const entropy = mnemonicToEntropy(normalized, englishWordlist);
  assertExactLength(entropy, MASTER_SEED_BYTES, "mnemonic entropy");
  return entropy;
}

/** Pick 3 distinct random 0-based word indices [0..23] using modulo-bias-free rejection sampling. */
export function pickRecoveryVerificationIndices(count = 3): readonly number[] {
  const indices = new Set<number>();
  // Stryker disable next-line UpdateOperator,ConditionalExpression: infinite loop mutant
  for (let attempts = 0; attempts < 512 && indices.size < count; attempts++) {
    const rnd = randomBytes(1)[0] ?? 255;
    if (rnd >= 240) continue; // 240 = 24 * 10; reject 240..255 to eliminate modulo bias
    const idx = rnd % 24;
    indices.add(idx);
  }
  if (indices.size < count) {
    throw new OrbitCryptoError("INVALID_STATE", "Rejection sampling exceeded attempt budget");
  }
  return [...indices].sort((a, b) => a - b);
}

/** Verify user re-entry of the requested recovery words during onboarding. */
export function verifyRecoveryWords(
  phrase: string,
  checks: ReadonlyArray<{ readonly index: number; readonly word: string }>,
  expectedIndices?: readonly number[]
): boolean {
  if (!validateRecoveryPhrase(phrase) || checks.length < 3) return false;
  const words = phrase.trim().toLowerCase().replace(/\s+/g, " ").split(" ");
  const seenIndices = new Set<number>();
  for (const check of checks) {
    if (!Number.isInteger(check.index) || check.index < 0 || check.index >= 24) return false;
    if (seenIndices.has(check.index)) return false;
    seenIndices.add(check.index);
    const expected = words[check.index];
    if (expected === undefined || expected !== check.word.trim().toLowerCase()) {
      return false;
    }
  }
  if (expectedIndices !== undefined) {
    if (seenIndices.size !== expectedIndices.length) return false;
    for (const idx of expectedIndices) {
      if (!seenIndices.has(idx)) return false;
    }
  }
  return true;
}

/** Canonical binary bytes signed by IK_sig to bind IK_sig, IK_dh, and device_id. */
export function encodeIdentityBindingBytes(pub: PublicIdentityTuple): Uint8Array {
  return new BinaryWriter()
    .writeFixed(ID_BIND_PREFIX)
    .writeU8(PROTOCOL_VERSION)
    .writeU16(SUITE_ID)
    .writeU32(pub.deviceId)
    .writeFixed(pub.ikSigPub, ED25519_KEY_BYTES, "ikSigPub")
    .writeFixed(pub.ikDhPub, X25519_KEY_BYTES, "ikDhPub")
    .toBytes();
}

export function verifyIdentityBinding(pub: PublicIdentityTuple, idBindingSig: Uint8Array): boolean {
  if (idBindingSig.length !== ED25519_SIG_BYTES) return false;
  return ed25519Verify(idBindingSig, encodeIdentityBindingBytes(pub), pub.ikSigPub);
}

/**
 * Derive ONLY long-term identity material (IK_sig, IK_dh, inbox_id, receive_secret)
 * from a 32-byte masterSeed (ORBIT_PROTOCOL.md §2.2 Option A + C1).
 *
 * Prekeys, ephemeral keys, and Double Ratchet keys are NEVER derived from the seed.
 */
export function deriveLongTermIdentity(
  masterSeed: Uint8Array,
  options: DeriveIdentityOptions = {}
): LongTermIdentity {
  assertExactLength(masterSeed, MASTER_SEED_BYTES, "masterSeed");

  const seedVersion = options.seedVersion ?? SEED_VERSION;
  if (seedVersion !== SEED_VERSION) {
    throw new OrbitCryptoError("INVALID_SEED_VERSION", `Unsupported seed_version ${String(seedVersion)}`);
  }

  const inboxEpoch = options.inboxEpoch ?? 0;
  if (!Number.isInteger(inboxEpoch) || inboxEpoch < 0 || inboxEpoch > 0xffff_ffff) {
    throw new OrbitCryptoError("INVALID_LENGTH", "inboxEpoch out of u32 range");
  }

  const deviceId = options.deviceId ?? DEFAULT_DEVICE_ID;
  if (!Number.isInteger(deviceId) || deviceId < 1 || deviceId > 0xffff_ffff) {
    throw new OrbitCryptoError("INVALID_LENGTH", "deviceId must be an integer in [1..0xffffffff]");
  }
  const infoBase = new BinaryWriter()
    .writeFixed(SEED_INFO_PREFIX)
    .writeU8(seedVersion)
    .writeU16(SUITE_ID)
    .toBytes();

  const ikSigInfo = new BinaryWriter()
    .writeFixed(infoBase)
    .writeFixed(LP_IK_SIG)
    .writeU32(deviceId)
    .toBytes();

  const ikDhInfo = new BinaryWriter()
    .writeFixed(infoBase)
    .writeFixed(LP_IK_DH)
    .writeU32(deviceId)
    .toBytes();

  const inboxIdInfo = new BinaryWriter()
    .writeFixed(infoBase)
    .writeFixed(LP_INBOX_ID)
    .writeU32(inboxEpoch)
    .toBytes();

  const receiveSecretInfo = new BinaryWriter()
    .writeFixed(infoBase)
    .writeFixed(LP_RECV_SECRET)
    .writeU32(inboxEpoch)
    .toBytes();

  const ikSigSeed = hkdfSha256(masterSeed, ZERO_SALT_32, ikSigInfo, ED25519_KEY_BYTES);
  const ikDhSeed = hkdfSha256(masterSeed, ZERO_SALT_32, ikDhInfo, X25519_KEY_BYTES);
  const inboxId = hkdfSha256(masterSeed, ZERO_SALT_32, inboxIdInfo, INBOX_ID_BYTES);
  const receiveSecret = hkdfSha256(masterSeed, ZERO_SALT_32, receiveSecretInfo, RECEIVE_SECRET_BYTES);

  const ikSig = ed25519FromSeed(ikSigSeed);
  const ikDh = x25519FromSeed(ikDhSeed);
  zeroize(ikSigSeed, ikDhSeed);

  const bindingMsg = concatBytes(
    encodeIdentityBindingBytes({ ikSigPub: ikSig.pub, ikDhPub: ikDh.pub, deviceId })
  );
  const idBindingSig = ed25519Sign(bindingMsg, ikSig.priv);

  return {
    seedVersion,
    inboxEpoch,
    deviceId,
    ikSigPub: ikSig.pub,
    ikSigPriv: ikSig.priv,
    ikDhPub: ikDh.pub,
    ikDhPriv: ikDh.priv,
    idBindingSig,
    inboxId,
    receiveSecret,
  };
}

