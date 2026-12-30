import { describe, expect, it } from "vitest";
import { bytesToHex, decodeInnerPayload, encodeInlineFilePayload, hexToBytes, MAX_INLINE_FILE_BYTES } from "../src/index.js";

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
