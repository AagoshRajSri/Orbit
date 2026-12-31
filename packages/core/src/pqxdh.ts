import {
  type BundleSecrets,
  type PublicPrekeyBundle,
  verifyPrekeyBundle,
} from "./bundles.js";
import {
  CLOCK_SKEW_TOLERANCE_MS,
  ED25519_KEY_BYTES,
  F32_DOMAIN_PREFIX,
  GLARE_RETIRE_MAX_MESSAGES,
  GLARE_RETIRE_TIMEOUT_MS,
  KEY_RETENTION_GRACE_MS,
  MAX_INIT_TAGS_PER_IDENTITY_PER_SPK,
  MAX_INIT_TAGS_PER_SPK,
  MAX_INIT_TAGS_PER_UNKNOWN_IDENTITY_PER_SPK,
  MLKEM768_CT_BYTES,
  PROTOCOL_VERSION,
  RESERVED_KNOWN_CONTACT_INIT_TAGS,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryReader, BinaryWriter, bytesToHex, concatBytes, constantTimeEqual, lengthPrefixLabel, lexCompareBytes, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity, type PublicIdentityTuple, encodeIdentityBindingBytes } from "./identity.js";
import {
  generateRandomX25519KeyPair,
  hkdfSha256,
  mlKem768Decapsulate,
  mlKem768Encapsulate,
  sha256Hash,
  x25519SharedSecret,
} from "./primitives.js";
import {
  type RatchetPacket,
  type RatchetState,
  ratchetDecrypt,
} from "./ratchet.js";

const AD_PREFIX = UTF8_ENCODER.encode("Orbit-AD-v1");
const TRANSCRIPT_PREFIX = lengthPrefixLabel("Orbit-PQXDH-Transcript-v1");
const PQXDH_INFO_PREFIX = lengthPrefixLabel("Orbit-PQXDH-v1");
const INIT_REPLAY_TAG_PREFIX = lengthPrefixLabel("Orbit-InitReplayTag-v1");

export interface PQXDHHeader {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly spkId: number;
  readonly hasOpk: boolean;
  readonly opkId?: number | undefined;
  readonly pqIsOneTime: boolean;
  readonly pqKeyId: number;
  readonly ekAPub: Uint8Array;
  readonly ctKem: Uint8Array;
}

export interface PQXDHInitResult {
  readonly sessionKey: Uint8Array;
  readonly ad: Uint8Array;
  readonly header: PQXDHHeader;
  readonly transcriptHash: Uint8Array;
}

export interface PQXDHRespondResult {
  readonly sessionKey: Uint8Array;
  readonly ad: Uint8Array;
  readonly initTag: Uint8Array;
  readonly transcriptHash: Uint8Array;
  readonly usedSpkPriv: Uint8Array;
  readonly usedSpkPub: Uint8Array;
}

export interface ReplayCacheEntry {
  readonly sessionId: string;
  readonly identityHash: string;
  readonly isKnownContact?: boolean | undefined;
}

const IDENTITY_TUPLE_HASH_PREFIX = lengthPrefixLabel("Orbit-IdentityTupleHash-v1");

/**
 * Compute canonical hex hash of an authenticated PublicIdentityTuple (ikSigPub, ikDhPub, deviceId).
 * Domain-separated from Orbit-IdBind-v1. Sessions are keyed strictly by this hash.
 */
export function computeIdentityTupleHash(tuple: PublicIdentityTuple): string {
  return bytesToHex(sha256Hash(concatBytes(IDENTITY_TUPLE_HASH_PREFIX, encodeIdentityBindingBytes(tuple))));
}

/**
 * Seen-initial-message cache partitioned by spkId, mapping `init_tag -> { sessionId, identityHash }`.
 * - Drops entire partition cleanly when SPK expires.
 * - Reserves capacity for known contacts; enforces tiny quota + separate cap for unknown identities.
 * - REJECTS new entries instead of FIFO eviction when full.
 */
export class PartitionedReplayCache {
  private readonly partitions = new Map<number, Map<string, ReplayCacheEntry>>();
  private readonly identityCounts = new Map<number, Map<string, number>>();
  private readonly unknownCounts = new Map<number, number>();
  private readonly maxTagsPerSpk: number;
  private readonly reservedKnownContacts: number;
  private readonly maxTagsPerIdentityPerSpk: number;
  private readonly maxTagsPerUnknownIdentityPerSpk: number;

  public constructor(
    options: {
      readonly maxTagsPerSpk?: number;
      readonly reservedKnownContacts?: number;
      readonly maxTagsPerIdentityPerSpk?: number;
      readonly maxTagsPerUnknownIdentityPerSpk?: number;
    } = {}
  ) {
    this.maxTagsPerSpk = options.maxTagsPerSpk ?? MAX_INIT_TAGS_PER_SPK;
    this.reservedKnownContacts =
      options.reservedKnownContacts ??
      Math.min(RESERVED_KNOWN_CONTACT_INIT_TAGS, Math.floor(this.maxTagsPerSpk * 0.6));
    this.maxTagsPerIdentityPerSpk = options.maxTagsPerIdentityPerSpk ?? MAX_INIT_TAGS_PER_IDENTITY_PER_SPK;
    this.maxTagsPerUnknownIdentityPerSpk =
      options.maxTagsPerUnknownIdentityPerSpk ?? MAX_INIT_TAGS_PER_UNKNOWN_IDENTITY_PER_SPK;
  }

  public has(spkId: number, initTag: Uint8Array): boolean {
    const part = this.partitions.get(spkId);
    if (!part) return false;
    return part.has(bytesToHex(initTag));
  }

  public getEntry(spkId: number, initTag: Uint8Array): ReplayCacheEntry | undefined {
    return this.partitions.get(spkId)?.get(bytesToHex(initTag));
  }

  public getSessionId(spkId: number, initTag: Uint8Array): string | undefined {
    return this.partitions.get(spkId)?.get(bytesToHex(initTag))?.sessionId;
  }

  public checkWritable(
    spkId: number,
    initTag: Uint8Array,
    identityHash?: string,
    isKnownContact = true
  ): void {
    const hex = bytesToHex(initTag);
    const part = this.partitions.get(spkId);
    if (!part) return;
    if (part.has(hex)) {
      throw new OrbitCryptoError("INITIAL_REPLAY_DETECTED", "Initial handshake message replay rejected");
    }
    if (identityHash !== undefined) {
      const count = this.identityCounts.get(spkId)?.get(identityHash) ?? 0;
      const quota = isKnownContact ? this.maxTagsPerIdentityPerSpk : this.maxTagsPerUnknownIdentityPerSpk;
      if (count >= quota) {
        throw new OrbitCryptoError(
          "IDENTITY_INIT_QUOTA_EXCEEDED",
          `Per-identity init quota exceeded for spkId ${String(spkId)} (cap ${String(quota)})`
        );
      }
    }
    if (!isKnownContact) {
      const unknownCap = Math.max(0, this.maxTagsPerSpk - this.reservedKnownContacts);
      const unknownCount = this.unknownCounts.get(spkId) ?? 0;
      if (unknownCount >= unknownCap) {
        throw new OrbitCryptoError(
          "INIT_CACHE_FULL",
          `Unknown-identity replay cache cap reached for spkId ${String(spkId)} (cap ${String(unknownCap)})`
        );
      }
    }
    if (part.size >= this.maxTagsPerSpk) {
      throw new OrbitCryptoError(
        "INIT_CACHE_FULL",
        `Replay cache partition for spkId ${String(spkId)} is full (cap ${String(this.maxTagsPerSpk)})`
      );
    }
  }

  /** Call only AFTER initial AEAD decryption verification succeeds. */
  public commit(spkId: number, initTag: Uint8Array, entry: ReplayCacheEntry): void {
    if (!entry.sessionId || !entry.identityHash) {
      throw new OrbitCryptoError("INVALID_STATE", "Replay cache commit requires non-empty sessionId and identityHash");
    }
    const isKnown = entry.isKnownContact ?? true;
    this.checkWritable(spkId, initTag, entry.identityHash, isKnown);
    let part = this.partitions.get(spkId);
    if (!part) {
      part = new Map<string, ReplayCacheEntry>();
      this.partitions.set(spkId, part);
    }
    part.set(bytesToHex(initTag), entry);
    let counts = this.identityCounts.get(spkId);
    if (!counts) {
      counts = new Map<string, number>();
      this.identityCounts.set(spkId, counts);
    }
    counts.set(entry.identityHash, (counts.get(entry.identityHash) ?? 0) + 1);
    if (!isKnown) {
      this.unknownCounts.set(spkId, (this.unknownCounts.get(spkId) ?? 0) + 1);
    }
  }

  public dropPartition(spkId: number): void {
    this.partitions.delete(spkId);
    this.identityCounts.delete(spkId);
    this.unknownCounts.delete(spkId);
  }

  public partitionSize(spkId: number): number {
    return this.partitions.get(spkId)?.size ?? 0;
  }
}

export function buildAssociatedData(
  sender: PublicIdentityTuple,
  recipient: PublicIdentityTuple
): Uint8Array {
  return new BinaryWriter()
    .writeFixed(AD_PREFIX)
    .writeU8(PROTOCOL_VERSION)
    .writeU16(SUITE_ID)
    .writeFixed(sender.ikSigPub, ED25519_KEY_BYTES, "sender.ikSigPub")
    .writeFixed(sender.ikDhPub, X25519_KEY_BYTES, "sender.ikDhPub")
    .writeU32(sender.deviceId)
    .writeFixed(recipient.ikSigPub, ED25519_KEY_BYTES, "recipient.ikSigPub")
    .writeFixed(recipient.ikDhPub, X25519_KEY_BYTES, "recipient.ikDhPub")
    .writeU32(recipient.deviceId)
    .toBytes();
}

export function buildTranscriptHash(
  sender: PublicIdentityTuple,
  recipient: PublicIdentityTuple,
  header: PQXDHHeader
): Uint8Array {
  const writer = new BinaryWriter()
    .writeFixed(TRANSCRIPT_PREFIX)
    .writeU8(header.protocolVersion)
    .writeU16(header.suiteId)
    .writeFixed(sender.ikSigPub, ED25519_KEY_BYTES, "sender.ikSigPub")
    .writeFixed(sender.ikDhPub, X25519_KEY_BYTES, "sender.ikDhPub")
    .writeU32(sender.deviceId)
    .writeFixed(recipient.ikSigPub, ED25519_KEY_BYTES, "recipient.ikSigPub")
    .writeFixed(recipient.ikDhPub, X25519_KEY_BYTES, "recipient.ikDhPub")
    .writeU32(recipient.deviceId)
    .writeU32(header.spkId)
    .writeU8(header.pqIsOneTime ? 1 : 0)
    .writeU32(header.pqKeyId)
    .writeU8(header.hasOpk ? 1 : 0);

  if (header.hasOpk) {
    writer.writeU32(header.opkId ?? 0);
  }
  writer
    .writeFixed(header.ekAPub, X25519_KEY_BYTES, "ekAPub")
    .writeFixed(header.ctKem, MLKEM768_CT_BYTES, "ctKem");

  return sha256Hash(writer.toBytes());
}

export function derivePQXDHKey(
  dh1: Uint8Array,
  dh2: Uint8Array,
  dh3: Uint8Array,
  dh4: Uint8Array | null,
  ssKem: Uint8Array,
  transcriptHash: Uint8Array,
  suiteId: number
): Uint8Array {
  const ikm = dh4
    ? concatBytes(F32_DOMAIN_PREFIX, dh1, dh2, dh3, dh4, ssKem)
    : concatBytes(F32_DOMAIN_PREFIX, dh1, dh2, dh3, ssKem);
  const info = new BinaryWriter()
    .writeFixed(PQXDH_INFO_PREFIX)
    .writeU16(suiteId)
    .writeFixed(transcriptHash, 32, "transcriptHash")
    .toBytes();
  try {
    return hkdfSha256(ikm, ZERO_SALT_32, info, SYMMETRIC_KEY_BYTES);
  } finally {
    zeroize(ikm);
  }
}

export interface InitialReplayTagKeyIds {
  readonly spkId: number;
  readonly hasOpk: boolean;
  readonly opkId?: number | undefined;
  readonly pqKeyId: number;
}

export function computeInitialReplayTag(
  senderIkDhPub: Uint8Array,
  ekAPub: Uint8Array,
  ctKem: Uint8Array,
  keyIds: InitialReplayTagKeyIds
): Uint8Array {
  const w = new BinaryWriter()
    .writeFixed(INIT_REPLAY_TAG_PREFIX)
    .writeFixed(senderIkDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(keyIds.spkId)
    .writeU8(keyIds.hasOpk ? 1 : 0);
  if (keyIds.hasOpk) {
    w.writeU32(keyIds.opkId ?? 0);
  }
  w.writeU32(keyIds.pqKeyId)
    .writeFixed(ekAPub, X25519_KEY_BYTES, "ekAPub")
    .writeFixed(ctKem, MLKEM768_CT_BYTES, "ctKem");
  return sha256Hash(w.toBytes());
}

export function encodePQXDHHeader(header: PQXDHHeader): Uint8Array {
  const w = new BinaryWriter()
    .writeU8(header.protocolVersion)
    .writeU16(header.suiteId)
    .writeU32(header.spkId)
    .writeU8(header.hasOpk ? 1 : 0);
  if (header.hasOpk) {
    w.writeU32(header.opkId ?? 0);
  }
  return w
    .writeU8(header.pqIsOneTime ? 1 : 0)
    .writeU32(header.pqKeyId)
    .writeFixed(header.ekAPub, X25519_KEY_BYTES, "ekAPub")
    .writeFixed(header.ctKem, MLKEM768_CT_BYTES, "ctKem")
    .toBytes();
}

export function decodePQXDHHeader(bytes: Uint8Array): PQXDHHeader {
  const r = new BinaryReader(bytes);
  const protocolVersion = r.readU8();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported header protocol version ${String(protocolVersion)}`);
  }
  const suiteId = r.readU16();
  if (suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported suite ${String(suiteId)}`);
  }
  const spkId = r.readU32();
  const hasOpkByte = r.readU8();
  if (hasOpkByte !== 0 && hasOpkByte !== 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid hasOpk byte");
  }
  const hasOpk = hasOpkByte === 1;
  const opkId = hasOpk ? r.readU32() : undefined;
  const pqOtByte = r.readU8();
  if (pqOtByte !== 0 && pqOtByte !== 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid pqIsOneTime byte");
  }
  const pqIsOneTime = pqOtByte === 1;
  const pqKeyId = r.readU32();
  const ekAPub = r.readFixed(X25519_KEY_BYTES);
  const ctKem = r.readFixed(MLKEM768_CT_BYTES);
  r.assertEnd();

  return {
    protocolVersion,
    suiteId,
    spkId,
    hasOpk,
    opkId,
    pqIsOneTime,
    pqKeyId,
    ekAPub,
    ctKem,
  };
}

export type InitiateTargetOptions =
  | {
      readonly expectedIdentity: PublicIdentityTuple;
      readonly expectedInboxId: Uint8Array;
      readonly tofu?: false | undefined;
    }
  | {
      readonly tofu: true;
      readonly expectedIdentity?: undefined;
      readonly expectedInboxId?: undefined;
    };

export type InitiateOptions = InitiateTargetOptions & {
  readonly senderIdentity: LongTermIdentity;
  readonly recipientBundle: PublicPrekeyBundle;
  readonly nowMs?: number | undefined;
  readonly minBundleSeq?: number | undefined;
  readonly allowOtkFallback?: boolean | undefined;
};

/** Initiator side of fail-closed PQXDH handshake. */
export function pqxdhInitiate(options: InitiateOptions): PQXDHInitResult {
  const { senderIdentity, recipientBundle } = options;
  const verifiedBundle = verifyPrekeyBundle(recipientBundle, options.nowMs ?? Date.now(), {
    minBundleSeq: options.minBundleSeq,
    allowOtkFallback: options.allowOtkFallback,
  });

  if (!options.tofu) {
    const maybeTarget = options as { expectedIdentity?: PublicIdentityTuple; expectedInboxId?: Uint8Array };
    if (!maybeTarget.expectedIdentity || !maybeTarget.expectedInboxId) {
      throw new OrbitCryptoError("INVALID_STATE", "pqxdhInitiate requires expectedIdentity + expectedInboxId or { tofu: true }");
    }
    const { expectedIdentity, expectedInboxId } = maybeTarget;
    if (expectedInboxId.length !== verifiedBundle.inboxId.length || !constantTimeEqual(expectedInboxId, verifiedBundle.inboxId)) {
      throw new OrbitCryptoError("KEY_CHANGED", "Recipient inboxId does not match expected contact");
    }
    const matchesSig = constantTimeEqual(expectedIdentity.ikSigPub, verifiedBundle.ikSigPub);
    const matchesDh = constantTimeEqual(expectedIdentity.ikDhPub, verifiedBundle.ikDhPub);
    const matchesDev = expectedIdentity.deviceId === verifiedBundle.deviceId;
    if (!matchesSig || !matchesDh || !matchesDev) {
      throw new OrbitCryptoError("KEY_CHANGED", "Recipient identity key does not match expected contact");
    }
  }

  const pqPub = verifiedBundle.pqOt ? verifiedBundle.pqOt.pub : verifiedBundle.pqLrPub;
  const pqKeyId = verifiedBundle.pqOt ? verifiedBundle.pqOt.id : verifiedBundle.pqLrId;
  const pqIsOneTime = verifiedBundle.pqOt !== undefined;

  // Fail-closed ML-KEM-768 encapsulation
  const { cipherText: ctKem, sharedSecret: ssKem } = mlKem768Encapsulate(pqPub);

  const ekA = generateRandomX25519KeyPair();
  const dh1 = x25519SharedSecret(senderIdentity.ikDhPriv, verifiedBundle.spkPub);
  const dh2 = x25519SharedSecret(ekA.priv, verifiedBundle.ikDhPub);
  const dh3 = x25519SharedSecret(ekA.priv, verifiedBundle.spkPub);
  const dh4 = verifiedBundle.opk ? x25519SharedSecret(ekA.priv, verifiedBundle.opk.pub) : null;

  const header: PQXDHHeader = {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    spkId: verifiedBundle.spkId,
    hasOpk: verifiedBundle.opk !== undefined,
    opkId: verifiedBundle.opk?.id,
    pqIsOneTime,
    pqKeyId,
    ekAPub: ekA.pub,
    ctKem,
  };

  const recipientPub: PublicIdentityTuple = {
    ikSigPub: verifiedBundle.ikSigPub,
    ikDhPub: verifiedBundle.ikDhPub,
    deviceId: verifiedBundle.deviceId,
  };

  const transcriptHash = buildTranscriptHash(senderIdentity, recipientPub, header);
  const sessionKey = derivePQXDHKey(dh1, dh2, dh3, dh4, ssKem, transcriptHash, SUITE_ID);
  const ad = buildAssociatedData(senderIdentity, recipientPub);

  zeroize(ekA.priv, dh1, dh2, dh3, dh4, ssKem);

  return { sessionKey, ad, header, transcriptHash };
}

export interface RespondOptions {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly senderIdentityPub: PublicIdentityTuple;
  readonly header: PQXDHHeader;
  readonly replayCache: PartitionedReplayCache;
  readonly isKnownContact?: boolean | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * Responder side of fail-closed PQXDH handshake.
 * Note: caller MUST commit replayCache.commit(header.spkId, resp.initTag) and delete
 * used one-time prekeys only after inner Double Ratchet AEAD decrypt succeeds.
 */
export function pqxdhRespond(options: RespondOptions): PQXDHRespondResult {
  const { recipientIdentity, bundleSecrets, senderIdentityPub, header, replayCache } = options;
  const nowMs = options.nowMs ?? Date.now();

  if (header.protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported version ${String(header.protocolVersion)}`);
  }
  if (header.suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported suite ${String(header.suiteId)}`);
  }

  const initTag = computeInitialReplayTag(senderIdentityPub.ikDhPub, header.ekAPub, header.ctKem, {
    spkId: header.spkId,
    hasOpk: header.hasOpk,
    opkId: header.opkId,
    pqKeyId: header.pqKeyId,
  });
  const identityHash = computeIdentityTupleHash(senderIdentityPub);
  replayCache.checkWritable(header.spkId, initTag, identityHash, options.isKnownContact ?? true);

  // Lookup active or retained SPK (expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS)
  let spkPriv: Uint8Array | undefined;
  let spkPub: Uint8Array | undefined;
  if (header.spkId === bundleSecrets.spkId && nowMs <= bundleSecrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS) {
    spkPriv = bundleSecrets.spkPriv;
    spkPub = bundleSecrets.spkPub;
  } else {
    const retiredSpks = bundleSecrets.retiredSpks ?? (bundleSecrets.previousSpk ? [bundleSecrets.previousSpk] : []);
    for (const prev of retiredSpks) {
      if (header.spkId === prev.spkId && nowMs <= prev.retainUntilMs) {
        spkPriv = prev.spkPriv;
        spkPub = prev.spkPub;
        break;
      }
    }
  }
  if (!spkPriv || !spkPub) {
    throw new OrbitCryptoError("INVALID_PREKEY_ID", `Unknown or expired spkId ${String(header.spkId)}`);
  }

  // Lookup active or retained ML-KEM secret key
  let pqSk: Uint8Array | undefined;
  if (header.pqIsOneTime) {
    pqSk = bundleSecrets.pqOts.get(header.pqKeyId)?.priv;
  } else if (header.pqKeyId === bundleSecrets.pqLrId && nowMs <= bundleSecrets.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS + KEY_RETENTION_GRACE_MS) {
    pqSk = bundleSecrets.pqLrPriv;
  } else {
    const retiredPqLrs = bundleSecrets.retiredPqLrs ?? (bundleSecrets.previousPqLr ? [bundleSecrets.previousPqLr] : []);
    for (const prev of retiredPqLrs) {
      if (header.pqKeyId === prev.pqLrId && nowMs <= prev.retainUntilMs) {
        pqSk = prev.pqLrPriv;
        break;
      }
    }
  }
  if (!pqSk) {
    throw new OrbitCryptoError("MLKEM_FAILURE", `Missing ML-KEM secret key ${String(header.pqKeyId)}`);
  }

  const ssKem = mlKem768Decapsulate(header.ctKem, pqSk);

  let dh4: Uint8Array | null = null;
  if (header.hasOpk) {
    const opkKp = bundleSecrets.opks.get(header.opkId ?? -1);
    if (!opkKp) {
      zeroize(ssKem);
      throw new OrbitCryptoError("INVALID_PREKEY_ID", `Missing or already consumed opkId ${String(header.opkId)}`);
    }
    dh4 = x25519SharedSecret(opkKp.priv, header.ekAPub);
  }

  const dh1 = x25519SharedSecret(spkPriv, senderIdentityPub.ikDhPub);
  const dh2 = x25519SharedSecret(recipientIdentity.ikDhPriv, header.ekAPub);
  const dh3 = x25519SharedSecret(spkPriv, header.ekAPub);

  const transcriptHash = buildTranscriptHash(senderIdentityPub, recipientIdentity, header);
  const sessionKey = derivePQXDHKey(dh1, dh2, dh3, dh4, ssKem, transcriptHash, SUITE_ID);
  const ad = buildAssociatedData(senderIdentityPub, recipientIdentity);

  zeroize(dh1, dh2, dh3, dh4, ssKem);

  return {
    sessionKey,
    ad,
    initTag,
    transcriptHash,
    usedSpkPriv: spkPriv.slice(),
    usedSpkPub: spkPub.slice(),
  };
}

export type GlareResolution = "keep_outbound" | "adopt_inbound";

/**
 * Deterministic glare (simultaneous initial handshake) tie-breaker (ORBIT_PROTOCOL.md §4.3).
 * The peer with the lexicographically smaller IK_sig_pub wins as the canonical initiator.
 */
export function resolveHandshakeGlare(
  localIkSigPub: Uint8Array,
  remoteIkSigPub: Uint8Array
): GlareResolution {
  if (localIkSigPub.length !== ED25519_KEY_BYTES || remoteIkSigPub.length !== ED25519_KEY_BYTES) {
    throw new OrbitCryptoError("INVALID_LENGTH", "IK_sig_pub must be 32 bytes for glare resolution");
  }
  const cmp = lexCompareBytes(localIkSigPub, remoteIkSigPub);
  if (cmp === 0) {
    throw new OrbitCryptoError("INVALID_STATE", "Glare tie-breaker requires distinct IK_sig_pub values");
  }
  return cmp < 0 ? "keep_outbound" : "adopt_inbound";
}

export interface GlareSessionPair {
  readonly canonicalState: RatchetState;
  readonly losingState: RatchetState | null;
  readonly createdAtMs: number;
  readonly losingMessagesReceived: number;
}

export function createGlareSessionPair(options: {
  readonly canonicalState: RatchetState;
  readonly losingState: RatchetState;
  readonly createdAtMs?: number | undefined;
}): GlareSessionPair {
  return {
    canonicalState: options.canonicalState,
    losingState: options.losingState,
    createdAtMs: options.createdAtMs ?? Date.now(),
    losingMessagesReceived: 0,
  };
}

/**
 * Pure glare-pair pruning (Item 3c):
 * Returns `{ pair, retiredStates }` without mutating/zeroizing `losingState` in place,
 * so the caller can persist `pair` first and then zeroize `retiredStates`.
 */
export function pruneGlarePair(
  pair: GlareSessionPair,
  nowMs: number = Date.now()
): { readonly pair: GlareSessionPair; readonly retiredStates: readonly RatchetState[] } {
  if (!pair.losingState) return { pair, retiredStates: [] };
  if (
    nowMs - pair.createdAtMs > GLARE_RETIRE_TIMEOUT_MS ||
    pair.losingMessagesReceived >= GLARE_RETIRE_MAX_MESSAGES
  ) {
    return {
      pair: { ...pair, losingState: null },
      retiredStates: [pair.losingState],
    };
  }
  return { pair, retiredStates: [] };
}

/**
 * Receive on both canonical and losing glare sessions so in-flight messages on
 * the losing session still decrypt until retirement. Outbound sends always use
 * `pair.canonicalState`.
 */
export function receiveOnGlarePair(
  pair: GlareSessionPair,
  packet: RatchetPacket,
  options: { readonly nowMs?: number | undefined } = {}
): {
  readonly plaintext: Uint8Array;
  readonly from: "canonical" | "losing";
  readonly pair: GlareSessionPair;
  readonly retiredStates: readonly RatchetState[];
} {
  const nowMs = options.nowMs ?? Date.now();
  const pruned0 = pruneGlarePair(pair, nowMs);
  const active = pruned0.pair;
  const retiredStates: RatchetState[] = [...pruned0.retiredStates];
  try {
    const dec = ratchetDecrypt(active.canonicalState, packet, { nowMs });
    return {
      plaintext: dec.plaintext,
      from: "canonical",
      pair: { ...active, canonicalState: dec.state },
      retiredStates,
    };
  } catch (canonicalErr) {
    if (!active.losingState) {
      throw canonicalErr;
    }
    const dec = ratchetDecrypt(active.losingState, packet, { nowMs });
    const pruned1 = pruneGlarePair(
      {
        ...active,
        losingState: dec.state,
        losingMessagesReceived: active.losingMessagesReceived + 1,
      },
      nowMs
    );
    retiredStates.push(...pruned1.retiredStates);
    return {
      plaintext: dec.plaintext,
      from: "losing",
      pair: pruned1.pair,
      retiredStates,
    };
  }
}

export function createSeenInitCache(options?: {
  readonly maxTagsPerSpk?: number;
  readonly reservedKnownContacts?: number;
  readonly maxTagsPerIdentityPerSpk?: number;
  readonly maxTagsPerUnknownIdentityPerSpk?: number;
}): PartitionedReplayCache {
  return new PartitionedReplayCache(options);
}

