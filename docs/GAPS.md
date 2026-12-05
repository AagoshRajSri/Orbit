# Orbit Engineering & Security Gap Analysis (`docs/GAPS.md`)

> **Methodology (Master Prompt V2 Section 12.3):** Updated at the start of every phase against best-in-class secure messenger standards and Section 3 Guardrails.  
> **Scope Rule:** Anything changing the three verifiable claims, adding a production dependency, or adding >1 day of work must be explicitly surfaced to the owner before proceeding.

---

## P1 Gap Analysis Update (2026-12-05)

### Resolved at P0 Gate -> Reflected in P1 Spec / ADRs
- **Recovery / Server Backup:** Closed — **no server backup in v1**; seed-derived identity + optional local encrypted export ([`ORBIT_PROTOCOL.md` §2.2](spec/ORBIT_PROTOCOL.md#22-seed-derived-identity-options--tradeoffs-ask-me-at-p1-gate-before-finalizing)).
- **Public Name:** Closed for P1 — `"Orbit"` stays internal codename; `"choose public name + trademark search"` added as pre-beta gate in [`LEGAL_CHECKLIST.md`](LEGAL_CHECKLIST.md).
- **Queue / PoW:** Closed for P1 — defaults `72h` TTL, `1,000` msgs, `16 MiB` per inbox (all configurable) + adaptive light PoW + documented RAM restart loss semantics ([`ORBIT_PROTOCOL.md` §8.3](spec/ORBIT_PROTOCOL.md#83-queue-bounds-graceful-relay-restart--loss-semantics), [`CLAIMS.md`](CLAIMS.md) C-09).
- **Transport:** Closed for P1 — start with `ws` (MIT) in P3 benchmarks; `uWebSockets.js` remains blocked/conditional pending benchmark failure AND primary-source license audit (`UNVERIFIED`).
- **Hosting / CDN:** Closed for P1 — direct TLS 1.3 origin, zero CDN/WAF in v1/beta, host-IP visibility disclosed in [`THREAT_MODEL.md`](THREAT_MODEL.md) & [`PRIVACY_POLICY.md`](PRIVACY_POLICY.md).
- **Header Encryption:** Closed for v1 — deferred per [ADR 0002](adr/0002-no-header-encryption-rely-on-sealed-sender.md) (rely on Sealed Sender; long-term `IK_dh` compromise tradeoff explicitly documented).
- **Action SHAs:** Audited & fixed in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml), [`security.yml`](../.github/workflows/security.yml), and logged in [`DEPENDENCIES.md`](DEPENDENCIES.md) §3 (`actions/setup-node` had truncated 36-char SHA; `pnpm/action-setup` updated to verified `v4.2.0`).

### Resolved at P1 -> Finalized in Spec
- **Seed Derivation:** Locked Option A (24-word 256-bit recovery phrase, no extra passphrase in v1, `seed_version = 0x01`) + C1 (`inbox_id` + `receive_secret` derived with `inbox_epoch`); strictly long-term identity material only ([`ORBIT_PROTOCOL.md` §2.2](spec/ORBIT_PROTOCOL.md#22-locked-seed-derivation-specification-option-a--c1)).
- **3-Tier Storage Model:** Corrected per owner decision — Tier 1 encrypted keys/contacts by default; Tier 2 message history NOT stored by default (opt-in vault); Tier 3 optional ephemeral mode.
- **Sealed Sender Outer Key:** Revised [ADR 0002](adr/0002-no-header-encryption-rely-on-sealed-sender.md) to use rotating signed `EPK_env` (`7d` active + `7d` grace) rather than long-term `IK_dh`.
- **Action SHAs:** Verified directly via `git ls-remote <repo> "refs/tags/<tag>*"` and recorded verbatim in [`DEPENDENCIES.md`](DEPENDENCIES.md) §3 (`actions/checkout`, dereferenced `pnpm/action-setup^{}`, `actions/setup-node`, `gitleaks/gitleaks-action`).

*(Open P2 Gaps carried forward cleanly: `G-01..G-11` — note `proverif` is not installed locally (`PROVERIF_MISSING`), tracked under `G-06`.)*

---

## P1 Tracked Gaps & Mitigations

| ID | Category | Severity | Evidence / Context | Proposed Resolution | Est. Cost | Needs Owner Input / Changes Claims? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **G-01** | **Legacy App Critical Vulns (`archive/pre-strip`)** | **Critical** | Unauthenticated `sessionId` refresh bypass + hardcoded admin creds/fallback secret confirmed on `archive/pre-strip`. | Draft patch at [`docs/patches/archive-pre-strip-hotfix.patch`](patches/archive-pre-strip-hotfix.patch) awaiting owner review/application on `main`. | < 1 hr | Owner action on `main` |
| **G-02** | **14 Protocol Defects from Old Design** | **High** | Mapped 1-to-1 in [`ORBIT_PROTOCOL.md` §9](spec/ORBIT_PROTOCOL.md#9-traceability-matrix-all-14-old-design-review-findings---spec--planned-tests) and [`PROTOCOL_TEST_AND_VECTOR_PLAN.md`](spec/PROTOCOL_TEST_AND_VECTOR_PLAN.md). | Write all 14 as **failing tests first** at start of P2 before `@orbit/core` implementation. | 3–5 days (P2) | No |
| **G-03** | **Pre-Audit PQ & Vault Crypto Primitives** | **High** | `@noble/post-quantum` (`ML-KEM-768`) has no independent audit yet (`UNVERIFIED`); `@noble/hashes/argon2` independent audit scope needs confirmation before P4. | Disclosed in [`CLAIMS.md`](CLAIMS.md) C-02 & [`DEPENDENCIES.md`](DEPENDENCIES.md); fail-closed hybrid with X25519 + NIST ACVP/Python vectors + P9 external audit. | P2 + P9 | No |
| **G-04** | **E2E Delivery Receipt Loop & Metadata Amplification** | **Medium** | Automatic E2E `DELIVERY_RECEIPT` sends a response envelope immediately upon decryption, letting an observer or sender correlate online delivery timing unless optional metadata hardening / batching is considered. | Document as expected immediate delivery behavior (matching "Fast by default" C-07), bound receipt size cleanly (`256 B` padded bucket), and prevent receipt-on-receipt loops (`0x02` NEVER triggers another `0x02`!). | Included in P2/P4 | No |
| **G-05** | **Graceful Relay Shutdown vs Client Outbox Retry** | **High** | Without a drain window + explicit rejection code during `SIGTERM`, clients think `SEND` succeeded when the socket is mid-teardown. | Relay rejects new `SEND`s on `SIGTERM`, drains live sockets for `15s`, while sender SDK keeps un-ACKed messages in memory-only outbox for exponential backoff retry upon reconnect (P3–P4). | 1–2 days (P3–P4) | No |
| **G-06** | **ProVerif Local Execution Tooling** | **Medium** | Formal model skeleton ([`model/orbit_protocol.pv`](../model/orbit_protocol.pv)) written in P1; ProVerif binary (`proverif`) is not yet checked/installed locally for automated verification in P2. | Install/verify `proverif` locally in P2 (or document exact tool version/steps) and record full verification output before P2 gate. | 0.5 day (P2) | No |
| **G-07** | **PAKE Short Invite Codes (`v1.x` Deferred)** | **Medium** | No independently audited pure-TS SPAKE2/CPace library exists (`UNVERIFIED` audits on `@cipherman/pake-js` / `cpace-ts`). | Ship QR + high-entropy single-use invite links first in P6 per Section 8.1; revisit PAKE only with vetted/audited library. | 0 days | Deferred cleanly |
| **G-08** | **Clock Skew on Bundle `expires_at_ms` & Replay Windows** | **Medium** | Strict local clock comparison rejects valid bundles on slightly skewed client clocks. | Allow bounded `±5 min` tolerance on `expires_at_ms` and document client-side clock warning UI; use monotonic `seen_init_cache` TTL independently on receiver. | 0.5 day (P2) | No |
| **G-09** | **Backpressure, Slow Consumers & Prekey Drain** | **High** | Queue caps (`72h`, `1,000` msgs, `16 MiB`) and token-gated prekey fetch (`SPK + PQ_PK_lr` last resort) designed in `ORBIT_PROTOCOL.md`; must be enforced strictly in P3 Redis Lua scripts + SQL queries. | Enforce atomic limits, `QUEUE_FULL` responses, and bounded socket write buffers in P3; verify via chaos & load tests. | 2–3 days (P3) | No |
| **G-10** | **Local Mongo/Redis Verification Environment (`legacy/backend-v1`)** | **Info** | `legacy/backend-v1/scripts/smoke-dm.js` could not complete during P0/P1 (`ECONNREFUSED 127.0.0.1:27017`) because Docker/MongoDB is not running on host. | Run `smoke-dm.js` as soon as user starts local Docker MongoDB/Redis and log exact pass output in `KNOWN_ISSUES.md`. | < 10 mins once Docker up | User starts Docker |
| **G-11** | **Web Security Headers, Accessibility & Native Update Signing** | **Medium** | Pending implementation in P5 (`@orbit/web`) and P7 (`@orbit/desktop` Tauri 2). | Carried forward: strict CSP/SRI/no-third-party-requests + WCAG AA Playwright axe checks (P5); signed Tauri updater key plan (P7). | P5 / P7 | No |
