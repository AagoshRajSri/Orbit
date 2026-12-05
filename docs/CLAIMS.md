# Orbit Privacy & Security Claims Ledger

> **Purpose:** Every privacy, security, and performance claim in Orbit docs, README, or UI must map to a concrete invariant and verified test/benchmark/ADR evidence.  
> **Rule:** Claims lacking completed runtime verification remain marked `PLANNED` (or `IN PROGRESS` when partially backed by CI/ADRs) and MUST NOT be advertised as live guarantees.

---

## 1. Claims Discipline

### Forbidden Wording (Never Use)
- `"safest"`, `"unhackable"`, `"military-grade"`, `"anonymous"`, `"untraceable"`, `"dark web"`, or unqualified `"no data"`.

### Permitted Wording
- `"End-to-end encrypted"`, `"We can't read your messages"`, `"Hybrid post-quantum handshake"`, `"The relay keeps nothing on disk"`, `"Memory-only by default"`, `"Pre-audit beta"`.

---

## 2. Verifiable Claims Matrix

| ID | Claim | Design Invariant | Required Evidence / Test | Status |
| :--- | :--- | :--- | :--- | :--- |
| **C-01** | **The relay keeps nothing durable about messages** | Relay queues live in RAM / Redis with `RDB`/`AOF` persistence disabled and short TTL; zero message bodies or IPs logged on disk or SQL DB. | 1. Fail-closed Redis `CONFIG GET save` / `appendonly` startup check.<br>2. "Nothing persisted" test suite under load asserting zero message content/IPs on disk or SQL tables.<br>3. Log redaction tests. | `PLANNED` (P3) |
| **C-02** | **We can't read your messages (E2EE + Hybrid PQ)** | Messages encrypted on-device in `@orbit/core` ([ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md): `X25519` + `ML-KEM-768` fail-closed + `Ed25519` + `HKDF-SHA-256` + `XChaCha20-Poly1305`); relay rejects non-sealed/legacy frames and holds no private keys. | 1. Spec + test vectors + independent Python cross-check.<br>2. Property tests (`fast-check`), fuzzing, ProVerif/Tamarin formal model, and 14 Section 6.8 regression tests.<br>3. Negative relay rejection tests + external pre-launch audit. | `IN PROGRESS` (P0 ADR 0001 locked; P1 spec; P2 core; P9 audit) |
| **C-03** | **Directory stores only public keys & routing/auth hashes** | Postgres/SQLite stores only `inbox_id`, `receive_secret` hash, delivery/request token hashes, public identity/prekeys, and hashed abuse block-list. Zero emails, phones, names, contacts, or IPs. | 1. Schema audit & automated migration column check.<br>2. Negative auth tests (`inbox_id` alone cannot read/ack/authenticate). | `PLANNED` (P3) |
| **C-04** | **Relay learns as little metadata as possible** | Sealed sender hides sender identity inside ciphertext; delivery tokens + optional size-bucket padding + optional delay ("metadata hardening"); client-only contacts; zero presence/typing/read receipts. | 1. Binary wire framing audit confirming no sender ID in outer envelope.<br>2. Padding bucket boundary tests.<br>3. Relay hot-path test asserting zero DB reads/writes between envelope receipt and forward/queue. | `PLANNED` (P1–P3) |
| **C-05** | **Client stores nothing by default (opt-in encrypted vault)** | Default `MemoryStore` wiped on close/lock; optional opt-in `VaultStore` encrypted with `Argon2id` + `XChaCha20-Poly1305` (with `@noble/hashes/argon2` independent audit scope verified before P4 release). | 1. Client storage audit asserting zero plaintext/keys in `localStorage`/IndexedDB in default mode.<br>2. Vault lock & panic-wipe tests. | `PLANNED` (P4–P5) |
| **C-06** | **Media blobs (later) hold ciphertext only & auto-expire** | Chunked `XChaCha20-Poly1305` with random per-file key inside E2EE message; S3-compatible store holds ciphertext only with mandatory TTL and 1:1 burn-after-read. | 1. Tests proving chunk tamper/reordering/truncation fail AEAD.<br>2. TTL expiry & burn deletion tests. | `PLANNED` (P8) |
| **C-07** | **Fast by default (measured latency targets)** | Persistent binary transport, prekey prefetching, RAM-only routing; reproducible `p50`/`p95`/`p99` latency & throughput harness committed under `docs/benchmarks/`. | Reproducible CLI + relay benchmark suite passing target SLAs in ADR. | `PLANNED` (P3–P4) |
| **C-08** | **Honest web vs native tiers & clean supply chain** | Tauri 2 native binaries use signed builds + OS keystore ("strong tier"); browser SPA discloses server-JS trust limitation ("convenience tier"). CI enforces strict TS, ESLint, `ignore-scripts=true`, `gitleaks`, and permissive license gate. | 1. P0 CI workflows (`pnpm build`, `pnpm lint`, `pnpm test`, `pnpm check:licenses`) active.<br>2. Explicit tier disclosures in Web UI, `README.md`, and `THREAT_MODEL.md`. | `IN PROGRESS` (P0 CI/TS/license checks active; P5/P7 UI & native pending) |
