import {
  CLOCK_SKEW_TOLERANCE_MS,
  DEFAULT_DEVICE_ID,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  INBOX_ID_BYTES,
  MAX_INIT_INNER_BUCKET,
  MAX_PLAINTEXT_FRAME,
  MAX_SEQ_FUTURE_MS,
  PADDING_BUCKETS,
  PROTOCOL_VERSION,
  SUITE_ID,
  UTF8_DECODER,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, bytesToHex, constantTimeEqual, lengthPrefixLabel } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity } from "./identity.js";
import { ed25519Sign, ed25519Verify } from "./primitives.js";
import { type BundleSecrets } from "./bundles.js";

export interface SignedEpkUpdate {
  readonly inboxId: Uint8Array;
  readonly epkId: number;
  readonly epkPub: Uint8Array;
  readonly expiresAtMs: number;
  readonly recordSeq: number;
  readonly sig: Uint8Array;
}

export interface InlineFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}
export const MAX_INLINE_FILE_BYTES = 32 * 1024;

export const FILE_PART_BYTES = 60 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 2 * 1024 * 1024;

export interface FilePart extends InlineFile {
  readonly transferId: Uint8Array;
  readonly totalBytes: number;
  readonly index: number;
}

export type InnerPayload =
  | { readonly type: "FILE_PART"; readonly sentTsMs: number; readonly part: FilePart }
  | { readonly type: "INLINE_FILE"; readonly sentTsMs: number; readonly file: InlineFile }
  | { readonly type: "TEXT"; readonly sentTsMs: number; readonly text: string }
  | { readonly type: "DELIVERY_RECEIPT"; readonly sentTsMs: number; readonly targetEnvelopeId: Uint8Array }
  | { readonly type: "EPK_UPDATE"; readonly sentTsMs: number; readonly record: SignedEpkUpdate };

const TYPE_TEXT = 0x01;
const TYPE_DELIVERY_RECEIPT = 0x02;
const TYPE_EPK_UPDATE = 0x03;
const TYPE_INLINE_FILE = 0x05;
const TYPE_FILE_PART = 0x06;

export interface EpkUpdateSignContext {
  readonly protocolVersion?: number | undefined;
  readonly suiteId?: number | undefined;
  readonly deviceId?: number | undefined;
}

export function encodeEpkUpdateSignBytes(
  record: Omit<SignedEpkUpdate, "sig">,
  context: EpkUpdateSignContext = {}
): Uint8Array {
  const protocolVersion = context.protocolVersion ?? PROTOCOL_VERSION;
  const suiteId = context.suiteId ?? SUITE_ID;
  const deviceId = context.deviceId ?? DEFAULT_DEVICE_ID;
  return new BinaryWriter()
    .writeFixed(lengthPrefixLabel("Orbit-EpkUpdate-v1"))
    .writeU8(protocolVersion)
    .writeU16(suiteId)
    .writeU32(deviceId)
    .writeFixed(record.inboxId, INBOX_ID_BYTES, "epkUpdate.inboxId")
    .writeU32(record.epkId)
    .writeFixed(record.epkPub, X25519_KEY_BYTES, "epkUpdate.epkPub")
    .writeU64(record.expiresAtMs)
    .writeU64(record.recordSeq)
    .toBytes();
}

export function createSignedEpkUpdate(
  identity: LongTermIdentity,
  bundleSecrets: Pick<BundleSecrets, "epkId" | "epkPub" | "expiresAtMs">,
  recordSeq: number,
  nowMs: number = Date.now()
): SignedEpkUpdate {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "EPK_UPDATE nowMs must be a non-negative finite timestamp");
  }
  if (!Number.isInteger(recordSeq) || recordSeq < 1) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "EPK_UPDATE recordSeq must be >= 1");
  }
  const unsigned = {
    inboxId: identity.inboxId.slice(),
    epkId: bundleSecrets.epkId,
    epkPub: bundleSecrets.epkPub.slice(),
    expiresAtMs: bundleSecrets.expiresAtMs,
    recordSeq,
  };
  const sig = ed25519Sign(
    encodeEpkUpdateSignBytes(unsigned, {
      protocolVersion: PROTOCOL_VERSION,
      suiteId: SUITE_ID,
      deviceId: identity.deviceId,
    }),
    identity.ikSigPriv
  );
  return { ...unsigned, sig };
}

export function verifyEpkUpdateRecord(
  record: SignedEpkUpdate,
  pinnedIkSigPub: Uint8Array,
  nowMs: number = Date.now(),
  context: EpkUpdateSignContext = {}
): boolean {
  assertExactLength(pinnedIkSigPub, ED25519_KEY_BYTES, "pinnedIkSigPub");
  if (
    record.inboxId.length !== INBOX_ID_BYTES ||
    record.epkPub.length !== X25519_KEY_BYTES ||
    record.sig.length !== ED25519_SIG_BYTES ||
    !Number.isInteger(record.recordSeq) ||
    record.recordSeq < 1
  ) {
    return false;
  }
  if (record.recordSeq > nowMs + MAX_SEQ_FUTURE_MS) {
    return false;
  }
  if (!ed25519Verify(record.sig, encodeEpkUpdateSignBytes(record, context), pinnedIkSigPub)) {
    return false;
  }
  return nowMs <= record.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS;
}

export interface ApplyEpkUpdateOptions extends EpkUpdateSignContext {
  readonly contactId?: string | undefined;
  readonly expectedInboxId?: Uint8Array | undefined;
}

export function applyEpkUpdate(
  store: Map<string, SignedEpkUpdate>,
  record: SignedEpkUpdate,
  pinnedIkSigPub: Uint8Array,
  nowMs: number = Date.now(),
  context: ApplyEpkUpdateOptions = {}
): SignedEpkUpdate {
  if (
    context.expectedInboxId !== undefined &&
    (record.inboxId.length !== context.expectedInboxId.length ||
      !constantTimeEqual(record.inboxId, context.expectedInboxId))
  ) {
    throw new OrbitCryptoError("KEY_CHANGED", "EPK_UPDATE inboxId does not match contact");
  }
  if (record.recordSeq > nowMs + MAX_SEQ_FUTURE_MS) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", `EPK_UPDATE recordSeq implausible (${String(record.recordSeq)} > now + 1d)`);
  }
  if (!ed25519Verify(record.sig, encodeEpkUpdateSignBytes(record, context), pinnedIkSigPub)) {
    throw new OrbitCryptoError("INVALID_SIGNATURE", "EPK_UPDATE signature invalid");
  }
  if (nowMs > record.expiresAtMs + CLOCK_SKEW_TOLERANCE_MS) {
    throw new OrbitCryptoError("BUNDLE_EXPIRED", "EPK_UPDATE record expired");
  }
  const key = context.contactId ?? bytesToHex(record.inboxId);
  const existing = store.get(key);
  if (existing && record.recordSeq <= existing.recordSeq) {
    throw new OrbitCryptoError(
      "INVALID_PAYLOAD",
      `EPK_UPDATE recordSeq (${String(record.recordSeq)}) <= current (${String(existing.recordSeq)})`
    );
  }
  store.set(key, record);
  return record;
}

/** Control messages (EPK_UPDATE, DELIVERY_RECEIPT) MUST NEVER trigger delivery receipts. */
export function shouldSendDeliveryReceipt(payload: InnerPayload): boolean {
  return payload.type === "TEXT" || payload.type === "INLINE_FILE";
}

export function encodeEpkUpdatePayload(
  record: SignedEpkUpdate,
  sentTsMs: number = Date.now()
): Uint8Array {
  return new BinaryWriter()
    .writeU8(TYPE_EPK_UPDATE)
    .writeU64(sentTsMs)
    .writeFixed(record.inboxId, INBOX_ID_BYTES, "epkUpdate.inboxId")
    .writeU32(record.epkId)
    .writeFixed(record.epkPub, X25519_KEY_BYTES, "epkUpdate.epkPub")
    .writeU64(record.expiresAtMs)
    .writeU64(record.recordSeq)
    .writeFixed(record.sig, ED25519_SIG_BYTES, "epkUpdate.sig")
    .toBytes();
}

export function encodeTextPayload(text: string, sentTsMs: number = Date.now()): Uint8Array {
  const utf8 = UTF8_ENCODER.encode(text);
  return new BinaryWriter()
    .writeU8(TYPE_TEXT)
    .writeU64(sentTsMs)
    .writeVarU32(utf8)
    .toBytes();
}

function checkedFilename(name: string): Uint8Array {
  const encoded = UTF8_ENCODER.encode(name);
  if (!encoded.length || encoded.length > 255 || /[/\\\p{Cc}\p{Bidi_Control}]/u.test(name)
      || UTF8_DECODER.decode(encoded) !== name) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Choose a shorter filename without path or control characters");
  }
  return encoded;
}

export function encodeInlineFilePayload(file: InlineFile, sentTsMs = Date.now()): Uint8Array {
  if (file.bytes.length > MAX_INLINE_FILE_BYTES) throw new OrbitCryptoError("INVALID_LENGTH", "Files must be 32 KiB or smaller");
  return new BinaryWriter().writeU8(TYPE_INLINE_FILE).writeU64(sentTsMs)
    .writeVarU16(checkedFilename(file.name)).writeVarU32(file.bytes).toBytes();
}

function checkFilePart(part: FilePart): void {
  const offset = part.index * FILE_PART_BYTES;
  if (!Number.isInteger(part.totalBytes) || part.totalBytes <= MAX_INLINE_FILE_BYTES ||
      part.totalBytes > MAX_TRANSFER_FILE_BYTES || !Number.isInteger(part.index) ||
      part.index < 0 || offset >= part.totalBytes ||
      part.bytes.length !== Math.min(FILE_PART_BYTES, part.totalBytes - offset)) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid file part bounds");
  }
}

export function encodeFilePartPayload(part: FilePart, sentTsMs = Date.now()): Uint8Array {
  checkFilePart(part);
  return new BinaryWriter().writeU8(TYPE_FILE_PART).writeU64(sentTsMs)
    .writeFixed(part.transferId, 16, "transferId").writeU32(part.totalBytes).writeU16(part.index)
    .writeVarU16(checkedFilename(part.name)).writeVarU32(part.bytes).toBytes();
}

export function encodeDeliveryReceiptPayload(
  targetEnvelopeId: Uint8Array,
  sentTsMs: number = Date.now()
): Uint8Array {
  return new BinaryWriter()
    .writeU8(TYPE_DELIVERY_RECEIPT)
    .writeU64(sentTsMs)
    .writeFixed(targetEnvelopeId, ENVELOPE_ID_BYTES, "targetEnvelopeId")
    .toBytes();
}

export function decodeInnerPayload(bytes: Uint8Array): InnerPayload {
  const r = new BinaryReader(bytes);
  const payloadType = r.readU8();
  const sentTsMs = r.readU64Number();

  if (payloadType === TYPE_FILE_PART) {
    const transferId = r.readFixed(16);
    const totalBytes = r.readU32();
    const index = r.readU16();
    const name = UTF8_DECODER.decode(r.readVarU16(255));
    checkedFilename(name);
    const part = { transferId, totalBytes, index, name, bytes: r.readVarU32(FILE_PART_BYTES) };
    r.assertEnd();
    checkFilePart(part);
    return { type: "FILE_PART", sentTsMs, part };
  }

  if (payloadType === TYPE_INLINE_FILE) {
    const name = UTF8_DECODER.decode(r.readVarU16(255));
    checkedFilename(name);
    const content = r.readVarU32(MAX_INLINE_FILE_BYTES);
    r.assertEnd();
    return { type: "INLINE_FILE", sentTsMs, file: { name, bytes: content } };
  }

  if (payloadType === TYPE_TEXT) {
    const textBytes = r.readVarU32(MAX_PLAINTEXT_FRAME);
    r.assertEnd();
    try {
      return { type: "TEXT", sentTsMs, text: UTF8_DECODER.decode(textBytes) };
    } catch {
      throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid UTF-8 in TEXT payload");
    }
  }

  if (payloadType === TYPE_DELIVERY_RECEIPT) {
    const targetEnvelopeId = r.readFixed(ENVELOPE_ID_BYTES);
    r.assertEnd();
    return { type: "DELIVERY_RECEIPT", sentTsMs, targetEnvelopeId };
  }

  if (payloadType === TYPE_EPK_UPDATE) {
    const inboxId = r.readFixed(INBOX_ID_BYTES);
    const epkId = r.readU32();
    const epkPub = r.readFixed(X25519_KEY_BYTES);
    const expiresAtMs = r.readU64Number();
    const recordSeq = r.readU64Number();
    const sig = r.readFixed(ED25519_SIG_BYTES);
    r.assertEnd();
    return {
      type: "EPK_UPDATE",
      sentTsMs,
      record: { inboxId, epkId, epkPub, expiresAtMs, recordSeq, sig },
    };
  }

  throw new OrbitCryptoError("INVALID_PAYLOAD", `Unknown inner payload type ${String(payloadType)}`);
}

/** Select bucket size >= payload.length + 2 length prefix bytes (ORBIT_PROTOCOL.md §8.1). */
export function selectPaddingBucketSize(
  unpaddedLen: number,
  options?: { readonly isInit?: boolean | undefined }
): number {
  const required = unpaddedLen + 2;
  if (options?.isInit && required > MAX_INIT_INNER_BUCKET) {
    throw new OrbitCryptoError(
      "INVALID_PAYLOAD",
      `Initial message inner payload (${String(required)} B) exceeds ${String(MAX_INIT_INNER_BUCKET)}-byte init bucket cap`
    );
  }
  if (required > MAX_PLAINTEXT_FRAME) {
    throw new OrbitCryptoError("INVALID_LENGTH", "Plaintext exceeds MAX_PLAINTEXT_FRAME");
  }
  for (const bucket of PADDING_BUCKETS) {
    if (required <= bucket) return bucket;
  }
  return Math.min(Math.ceil(required / 4096) * 4096, MAX_PLAINTEXT_FRAME);
}

/** Frame as u16_len || payload || zero_padding into fixed size bucket. */
export function padPlaintext(
  payload: Uint8Array,
  options?: { readonly isInit?: boolean | undefined }
): Uint8Array {
  const bucketSize = selectPaddingBucketSize(payload.length, options);
  const out = new Uint8Array(bucketSize);
  new DataView(out.buffer).setUint16(0, payload.length, false);
  out.set(payload, 2);
  return out;
}

/** Unpad and verify canonical non-corrupted zero padding. */
export function unpadPlaintext(padded: Uint8Array): Uint8Array {
  if (padded.length < 2 || padded.length > MAX_PLAINTEXT_FRAME) {
    throw new OrbitCryptoError("INVALID_PADDING", "Invalid padded frame length");
  }
  const len = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint16(0, false);
  if (len === 0 || 2 + len > padded.length) {
    throw new OrbitCryptoError("INVALID_PADDING", "Corrupt plaintext length prefix");
  }
  for (let i = 2 + len; i < padded.length; i++) {
    if (padded.at(i) !== 0) {
      throw new OrbitCryptoError("INVALID_PADDING", "Non-zero padding byte detected");
    }
  }
  return padded.slice(2, 2 + len);
}

/**
 * Determine whether client should transmit an automatic E2E DELIVERY_RECEIPT (ORBIT_PROTOCOL.md §8.2):
 * - User setting `sendDeliveryReceipts` must be true
 * - Receipt envelopes MUST NEVER trigger recursive receipts
 */
export function shouldEmitDeliveryReceipt(options: {
  readonly type: InnerPayload["type"] | "MEDIA_REF";
  readonly sendDeliveryReceipts: boolean;
}): boolean {
  return options.sendDeliveryReceipts && options.type !== "DELIVERY_RECEIPT" && options.type !== "FILE_PART";
}
