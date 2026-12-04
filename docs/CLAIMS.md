# [DRAFT] Orbit Privacy & Security Claims Ledger

> **Status:** **DRAFT**  
> **Purpose:** Every privacy, security, and performance claim made in Orbit docs, README, or UI must map to a verifiable design invariant and concrete test or benchmark evidence.  
> **Rule:** Claims without verified evidence MUST remain marked `PLANNED` and must NOT be stated as live capabilities in user-facing copy.

---

## 1. Claims Discipline

### Forbidden Wording (Never Use)
- `"safest"`, `"unhackable"`, `"military-grade"`, `"anonymous"`, `"untraceable"`, `"dark web"`, or unqualified `"no data"`.

### Permitted Wording
- `"End-to-end encrypted"`, `"We can't read your messages"`, `"Our relay keeps nothing on disk"`, `"Memory-only by default"`, `"Pre-audit beta"`.

---

## 2. Verifiable Claims Matrix

| ID | Claim | Design Invariant | Required Evidence / Test | Status |
| :--- | :--- | :--- | :--- | :--- |
| **C-01** | **Relay stores nothing durable** | Relay queues live in RAM / Redis with `RDB`/`AOF` persistence disabled and short TTL; zero message bodies written to SQL DB or disk logs. | 1. Startup Redis `CONFIG GET save` / `appendonly` check failing closed if enabled.<br>2. Integration test asserting zero message bodies in DB tables and queue expiry after TTL.<br>3. Log redaction unit/integration test asserting no ciphertext, secrets, or IPs in structured logs. | `PLANNED` (Step 6, 9, 15) |
| **C-02** | **We can't read your messages (E2EE)** | Messages encrypted on-device with audited forward-secret/post-compromise ratchet; server rejects any non-sealed/plaintext payload and holds no private keys. | 1. Negative API/relay test asserting plaintext or legacy-format payloads are rejected.<br>2. Unit/integration round-trip tests (Alice -> Relay -> Bob) verifying relay sees only opaque ciphertext.<br>3. Safety-number & TOFU key-change warning tests. | `PLANNED` (Step 4, 8, 9) |
| **C-03** | **Blob store holds only encrypted, auto-expiring data it cannot read** | Media compressed and stripped of EXIF on-device, encrypted with random per-file key via chunked AEAD; key stays inside E2EE message; S3 bucket holds ciphertext only with mandatory TTL (`24–72h`) and optional 1:1 burn-after-read. | 1. Test asserting upload URL/headers/metadata never contain decryption key.<br>2. Test asserting chunk tamper/out-of-order/truncation fails AEAD.<br>3. Automated TTL expiry test + burn-after-read deletion-after-first-download test. | `PLANNED` (Step 14) |
| **C-04** | **Server learns as little as possible** | Keypair identity (`inbox_id` + hashed `receive_secret`); client-only contacts; no presence/typing/read receipts by default; optional opt-in metadata hardening (padding + random delay). | 1. Negative auth tests asserting `inbox_id` alone cannot authenticate socket or ack/fetch messages.<br>2. DB schema audit confirming zero PII columns (no email, phone, name, contacts, IP).<br>3. Relay hot-path test asserting zero DB reads/writes between envelope receipt and forward/queue. | `PLANNED` (Step 6, 7, 9) |
| **C-05** | **Client stores nothing by default** | Default client storage is memory-only, wiped on close/lock/timeout; no raw keys in `localStorage`; non-extractable `CryptoKey`s / OS keystore where supported; opt-in vault encrypted via Argon2id(passphrase). | 1. Client storage audit/test verifying `localStorage`/IndexedDB contain zero plaintext messages or raw keys in default mode.<br>2. Vault lock/panic-wipe tests clearing in-memory keys and vault state. | `PLANNED` (Step 6, 11) |
| **C-06** | **Lowest practical latency (Fast by default)** | Persistent connections, binary frame protocol, prekey prefetching, RAM-only routing; metadata hardening off by default. | Reproducible load/latency benchmark harness (`p50`/`p95`/`p99` tap-to-decrypt, msgs/sec, memory/conn, multi-instance fan-out) committed in `docs/`. | `PLANNED` (Step 10) |
| **C-07** | **Honest web vs native trust tiers** | Native Tauri apps ship signed binaries with OS keystore; web browser SPA is convenience tier subject to server-delivered JS trust. | Explicit disclosure copy in Web onboarding/Settings UI and `README.md` + `THREAT_MODEL.md`. | `PLANNED` (Step 12, 15) |
| **C-08** | **Zero-secret, fail-closed server config & clean supply chain** | No fallback secrets/credentials; CI enforces strict TS, ESLint, tests, `npm audit`, `gitleaks`, and dependency license checks (no unapproved GPL/AGPL). | CI workflow passing on every PR + clean git history scan prior to public open-sourcing. | `PLANNED` (Step 8, 15) |

---

## 3. Current Security Test Status (None Implemented Yet)

> [!WARNING]
> **No real security tests exist in the repository yet.** The legacy `backend/scripts/security-fuzz.test.js` script contained only simulated `console.log` pass assertions without exercising any cryptographic or protocol code, and has been deleted.

### Real Security Tests To Be Written
1. **Auth & Access Control Negative Tests (Step 7):**
   - `inbox_id` alone (without valid `receive_secret` proof) MUST fail WebSocket handshake, HTTP fetch, and envelope acknowledgment.
   - Revoked/deleted inbox cannot authenticate or fetch queued envelopes.
2. **Fail-Closed Envelope & Wire Protocol Tests (Step 4 & Step 9):**
   - Relay MUST reject plaintext `text`/`image` fields, legacy v1/v2 formats, oversized frames, and malformed binary headers.
   - Zero message bodies written to SQL DB or disk logs (assert DB row inspection + structured log capture).
3. **Redis Persistence & TTL Assertions (Step 9):**
   - Startup check MUST fail closed if Redis `RDB` (`save`) or `AOF` (`appendonly`) persistence is enabled.
   - Offline queue entries MUST expire automatically after configured TTL.
4. **Cryptographic Protocol & Negative Tests (Step 8):**
   - Tampered AEAD ciphertext, modified AAD, wrong nonce, out-of-order/truncated chunks, and replayed ratchet counters MUST throw/fail closed.
   - Real X25519/Ed25519/AEAD round-trip tests (Alice -> Relay -> Bob) including skipped-key bounds, OPK exhaustion fallback to SPK, and TOFU identity key-change rejection/warning.
5. **Log Redaction & Config Fail-Closed Tests (Step 8 & Step 15):**
   - Startup config validation MUST exit/throw when required secrets/DB config are missing (zero fallback credentials).
   - Structured logger MUST redact secrets, connection strings, tokens, IPs, and ciphertext payloads.
6. **Media Blob Store Security Tests (Step 14):**
   - Upload URL/headers/metadata never contain media decryption keys.
   - Per-chunk AEAD rejects tampered, reordered, or truncated chunks.
   - Lifecycle TTL expiry deletes blobs; `burn: true` deletes blob immediately after first complete download.

---

## 4. Existing Legacy Benchmarks (Pre-Strip — Do Not Reuse for v1 Messenger Claims)

The following files currently exist in `docs/` from the pre-strip social platform (MongoDB + GraphQL + Next.js feed + Socket.IO) and **do not apply** to the blind-relay messenger:
- `docs/benchmark-results.md` (GraphQL/Feed/Redis Lua benchmarks)
- `docs/telemetry-profiling.md` (Next.js SSR profiling)
- `docs/runbook.md` (MongoDB/Starweave/Constellation ops runbook)

These will be archived or replaced as each subsystem is stripped and the new blind-relay benchmark suite is built in Step 10.

