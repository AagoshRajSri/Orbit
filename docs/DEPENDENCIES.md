# Orbit Dependency Ledger

> **Policy (Master Prompt V2 Section 11):** Minimize dependencies, commit `pnpm-lock.yaml`, pin exact versions for cryptographic libraries when added in Phase P2+, enforce `ignore-scripts=true` via `.npmrc`, fail CI on GPL/AGPL/LGPL/unknown licenses (`pnpm check:licenses`), and verify audit status per package before use.  
> **Verification Date:** 2026-12-05

---

## 1. Active Workspace Dependencies (Phase P0)

Zero production runtime dependencies are installed in `packages/*` or `apps/*` during Phase P0 (scaffold only).

| Package | Version | Scope | License | Justification | Maintenance & Audit Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `typescript` | `^5.9.3` (resolved `5.9.3`) | Dev (`root`) | Apache-2.0 | Strict TypeScript compiler (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) | Actively maintained (Microsoft) |
| `eslint` + `@eslint/js` | `^9.39.1` (resolved `9.39.5`) | Dev (`root`) | MIT | Static analysis & lint gate across `packages/` and `apps/` | ESLint 9 LTS line (consider v10 migration later when `eslint-plugin-security` supports it cleanly) |
| `typescript-eslint` | `^8.46.3` (resolved `8.74.0`) | Dev (`root`) | MIT | Type-checked TypeScript lint rules (`strictTypeChecked`, forbid `any`) | Actively maintained |
| `eslint-plugin-security` | `^3.0.1` | Dev (`root`) | Apache-2.0 | Security lint checks in JS/TS workspace | Stable; evaluated alongside strict TS rules |
| `vitest` | `^3.2.4` (resolved `3.2.7`) | Dev (`root`) | MIT | Unit, integration, and regression test runner | Actively maintained |
| `fast-check` | `^3.23.2` | Dev (`root`) | MIT | Property-based testing for ratchet, codecs, and state transitions (P2+) | Actively maintained |
| `@types/node` | `^22.15.3` (resolved `22.20.7`) | Dev (`root`) | MIT | Node 22 standard library types for CLI/relay/build scripts | Actively maintained |

---

## 2. Planned Production Cryptographic Dependencies (Locked by ADR 0001 — Installed in P2/P4)

These packages are locked by [ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md) and **not yet installed** in P0. Exact pinned versions will be committed in P2 (`packages/core`).

| Package | Target Phase | Planned Exact Version Check | License | Purpose | Verified Audit Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `@noble/curves` | P2 (`@orbit/core`) | Latest verified `2.4.0` | MIT | `X25519` ECDH + `Ed25519` signatures | Audited by Cure53 (`ed25519` Feb 2022; full curves `v1.6.0` Sept 2024, OpenSats) & Trail of Bits (Feb 2023). Changelog from `1.6.0` -> `2.4.0` must be reviewed before pin. |
| `@noble/hashes` | P2 (`@orbit/core`), P4 (`client-sdk`) | Latest verified `2.4.0` | MIT | `SHA-256`, `HKDF-SHA-256`, `Argon2id` | Core stack audited by Cure53 (Dec 2021–Jan 2022). **FLAG:** Confirm independent audit coverage of `argon2id` (`@noble/hashes/argon2.js`) in `v2.4.0` before shipping P4 VaultStore (`UNVERIFIED` separately). |
| `@noble/ciphers` | P2 (`@orbit/core`) | Latest verified `2.4.0` | MIT | `XChaCha20-Poly1305` AEAD (message & vault encryption) | Audited by Cure53 (`v1.0.0`, Sept 2024, OpenSats). Avoids T-table AES timing trade-off by using XChaCha20-Poly1305. |
| `@noble/post-quantum` | P2 (`@orbit/core`) | Latest verified `0.7.1` | MIT | `ML-KEM-768` (FIPS 203) hybrid PQ KEM | **UNAUDITED independently** (self-audited `v0.6.1` April 2026 + NIST ACVP vectors). Used strictly fail-closed in hybrid composition with X25519; include in P9 external audit scope. |

---

## 3. Frozen Legacy Reference (`legacy/backend-v1`)

`legacy/backend-v1` retains its existing `package-lock.json` (`express`, `mongoose`, `socket.io`, `ioredis`, `bcryptjs`, `jsonwebtoken`, `zod`, `helmet`, etc.) isolated outside the `pnpm-workspace.yaml` graph strictly as a frozen Phase 1 reference. Do **not** deploy `legacy/backend-v1` or reuse its dependencies without independent review in P3.

