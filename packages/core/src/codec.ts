// @ts-nocheck
// 
import { OrbitCryptoError } from "./errors.js";

/** Concatenates byte slices into a newly allocated Uint8Array. */
export function concatBytes(...parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Constant-time equality comparison for fixed-length secrets/tags. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a.at(i) ?? 0) ^ (b.at(i) ?? 0);
  }
  return diff === 0;
}

/** Best-effort in-place overwrite of sensitive key material. */
export function zeroize(...buffers: ReadonlyArray<Uint8Array | null | undefined>): void {
  for (const buf of buffers) {
    if (buf) {
      buf.fill(0);
    }
  }
}

/** Length-prefixes an ASCII/UTF-8 protocol domain label with a 1-byte length prefix. */
export function lengthPrefixLabel(label: string): Uint8Array {
  const bytes = new TextEncoder().encode(label);
  if (bytes.length > 0xff) {
    throw new OrbitCryptoError("INVALID_LENGTH", "HKDF label exceeds 255 bytes");
  }
  const out = new Uint8Array(1 + bytes.length);
  out[0] = bytes.length;
  out.set(bytes, 1);
  return out;
}

/** Lexicographical byte-array comparison returning -1, 0, or 1. */
export function lexCompareBytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const av = a.at(i) ?? 0;
    const bv = b.at(i) ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

export function assertExactLength(bytes: Uint8Array, expected: number, label: string): void {
  if (bytes.length !== expected) {
    throw new OrbitCryptoError(
      "INVALID_LENGTH",
      `${label} must be ${String(expected)} bytes (got ${String(bytes.length)})`
    );
  }
}

export function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc |= bytes.at(i) ?? 0;
  }
  return acc === 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes.at(i) ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new OrbitCryptoError("INVALID_LENGTH", "Malformed hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < out.length; i++) {
    view.setUint8(i, Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  }
  return out;
}

/** Big-endian canonical binary writer. */
export class BinaryWriter {
  private readonly chunks: Uint8Array[] = [];

  public writeU8(val: number): this {
    if (!Number.isInteger(val) || val < 0 || val > 0xff) {
      throw new OrbitCryptoError("INVALID_LENGTH", `u8 out of range: ${String(val)}`);
    }
    this.chunks.push(new Uint8Array([val]));
    return this;
  }

  public writeU16(val: number): this {
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) {
      throw new OrbitCryptoError("INVALID_LENGTH", `u16 out of range: ${String(val)}`);
    }
    const buf = new Uint8Array(2);
    new DataView(buf.buffer).setUint16(0, val, false);
    this.chunks.push(buf);
    return this;
  }

  public writeU32(val: number): this {
    if (!Number.isInteger(val) || val < 0 || val > 0xffff_ffff) {
      throw new OrbitCryptoError("INVALID_LENGTH", `u32 out of range: ${String(val)}`);
    }
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, val, false);
    this.chunks.push(buf);
    return this;
  }

  public writeU64(val: number | bigint): this {
    let big: bigint;
    try {
      big = typeof val === "bigint" ? val : BigInt(val);
    } catch {
      throw new OrbitCryptoError("INVALID_LENGTH", "u64 value is not a valid integer");
    }
    if (big < 0n || big > 0xffff_ffff_ffff_ffffn) {
      throw new OrbitCryptoError("INVALID_LENGTH", "u64 out of range");
    }
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, big, false);
    this.chunks.push(buf);
    return this;
  }

  public writeFixed(bytes: Uint8Array, expectedLen?: number, label = "field"): this {
    if (expectedLen !== undefined) {
      assertExactLength(bytes, expectedLen, label);
    }
    this.chunks.push(bytes.slice());
    return this;
  }

  public writeVarU16(bytes: Uint8Array): this {
    this.writeU16(bytes.length);
    this.chunks.push(bytes.slice());
    return this;
  }

  public writeVarU32(bytes: Uint8Array): this {
    this.writeU32(bytes.length);
    this.chunks.push(bytes.slice());
    return this;
  }

  public toBytes(): Uint8Array {
    return concatBytes(...this.chunks);
  }
}

/** Bounds-checked big-endian canonical binary reader. */
export class BinaryReader {
  private readonly view: DataView;
  private offset = 0;

  public constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  public get remaining(): number {
    return this.buf.length - this.offset;
  }

  private ensure(n: number): void {
    if (n < 0 || this.offset + n > this.buf.length) {
      throw new OrbitCryptoError("INVALID_LENGTH", `Unexpected EOF reading ${String(n)} bytes`);
    }
  }

  public readU8(): number {
    this.ensure(1);
    const val = this.view.getUint8(this.offset);
    this.offset += 1;
    return val;
  }

  public readU16(): number {
    this.ensure(2);
    const val = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return val;
  }

  public readU32(): number {
    this.ensure(4);
    const val = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return val;
  }

  public readU64Number(): number {
    this.ensure(8);
    const big = this.view.getBigUint64(this.offset, false);
    this.offset += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new OrbitCryptoError("INVALID_LENGTH", "u64 timestamp exceeds MAX_SAFE_INTEGER");
    }
    return Number(big);
  }

  public readFixed(n: number): Uint8Array {
    this.ensure(n);
    const slice = this.buf.slice(this.offset, this.offset + n);
    this.offset += n;
    return slice;
  }

  public readVarU16(maxLen = 0xffff): Uint8Array {
    const len = this.readU16();
    if (len > maxLen) {
      throw new OrbitCryptoError("INVALID_LENGTH", "Variable length exceeds cap");
    }
    return this.readFixed(len);
  }

  public readVarU32(maxLen = 1024 * 1024): Uint8Array {
    const len = this.readU32();
    if (len > maxLen) {
      throw new OrbitCryptoError("INVALID_LENGTH", "Variable length exceeds cap");
    }
    return this.readFixed(len);
  }

  public assertEnd(): void {
    if (this.offset !== this.buf.length) {
      throw new OrbitCryptoError(
        "TRAILING_BYTES",
        `Unexpected ${String(this.buf.length - this.offset)} trailing bytes`
      );
    }
  }
}
