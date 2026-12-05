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

Exact pinned production dependencies installed in [`packages/core/package.json`](../packages/core/package.json) (`pnpm check:licenses`: `161` packages across permissive licenses):

| Package | Pinned Version | Scope | License | Purpose | Verified Audit & Risk Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `@noble/curves` | `2.4.0` | `@orbit/core` | MIT | `X25519` ECDH + `Ed25519` signatures | Audited by Cure53 (`ed25519` Feb 2022; full curves `v1.6.0` Sept 2024, OpenSats) & Trail of Bits (Feb 2023). Inspect `1.6.0 -> 2.4.0` changelog before public beta. |
| `@noble/hashes` | `2.4.0` | `@orbit/core` | MIT | `SHA-256`, `SHA-512`, `HKDF-SHA-256`, `HMAC-SHA-256` | Core stack audited by Cure53 (Dec 2021–Jan 2022). **FLAG:** Confirm independent audit coverage of `argon2id` (`@noble/hashes/argon2.js`) in `v2.4.0` before shipping P4 VaultStore (`UNVERIFIED` separately). |
| `@noble/ciphers` | `2.4.0` | `@orbit/core` | MIT | `XChaCha20-Poly1305` AEAD | Audited by Cure53 (`v1.0.0`, Sept 2024, OpenSats). Avoids T-table AES timing trade-off by using XChaCha20-Poly1305. |
| `@noble/post-quantum` | `0.7.1` | `@orbit/core` | MIT | `ML-KEM-768` (FIPS 203) hybrid PQ KEM | **NOT independently audited** (self-audited `v0.6.1` April 2026 + NIST ACVP vectors). Used fail-closed in hybrid composition with X25519; must undergo external audit in P9. |
| `@scure/bip39` | `2.4.0` | `@orbit/core` | MIT | 24-word English BIP-39 recovery phrase generation & validation | Core `@scure/bip39` codebase audited by Cure53 (Ethereum Foundation / Nomic Labs); relies on `@scure/base` and `@noble/hashes`. |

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
