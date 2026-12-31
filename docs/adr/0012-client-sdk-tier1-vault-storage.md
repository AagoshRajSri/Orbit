# ADR 0012: `@orbit/client-sdk` Tier-1 Store & Encrypted Vault Format

- **Status:** Accepted
- **Date:** 2026-12-10
- **Related:** [`THREAT_MODEL.md`](../THREAT_MODEL.md) §3 (#6) & §5, [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md)

## Context
`@orbit/client-sdk` manages Tier-1 cryptographic state (long-term identity, prekey bundle secrets, Double Ratchet session state, contacts, and outbox/dedupe metadata) plus optional Tier-2 encrypted local vault storage for passphrase-protected backups and message history. Without a versioned, authenticated, domain-separated vault envelope, password-derived keys or legacy blobs could be vulnerable to weak KDF parameters, nonce reuse, truncation, or silent downgrade attacks.

## Decision
1. **Password KDF (`Argon2id`):**
   - Passphrase-derived vault keys use `@noble/hashes/argon2.js` (`argon2id`) with a `16 B` CSPRNG salt (`salt16`) and explicit v1 parameters: `m = 65536` (`64 MiB`), `t = 3` iterations, `p = 1` lane, `dkLen = 32` (`256-bit` key).
   - Lightweight / unit-test deterministic vector profiles MAY pass explicit `VaultKdfParams` (`{ m, t, p }`), while production `DEFAULT_VAULT_KDF_PARAMS` enforces `{ m: 65536, t: 3, p: 1 }`.
2. **Binary Vault Format (`ORBV` v1):**
   ```text
   magic ("ORBV", 4 B) || format_version (u8 = 0x01) || kdf_id (u8 = 0x01 Argon2id / 0x00 raw key)
   || m (u32 BE) || t (u32 BE) || p (u32 BE) || salt (16 B) || nonce (24 B) || ciphertext (var)
   ```
   - `AEAD`: `XChaCha20-Poly1305` (`aeadSeal` / `aeadOpen` from `@orbit/core`).
   - `AAD`: `headerBytes[0 .. 4+1+1+4+4+4+16]` (`34 B` prefix) `|| callerAad`, binding version, KDF parameters, and salt against downgrade/parameter-tampering attacks.
3. **Nonce Policy:**
   - Every `sealRecord` / `sealWithPassword` call generates a fresh `24 B` CSPRNG nonce (`randomBytes(24)`). Callers MUST never reuse `(key, nonce)`.
4. **Tamper & Downgrade Behavior:**
   - Any magic mismatch, `format_version !== 0x01` (older or unknown future version), unsupported `kdf_id`, truncated header/body, wrong passphrase, or tampered ciphertext/AAD fails closed (`OrbitCryptoError("UNSUPPORTED_VERSION" | "INVALID_LENGTH" | "AEAD_FAILED")`).
5. **Platform Key Storage & Zeroization:**
   - **Native (Tauri desktop/mobile):** Tier-1 wrap key stored in OS keystore (Keychain / DPAPI / Android Keystore / libsecret).
   - **Browser:** Non-extractable `CryptoKey` wrap key stored in IndexedDB.
   - **Memory-only / CLI ephemeral mode:** Ephemeral `InMemoryTier1Store` with `zeroize(derivedKey)` immediately after `aeadSeal` / `aeadOpen` (subject to JS GC limits documented in `THREAT_MODEL.md` §5).

