import { createHash, createPublicKey, verify } from "node:crypto";
import { RELAY_AUTH_MODE } from "@orbit/relay-protocol";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function buildOwnerAuthTranscript(options: {
  readonly dialedOrigin: string;
  readonly nonce: Uint8Array;
  readonly inboxId: Uint8Array;
  readonly deviceId: number;
  readonly clientTsMs: number;
  readonly hasTlsExporter: boolean;
  readonly tlsExporter: Uint8Array;
}): Uint8Array {
  const originBytes = Buffer.from(options.dialedOrigin, "utf8");
  const header = Buffer.from("Orbit-Relay-Auth-v1", "utf8");
  const buf = Buffer.allocUnsafe(
    2 + header.length + 2 + originBytes.length + options.nonce.length + options.inboxId.length + 4 + 8 + 1 + (options.hasTlsExporter ? options.tlsExporter.length : 0)
  );
  let off = 0;
  buf.writeUInt16BE(header.length, off);
  off += 2;
  header.copy(buf, off);
  off += header.length;
  buf.writeUInt16BE(originBytes.length, off);
  off += 2;
  originBytes.copy(buf, off);
  off += originBytes.length;
  Buffer.from(options.nonce).copy(buf, off);
  off += options.nonce.length;
  Buffer.from(options.inboxId).copy(buf, off);
  off += options.inboxId.length;
  buf.writeUInt32BE(options.deviceId >>> 0, off);
  off += 4;
  buf.writeBigUInt64BE(BigInt(Math.floor(options.clientTsMs)), off);
  off += 8;
  buf.writeUInt8(options.hasTlsExporter ? 1 : 0, off);
  off += 1;
  if (options.hasTlsExporter) {
    Buffer.from(options.tlsExporter).copy(buf, off);
  }
  return new Uint8Array(buf);
}

export function verifyEd25519Raw(pubKey32: Uint8Array, msg: Uint8Array, sig64: Uint8Array): boolean {
  if (pubKey32.length !== 32 || sig64.length !== 64) return false;
  try {
    const spki = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(pubKey32)]);
    const keyObj = createPublicKey({ key: spki, format: "der", type: "spki" });
    return verify(null, Buffer.from(msg), keyObj, Buffer.from(sig64));
  } catch {
    return false;
  }
}

export function countLeadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
    } else {
      bits += Math.clz32(byte) - 24;
      break;
    }
  }
  return bits;
}

export function computePowDigest(options: {
  readonly serverPowNonce: Uint8Array;
  readonly destInboxId: Uint8Array;
  readonly powEpochBucket: number;
  readonly powNonce: bigint;
}): Uint8Array {
  const h = createHash("sha256");
  h.update("Orbit-Relay-PoW-v1");
  h.update(options.serverPowNonce);
  h.update(options.destInboxId);
  const meta = Buffer.allocUnsafe(16);
  meta.writeBigUInt64BE(BigInt(options.powEpochBucket), 0);
  meta.writeBigUInt64BE(options.powNonce, 8);
  h.update(meta);
  return new Uint8Array(h.digest());
}

export function verifyPowSolution(options: {
  readonly serverPowNonce: Uint8Array;
  readonly destInboxId: Uint8Array;
  readonly powEpochBucket: number;
  readonly powNonce: bigint;
  readonly difficulty: number;
  readonly nowMs: number;
  readonly bucketMs?: number;
}): boolean {
  const bucketMs = options.bucketMs ?? 60_000;
  const currentBucket = Math.floor(options.nowMs / bucketMs);
  if (Math.abs(currentBucket - options.powEpochBucket) > 1) {
    return false;
  }
  const digest = computePowDigest(options);
  return countLeadingZeroBits(digest) >= options.difficulty;
}

export interface TokenRecord {
  readonly destInboxHex: string;
  readonly authMode: number;
  readonly revokedAtMs?: number | undefined;
}

export interface TokenVerifier {
  verifyToken(destInboxHex: string, authMode: number, token: Uint8Array, nowMs: number): Promise<boolean>;
}

export class InMemoryTokenVerifier implements TokenVerifier {
  private readonly tokens = new Map<string, TokenRecord>();
  private readonly cache = new Map<string, { readonly valid: boolean; readonly cachedAtMs: number }>();
  private readonly cacheTtlMs: number;

  public constructor(cacheTtlMs = 2000) {
    // Must stay <= 5s per RELAY_PROTOCOL.md §7 #11
    this.cacheTtlMs = Math.min(cacheTtlMs, 5000);
  }

  public registerToken(token: Uint8Array, destInboxHex: string, authMode: number): void {
    const hashHex = createHash("sha256").update(token).digest("hex");
    this.tokens.set(hashHex, { destInboxHex, authMode });
    this.cache.delete(hashHex);
  }

  public revokeToken(token: Uint8Array, nowMs: number = Date.now()): void {
    const hashHex = createHash("sha256").update(token).digest("hex");
    const rec = this.tokens.get(hashHex);
    if (rec) {
      this.tokens.set(hashHex, { ...rec, revokedAtMs: nowMs });
    }
    this.cache.delete(hashHex);
  }

  public verifyToken(destInboxHex: string, authMode: number, token: Uint8Array, nowMs: number): Promise<boolean> {
    if (token.length !== 32) return Promise.resolve(false);
    if (authMode !== RELAY_AUTH_MODE.DELIVERY_TOKEN && authMode !== RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
      return Promise.resolve(false);
    }
    const hashHex = createHash("sha256").update(token).digest("hex");
    const cached = this.cache.get(hashHex);
    if (cached && nowMs - cached.cachedAtMs <= this.cacheTtlMs) {
      return Promise.resolve(cached.valid);
    }
    const rec = this.tokens.get(hashHex);
    const valid =
      rec !== undefined &&
      rec.destInboxHex === destInboxHex &&
      rec.authMode === authMode &&
      rec.revokedAtMs === undefined;
    this.cache.set(hashHex, { valid, cachedAtMs: nowMs });
    return Promise.resolve(valid);
  }
}

