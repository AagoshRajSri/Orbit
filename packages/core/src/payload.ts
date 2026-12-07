// @ts-nocheck
// 
// 
// 
// 
import {
  ENVELOPE_ID_BYTES,
  MAX_INIT_INNER_BUCKET,
  MAX_PLAINTEXT_FRAME,
  PADDING_BUCKETS,
  UTF8_DECODER,
  UTF8_ENCODER,
} from "./constants.js";
import { BinaryReader, BinaryWriter } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";

export type InnerPayload =
  | { readonly type: "TEXT"; readonly sentTsMs: number; readonly text: string }
  | { readonly type: "DELIVERY_RECEIPT"; readonly sentTsMs: number; readonly targetEnvelopeId: Uint8Array };

const TYPE_TEXT = 0x01;
const TYPE_DELIVERY_RECEIPT = 0x02;

export function encodeTextPayload(text: string, sentTsMs: number = Date.now()): Uint8Array {
  const utf8 = UTF8_ENCODER.encode(text);
  return new BinaryWriter()
    .writeU8(TYPE_TEXT)
    .writeU64(sentTsMs)
    .writeVarU32(utf8)
    .toBytes();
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
  return options.sendDeliveryReceipts && options.type !== "DELIVERY_RECEIPT";
}
