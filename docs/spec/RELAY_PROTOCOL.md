# Orbit Blind Relay & Directory Protocol Specification (`v1` — P3a Draft)

- **Status:** Draft (P3a — updated for P3a Gate review; zero relay feature code until P2d & P3a gates close)
- **Date:** 2026-12-07
- **Related:** [`ORBIT_PROTOCOL.md`](ORBIT_PROTOCOL.md) §8, [`ARCHITECTURE.md`](../ARCHITECTURE.md), [`THREAT_MODEL.md`](../THREAT_MODEL.md), [ADR 0005](../adr/0005-relay-websocket-transport-ws.md), [ADR 0006](../adr/0006-ram-only-redis-queue-and-adaptive-pow.md), [ADR 0007](../adr/0007-p3-relay-performance-targets.md), [ADR 0008](../adr/0008-key-directory-store-postgres.md), [ADR 0009](../adr/0009-rate-limiting-without-ip-logging.md)

---

## 1. Scope & Connection Classes

1. **Blind RAM-Only Relay (`@orbit/relay`):** Routes and temporarily buffers opaque Sealed Sender envelopes (`@orbit/core` §7) in RAM only. The relay **never** inspects, parses, or decrypts `sealed_payload`.
2. **Two Distinct WebSocket Connection Classes:**
   - **`OWNER` Session:** Authenticates with the user's `receive_secret`-derived Ed25519 key (`AUTH_CHALLENGE` -> `AUTH_RESPONSE` -> `AUTH_OK`) strictly to `DELIVER` and `DELIVER_ACK` that inbox's queued envelopes.
   - **`ANONYMOUS SEND` Session:** Carries **no** sender inbox identity. Receives a `SEND_CHALLENGE(relay_origin, server_pow_nonce, default_pow_difficulty)` upon connect and is gated solely by `delivery_token` or `request_token` + adaptive PoW. An `ANONYMOUS SEND` session **cannot** read or acknowledge any inbox queue, and the relay **never** learns the sender's `inbox_id` from a `SEND`.
   - **Residual Correlation Tradeoff:** Even with anonymous `SEND` sessions, an adversary observing the relay origin can correlate ingress IP, connection timing, and repeated `delivery_token` / `request_token` hashes across sends.
3. **Canonical Binary Wire Framing (`@orbit/relay-protocol`):** All WebSocket messages use **binary frames (`opcode = 0x2`)** with fixed big-endian integers (`u8`, `u16`, `u32`, `u64`). **Zero JSON** on the WebSocket data plane.
4. **Zero Persistence & No-Eviction Guarantee:** Redis persistence (`save`, `appendonly`) MUST be disabled and `maxmemory-policy` MUST be `noeviction`.

---

## 2. Authoritative Size Table (`@orbit/core` <-> `@orbit/relay`)

Single source of truth: `@orbit/core`'s `SealedEnvelope` does **not** carry `tokenType`, `token`, or `powNonce` (those live exclusively in the relay `SEND` frame). All sizes below are derived directly from `encodeSealedEnvelope`:

| Layer / Constant | Size (Bytes) | Exact Derivation |
|---|---:|---|
| `MAX_PLAINTEXT_FRAME` (`@orbit/core`) | `65,536` | Max padded inner DR plaintext (`u16_len \|\| inner_payload \|\| 0x00*`; max raw `inner_payload` = `65,534 B`). |
| `MAX_INIT_INNER_BUCKET` (`@orbit/core`) | `512` | Max padded inner DR plaintext when `is_init = true` (forces outer init box into `2,048 B` bucket). |
| Max `RatchetPacket` (`@orbit/core`) | `65,620` | `dhPub(32) + pn(4) + n(4) + nonce(24) + ct_len(4) + 65,536 + tag(16)`. |
| Max `RawSealedPlaintext` (`@orbit/core`) | `65,805` | `senderInbox(16) + ikSig(32) + ikDh(32) + devId(4) + idBind(64) + ssMac(32) + isInit(1) + len(4) + 65,620`. |
| `MAX_SEALED_OUTER_FRAME` (`@orbit/core`) | `69,632` | `ceil((4 + 65,805) / 4,096) * 4,096` (`4 B` outer len prefix + padded sealed plaintext). |
| Max `encodeSealedEnvelope` (`@orbit/core`) | **`69,745`** | `ver(1) + envId(16) + dest(16) + epkId(4) + ekSs(32) + nonce(24) + ct_len(4) + ct(69,632 + 16)`. |
| `MAX_SEALED_PAYLOAD_BYTES` (`@orbit/relay`) | `70,656` | Relay `SEND` / `DELIVER` `sealed_payload` cap (fits max `69,745 B` `SealedEnvelope` with `911 B` headroom). |
| `MAX_WS_FRAME_BYTES` (`@orbit/relay`) | `73,728` | `72 KiB` max WebSocket binary frame (`8 B` frame header + `86 B` max `SEND` metadata + `MAX_SEALED_PAYLOAD_BYTES`). |

---

## 3. WebSocket Binary Frame Format & Opcodes

```text
+---------------+---------------+---------------+---------------+
| version (u8)  | msg_type (u8) |  flags (u8)   | reserved (u8) |
+---------------+---------------+---------------+---------------+
|                        request_id (u32)                       |
+---------------------------------------------------------------+
|                        payload (variable)                     |
+---------------------------------------------------------------+
```

- `version`: `0x01`. Unknown versions MUST fail with `ERROR(BAD_FRAME)` and close (`1002`).
- `flags`: Bit `0` (`0x01`) = `OPTIONAL_SEND_JITTER_HINT`; bits `1..7` MUST be `0` (non-zero unknown flag bits MUST fail with `ERROR(BAD_FRAME)`).
- `reserved`: MUST be `0x00`. **Any frame with `reserved !== 0x00` MUST be rejected with `ERROR(BAD_FRAME)`.**
- `request_id`: Big-endian `u32` caller correlation ID (`0` for server-pushed frames).

### 3.1 `OWNER` Authentication Handshake (`0x01` – `0x03`, Dialed-Origin & Optional RFC 9266)

`inbox_id` alone **never** grants permission to drain or acknowledge messages.
- `auth_seed = SHA-256(lp("Orbit-Relay-AuthKey-v1") || receive_secret)` -> `(auth_priv, auth_pub)`.
- Directory/Relay stores **only `auth_pub_hash = SHA-256(auth_pub)` (`32 B`)**.

1. **`0x01` `AUTH_CHALLENGE` (Relay -> Client):**
   `relay_origin_len (u16) || relay_origin (utf8) || nonce (32 B) || server_pow_nonce (16 B) || server_ts_ms (u64) || default_pow_difficulty (u8)`
2. **`0x02` `AUTH_RESPONSE` (Client -> Relay):**
   `inbox_id (16 B) || device_id (u32) || client_ts_ms (u64) || has_tls_exporter (u8) || tls_exporter (32 B, zeros if has_tls_exporter=0) || auth_pub (32 B) || auth_sig (64 B)`
   - **Required Origin Binding:** The client MUST verify `challenge.relay_origin === dialed_origin` (aborting immediately if they differ) and MUST sign the **`dialed_origin`** it actually connected to (never the untrusted challenge field).
   - **Optional Native Channel Binding (RFC 9266 `tls-exporter`):** Native Node/Tauri clients (`TLSSocket.prototype.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0))` verified available on Node `v22.13.1`) set `has_tls_exporter = 1` and supply the 32-byte RFC 9266 `tls-exporter` value. **Web browser clients cannot access `tls-exporter` via browser WebSocket APIs** and set `has_tls_exporter = 0` + `0^32` (relying on required `dialed_origin` binding + TLS 1.3 WebPKI).
   - `auth_sig = Ed25519_Sign(auth_priv, lp("Orbit-Relay-AuthSig-v1") || lp(dialed_origin) || has_tls_exporter || tls_exporter || inbox_id || device_id || nonce || server_ts_ms || client_ts_ms)`.
   - Relay verifies `SHA-256(auth_pub) == auth_pub_hash`, `|server_ts_ms - client_ts_ms| <= 300_000 ms`, `tls_exporter` match whenever `has_tls_exporter == 1`, and `Ed25519_Verify(auth_pub, ..., auth_sig)` against its own canonical `relay_origin`. **A challenge forwarded from another relay fails origin verification.**
3. **`0x03` `AUTH_OK` (Relay -> Client):** `session_ttl_ms (u32) || active_queue_count (u32) || active_queue_bytes (u64)`

### 3.2 `ANONYMOUS SEND` Challenge & Envelope Routing (`0x04`, `0x10` – `0x13`)

1. **`0x04` `SEND_CHALLENGE` (Relay -> Anonymous Sender):**
   `relay_origin_len (u16) || relay_origin (utf8) || server_pow_nonce (16 B) || server_ts_ms (u64) || default_pow_difficulty (u8)`
2. **`0x10` `SEND` (Client -> Relay):**
   `envelope_id (16 B) || dest_inbox_id (16 B) || crypto_version (u8) || auth_mode (u8) || auth_payload || sealed_len (u32) || sealed_payload (sealed_len B)`
   - `auth_mode = 0x01` (`DELIVERY_TOKEN`): `delivery_token (32 B)`
   - `auth_mode = 0x02` (`REQUEST_TOKEN_AND_POW`): `request_token (32 B) || pow_epoch_bucket (u64) || pow_nonce (u64)`
   - `sealed_len <= MAX_SEALED_PAYLOAD_BYTES` (`70,656 B`).
   - **Per-Inbox `envelope_id` Deduplication:** Relay maintains a bounded per-`dest_inbox_id` `envelope_id` dedup set (`72h` TTL, capped at `2,000` IDs); duplicate `envelope_id`s return `RELAY_ACCEPT_ACK` idempotently without re-enqueueing.
3. **`0x11` `RELAY_ACCEPT_ACK` (Relay -> Client):** `envelope_id (16 B) || status (u8 = 0x00)`
4. **`0x12` `DELIVER` (`OWNER` Session Only):** `delivery_id (16 B) || relay_ts_bucket (u64) || crypto_version (u8) || sealed_len (u32) || sealed_payload`
5. **`0x13` `DELIVER_ACK` (`OWNER` Session Only):** `delivery_id (16 B)`

### 3.3 Keepalive & Errors (`0x20`, `0x21`, `0x7F`)

- **`0x20` `PING` / `0x21` `PONG`:** `ts_ms (u64)`
- **`0x7F` `ERROR`:** `error_code (u16) || ref_id (16 B) || retry_after_ms (u32)` (`0x0001` `BAD_FRAME`, `0x0002` `UNAUTHORIZED`, `0x0003` `INVALID_TOKEN`, `0x0004` `POW_REQUIRED`, `0x0005` `QUEUE_FULL`, `0x0006` `RETRY_LATER`, `0x0007` `PAYLOAD_TOO_LARGE`, `0x0008` `RATE_LIMITED`).

---

## 4. RAM-Only Redis Queue, Orphan Reaper & `noeviction`

1. **Fail-Closed Startup Verification:** Verify `CONFIG GET save == ""`, `appendonly == "no"`, `maxmemory > 0`, `maxmemory-policy == "noeviction"` (or fail unless `ORBIT_ALLOW_MANAGED_REDIS_CONFIG_SKIP=1` on managed Redis with `CONFIG` disabled).
2. **Global Memory Budget with Rejection (Not Eviction):** `RELAY_GLOBAL_MAX_MEMORY_BYTES` (`75%` of Redis `maxmemory`); exceeding rejects new `SEND`s with `ERROR(RETRY_LATER)`.
3. **Per-Inbox Defaults:** `72h` TTL, `1,000` msgs, `16 MiB`; exceeding returns `ERROR(QUEUE_FULL)`.
4. **Crashed-Instance Orphan Reaper ([ADR 0006](../adr/0006-ram-only-redis-queue-and-adaptive-pow.md) — `PROVISIONAL`):** Each relay instance registers a heartbeat key (`TTL = 10s`) and records `claim_deadline_ms` in a Redis ZSET for in-flight deliveries. A background reaper (running on live relay instances) scans expired deadlines (`now > claim_deadline_ms`) and dead-instance processing lists, atomically reclaiming orphaned envelopes back to the head of the pending inbox list via Lua.

---

## 5. Adaptive Light Proof-of-Work (`Orbit-PoW-v1`)

- **Binding:** `SHA-256(lp("Orbit-PoW-v1") || dest_inbox_id || envelope_id || pow_epoch_bucket (u64) || server_pow_nonce (16 B) || pow_nonce (u64))`.
- **Empirical Desktop Measurement & Interactive Cap:**
  - Measured on Node `v22.13.1` (`i7-1360P`): `@noble/hashes` synchronous `sha256` achieves **`305,405 hashes/sec`** (vs WebCrypto `subtle.digest` per-call async `21,773 hashes/sec`).
  - At `305k H/s`, `20` bits (`1,048,576` hashes) already takes **`~3.43 s` on desktop** and would exceed `10s` on mid-range mobile (`UNVERIFIED` — pending real mid-range phone Web Worker measurement).
  - **Proposed Interactive Cap:** **`16` bits** default (`~215 ms` desktop `@noble/hashes`), **`18` bits** hard interactive cap (`~858 ms` desktop); overload beyond `18` bits MUST return `ERROR(RETRY_LATER)` + token-bucket throttling rather than stalling mobile clients.

---

## 6. Minimal Key Directory Contract (Token-Only Fetch)

- `GET /v1/directory/bundle/:inboxId` is **token-only** (`Authorization` / `X-Orbit-Token` carrying a valid `delivery_token` or `request_token` hash for `:inboxId` — **no caller identity authentication**, preserving sender anonymity). Missing/invalid token returns `401` without consuming any OPK (`G-02` / §6.8 #11).

---

## 7. Failing-First Test List for P3b

1. `relay_rejects_startup_when_redis_persistence_enabled_or_not_noeviction` (plus `ORBIT_ALLOW_MANAGED_REDIS_CONFIG_SKIP=1`).
2. `relay_send_session_cannot_read_or_ack_any_queue_and_leaks_no_sender_inbox`.
3. `relay_owner_auth_rejects_forwarded_challenge_with_mismatched_dialed_origin_or_tls_exporter`.
4. `relay_owner_auth_allows_web_client_without_tls_exporter_when_dialed_origin_matches`.
5. `relay_rejects_nonzero_reserved_byte_or_unknown_flags_with_BAD_FRAME`.
6. `relay_frame_accepts_max_padded_69745_byte_sealed_envelope_end_to_end`.
7. `relay_deduplicates_duplicate_envelope_id_per_inbox_within_ttl`.
8. `relay_pow_rejects_stale_bucket_wrong_dest_inbox_or_wrong_server_nonce`.
9. `relay_queue_enforces_1000_msgs_16mib_cap_and_returns_QUEUE_FULL_without_eviction`.
10. `relay_global_memory_budget_rejects_new_sends_with_RETRY_LATER_instead_of_evicting`.
11. `relay_reclaims_unacked_in_flight_envelope_on_disconnect_and_deletes_on_DELIVER_ACK`.
12. `relay_multi_instance_chaos_reaper_reclaims_orphans_after_worker_crash`.
13. `relay_sigterm_rejects_new_sends_with_RETRY_LATER_and_drains_live_sockets_within_15s`.
14. `directory_denies_missing_or_invalid_token_prekey_fetch_without_caller_identity_and_rate_limits_opks`.
15. `directory_enforces_monotonic_bundle_seq_and_atomic_single_opk_pop_under_concurrency`.
16. `relay_rate_limiter_never_logs_or_persists_client_ips`.
