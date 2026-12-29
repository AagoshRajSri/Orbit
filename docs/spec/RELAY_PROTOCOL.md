# Orbit Blind Relay & Directory Protocol Specification (`v1` — P3b)

- **Status:** P3b Active Implementation (P2d/P2e/P2f/P3a gates closed; `packages/relay-protocol` codec & vectors frozen, `apps/relay` Milestone 1 and Milestone 2 partial; see [coverage](../RELAY_COVERAGE.md))
- **Date:** 2026-12-10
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
   - **Required Origin Binding & Canonical Origin Format:** Both client and relay MUST canonicalize origin strings to `scheme://punycode_host:explicit_port` with lowercase scheme/host, explicit port (including `:443`), and **no trailing slash** (e.g. `wss://relay.example.com:443`). The client MUST verify `challenge.relay_origin === dialed_origin` (aborting immediately if they differ) and MUST sign the **`dialed_origin`** it actually connected to (never the untrusted challenge field).
   - **Optional Native Channel Binding (RFC 9266 `tls-exporter` — Direct TLS Only):** `has_tls_exporter = 1` is supported **only when the relay terminates TLS 1.3 directly** on the Node `TLSSocket` (`TLSSocket.prototype.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0))` verified on Node `v22.13.1`). If direct TLS termination is disabled (unsupported proxy mode), the relay MUST disable `tls-exporter` and reject `has_tls_exporter = 1` with `ERROR(UNAUTHORIZED)`. **Web browser clients cannot access `tls-exporter` via browser WebSocket APIs** and set `has_tls_exporter = 0` + `0^32` (relying on required canonical `dialed_origin` binding + TLS 1.3 WebPKI).
   - `auth_sig = Ed25519_Sign(auth_priv, lp("Orbit-Relay-AuthSig-v1") || lp(dialed_origin) || has_tls_exporter || tls_exporter || inbox_id || device_id || nonce || server_ts_ms || client_ts_ms)`.
   - Relay verifies `SHA-256(auth_pub) == auth_pub_hash`, `|server_ts_ms - client_ts_ms| <= 60_000 ms` (`60 s`), `tls_exporter` match whenever `has_tls_exporter == 1`, and `Ed25519_Verify(auth_pub, ..., auth_sig)` against its own canonical `relay_origin`. **A challenge forwarded from another relay fails origin verification.**
3. **`0x03` `AUTH_OK` (Relay -> Client):** `session_ttl_ms (u32) || active_queue_count (u32) || active_queue_bytes (u64)`
   - **`OWNER` Multi-Session Rule (Single Device & Cross-Instance Supersede):** For any `(inbox_id, device_id)`, **newest authenticated `OWNER` connection wins** — before `AUTH_OK`, the relay atomically replaces the current session and publishes the inbox ID and displaced connection ID on `orbit:owner:supersede`. The directory pins exactly one device per inbox. Redis queue claims and acknowledgements are fenced by the current session ID. A subscriber holding the displaced session closes it with WebSocket close code `4001` (`SUPERSEDED`). **Clients MUST NOT auto-reconnect after receiving close code `4001`.**

### 3.2 `ANONYMOUS SEND` Challenge & Envelope Routing (`0x04`, `0x10` – `0x13`)

1. **`0x04` `SEND_CHALLENGE` (Relay -> Anonymous Sender):**
   `relay_origin_len (u16) || relay_origin (utf8) || server_pow_nonce (16 B) || server_ts_ms (u64) || default_pow_difficulty (u8)`
2. **`0x10` `SEND` (Client -> Relay):**
   `envelope_id (16 B) || dest_inbox_id (16 B) || crypto_version (u8) || auth_mode (u8) || auth_payload || sealed_len (u32) || sealed_payload (sealed_len B)`
   - `auth_mode = 0x01` (`DELIVERY_TOKEN`): `delivery_token (32 B)`
   - `auth_mode = 0x02` (`REQUEST_TOKEN_AND_POW`): `request_token (32 B) || pow_epoch_bucket (u64) || pow_nonce (u64)`
   - `sealed_len <= MAX_SEALED_PAYLOAD_BYTES` (`70,656 B`).
   - **Optional Early Consistency Check:** Relay MAY validate that `dest_inbox_id` in the `SEND` frame matches `dest_inbox_id` in the `SealedEnvelope` outer header and reject malformed/mismatched `envelope_id` (all-zero) at ingress with `ERROR(BAD_FRAME)`.
   - **Per-Inbox `envelope_id` Deduplication (Reject-When-Full):** Relay maintains a bounded per-`dest_inbox_id` `envelope_id` dedup set (`72h` TTL, capped at `2,000` IDs, tied to active queue retention); duplicate `envelope_id`s return `RELAY_ACCEPT_ACK` idempotently without re-enqueueing. **When the dedup set reaches `2,000` IDs, new non-duplicate `SEND`s MUST BE REJECTED with `ERROR(QUEUE_FULL)`** rather than evicting older `envelope_id`s.
   - **Token-Cache Revocation Staleness Bound & Cache-Miss Path:** Relay nodes cache token validity for at most **`5,000 ms` (`5 s`)** and subscribe to immediate Redis `PUB/SUB` revocation (`orbit:token:revoke`) on `DELETE /v1/directory/tokens/:tokenHash`. A revoked token MUST fail with `ERROR(INVALID_TOKEN)` within **`<= 5,000 ms`** worst-case (typically `< 1 s`). On an in-memory **token-cache miss** (cold start or evicted entry), the relay performs a bounded lookup against the Postgres `tokens` table (`WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW()`, `100 ms` statement timeout), populates the positive/negative cache (`5,000 ms` TTL), and fails closed with `ERROR(RETRY_LATER)` if Postgres is unreachable. Target p99 latency for the cache-miss lookup path is `< 5 ms` (benchmarked in P3b Milestone 2).
3. **`0x11` `RELAY_ACCEPT_ACK` (Relay -> Client):** `envelope_id (16 B) || status (u8 = 0x00)`
4. **`0x12` `DELIVER` (`OWNER` Session Only):** `delivery_id (16 B) || relay_ts_bucket (u64) || crypto_version (u8) || sealed_len (u32) || sealed_payload`
   - **Coarse `relay_ts_bucket` Granularity:** `relay_ts_bucket = floor(enqueued_at_ms / 3_600_000) * 3_600_000` (`1 hour` UTC bucket) to avoid leaking exact enqueue millisecond timing.
   - **Per-Inbox FIFO, Max In-Flight Window & Redelivery Ordering:** Deliveries for an inbox are drained in strict FIFO enqueue order up to a `MAX_IN_FLIGHT_DELIVER = 64` unacked frames per `OWNER` session. No item beyond position `64` in the in-flight window is dispatched until prior `DELIVER_ACK`s free slots. On `OWNER` disconnect or `claim_deadline_ms` expiry, unacked items are reclaimed **back to the head of the pending list in their original FIFO order** (preserving `enqueued_at_ms`) before any newly enqueued items.
5. **`0x13` `DELIVER_ACK` (`OWNER` Session Only):** `delivery_id (16 B)`

### 3.3 Keepalive & Errors (`0x20`, `0x21`, `0x7F`)

- **`0x20` `PING` / `0x21` `PONG`:** `ts_ms (u64)`
  - **Keepalive, Idle Timeout & Connection Limits:** Server sends `PING` every **`30,000 ms`** (`30 s`); any socket with no valid frame or `PONG` for **`120,000 ms`** (`120 s` idle timeout) is closed (`1001` / `1008`). Maximum **`10,000` concurrent WebSocket connections per relay instance** (`503` / close `1013` when saturated) and at most **`1` active `OWNER` session per `(inbox_id, device_id)`** (enforced via supersede `4001`).
- **`0x7F` `ERROR`:** `error_code (u16) || ref_id (16 B) || retry_after_ms (u32)` (`0x0001` `BAD_FRAME`, `0x0002` `UNAUTHORIZED`, `0x0003` `INVALID_TOKEN`, `0x0004` `POW_REQUIRED`, `0x0005` `QUEUE_FULL`, `0x0006` `RETRY_LATER`, `0x0007` `PAYLOAD_TOO_LARGE`, `0x0008` `RATE_LIMITED`, `0x0009` `SUPERSEDED`, `0x000A` `UNSUPPORTED_VERSION`). WebSocket close `4001` = `SUPERSEDED` (no auto-reconnect), `4002` = `UNSUPPORTED_VERSION`.

---

## 4. RAM-Only Redis Queue, Orphan Reaper & `noeviction`

1. **Fail-Closed Startup Verification:** Verify `CONFIG GET save == ""`, `appendonly == "no"`, `maxmemory > 0`, `maxmemory-policy == "noeviction"` (or fail unless `ORBIT_ALLOW_MANAGED_REDIS_CONFIG_SKIP=1` on managed Redis with `CONFIG` disabled).
2. **Global Memory Budget with Rejection (Not Eviction):** `RELAY_GLOBAL_MAX_MEMORY_BYTES` (`75%` of Redis `maxmemory`); exceeding rejects new `SEND`s with `ERROR(RETRY_LATER)`.
3. **Per-Inbox Partitioned Quotas (`72h` TTL, `1,000` msgs / `16 MiB` Total):**
   - **Delivery-Token Reserved Partition:** `950` msgs / `15.75 MiB` reserved exclusively for `auth_mode = 0x01` (`DELIVERY_TOKEN`). `request_token` traffic can **never** consume this reserved capacity.
   - **Request-Token Sub-Quota:** `50` msgs / `256 KiB` (`262,144 B`) maximum across all `auth_mode = 0x02` (`REQUEST_TOKEN_AND_POW`) senders; exceeding rejects request-mode `SEND`s with `ERROR(QUEUE_FULL)` while `delivery_token` senders continue unaffected.
   - **Per-Token Rate Quotas & Owner Revocation:** Each individual token enforces a Redis RAM sliding-window quota (`120 msgs/min` per `delivery_token`, `20 msgs/min` per `request_token`, `ERROR(RATE_LIMITED)`). Inbox owners can revoke any flooding token immediately via `DELETE /v1/directory/tokens/:tokenHash`.
4. **Crashed-Instance Orphan Reaper ([ADR 0006](../adr/0006-ram-only-redis-queue-and-adaptive-pow.md) — `PROVISIONAL`):** Each relay instance registers a heartbeat key (`TTL = 10s`) and records `claim_deadline_ms = now_ms + 30_000` (`30,000 ms` / `30 s` lease) in a Redis ZSET for in-flight deliveries. A background reaper (running on live relay instances every `5,000 ms`) scans expired deadlines (`now > claim_deadline_ms`) and dead-instance processing lists, atomically reclaiming orphaned envelopes back to the head of the pending inbox list in FIFO order via Lua.

---

## 5. Adaptive Light Proof-of-Work (`Orbit-PoW-v1` — Speed Bump Only)

- **Role:** `Orbit-PoW-v1` is a **client-side speed bump only** (not Sybil-proof against GPU/ASIC farms); abuse resistance relies primarily on token quotas, per-inbox queue partitioning, and owner revocation.
- **Stateless HTTP Challenge:** HTTP endpoints requiring PoW (`POST /v1/directory/register`, `GET /v1/directory/bundle/:inboxId` with `request_token`) issue/verify a stateless HMAC-SHA-256 challenge token (`HMAC(relay_pow_secret, pow_epoch_bucket || dest_inbox_id || client_bucket)`).
- **Binding:** `SHA-256(lp("Orbit-PoW-v1") || dest_inbox_id || envelope_id || pow_epoch_bucket (u64) || server_pow_nonce (16 B) || pow_nonce (u64))`.
- **Empirical Desktop Measurement & Interactive Cap:**
  - Measured on Node `v22.13.1` (`i7-1360P`): `@noble/hashes` synchronous `sha256` achieves **`305,405 hashes/sec`** (vs WebCrypto `subtle.digest` per-call async `21,773 hashes/sec`).
  - At `305k H/s`, `20` bits (`1,048,576` hashes) already takes **`~3.43 s` on desktop** and would exceed `10s` on mid-range mobile (`UNVERIFIED` — pending real mid-range phone Web Worker measurement).
  - **Proposed Interactive Cap:** **`16` bits** default (`~215 ms` desktop `@noble/hashes`), **`18` bits** hard interactive cap (`~858 ms` desktop); overload beyond `18` bits MUST return `ERROR(RETRY_LATER)` + token-bucket throttling rather than stalling mobile clients.

---

## 6. Key Directory HTTP API Contract & Client Rules

1. **Public Token-Only Fetch (`GET /v1/directory/bundle/:inboxId` & `GET /v1/directory/envelope-key/:inboxId`):**
   - **No Caller Identity Authentication:** Preserves sender anonymity; missing/invalid `Authorization` / `X-Orbit-Token` returns `401` without consuming any OTK (`G-02` / §6.8 #11).
   - **`request_token` Callers:** Receive **only** the signed last-resort bundle (`SPK`, `EPK_env`, `PQ_PK_lr` — `opk` and `pqOt` are omitted) and **must** present a valid `X-Orbit-PoW` header (`Orbit-PoW-v1`).
   - **`delivery_token` Callers:** Atomically pop at most one `opk` and one `pqOt` (`DELETE ... FOR UPDATE SKIP LOCKED RETURNING ...`).
   - **Non-Consuming Envelope-Key Fetch (`GET /v1/directory/envelope-key/:inboxId`):** Token-gated (`delivery_token` or `request_token`, no caller identity auth), returns the latest signed `EPK_UPDATE` record (`inbox_id`, `epk_id`, `epk_pub`, `expires_at_ms`, `record_seq`, `sig`) without consuming any one-time keys, and MUST set `Cache-Control: no-store`.
   - **Burned-Key-on-Lost-Response Tradeoff:** If PostgreSQL pops an `opk`/`pqOt` and the HTTP response is lost before reaching the caller, that OTK is **permanently burned** (never re-issued). The caller retries and either pops the next OTK or falls back to `(SPK, PQ_PK_lr)`.
   - **All Directory HTTP Responses:** MUST set `Cache-Control: no-store`.
   - **Directory Retention (Idle Expiry):** Inboxes with no authenticated `OWNER` activity and no bundle/prekey refresh for `90 days` are eligible for idle expiry cleanup.
2. **Owner-Authenticated & Registration Endpoints:**
   - `POST /v1/directory/register`: Register inbox (`inbox_id`, `device_id`, `auth_pub_hash`, signed `PublicPrekeyBundle`, initial `opk`/`pqOt` batches); **requires `Orbit-PoW-v1`** (stateless HMAC challenge) to deter casual sybil registration.
   - `PUT /v1/directory/bundle`: Upload rotated signed `PublicPrekeyBundle` (owner Ed25519 signature; enforces strictly monotonic `bundle_seq > current_seq`, supporting restore-safe `max(prev+1, issued_at_ms)` and returning `409` with `current_seq` on stale seq).
   - `POST /v1/directory/prekeys`: Replenish `opk` / `pqOt` pools (owner-authenticated; on bundle rotation, OTKs MUST be **re-signed** under the new `expires_at_ms`).
   - `POST /v1/directory/tokens` & `DELETE /v1/directory/tokens/:tokenHash`: Issue or revoke `delivery_token` / `request_token` (owner-authenticated; revocation publishes `orbit:token:revoke`).
   - `DELETE /v1/directory/inbox`: Delete inbox, cascade tokens/OTKs, and purge Redis queue (owner-authenticated).
   - `POST /v1/directory/rotate-inbox`: Increment `inbox_epoch` and migrate to a new `inbox_id` (owner-authenticated).
3. **Client Invite Fingerprint Rule:** Contact invites carry the contact's identity fingerprint (`PublicIdentityTuple` hash); if a fetched bundle's authenticated identity does not match the invite fingerprint, the client MUST abort with **`KEY_CHANGED`**.

---

### Registration pinning

The first valid registration pins `IK_sig`, the device ID, and `auth_pub_hash`. Send the canonical encoded signed bundle as lowercase `bundleHex`. The directory verifies its identity binding, bundle signature, routing ID, device ID, and public keys. The owner signs the UTF-8 registration proof `Orbit-Dir-Register-v1|<inboxHex>|<authPubHashHex>`. Existing pins cannot be replaced by registration. The relay hashes the presented owner key and compares against the registered pin using a constant-time comparison. Unknown inbox and incorrect-key requests share the same error and a common minimum rejection delay.

The directory cannot establish who first chose a random inbox ID. A valid first registration with different keys can deny use of that ID. Every invite must carry the initiator-verified identity keys or fingerprint, and the client must reject fetched bundles whose identity differs from that pin. Obtain the invite or fingerprint over a trusted channel and create a fresh inbox if the intended ID was already claimed.

Directory mutation proofs use `Orbit-Dir-Mutation-v1|<action>|<inboxHex>|<target>|<digest>`. The digest is lowercase SHA-256 hex over the UTF-8 JSON body with `ownerSigHex` omitted, recursively ordered object keys, and normal JSON scalar encoding. Array order is preserved. The target is the token hash for revocation and empty for other mutations. Existing operation-specific sequence checks still apply.

During shutdown, the relay rejects new directory traffic and SEND admission, keeps existing OWNER acknowledgements available during the drain window, and force-closes lingering sockets at its deadline. Connection admission uses short-lived, bounded, process-local counters keyed by a per-boot HMAC of the peer address. Each SEND connection also has a process-local frame and payload-byte budget. The only rate-limit telemetry is aggregate rejection counts per limit class. Peer addresses and derived tags are excluded from telemetry and shared storage.

The Node directory client publishes the canonical signed bundle as `payloadJson.bundleHex` with both optional one-time keys omitted. The directory returns claimed one-time keys as separate records. The client verifies those signatures against the returned bundle and falls back to signed last-resort material when no valid one-time key is available. Invitation acceptance supplies the delivery token to the HTTP bundle lookup and checks the invite identity before pinning the contact.

## 7. Failing-First Test List for P3b

1. `relay_rejects_startup_when_redis_persistence_enabled_or_not_noeviction`.
2. `relay_send_session_cannot_read_or_ack_any_queue_and_leaks_no_sender_inbox`.
3. `relay_owner_auth_rejects_forwarded_challenge_with_mismatched_dialed_origin_or_tls_exporter`.
4. `relay_owner_auth_allows_web_client_without_tls_exporter_when_dialed_origin_matches`.
5. `relay_rejects_tls_exporter_when_direct_tls_disabled_and_canonicalizes_origin_equivalence` (lowercase, punycode, explicit port, no trailing slash).
6. `relay_owner_newest_connection_wins_and_closes_prior_session_with_4001` (including cross-instance supersede via Redis `orbit:owner:supersede` channel and no-auto-reconnect client rule).
7. `relay_rejects_nonzero_reserved_byte_or_unknown_flags_with_BAD_FRAME`.
8. `relay_frame_accepts_max_padded_69745_byte_sealed_envelope_end_to_end`.
9. `relay_deduplicates_duplicate_envelope_id_and_rejects_when_dedupe_set_full`.
10. `relay_pow_rejects_stale_bucket_wrong_dest_inbox_or_wrong_server_nonce`.
11. `relay_request_token_flood_cannot_block_delivery_token_sender_and_revoked_token_fails_within_5s`.
12. `relay_global_memory_budget_rejects_new_sends_with_RETRY_LATER_instead_of_evicting`.
13. `relay_reclaims_unacked_in_flight_envelope_on_disconnect_and_deletes_on_DELIVER_ACK`.
14. `relay_multi_instance_chaos_reaper_reclaims_orphans_after_worker_crash`.
15. `relay_sigterm_rejects_new_sends_with_RETRY_LATER_and_drains_live_sockets_within_15s`.
16. `directory_request_token_returns_last_resort_only_with_pow_and_delivery_token_pops_atomic_otk` (incl. burned-key-on-lost-response & `401` on invalid token).
17. `directory_register_pow_bundle_seq_resigned_otk_token_revoke_delete_and_epoch_rotation`.
18. `client_rejects_fetched_bundle_mismatched_invite_fingerprint_with_KEY_CHANGED`.
19. `relay_rate_limiter_never_logs_or_persists_client_ips`.
20. `relay_auth_rejects_timestamp_skew_above_60s`.
21. `relay_deliver_respects_64_in_flight_window_fifo_order_and_1h_ts_bucket`.
22. `relay_idle_socket_closes_after_120s_without_ping_pong_and_enforces_max_connections`.
23. `relay_token_cache_miss_queries_directory_and_meets_5ms_p99_target`.

OWNER pinning regressions cover a mismatched key, the identical unknown-inbox response and shared rejection latency floor, replay against a new nonce, expired challenges, valid owner acceptance, and preservation of the original session when a mismatched key is rejected. Network and database scheduling can still introduce jitter.
