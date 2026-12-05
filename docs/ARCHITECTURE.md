# Orbit Blind-Relay Target Architecture (P0 Baseline)

> **Status:** Monorepo scaffolded (Phase P0). No protocol or relay runtime code is written yet (specs in P1, `@orbit/core` in P2, `@orbit/relay` in P3).  
> **Authority:** Master Prompt V2 Guardrails (Section 3), [THREAT_MODEL.md](THREAT_MODEL.md), and [ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md).

---

## 1. Monorepo Layout

```text
Orbit/
├── legacy/
│   └── backend-v1/            # Frozen v1 Express/Mongo backend reference (non-deployable; moved via git mv)
├── learning/
│   └── legacy-client-crypto/  # Archived pre-strip WebCrypto P-256 prototype (historical reference only)
├── packages/
│   ├── core/                  # @orbit/core — X3DH/PQXDH, Double Ratchet, safety numbers, canonical binary codecs (pure TS, zero I/O)
│   ├── client-sdk/            # @orbit/client-sdk — sessions, contacts, invites, MemoryStore / VaultStore, relay client, dedup
│   └── relay-protocol/        # @orbit/relay-protocol — shared binary wire types, framing, codecs
├── apps/
│   ├── relay/                 # @orbit/relay — blind RAM-only relay, directory, challenge-response auth, limits
│   ├── cli/                   # @orbit/cli — scriptable E2E test client & benchmark/load generator
│   ├── web/                   # @orbit/web — browser app ("#" bar UI, all-black/off-white themes)
│   └── desktop/               # (P7) Tauri 2 strong-tier native shell + OS keystore
├── docs/
│   ├── adr/                   # Architecture Decision Records (starting with ADR 0001)
│   ├── spec/                  # Formal protocol specification (P1: ORBIT_PROTOCOL.md)
│   └── benchmarks/            # Reproducible latency, throughput, memory, and chaos reports (P3–P4)
└── model/                     # (P1/P2) Formal ProVerif / Tamarin protocol model
```

---

## 2. Cryptographic & Protocol Boundaries (ADR 0001)

- **Primitives:** `@noble/curves` (`X25519`, `Ed25519`), `@noble/hashes` (`SHA-256`, `HKDF-SHA-256`, `Argon2id`), `@noble/ciphers` (`XChaCha20-Poly1305`), and `@noble/post-quantum` (`ML-KEM-768`, fail-closed hybrid handshake — zero classical fallback).
- **Encoding Rule:** Fixed canonical binary encoding with explicit field lengths everywhere (`@orbit/core` and `@orbit/relay-protocol`). **Zero JSON** inside anything hashed, signed, or passed as AEAD AAD.
- **Single Active Device in v1:** `device_id` is reserved as an explicit wire and protocol field everywhere (fixed to 1 value in v1) so multi-device support later does not force a protocol redesign.

---

## 3. System Components & Data Boundaries

1. **Key Directory (Postgres or SQLite — P3):**
   - Stores **only**: `inbox_id` (128-bit public routing ID), domain-separated hash of 256-bit `receive_secret`, delivery/request token hashes, public identity keys (`IK_dh`, `IK_sig`), signed prekeys, one-time prekeys + last-resort KEM/SPK keys, and hashed operator block-list IDs.
   - **Zero** emails, phone numbers, public usernames, IP logs, contact lists, or message bodies.
2. **RAM-Only Relay (`apps/relay` — P3):**
   - **Fail-closed startup check:** Verifies Redis persistence (`save` snapshots & `appendonly` AOF) is **disabled**; refuses to boot otherwise.
   - **Queue TTL & Caps (Configurable):** Default **`72h` TTL**, **`1,000` messages** and **`16 MiB`** max per inbox. When full, `SEND` returns `QUEUE_FULL`. On relay/Redis restart or TTL expiry, un-delivered envelopes are **permanently lost** by design (graceful shutdown drains active sockets first).
   - **Transport (`ws` first):** Starts with MIT-licensed `ws`; benchmarked in P3. `uWebSockets.js` will be considered **only if** `ws` fails benchmark targets **and** its primary-source license/binary distribution terms (`UNVERIFIED`) are verified acceptable.
   - **Hosting (Direct TLS 1.3 Origin):** No CDN/WAF proxy in v1/beta. Orbit logs no IPs, but the host provider sees ingress IPs (`THREAT_MODEL.md`, `PRIVACY_POLICY.md`).
   - **Authentication:** Challenge-response proof of `receive_secret` (`inbox_id` alone can never authenticate, drain, or ack).
   - **Authorization check on send:** Valid per-contact `delivery_token` hash or request-mode `request_token` + adaptive light PoW, served from bounded-staleness memory cache on the hot path (zero DB read/write per message).
3. **Recovery & Storage Model (v1):**
   - **Zero server-side backups in v1.** Identity is seed-derived (`ORBIT_PROTOCOL.md`, pending final derivation approval) and shown once as a recovery phrase, plus an optional local encrypted export of contacts/history (`VaultStore`).
   - **No Ratchet Header Encryption in v1:** Relies on Sealed Sender (`ADR 0002`).
4. **Encrypted Media Blob Store (P8 — S3-compatible):**
   - Upload-then-send chunked `XChaCha20-Poly1305` ciphertext blobs with random per-file keys (inside the E2EE payload only), mandatory TTL, and optional 1:1 `burn`.

---

## 4. At-Least-Once RAM Delivery State Machine (Replaces `legacy/backend-v1`)

To eliminate `legacy/backend-v1`'s `rpop`-without-ACK data loss and `fetchSockets()` race condition ([KNOWN_ISSUES.md](../KNOWN_ISSUES.md)):

```text
Sender ---> Relay: SEND(envelope_id, dest_inbox_id, token_or_pow, crypto_version, sealed_payload)
  +--> Validate frame bounds, token hash / PoW, inbox queue caps
  +--> Atomically enqueue / mark in-flight in RAM-only Redis (with per-inbox cap & TTL)
  +--> Return RELAY_ACCEPT_ACK(envelope_id)

Relay ---> Recipient (active authenticated connection for dest_inbox_id):
  +--> Atomically claim item into per-connection in-flight state (delivery_id)
  +--> Transmit DELIVER(delivery_id, relay_ts_bucket, sealed_payload)
  +--> Await DELIVER_ACK(delivery_id):
          - On ACK: atomically delete envelope from RAM (LREM or XACK+XDEL)
          - On disconnect / ACK timeout: reclaim back to pending queue (client deduplicates by envelope_id)
          - On TTL expiry: automatic RAM eviction
```

---

## 5. Benchmark Targets Before Any Transport Re-Evaluation (P3)

`apps/relay` starts with **`ws`** (pure JS, MIT) and binary framing (`@orbit/relay-protocol`). Benchmark harnesses in `docs/benchmarks/` will measure:
1. **Redis primitive:** Lists (`LMOVE` + processing list + Lua) vs Streams (`XADD`/`XREADGROUP`/`XACK`+`XDEL` Lua) under memory reclamation (`72h` TTL / `1,000` msgs / `16 MiB` caps) & crash tests.
2. **Transport (`ws` baseline):** `p50`/`p95`/`p99` end-to-end send-to-decrypt latency, sustained msgs/sec, RAM/conn, and reconnect drain speed (`uWebSockets.js` evaluated only if `ws` misses numeric targets AND license verification passes).
