# Legacy Client Crypto Archive (Historical Reference Only)

> **WARNING: HISTORICAL REFERENCE ONLY — DO NOT USE IN PRODUCTION.**

These files were copied verbatim from the pre-strip `frontend/src/lib/` directory before `frontend/` was removed during the `strip/blind-relay` refactor.

They are preserved strictly for learning and architectural reference while designing the audited, strict-TypeScript client and `packages/core` cryptography layer.

## Known Limitations in This Archive
- **`e2ee.js` (`v: 2`):** Legacy ECDH P-256 + HKDF + AES-256-GCM path without X3DH or Double Ratchet.
- **`hybridKem.js`:** Silently falls back to classical-only P-256 ECDH when `mlkem` (Kyber-768 WASM) fails to load, instead of failing closed or enforcing explicit downgrade policy.
- **Unfinished / Mixed Security Guarantees:** Depends on browser IndexedDB/WebCrypto (`keyStore.js`, `nexusKeyStore.js`) and legacy frontend stores that were stripped. Do not copy directly into `packages/core`.

## Archived Files
- `e2ee.js` — Legacy ECDH P-256 ephemeral encryption
- `x3dh.js` — Extended Triple Diffie-Hellman key agreement
- `doubleRatchet.js` — Double Ratchet session state and KDF chain
- `hybridKem.js` — Experimental P-256 + ML-KEM-768 hybrid KEM
- `nexusSenderKey.js`, `nexusKeyStore.js` — Group sender-key distribution & storage
- `sealedSender.js` — Sealed-sender envelope helpers
- `mediaEncryption.js` — Client-side media encryption helpers
- `keyStore.js` — Browser IndexedDB key storage
- `E2EEService.js`, `crypto.worker.js` — Web Worker crypto bridge
- `crypto/` (`index.js`, `mekEngine.js`, `recoveryEngine.js`, `syncEngine.js`, `deviceTrust.js`) — KeyVault MEK, recovery, sync, and device trust client modules

