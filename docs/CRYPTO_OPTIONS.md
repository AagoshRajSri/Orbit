# [SUPERSEDED — P0 LOCKED] Orbit Cryptographic Library & Protocol Decision History

> **Status:** **SUPERSEDED BY [ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md) & MASTER PROMPT V2 (Section 3.3).**  
> **Note:** The `vodozemac` spike referenced in earlier drafts is **CANCELLED**. The cryptographic stack is now locked to strict TypeScript in `packages/core` using **`@noble/curves`** (`X25519`, `Ed25519`), **`@noble/hashes`** (`SHA-256`, `HKDF-SHA-256`, `Argon2id`), **`@noble/ciphers`** (`XChaCha20-Poly1305`), and **`@noble/post-quantum`** (`ML-KEM-768`, fail-closed hybrid handshake).  
> **Verification Date:** 2026-12-05 (historical comparison preserved below; authoritative rationale lives in [ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md)).

---

## Summary of Decision Outcome

| Option | Verdict | Reason |
| :--- | :--- | :--- |
| `@signalapp/libsignal-client` | **Eliminated** | AGPL-3.0 conflicts with Apache-2.0; native Node-API `.node` addons lack drop-in browser WASM. |
| `vodozemac` (Rust Olm / WASM) | **Cancelled** | Olm differs from Signal X3DH/PQXDH; no slim official Olm-only npm WASM bundle; 2022 Least Authority audit predates `v0.11.2`. |
| **Pure TypeScript over `@noble/*` (X3DH/PQXDH + Double Ratchet)** | **SELECTED (ADR 0001)** | MIT license; shared across Web, Node/CLI, Tauri; supports fail-closed `X25519 + ML-KEM-768` and `XChaCha20-Poly1305` (avoiding `@noble/ciphers` T-table AES timing trade-off). Mitigates unaudited `@noble/post-quantum` & custom glue via formal modeling, independent Python vectors, fuzzing, and pre-launch external audit. |
| `OpenMLS` / `ts-mls` | **Deferred (Post-v1 Groups)** | Group messaging stays sealed on `sealed/nexus`; revisit `OpenMLS` (Apache-2.0/MIT) when adding groups post-v1. |
