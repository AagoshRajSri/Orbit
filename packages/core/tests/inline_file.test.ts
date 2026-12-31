import { describe, expect, it } from "vitest";
import { bytesToHex, decodeInnerPayload, encodeInlineFilePayload, hexToBytes, MAX_INLINE_FILE_BYTES, FILE_PART_BYTES, MAX_TRANSFER_FILE_BYTES, encodeFilePartPayload } from "../src/index.js";

describe("inline file payload", () => {
  it("matches the wire vector and preserves opaque bytes", () => {
    const file = { name: "a", bytes: Uint8Array.of(0, 255) };
    const vector = "0500000000000000010001610000000200ff";
    expect(bytesToHex(encodeInlineFilePayload(file, 1))).toBe(vector);
    expect(decodeInnerPayload(hexToBytes(vector))).toEqual({ type: "INLINE_FILE", sentTsMs: 1, file });
  });
  it("accepts empty and maximum-size files and bounds both fields", () => {
    for (const length of [0, MAX_INLINE_FILE_BYTES]) {
      const file = { name: "a".repeat(255), bytes: new Uint8Array(length) };
      expect(decodeInnerPayload(encodeInlineFilePayload(file, 0))).toEqual({ type: "INLINE_FILE", sentTsMs: 0, file });
    }
    expect(() => encodeInlineFilePayload({ name: "a", bytes: new Uint8Array(MAX_INLINE_FILE_BYTES + 1) })).toThrow();
    for (const name of ["", "../x", "a\\b", "x\u202ey", "a\u0000b", "é".repeat(128)]) {
      expect(() => encodeInlineFilePayload({ name, bytes: new Uint8Array() })).toThrow();
    }
  });
  it("rejects malformed filename, length, truncated or trailing bytes on receive", () => {
    for (const body of ["0001ff00000000", "00012f00000000", "00016100008001", "00016100000001", "0001610000000000"]) {
      expect(() => decodeInnerPayload(hexToBytes("050000000000000001" + body))).toThrow();
    }
  });
});

describe("FILE_PART", () => {
  const full = {
    name: "Orbit.mp4", bytes: new Uint8Array(FILE_PART_BYTES).fill(7), index: 0,
    transferId: new Uint8Array(16).fill(1), totalBytes: MAX_TRANSFER_FILE_BYTES,
  };

  it("round trips full and final parts", () => {
    const final = { ...full, index: Math.floor(full.totalBytes / FILE_PART_BYTES),
      bytes: new Uint8Array(full.totalBytes % FILE_PART_BYTES) };
    for (const part of [full, final]) {
      expect(decodeInnerPayload(encodeFilePartPayload(part, 123))).toEqual({ type: "FILE_PART", sentTsMs: 123, part });
    }
  });

  it("rejects invalid sizes, indexes, paths and malformed frames", () => {
    for (const overrides of [
      { totalBytes: MAX_TRANSFER_FILE_BYTES + 1 }, { totalBytes: MAX_INLINE_FILE_BYTES },
      { index: -1 }, { index: 99 }, { bytes: new Uint8Array(1) }, { name: "../Orbit.mp4" },
    ]) expect(() => encodeFilePartPayload({ ...full, ...overrides })).toThrow();
    const encoded = encodeFilePartPayload(full, 123);
    expect(() => decodeInnerPayload(encoded.slice(0, -1))).toThrow();
    const trailing = new Uint8Array(encoded.length + 1);
    trailing.set(encoded);
    expect(() => decodeInnerPayload(trailing)).toThrow();
    // Index occupies bytes 29..30 after type, timestamp, ID and total.
    new DataView(encoded.buffer).setUint16(29, 99);
    expect(() => decodeInnerPayload(encoded)).toThrow();
  });
});
