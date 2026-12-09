import { type BundleSecrets, type PublicPrekeyBundle, verifyPrekeyBundle } from "./bundles.js";
import {
  AEAD_TAG_BYTES,
  CLOCK_SKEW_TOLERANCE_MS,
  DEFAULT_MAX_INIT_MESSAGES,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  HMAC_SHA256_BYTES,
  INBOX_ID_BYTES,
  INIT_HANDSHAKE_TIMEOUT_MS,
  KEY_RETENTION_GRACE_MS,
  MAX_PENDING_NON_INIT_PER_IDENTITY,
  MAX_PENDING_NON_INIT_TOTAL_BYTES,
  MAX_PENDING_NON_INIT_TOTAL_ENTRIES,
  MAX_QUARANTINE_ENTRIES,
  MAX_QUARANTINE_UI_NOTIFY_ENTRIES,
  MAX_SEALED_OUTER_FRAME,
  PENDING_NON_INIT_TTL_MS,
  PROTOCOL_VERSION,
  QUARANTINE_UI_RATE_LIMIT_MS,
  SEALED_INIT_OUTER_BUCKET,
  SEALED_OUTER_BUCKETS,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, bytesToHex, constantTimeEqual, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError, OrbitEnvelopeError } from "./errors.js";
import { type LongTermIdentity, type PublicIdentityTuple, assertValidDeviceId, verifyIdentityBinding } from "./identity.js";
import {
  type SignedEpkUpdate,
  padPlaintext,
  verifyEpkUpdateRecord,
} from "./payload.js";
import {
  type GlareResolution,
  type GlareSessionPair,
  type PartitionedReplayCache,
  type PQXDHHeader,
  buildAssociatedData,
  computeIdentityTupleHash,
  computeInitialReplayTag,
  createGlareSessionPair,
  decodePQXDHHeader,
  encodePQXDHHeader,
  pqxdhInitiate,
  pqxdhRespond,
  resolveHandshakeGlare,
} from "./pqxdh.js";
import {
  decodeRatchetPacket,
  initResponderRatchet,
  initSenderRatchet,
  markSessionNeedsResync,
  ratchetDecrypt,
  ratchetEncrypt,
  type RatchetState,
} from "./ratchet.js";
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

export interface ContactRecord {
  readonly contactId: string;
  readonly inboxId: Uint8Array;
  readonly identity: PublicIdentityTuple;
  readonly trustState?: string;
}

export interface SealedSenderResolution {
  readonly status: "pinned_verified" | "unverified_tofu" | "unverified_claim";
  readonly quarantined: boolean;
  readonly matchedContact?: ContactRecord | undefined;
  readonly conflictingContact?: ContactRecord | undefined;
}

/**
 * Resolve an authenticated Sealed Sender envelope against local contacts.
 * Contacts are keyed strictly by authenticated identity tuple (ikSigPub, ikDhPub, deviceId),
 * NEVER by the unauthenticated claimed `senderInboxId`. Any envelope claiming a known contact's
 * `inboxId` with a different identity tuple is quarantined as `"unverified_claim"`.
 */
export function resolveSealedSenderContact(
  opened: OpenedSealedEnvelope,
  contacts: readonly ContactRecord[]
): SealedSenderResolution {
  for (const contact of contacts) {
    const matchesSig = constantTimeEqual(contact.identity.ikSigPub, opened.senderIkSigPub);
    const matchesDh = constantTimeEqual(contact.identity.ikDhPub, opened.senderIkDhPub);
    const matchesDev = contact.identity.deviceId === opened.senderDeviceId;
    if (matchesSig && matchesDh && matchesDev) {
      return { status: "pinned_verified", quarantined: false, matchedContact: contact };
    }
  }
  for (const contact of contacts) {
    if (constantTimeEqual(contact.inboxId, opened.senderInboxId)) {
      return { status: "unverified_claim", quarantined: true, conflictingContact: contact };
    }
  }
  return { status: "unverified_tofu", quarantined: false };
}

export interface SessionEntry {
  readonly sessionId: string;
  readonly state: RatchetState;
  readonly identity: PublicIdentityTuple;
  readonly awaitingFirstReply?: boolean | undefined;
}

export interface PendingNonInitEntry {
  readonly envelope: SealedEnvelope;
  readonly receivedAtMs: number;
  readonly byteLength: number;
}

/**
 * Bounded buffer for non-init (`isInit = false`) envelopes arriving from an
 * unknown/unestablished identity before the initial handshake completes (Items 3 & 4).
 * Enforces per-identity + global entry/byte caps and sweeps ALL identities on expiry.
 */
export class PendingNonInitBuffer {
  private readonly byIdentity = new Map<string, PendingNonInitEntry[]>();
  private readonly maxPerIdentity: number;
  private readonly maxTotalEntries: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private _totalEntries = 0;
  private _totalBytes = 0;

  public constructor(
    options: {
      readonly maxPerIdentity?: number;
      readonly maxTotalEntries?: number;
      readonly maxTotalBytes?: number;
      readonly ttlMs?: number;
    } = {}
  ) {
    this.maxPerIdentity = options.maxPerIdentity ?? MAX_PENDING_NON_INIT_PER_IDENTITY;
    this.maxTotalEntries = options.maxTotalEntries ?? MAX_PENDING_NON_INIT_TOTAL_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_PENDING_NON_INIT_TOTAL_BYTES;
    this.ttlMs = options.ttlMs ?? PENDING_NON_INIT_TTL_MS;
  }

  public add(identityHash: string, envelope: SealedEnvelope, nowMs: number = Date.now()): void {
    this.sweep(nowMs);
    const byteLength = envelope.sealedCiphertext.length + 96;
    const list = this.byIdentity.get(identityHash) ?? [];
    if (list.length >= this.maxPerIdentity) {
      const removed = list.shift();
      if (removed) {
        this._totalEntries--;
        this._totalBytes -= removed.byteLength;
      }
    }
    const maxEvictions = this._totalEntries;
    for (let i = 0; i < maxEvictions; i += 1) {
      if (
        this._totalEntries <= 0 ||
        (this._totalEntries < this.maxTotalEntries && this._totalBytes + byteLength <= this.maxTotalBytes)
      ) {
        break;
      }
      this.evictOldestGlobal();
    }
    list.push({ envelope, receivedAtMs: nowMs, byteLength });
    this.byIdentity.set(identityHash, list);
    this._totalEntries++;
    this._totalBytes += byteLength;
  }

  public drain(identityHash: string, nowMs: number = Date.now()): readonly SealedEnvelope[] {
    this.sweep(nowMs);
    const list = this.byIdentity.get(identityHash) ?? [];
    for (const item of list) {
      this._totalEntries--;
      this._totalBytes -= item.byteLength;
    }
    this.byIdentity.delete(identityHash);
    return list.map((e) => e.envelope);
  }

  public countForIdentity(identityHash: string, nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this.byIdentity.get(identityHash)?.length ?? 0;
  }

  public totalEntries(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this._totalEntries;
  }

  public totalBytes(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this._totalBytes;
  }

  public sweep(nowMs: number = Date.now()): void {
    for (const [idHash, list] of this.byIdentity.entries()) {
      const kept: PendingNonInitEntry[] = [];
      for (const item of list) {
        if (nowMs - item.receivedAtMs <= this.ttlMs) {
          kept.push(item);
        } else {
          this._totalEntries--;
          this._totalBytes -= item.byteLength;
        }
      }
      if (kept.length === 0) {
        this.byIdentity.delete(idHash);
      } else if (kept.length !== list.length) {
        this.byIdentity.set(idHash, kept);
      }
    }
  }

  private evictOldestGlobal(): void {
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [idHash, list] of this.byIdentity.entries()) {
      const head = list[0];
      if (head && head.receivedAtMs < oldestTs) {
        oldestTs = head.receivedAtMs;
        oldestId = idHash;
      }
    }
    if (oldestId === null) return;
    const list = this.byIdentity.get(oldestId);
    const removed = list?.shift();
    if (removed) {
      this._totalEntries--;
      this._totalBytes -= removed.byteLength;
    }
    if (!list || list.length === 0) {
      this.byIdentity.delete(oldestId);
    }
  }
}

export function createPendingNonInitBuffer(options?: {
  readonly maxPerIdentity?: number;
  readonly maxTotalEntries?: number;
  readonly maxTotalBytes?: number;
  readonly ttlMs?: number;
}): PendingNonInitBuffer {
  return new PendingNonInitBuffer(options);
}

/**
 * Bounded quarantine store + bounded UI notification rate-limiter (Items 3 & 6).
 * Sweeps expired UI notify timestamps and enforces global caps.
 */
export class QuarantineStore {
  private readonly entries = new Map<string, { readonly claimedInboxHex: string; readonly senderHash: string; readonly recordedAtMs: number }>();
  private readonly lastUiNotifyByInbox = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly maxUiNotifyEntries: number;
  private readonly uiRateLimitMs: number;

  public constructor(
    options: {
      readonly maxEntries?: number;
      readonly maxUiNotifyEntries?: number;
      readonly uiRateLimitMs?: number;
    } = {}
  ) {
    this.maxEntries = options.maxEntries ?? MAX_QUARANTINE_ENTRIES;
    this.maxUiNotifyEntries = options.maxUiNotifyEntries ?? MAX_QUARANTINE_UI_NOTIFY_ENTRIES;
    this.uiRateLimitMs = options.uiRateLimitMs ?? QUARANTINE_UI_RATE_LIMIT_MS;
  }

  public record(
    claimedInboxHex: string,
    senderHash: string,
    nowMs: number = Date.now()
  ): { readonly notifyUi: boolean; readonly size: number } {
    this.sweep(nowMs);
    const key = `${claimedInboxHex}:${senderHash}`;
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { claimedInboxHex, senderHash, recordedAtMs: nowMs });
    const lastNotify = this.lastUiNotifyByInbox.get(claimedInboxHex);
    const notifyUi = lastNotify === undefined || nowMs - lastNotify >= this.uiRateLimitMs;
    if (notifyUi) {
      if (!this.lastUiNotifyByInbox.has(claimedInboxHex) && this.lastUiNotifyByInbox.size >= this.maxUiNotifyEntries) {
        const oldestInbox = this.lastUiNotifyByInbox.keys().next().value;
        if (oldestInbox !== undefined) {
          this.lastUiNotifyByInbox.delete(oldestInbox);
        }
      }
      this.lastUiNotifyByInbox.set(claimedInboxHex, nowMs);
    }
    return { notifyUi, size: this.entries.size };
  }

  public sweep(nowMs: number = Date.now()): void {
    for (const [inbox, ts] of this.lastUiNotifyByInbox.entries()) {
      if (nowMs - ts >= this.uiRateLimitMs) {
        this.lastUiNotifyByInbox.delete(inbox);
      }
    }
  }

  public uiNotifyMapSize(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this.lastUiNotifyByInbox.size;
  }

  public get size(): number {
    return this.entries.size;
  }
}

export function createQuarantineStore(options?: {
  readonly maxEntries?: number;
  readonly maxUiNotifyEntries?: number;
  readonly uiRateLimitMs?: number;
}): QuarantineStore {
  return new QuarantineStore(options);
}

export interface ReceiveEnvelopeOptions {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly seenInitCache: PartitionedReplayCache;
  readonly contacts: readonly ContactRecord[];
  readonly existingSessions: ReadonlyMap<string, SessionEntry>;
  readonly sessionId: string;
  readonly seenEnvelopeIds?: Set<string> | undefined;
  readonly pendingNonInitBuffer?: PendingNonInitBuffer | undefined;
  readonly quarantineStore?: QuarantineStore | undefined;
  readonly nowMs?: number | undefined;
}

export type ReceiveEnvelopeResult =
  | {
    readonly kind: "message";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly state: RatchetState;
    readonly plaintext: Uint8Array;
    readonly opened: OpenedSealedEnvelope;
    readonly peerVerificationStatus: "pinned_verified" | "unverified_tofu";
    readonly continuedExistingSession: boolean;
    readonly glarePair?: GlareSessionPair | undefined;
    readonly glareResolution?: GlareResolution | undefined;
  }
  | {
    readonly kind: "quarantined";
    readonly reason: "unverified_claim";
    readonly conflictingContact?: ContactRecord | undefined;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "needs_handshake";
    readonly reason: "no_session";
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "duplicate";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "undecryptable";
    readonly reason: "stale_or_evicted";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "session_break";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly state: RatchetState;
    readonly opened: OpenedSealedEnvelope;
  };

/** Internal atomic responder completion used by `receiveEnvelope`. */
function completeInitialHandshake(options: {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly opened: OpenedSealedEnvelope;
  readonly senderTuple: PublicIdentityTuple;
  readonly identityHash: string;
  readonly peerVerificationStatus: "pinned_verified" | "unverified_tofu";
  readonly seenInitCache: PartitionedReplayCache;
  readonly sessionId: string;
  readonly isKnownContact: boolean;
  readonly nowMs: number;
}): ReceiveEnvelopeResult {
  const { opened, senderTuple, identityHash, peerVerificationStatus, sessionId, isKnownContact, nowMs } = options;
  if (!opened.isInit || !opened.pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Expected initial handshake envelope");
  }

  const resp = pqxdhRespond({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    senderIdentityPub: senderTuple,
    header: opened.pqxdhHeader,
    replayCache: options.seenInitCache,
    isKnownContact,
    nowMs,
  });

  let initialState: RatchetState | null = null;
  try {
    initialState = initResponderRatchet(
      resp.sessionKey,
      resp.ad,
      resp.usedSpkPriv,
      resp.usedSpkPub
    );
    const packet = decodeRatchetPacket(opened.ratchetBytes);
    const decrypted = ratchetDecrypt(initialState, packet, { nowMs });

    // AEAD succeeded — NOW commit { sessionId, identityHash, isKnownContact } & consume one-time prekeys atomically
    options.seenInitCache.commit(opened.pqxdhHeader.spkId, resp.initTag, {
      sessionId,
      identityHash,
      isKnownContact,
    });
    if (opened.pqxdhHeader.hasOpk && opened.pqxdhHeader.opkId !== undefined) {
      const consumedOpk = options.bundleSecrets.opks.get(opened.pqxdhHeader.opkId);
      if (consumedOpk) {
        zeroize(consumedOpk.priv);
        options.bundleSecrets.opks.delete(opened.pqxdhHeader.opkId);
      }
    }
    if (opened.pqxdhHeader.pqIsOneTime) {
      const consumedPq = options.bundleSecrets.pqOts.get(opened.pqxdhHeader.pqKeyId);
      if (consumedPq) {
        zeroize(consumedPq.priv);
        options.bundleSecrets.pqOts.delete(opened.pqxdhHeader.pqKeyId);
      }
    }

    return {
      kind: "message",
      sessionId,
      identityHash,
      state: decrypted.state,
      plaintext: decrypted.plaintext,
      opened,
      peerVerificationStatus,
      continuedExistingSession: false,
    };
  } finally {
    zeroize(resp.sessionKey, resp.usedSpkPriv);
    if (initialState) {
      zeroize(initialState.DHsPriv, initialState.RK);
    }
  }
}

/**
 * Single public envelope-reception entry point (P2f N2/N3):
 * - Requires `sessionId` and `existingSessions` (keyed by authenticated identity-tuple hash, NEVER claimed inboxId).
 * - Returns discriminated `{ kind: "message" | "quarantined" | "needs_handshake" | "duplicate" | "session_break" }`.
 */
export function receiveEnvelope(options: ReceiveEnvelopeOptions): ReceiveEnvelopeResult {
  if (
    !options.sessionId ||
    typeof options.sessionId !== "string" ||
    typeof (options.existingSessions as { get?: unknown } | undefined)?.get !== "function"
  ) {
    throw new OrbitCryptoError("INVALID_STATE", "receiveEnvelope requires sessionId and existingSessions");
  }
  const nowMs = options.nowMs ?? Date.now();
  const opened = openSealedEnvelope({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    envelope: options.envelope,
    nowMs,
  });

  const resolution = resolveSealedSenderContact(opened, options.contacts);
  if (resolution.quarantined) {
    if (options.quarantineStore) {
      const senderHash = computeIdentityTupleHash({
        ikSigPub: opened.senderIkSigPub,
        ikDhPub: opened.senderIkDhPub,
        deviceId: opened.senderDeviceId,
      });
      options.quarantineStore.record(bytesToHex(opened.senderInboxId), senderHash, nowMs);
    }
    return {
      kind: "quarantined",
      reason: "unverified_claim",
      conflictingContact: resolution.conflictingContact,
      opened,
    };
  }

  const peerVerificationStatus: "pinned_verified" | "unverified_tofu" =
    resolution.status === "pinned_verified" ? "pinned_verified" : "unverified_tofu";

  const senderTuple: PublicIdentityTuple = {
    ikSigPub: opened.senderIkSigPub,
    ikDhPub: opened.senderIkDhPub,
    deviceId: assertValidDeviceId(opened.senderDeviceId),
  };
  const identityHash = computeIdentityTupleHash(senderTuple);
  const existingSession = options.existingSessions.get(identityHash);
  const envIdHex = bytesToHex(options.envelope.envelopeId);

  if (options.seenEnvelopeIds?.has(envIdHex)) {
    return {
      kind: "duplicate",
      sessionId: existingSession?.sessionId ?? options.sessionId,
      identityHash,
      opened,
    };
  }

  const decryptOnExisting = (sess: SessionEntry): ReceiveEnvelopeResult => {
    const packet = decodeRatchetPacket(opened.ratchetBytes);
    try {
      const dec = ratchetDecrypt(sess.state, packet, { nowMs });
      options.seenEnvelopeIds?.add(envIdHex);
      return {
        kind: "message",
        sessionId: sess.sessionId,
        identityHash,
        state: dec.state,
        plaintext: dec.plaintext,
        opened,
        peerVerificationStatus,
        continuedExistingSession: true,
      };
    } catch (err) {
      if (err instanceof OrbitCryptoError && err.code === "STALE_OR_REPLAYED_COUNTER") {
        return { kind: "undecryptable", reason: "stale_or_evicted", sessionId: sess.sessionId, identityHash, opened };
      }
      if (err instanceof OrbitCryptoError && err.code === "SESSION_BREAK") {
        return {
          kind: "session_break",
          sessionId: sess.sessionId,
          identityHash,
          state: markSessionNeedsResync(sess.state),
          opened,
        };
      }
      throw err;
    }
  };

  if (!opened.isInit || !opened.pqxdhHeader) {
    if (!existingSession) {
      if (options.pendingNonInitBuffer) {
        options.pendingNonInitBuffer.add(identityHash, options.envelope, nowMs);
      }
      return { kind: "needs_handshake", reason: "no_session", identityHash, opened };
    }
    return decryptOnExisting(existingSession);
  }

  const initTag = computeInitialReplayTag(senderTuple.ikDhPub, opened.pqxdhHeader.ekAPub, opened.pqxdhHeader.ctKem, {
    spkId: opened.pqxdhHeader.spkId,
    hasOpk: opened.pqxdhHeader.hasOpk,
    opkId: opened.pqxdhHeader.opkId,
    pqKeyId: opened.pqxdhHeader.pqKeyId,
  });
  const cachedEntry = options.seenInitCache.getEntry(opened.pqxdhHeader.spkId, initTag);
  if (cachedEntry !== undefined) {
    if (cachedEntry.identityHash !== identityHash) {
      throw new OrbitCryptoError("KEY_CHANGED", "Repeated init_tag does not match cached identityHash");
    }
    const sess = options.existingSessions.get(cachedEntry.identityHash);
    if (!sess) {
      return { kind: "duplicate", sessionId: cachedEntry.sessionId, identityHash, opened };
    }
    if (computeIdentityTupleHash(sess.identity) !== identityHash) {
      throw new OrbitCryptoError("KEY_CHANGED", "Existing session identity does not match authenticated sender");
    }
    return decryptOnExisting(sess);
  }

  const initResult = completeInitialHandshake({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    opened,
    senderTuple,
    identityHash,
    peerVerificationStatus,
    seenInitCache: options.seenInitCache,
    sessionId: options.sessionId,
    isKnownContact: peerVerificationStatus === "pinned_verified",
    nowMs,
  });
  if (initResult.kind === "message") {
    options.seenEnvelopeIds?.add(envIdHex);
    if (existingSession?.awaitingFirstReply) {
      const glareResolution = resolveHandshakeGlare(options.recipientIdentity.ikSigPub, senderTuple.ikSigPub);
      const glarePair = createGlareSessionPair({
        canonicalState: glareResolution === "keep_outbound" ? existingSession.state : initResult.state,
        losingState: glareResolution === "keep_outbound" ? initResult.state : existingSession.state,
        createdAtMs: nowMs,
      });
      return { ...initResult, glarePair, glareResolution };
    }
  }
  return initResult;
}

type PrepareOutboundHandshakeOptions =
  | {
      readonly awaitingFirstReply: true;
      readonly handshakeStartedAtMs: number;
    }
  | {
      readonly awaitingFirstReply: false;
      readonly handshakeStartedAtMs?: number | undefined;
    };

export type PrepareOutboundOptions = (
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly recipientBundle: PublicPrekeyBundle;
      readonly expectedIdentity: PublicIdentityTuple;
      readonly expectedInboxId: Uint8Array;
      readonly tofu?: false | undefined;
      readonly latestEpkUpdate?: SignedEpkUpdate | undefined;
      readonly sessionState?: RatchetState | undefined;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly minBundleSeq?: number | undefined;
      readonly allowOtkFallback?: boolean | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly recipientBundle: PublicPrekeyBundle;
      readonly tofu: true;
      readonly expectedIdentity?: undefined;
      readonly expectedInboxId?: undefined;
      readonly latestEpkUpdate?: SignedEpkUpdate | undefined;
      readonly sessionState?: RatchetState | undefined;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly minBundleSeq?: number | undefined;
      readonly allowOtkFallback?: boolean | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly sessionState: RatchetState;
      readonly recipientIdentity: PublicIdentityTuple;
      readonly recipientInboxId: Uint8Array;
      readonly latestEpkUpdate: SignedEpkUpdate;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly nowMs?: number | undefined;
    }
) &
  PrepareOutboundHandshakeOptions;

export interface PrepareOutboundResult {
  readonly envelope: SealedEnvelope;
  readonly wireBytes: Uint8Array;
  readonly nextState: RatchetState;
  readonly envelopeId: Uint8Array;
  readonly pqxdhHeader?: PQXDHHeader | undefined;
  readonly needsCommit: true;
}

/**
 * High-level outbound mirror of `receiveEnvelope` (rc2 Items 1 & 4):
 * - Verifies `recipientBundle` on EVERY path (signature, expiry, minBundleSeq, inboxId, expectedIdentity),
 * - Verifies existing `sessionState.ad` matches `buildAssociatedData(senderIdentity, recipientIdentity)`,
 * - Verifies latest `SignedEpkUpdate` (expiry, signature, inboxId),
 * - Enforces handshake state machine (`awaitingFirstReply`, `maxInitMessages`, `INIT_HANDSHAKE_TIMEOUT_MS`, `512 B` cap),
 * - Returns `{ envelope, wireBytes, nextState, envelopeId, needsCommit: true }` for `commitRatchetTransitionAsync`.
 */
export function prepareOutbound(options: PrepareOutboundOptions): PrepareOutboundResult {
  const nowMs = options.nowMs ?? Date.now();
  const envelopeId = options.envelopeId ? options.envelopeId.slice() : randomBytes(ENVELOPE_ID_BYTES);

  let recipientIdentity: PublicIdentityTuple;
  let recipientInboxId: Uint8Array;
  let epkId: number;
  let epkPub: Uint8Array;
  let activeState: RatchetState;
  let pqxdhHeader = options.pqxdhHeader;

  if ("recipientBundle" in options) {
    const verifiedBundle = verifyPrekeyBundle(options.recipientBundle, nowMs, {
      minBundleSeq: options.minBundleSeq,
      allowOtkFallback: options.allowOtkFallback,
    });
    if (!options.tofu) {
      if (
        options.expectedInboxId.length !== verifiedBundle.inboxId.length ||
        !constantTimeEqual(options.expectedInboxId, verifiedBundle.inboxId)
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Recipient inboxId does not match expected contact");
      }
      if (
        !constantTimeEqual(options.expectedIdentity.ikSigPub, verifiedBundle.ikSigPub) ||
        !constantTimeEqual(options.expectedIdentity.ikDhPub, verifiedBundle.ikDhPub) ||
        options.expectedIdentity.deviceId !== verifiedBundle.deviceId
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Recipient identity key does not match expected contact");
      }
    }

    recipientIdentity = {
      ikSigPub: verifiedBundle.ikSigPub,
      ikDhPub: verifiedBundle.ikDhPub,
      deviceId: verifiedBundle.deviceId,
    };
    recipientInboxId = verifiedBundle.inboxId;
    epkId = verifiedBundle.epkId;
    epkPub = verifiedBundle.epkEnvPub;

    if (options.latestEpkUpdate) {
      if (
        !verifyEpkUpdateRecord(options.latestEpkUpdate, recipientIdentity.ikSigPub, nowMs, {
          deviceId: recipientIdentity.deviceId,
        })
      ) {
        throw new OrbitCryptoError("BUNDLE_EXPIRED", "Latest EPK_UPDATE record is invalid or expired");
      }
      if (!constantTimeEqual(options.latestEpkUpdate.inboxId, recipientInboxId)) {
        throw new OrbitCryptoError("KEY_CHANGED", "EPK_UPDATE inboxId does not match recipient");
      }
      epkId = options.latestEpkUpdate.epkId;
      epkPub = options.latestEpkUpdate.epkPub;
    }

    if (!options.sessionState) {
      const initRes = options.tofu
        ? pqxdhInitiate({
            senderIdentity: options.senderIdentity,
            recipientBundle: verifiedBundle,
            tofu: true,
            minBundleSeq: options.minBundleSeq,
            allowOtkFallback: options.allowOtkFallback,
            nowMs,
          })
        : pqxdhInitiate({
            senderIdentity: options.senderIdentity,
            recipientBundle: verifiedBundle,
            expectedIdentity: options.expectedIdentity,
            expectedInboxId: options.expectedInboxId,
            minBundleSeq: options.minBundleSeq,
            allowOtkFallback: options.allowOtkFallback,
            nowMs,
          });
      activeState = initSenderRatchet(initRes.sessionKey, initRes.ad, verifiedBundle.spkPub);
      pqxdhHeader = initRes.header;
      zeroize(initRes.sessionKey);
    } else {
      const expectedAdInit = buildAssociatedData(options.senderIdentity, recipientIdentity);
      const expectedAdResp = buildAssociatedData(recipientIdentity, options.senderIdentity);
      if (
        !constantTimeEqual(options.sessionState.ad, expectedAdInit) &&
        !constantTimeEqual(options.sessionState.ad, expectedAdResp)
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Existing session AD does not match recipient identity");
      }
      activeState = options.sessionState;
    }
  } else {
    recipientIdentity = options.recipientIdentity;
    recipientInboxId = options.recipientInboxId;
    const expectedAdInit = buildAssociatedData(options.senderIdentity, recipientIdentity);
    const expectedAdResp = buildAssociatedData(recipientIdentity, options.senderIdentity);
    if (
      !constantTimeEqual(options.sessionState.ad, expectedAdInit) &&
      !constantTimeEqual(options.sessionState.ad, expectedAdResp)
    ) {
      throw new OrbitCryptoError("KEY_CHANGED", "Existing session AD does not match recipient identity");
    }
    if (
      !verifyEpkUpdateRecord(options.latestEpkUpdate, recipientIdentity.ikSigPub, nowMs, {
        deviceId: recipientIdentity.deviceId,
      })
    ) {
      throw new OrbitCryptoError("BUNDLE_EXPIRED", "Latest EPK_UPDATE record is invalid or expired");
    }
    if (!constantTimeEqual(options.latestEpkUpdate.inboxId, recipientInboxId)) {
      throw new OrbitCryptoError("KEY_CHANGED", "EPK_UPDATE inboxId does not match recipient");
    }
    epkId = options.latestEpkUpdate.epkId;
    epkPub = options.latestEpkUpdate.epkPub;
    activeState = options.sessionState;
  }

  if (options.awaitingFirstReply) {
    if (
      typeof options.handshakeStartedAtMs !== "number" ||
      !Number.isFinite(options.handshakeStartedAtMs) ||
      options.handshakeStartedAtMs < 0
    ) {
      throw new OrbitCryptoError(
        "INVALID_PAYLOAD",
        "handshakeStartedAtMs must be a non-negative finite timestamp when awaitingFirstReply is true"
      );
    }
    if (nowMs - options.handshakeStartedAtMs > INIT_HANDSHAKE_TIMEOUT_MS) {
      throw new OrbitCryptoError("INIT_HANDSHAKE_TIMEOUT", "Initial handshake timed out awaiting first reply");
    }
  }
  const maxInit = options.maxInitMessages ?? DEFAULT_MAX_INIT_MESSAGES;
  const isInit = options.awaitingFirstReply && (options.initCountSent ?? 0) < maxInit;
  if (isInit && !pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "pqxdhHeader is required while awaitingFirstReply");
  }

  const paddedPlaintext = padPlaintext(options.plaintext, { isInit });
  const enc = ratchetEncrypt(activeState, paddedPlaintext);
  const envelope = sealEnvelope({
    senderIdentity: options.senderIdentity,
    recipientIdentity,
    recipientInboxId,
    recipientEpkId: epkId,
    recipientEpkPub: epkPub,
    envelopeId,
    isInit,
    pqxdhHeader: isInit ? pqxdhHeader : undefined,
    ratchetBytes: enc.packetBytes,
  });
  const wireBytes = encodeSealedEnvelope(envelope);

  return {
    envelope,
    wireBytes,
    nextState: enc.state,
    envelopeId,
    pqxdhHeader: isInit ? pqxdhHeader : undefined,
    needsCommit: true,
  };
}

/** Outward error wrapper (N7): collapses all envelope-open failure stages into OrbitEnvelopeError. */
export function openSealedEnvelopeOrThrow(options: {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly nowMs?: number | undefined;
}): OpenedSealedEnvelope {
  try {
    return openSealedEnvelope(options);
  } catch (err) {
    throw new OrbitEnvelopeError(err instanceof OrbitCryptoError ? err.code : undefined, err);
  }
}

/** Outward error wrapper (N7): collapses all envelope-reception failure stages into OrbitEnvelopeError. */
export function receiveEnvelopeOrThrow(options: ReceiveEnvelopeOptions): ReceiveEnvelopeResult {
  try {
    return receiveEnvelope(options);
  } catch (err) {
    throw new OrbitEnvelopeError(err instanceof OrbitCryptoError ? err.code : undefined, err);
  }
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

