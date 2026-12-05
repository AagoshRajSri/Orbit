# Orbit (Internal Codename)

**Private by design. Fast by default.**

> **Pre-Audit Software Notice:** Orbit is currently in **Phase P0 (monorepo & architecture baseline)**. No greenfield protocol or relay implementation is deployed yet, and **none of the cryptography or code in this repository has undergone an independent third-party security audit**. Do not use pre-audit beta code for high-risk communications.

---

## Target Architecture & Security Model

- **End-to-End Encryption (`@orbit/core` — P1/P2):** Orbit's own strict-TypeScript composition of Signal's published **X3DH / PQXDH** hybrid handshake (`X25519` + fail-closed `ML-KEM-768` + `Ed25519` + `HKDF-SHA-256`) and **Double Ratchet** (`XChaCha20-Poly1305`), implemented over audited `@noble/*` primitives ([ADR 0001](docs/adr/0001-cryptographic-primitives-and-protocol.md)).
- **Blind RAM-Only Relay (`apps/relay` — P3):** Routes sealed envelopes purely in memory (Redis with RDB/AOF disabled and TTL expiry), stores zero message bodies on disk, logs no application IPs, and keeps contacts strictly on the client.
- **Directory Minimalism:** Stores only random 128-bit `inbox_id` routing IDs, domain-separated hashes of `receive_secret`, delivery/request token hashes, and public prekeys. No emails, phone numbers, names, or public user directory in v1.
- **Memory-Only Client Default (`apps/web`, Tauri `apps/desktop`):** Wipes messages and session state on close/lock by default; opt-in local encrypted vault (`Argon2id` + `XChaCha20-Poly1305`). Two UI themes only: all-black (default) and off-white.

### Honest Trust Tier & Metadata Disclosure
- **Browser Tier (`apps/web` — convenience tier):** Browser clients execute JavaScript served by the web origin. A compromised server could serve malicious JS to read in-page keys or plaintext.
- **Native Tier (Tauri 2 — strong tier, planned P7):** Signed native binaries isolate long-term keys in OS keystores and do not depend on per-session web JS delivery.
- **Metadata Visible to the Relay / Infrastructure:** Source IP transiently at the active TCP/WSS socket (never logged by Orbit app code, though hosting/network firewalls may observe ingress traffic), destination `inbox_id`, delivery/request token grouping, envelope byte bucket, and arrival timing. See [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) and [`docs/CLAIMS.md`](docs/CLAIMS.md).

---

## Repository Structure

```text
Orbit/
├── legacy/backend-v1/            # Frozen v1 Express/Mongo reference (non-deployable)
├── learning/legacy-client-crypto/# Archived WebCrypto P-256 client crypto (historical reference)
├── packages/
│   ├── core/                     # @orbit/core — protocol, codecs, ratchet (pure TS, zero I/O)
│   ├── relay-protocol/           # @orbit/relay-protocol — shared binary wire types & framing
│   └── client-sdk/               # @orbit/client-sdk — session/contact/storage/relay SDK
├── apps/
│   ├── relay/                    # @orbit/relay — blind RAM-only relay + minimal directory
│   ├── cli/                      # @orbit/cli — scriptable E2E test & load-generator client
│   └── web/                      # @orbit/web — browser UI ("#" bar interface)
├── docs/                         # ARCHITECTURE, PROTOCOL, THREAT_MODEL, CLAIMS, GAPS, ADRs
└── scripts/                      # Workspace supply-chain / license checks
```

---

## Local Verification Commands (P0)

```bash
pnpm build          # Strict TypeScript build with project references (tsc -b)
pnpm lint           # ESLint (strictTypeChecked, no explicit any, security rules)
pnpm test           # Vitest suite
pnpm check:licenses # Fails on GPL/AGPL/LGPL or unknown dependency licenses
pnpm check:secrets  # Gitleaks scan on packages, apps, docs, scripts, and legacy
```

Legacy reference checks (run from `legacy/backend-v1/`, requires local `127.0.0.1` MongoDB + Redis for full `smoke-dm.js`):

```bash
cd legacy/backend-v1
node --check src/index.js
node scripts/test-env-config.js
```

---

## License & Credits

Licensed under **Apache-2.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)). Orbit is written from original code following published cryptographic standards (Signal X3DH/PQXDH/Double Ratchet, NIST FIPS 203 ML-KEM, RFC 7748, RFC 8032, RFC 8439).
