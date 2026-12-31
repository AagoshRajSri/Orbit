import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes } from "@orbit/core";
import { XChaChaVault } from "../src/index.js";
import vectors from "./vectors/vault_v1_vectors.json" with { type: "json" };

describe("Client SDK Tier-1 Vault Format (ORBV v1) KAT & Negative Tests", () => {
  it("matches ORBV v1 raw-key and Argon2id KAT vectors byte-for-byte", () => {
    const vault = new XChaChaVault();
    const key32 = hexToBytes(vectors.key32Hex);
    const salt16 = hexToBytes(vectors.salt16Hex);
    const nonce24 = hexToBytes(vectors.nonce24Hex);
    const aad = hexToBytes(vectors.aadHex);
    const plaintext = hexToBytes(vectors.plaintextHex);

    const rawBlob = vault.sealRecord(key32, plaintext, aad, nonce24);
    expect(bytesToHex(rawBlob)).toBe(vectors.rawBlobHex);
    expect(vault.openRecord(key32, rawBlob, aad)).toEqual(plaintext);

    const pwBlob = vault.sealWithPassword(vectors.password, plaintext, aad, {
      kdfParams: vectors.kdfParams,
      salt16,
      nonce24,
    });
    expect(bytesToHex(pwBlob)).toBe(vectors.pwBlobHex);
    expect(vault.openWithPassword(vectors.password, pwBlob, aad)).toEqual(plaintext);
  });

  it("rejects wrong password, tampered blob, truncated blob, and old/unsupported format versions", () => {
    const vault = new XChaChaVault();
    const key32 = hexToBytes(vectors.key32Hex);
    const aad = hexToBytes(vectors.aadHex);
    const plaintext = hexToBytes(vectors.plaintextHex);
    const rawBlob = hexToBytes(vectors.rawBlobHex);
    const pwBlob = hexToBytes(vectors.pwBlobHex);

    // 1. Wrong password -> AEAD_FAILED
    expect(() => vault.openWithPassword("wrong-password", pwBlob, aad)).toThrow(/AEAD_FAILED/);

    // 2. Tampered ciphertext & tampered header KDF param -> AEAD_FAILED
    const tamperedCt = pwBlob.slice();
    tamperedCt[tamperedCt.length - 1] = (tamperedCt[tamperedCt.length - 1] ?? 0) ^ 0xff;
    expect(() => vault.openWithPassword(vectors.password, tamperedCt, aad)).toThrow(/AEAD_FAILED/);

    const tamperedParam = rawBlob.slice();
    tamperedParam[10] = 1; // flip KDF param in header (bound by AAD)
    expect(() => vault.openRecord(key32, tamperedParam, aad)).toThrow(/AEAD_FAILED/);

    // 3. Truncated blob -> INVALID_LENGTH
    expect(() => vault.openRecord(key32, rawBlob.subarray(0, 20), aad)).toThrow(/INVALID_LENGTH/);
    expect(() => vault.openWithPassword(vectors.password, pwBlob.subarray(0, 40), aad)).toThrow(/INVALID_LENGTH/);

    // 4. Old format (version 0x00) & unsupported future version (0x02) -> UNSUPPORTED_VERSION
    const oldVer = rawBlob.slice();
    oldVer[4] = 0x00;
    expect(() => vault.openRecord(key32, oldVer, aad)).toThrow(/UNSUPPORTED_VERSION/);

    const futureVer = pwBlob.slice();
    futureVer[4] = 0x02;
    expect(() => vault.openWithPassword(vectors.password, futureVer, aad)).toThrow(/UNSUPPORTED_VERSION/);

    // 5. Wrong KDF mode (raw vs password) -> INVALID_PAYLOAD
    expect(() => vault.openRecord(key32, pwBlob, aad)).toThrow(/INVALID_PAYLOAD/);
    expect(() => vault.openWithPassword(vectors.password, rawBlob, aad)).toThrow(/INVALID_PAYLOAD/);
    expect(vault.sealRecord(key32, plaintext, aad).length).toBeGreaterThan(plaintext.length);
  });
});

