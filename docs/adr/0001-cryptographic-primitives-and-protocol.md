# ADR 0001: Cryptographic Primitives & Protocol Construction (`@orbit/core`)

- **Status:** Accepted (Locked per Orbit Master Prompt V2, Section 3.3)
- **Date:** 2026-12-05
- **Supersedes:** Vodozemac exploration & spike plan in `docs/CRYPTO_OPTIONS.md` (**spike cancelled**)

---

## Context

Orbit needs an end-to-end encrypted 1:1 messaging protocol in `@orbit/core` (`packages/core/`) that:
1. Runs identically in **browser workers / SPAs**, **Node.js CLI/tests**, and future **Tauri 2** desktop/mobile shells without C++/native compilation (`node-gyp`) breaking web targets.
2. Ships under **Apache-2.0** (no GPL/AGPL dependencies).
3. Achieves design-level parity with Signal's 1:1 security properties (asynchronous session setup, forward secrecy, ratchet-state post-compromise recovery against a passive adversary if identity keys are not compromised—or passive-only after real device compromise, hybrid post-quantum handshake, safety-number TOFU verification) while minimizing server metadata.
4. Eliminates the subtle cryptographic and state-machine defects audited in the archived WebCrypto implementation (`learning/legacy-client-crypto/`, tracked in Master Prompt V2 Section 6.8).

## Options Considered

1. **`@signalapp/libsignal-client` (Rust + Node-API):**
   - *Rejected:* Licensed under **AGPL-3.0** (conflicts with Apache-2.0) and ships Node-API `.node` addons rather than a zero-friction browser WASM package ([github.com/signalapp/libsignal](https://github.com/signalapp/libsignal), verified 2026-12-04).
2. **`vodozemac` (Matrix Pure-Rust Olm / Megolm via WASM):**
   - *Cancelled:* Apache-2.0 Rust crate (`v0.11.2`), Least Authority audit PDF dated 30 March 2022 on pre-`1.0` commits (`7c11a501...` / `57d8d87a...`, re-audit status to `v0.11.2` `UNVERIFIED`), no official slim Olm-only npm WASM bundle (`@matrix-org/matrix-sdk-crypto-wasm` is ~7.96 MB), and Olm's prekey agreement differs from X3DH/PQXDH (no mandatory SPK rotation model or hybrid ML-KEM-768 out of the box). Maintaining a custom Rust->WASM bridge plus Orbit's sealed-sender/safety-number glue adds cross-language toolchain complexity without giving PQXDH or clean TS protocol ownership.
3. **Strict TypeScript composition over audited `@noble/*` primitives implementing X3DH / PQXDH + Double Ratchet specs (Selected):**
   - **MIT-licensed**, zero-dependency pure TypeScript (`@noble/curves`, `@noble/hashes`, `@noble/ciphers`, `@noble/post-quantum`).
   - Direct, inspectable alignment with Signal's published **X3DH**, **PQXDH**, and **Double Ratchet** specifications, with deterministic canonical binary framing, independent Python cross-check vectors, property-based tests, fuzzing, and a formal ProVerif/Tamarin model prior to external audit.

## Decision

1. **Protocol Architecture (`packages/core`):**
   - Implement Orbit's own strict-TypeScript composition of Signal's published **X3DH**, **PQXDH**, and **Double Ratchet** specifications (`docs/spec/ORBIT_PROTOCOL.md`, written in Phase P1 before implementation in P2).
   - Fixed canonical binary encodings with explicit lengths everywhere (zero JSON inside hashed, signed, or AEAD-authenticated data).
   - Single active `device_id` in v1 (field reserved everywhere for multi-device later without wire/protocol redesign).
2. **Locked Primitives & Packages:**
   - **Key Agreement & Signatures (`@noble/curves`):** `X25519` (ECDH) and `Ed25519` (signatures). Latest verified npm version `2.4.0`; MIT license. Audit status: Cure53 (`ed25519` Feb 2022; full `@noble/curves` `v1.6.0` Sept 2024, OpenSats-funded; Trail of Bits Feb 2023) ([paulmillr.com](https://paulmillr.com/posts/noble-cryptography-audits/) — verify post-`1.6.0` changelog to `2.4.0` before P2 lock).
   - **Post-Quantum Hybrid KEM (`@noble/post-quantum`):** `ML-KEM-768` (FIPS 203). Latest verified npm version `0.7.1`; MIT license. **Audit status: UNAUDITED independently** (self-audited at `v0.6.1` in April 2026 + tested against NIST ACVP vectors). **FAIL CLOSED:** handshake MUST fail if ML-KEM fails; classical-only fallback is forbidden.
   - **Hashing, HKDF & Vault KDF (`@noble/hashes`):** `SHA-256`, `HKDF-SHA-256`, and `Argon2id` (for opt-in encrypted local vault). Latest verified npm version `2.4.0`; MIT license. Audit status: Cure53 reviewed the core hash/HKDF stack Dec 2021–Jan 2022 (`js-ethereum-cryptography` / Ethereum Foundation). *Action required before P4:* explicitly verify whether `argon2id` in `@noble/hashes/argon2.js` (`v2.4.0`) was included in an independent Cure53 scope or remains `UNVERIFIED` independently.
   - **Message & Vault AEAD (`@noble/ciphers`):** **`XChaCha20-Poly1305`** (256-bit key, 192-bit nonce, 128-bit Poly1305 tag). Latest verified npm version `2.4.0`; MIT license. Audit status: Cure53 audited `v1.0.0` in September 2024 (OpenSats-funded).
3. **Why XChaCha20-Poly1305 instead of AES-GCM:**
   - During the **September 2024 Cure53 audit of `@noble/ciphers` `v1.0.0`**, Cure53 and the maintainer documented that `@noble/ciphers`' pure-JS AES implementation uses **T-tables**, which can leak cache-timing variations (an architectural constraint in JS without hardware AES instructions, unpatched as an inherent trade-off).
   - **ChaCha20-Poly1305** uses only constant-time Add-Rotate-XOR (ARX) operations with no secret-dependent table lookups, and **XChaCha20-Poly1305** adds a 192-bit nonce (24 bytes) eliminating nonce-collision hazards even on random vault/media nonces.

## Consequences

- **Positive:**
  - Single strict-TypeScript codebase shared across Web, CLI, and Tauri 2; Apache-2.0 clean; zero native build friction.
  - Native hybrid PQXDH (`X25519` + `ML-KEM-768`) from day one with no classical downgrade path.
  - Eliminates JS T-table AES timing surface and P-256 SPKI parsing complexity from the legacy WebCrypto prototype.
- **Risks & Mitigations:**
  - **Custom protocol state machine:** `@orbit/core`'s X3DH/PQXDH + Double Ratchet implementation is Orbit's own code and is **unaudited** until independent review -> mitigated by test-first fixes for all 14 Section 6.8 findings, independent Python KDF cross-check vectors, `fast-check` property tests, fuzzing, ProVerif/Tamarin modeling, and an explicit pre-launch external audit gate.
  - **`@noble/post-quantum` un-audited status:** Mitigated by strict fail-closed hybrid combination (`X25519 || ML-KEM-768` so classical security holds even if ML-KEM had an algebraic flaw, while monitoring/auditing the implementation before beta) and pinning exact versions with `ignore-scripts=true`.
  - **JS Garbage Collection Limits on Zeroization:** JavaScript/V8 cannot guarantee memory pages are scrubbed before GC moves buffers. `@orbit/core` will overwrite `Uint8Array` views (`fill(0)`) immediately after use and explicitly document this JS runtime boundary in `THREAT_MODEL.md` (with native Tauri OS keystore/Rust isolation as the strong tier).

## Why (Plain-Language Explanation)

Think of cryptography as **building blocks** vs. a **blueprint**:

- **The building blocks** (`@noble/*`) are mathematical algorithms — curve math (`X25519`, `Ed25519`), hashing (`SHA-256`, `HKDF`), post-quantum key encapsulation (`ML-KEM-768`), and authenticated encryption (`XChaCha20-Poly1305`). Writing those math operations yourself is where subtle timing leaks and algebra bugs happen, so we use audited building blocks instead of hand-rolling math.
- **Why XChaCha20-Poly1305?** In pure JavaScript (which runs in browsers without CPU AES instructions), AES implementations often use lookup tables whose memory access speed depends slightly on secret key bits. XChaCha20-Poly1305 uses only simple addition, rotation, and XOR math, avoiding lookup tables altogether and giving us an extra-large random nonce so two messages never accidentally reuse a nonce.
- **Why cancel `vodozemac`?** `vodozemac` uses Matrix's Olm handshake (which doesn't match Signal's signed-prekey + hybrid post-quantum PQXDH model) and doesn't offer a slim official browser WASM package. Building cleanly in TypeScript on top of `@noble/*` lets one readable, strictly typed implementation run in browsers, Node tests, and Tauri, while forcing us to back up every step with test vectors, an independent Python re-implementation, fuzzing, a formal ProVerif/Tamarin model, and an external security audit before public launch.

