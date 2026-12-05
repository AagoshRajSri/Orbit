# Orbit Dependency Ledger

> **Policy (Master Prompt V2 Section 11):** Minimize dependencies, commit `pnpm-lock.yaml`, pin exact versions for cryptographic libraries when added in Phase P2+, enforce `ignore-scripts=true` via `.npmrc`, fail CI on GPL/AGPL/LGPL/unknown licenses (`pnpm check:licenses`), pin GitHub Actions by full 40-char commit SHA, and verify audit status per package before use.  
> **Verification Date:** 2026-12-05

---

## 1. Active Workspace Dependencies (Phase P0–P1)

Zero production runtime dependencies are installed in `packages/*` or `apps/*` during P0–P1 (spec/model phase).

| Package | Version | Scope | License | Justification | Maintenance & Audit Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `typescript` | `^5.9.3` (resolved `5.9.3`) | Dev (`root`) | Apache-2.0 | Strict TypeScript compiler (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) | Actively maintained (Microsoft) |
| `eslint` + `@eslint/js` | `^9.39.1` (resolved `9.39.5`) | Dev (`root`) | MIT | Static analysis & lint gate across `packages/` and `apps/` | ESLint 9 LTS line (evaluate ESLint 10 later when `eslint-plugin-security` supports it cleanly) |
| `typescript-eslint` | `^8.46.3` (resolved `8.74.0`) | Dev (`root`) | MIT | Type-checked TypeScript lint rules (`strictTypeChecked`, forbid `any`) | Actively maintained |
| `eslint-plugin-security` | `^3.0.1` | Dev (`root`) | Apache-2.0 | Security lint checks in JS/TS workspace | Stable |
| `vitest` | `^3.2.4` (resolved `3.2.7`) | Dev (`root`) | MIT | Unit, integration, and regression test runner | Actively maintained |
| `fast-check` | `^3.23.2` | Dev (`root`) | MIT | Property-based testing for ratchet, codecs, and state transitions (P2+) | Actively maintained |
| `@types/node` | `^22.15.3` (resolved `22.20.7`) | Dev (`root`) | MIT | Node 22 standard library types | Actively maintained |

---

## 2. Production Cryptographic & Protocol Dependencies (`@orbit/core` — Pinned Exact in P2)

Exact pinned production dependencies installed in [`packages/core/package.json`](../packages/core/package.json) (`pnpm check:licenses`: `301` workspace packages across `9` permissive license groups, checked `2026-12-05`).

### Audit-Coverage-by-Version Ledger (Verified `2026-12-05`)

| Package | Pinned Version | Audited Version(s) & Primary Source | Delta Coverage Status | Purpose in `@orbit/core` |
| :--- | :--- | :--- | :--- | :--- |
| `@noble/curves` | `2.4.0` | `v1.6.0` audited Sept 2024 by **Cure53** (OpenSats, [noble-curves README](https://github.com/paulmillr/noble-curves#security)); `ed25519` audited Feb 2022 by **Cure53** & Feb 2023 by **Trail of Bits**. | **`UNVERIFIED` for `1.6.0 -> 2.4.0` delta** (no independent external audit of `2.4.0` found; changelog & API review required before public beta). | `X25519` ECDH + strict RFC 8032 `Ed25519` (`zip215: false`) |
| `@noble/hashes` | `2.4.0` | `v1.0.0` core hash/HKDF/HMAC audited Dec 2021–Jan 2022 by **Cure53** ([noble-hashes README](https://github.com/paulmillr/noble-hashes#security)). | **`UNVERIFIED` for `1.0.0 -> 2.4.0` delta** and **`argon2id` (`@noble/hashes/argon2.js`)** independent audit coverage in `2.4.0` not yet confirmed. | `SHA-256`, `SHA-512`, `HKDF-SHA-256`, `HMAC-SHA-256` |
| `@noble/ciphers` | `2.4.0` | `v1.0.0` audited Sept 2024 by **Cure53** (OpenSats, [noble-ciphers README](https://github.com/paulmillr/noble-ciphers#security)). | **`UNVERIFIED` for `1.0.0 -> 2.4.0` delta** (review changelog before public beta). | `XChaCha20-Poly1305` AEAD |
| `@noble/post-quantum` | `0.7.1` | **None (NO independent external audit)** — self-audited `v0.6.1` (April 2026, [noble-post-quantum README](https://github.com/paulmillr/noble-post-quantum#security)). | **`UNVERIFIED`** (mitigated via fail-closed hybrid with `X25519`, official NIST ACVP FIPS 203 vectors, and `OpenSSL 3.5.10` CLI interop; external audit planned in P9). | `ML-KEM-768` (FIPS 203) |
| `@scure/bip39` | `2.4.0` | Core `@scure/bip39` (`v1.x`) audited by **Cure53** (Ethereum Foundation / Nomic Labs, [scure-bip39 README](https://github.com/paulmillr/scure-bip39#security)). | **`UNVERIFIED` for `2.4.0` exact tag** (relies on `@scure/base` and `@noble/hashes`). | 24-word English BIP-39 mnemonic |

### Planned Future Transport Dependencies (P3+)

| Package | Target Phase | Planned Exact Version Check | License | Purpose | Verified Audit & License Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ws` | P3 (`@orbit/relay`) | Verify at P3 | MIT | Default WebSocket transport for relay | Pure JS RFC 6455; benchmarked first in P3 before considering alternatives. |
| `uWebSockets.js` *(conditional fallback only)* | P3 *(only if `ws` misses targets)* | `UNVERIFIED` | **`UNVERIFIED`** *(secondary summaries describe mixed Apache-2.0 / all-rights-reserved repo terms — DO NOT USE until primary `github.com/uNetworking/uWebSockets.js` license & binary provenance are directly read and approved)* | High-throughput native WS | **Blocked** unless `ws` benchmarks fail targets **AND** primary-source license/distribution audit passes. |

---

## 3. GitHub Actions SHA Pinning Verification Log (`git ls-remote`)

Verified directly against GitHub via `git ls-remote <repo> "refs/tags/<tag>*"` on **2026-12-05** for [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) and [`.github/workflows/security.yml`](../.github/workflows/security.yml):

```text
11bd71901bbe5b1630ceea73d27597364c9af683	refs/tags/v4.2.2       (actions/checkout)
9fd676a19091d4595eefd76e4bd31c97133911f1	refs/tags/v4.2.0       (pnpm/action-setup annotated tag object)
41ff72655975bd51cab0327fa583b6e92b6d3061	refs/tags/v4.2.0^{}    (pnpm/action-setup dereferenced commit SHA)
49933ea5288caeca8642d1e84afbd3f7d6820020	refs/tags/v4.4.0       (actions/setup-node)
e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e	refs/tags/v3.0.0       (gitleaks/gitleaks-action)
```

| Action | Pinned Commit SHA (40 hex) | Release Tag | Status / Action Taken |
| :--- | :--- | :--- | :--- |
| `actions/checkout` | `11bd71901bbe5b1630ceea73d27597364c9af683` | `v4.2.2` | **Verified** lightweight tag -> commit SHA matches exactly. |
| `pnpm/action-setup` | `41ff72655975bd51cab0327fa583b6e92b6d3061` | `v4.2.0^{}` | **Verified** dereferenced annotated tag (`^{}`) commit SHA matches exactly. |
| `actions/setup-node` | `49933ea5288caeca8642d1e84afbd3f7d6820020` | `v4.4.0` | **Fixed mismatch & verified:** replaced truncated 36-char SHA with verified 40-char commit SHA. |
| `gitleaks/gitleaks-action` | `e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e` | `v3.0.0` | **Verified** lightweight tag -> commit SHA matches exactly. |

---

## 4. Frozen Legacy Reference (`legacy/backend-v1`)

`legacy/backend-v1` retains its existing `package-lock.json` isolated outside `pnpm-workspace.yaml` strictly as a frozen Phase 1 reference (non-deployable).
