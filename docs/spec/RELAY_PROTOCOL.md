# Orbit Blind Relay & Directory Protocol Specification (`v1` — P3a Draft)

- **Status:** Draft (P3a — subject to P3a Gate approval before P3b relay feature code)
- **Date:** 2026-12-06
- **Related:** [`ORBIT_PROTOCOL.md`](ORBIT_PROTOCOL.md) §8, [`ARCHITECTURE.md`](../ARCHITECTURE.md), [`THREAT_MODEL.md`](../THREAT_MODEL.md), [ADR 0005](../adr/0005-relay-websocket-transport-ws.md), [ADR 0006](../adr/0006-ram-only-redis-queue-and-adaptive-pow.md)

---

## 1. Scope & Design Rules

1. **Blind RAM-Only Relay (`@orbit/relay`):** Routes and temporarily buffers opaque Sealed Sender envelopes (`@orbit/core` §7) in RAM only. The relay **never** inspects, parses, or decrypts `sealed_payload`.
2. **Canonical Binary Wire Framing (`@orbit/relay-protocol`):** All WebSocket messages use **binary frames (`opcode = 0x2`)** with fixed big-endian integers (`u8`, `u16`, `u32`, `u64`) and explicit lengths (`u16_len`/`u32_len`). **Zero JSON** on the WebSocket data plane.
3. **Zero Persistence Guarantee:** Redis persistence (`save`, `appendonly`) MUST be disabled and verified at relay startup (fail-closed). Un-delivered envelopes expire after `72h` or are permanently lost on relay/Redis restart.
4. **No IP Logging:** The relay does not log client IP addresses, user agents, or social graphs. (Ingress IPs are visible to the TLS 1.3 origin process at the OS socket layer; see `THREAT_MODEL.md`.)

---

## 2. WebSocket Binary Frame Format

Every WebSocket binary message carries a single canonical frame:

```text
+---------------+---------------+---------------+---------------+
| version (u8)  | msg_type (u8) |  flags (u8)   | reserved (u8) |
+---------------+---------------+---------------+---------------+
|                        request_id (u32)                       |
+---------------------------------------------------------------+
|                        payload (variable)                     |
+---------------------------------------------------------------+
```

- `version`: `0x01` (`RELAY_PROTOCOL_VERSION`). Unknown versions MUST fail with `ERROR(BAD_FRAME)` and close (`1002`).
- `msg_type`: Opcode table in §3.
- `flags`: Bitfield (`0x00` default; reserved bits MUST be zero).
- `reserved`: `0x00` (must be zero in v1).
- `request_id`: Big-endian `u32` caller correlation ID echoed in direct responses (`AUTH_OK`, `RELAY_ACCEPT_ACK`, `ERROR`). Server-initiated frames (`AUTH_CHALLENGE`, `DELIVER`) set `request_id = 0`.
- **Max Frame Size:** `MAX_WS_FRAME_BYTES = 66,048` bytes (`64 KiB` max sealed payload + `512 B` wire header allowance). Frames exceeding this limit MUST be rejected before allocation (`ERROR(PAYLOAD_TOO_LARGE)` or WS close `1009`).

---

## 3. Message Opcodes & Payloads

### 3.1 Authentication Handshake (`0x01` – `0x03`)

`inbox_id` alone **never** grants permission to drain or acknowledge messages. Authentication uses a challenge-response signature with an Ed25519 **relay auth keypair** deterministically derived from the user's 256-bit `receive_secret` (`ORBIT_PROTOCOL.md` §2.2):

- `auth_seed = SHA-256(lp("Orbit-Relay-AuthKey-v1") || receive_secret)`
- `(auth_priv, auth_pub) = Ed25519_keypair_from_seed(auth_seed)`
- The Directory/Relay stores **only `auth_pub` (`32 B`)** (or `SHA-256(auth_pub)` verified against the presented `auth_pub`), never raw `receive_secret`.

1. **`0x01` `AUTH_CHALLENGE` (Relay -> Client):**
   `nonce (32 B) || server_ts_ms (u64) || default_pow_difficulty (u8)`
2. **`0x02` `AUTH_RESPONSE` (Client -> Relay):**
   `inbox_id (16 B) || device_id (u32) || client_ts_ms (u64) || auth_pub (32 B) || auth_sig (64 B)`
   - `auth_sig = Ed25519_Sign(auth_priv, lp("Orbit-Relay-AuthSig-v1") || inbox_id || device_id || nonce || server_ts_ms || client_ts_ms)`
   - Relay verifies `SHA-256(auth_pub)` matches the registered `auth_pub_hash` for `inbox_id`, `|server_ts_ms - client_ts_ms| <= 300_000 ms`, and `Ed25519_Verify(auth_pub, ..., auth_sig)` (strict RFC 8032).
3. **`0x03` `AUTH_OK` (Relay -> Client):**
   `session_ttl_ms (u32) || active_queue_count (u32) || active_queue_bytes (u64)`

### 3.2 Envelope Submission & Delivery (`0x10` – `0x13`)

1. **`0x10` `SEND` (Client -> Relay):**
   `envelope_id (16 B) || dest_inbox_id (16 B) || crypto_version (u8) || auth_mode (u8) || auth_payload || sealed_len (u32) || sealed_payload (sealed_len B)`
   - `auth_mode`:
     - `0x01` (`DELIVERY_TOKEN`): `auth_payload = delivery_token (32 B)`
     - `0x02` (`REQUEST_TOKEN_AND_POW`): `auth_payload = request_token (32 B) || pow_epoch_bucket (u64) || pow_nonce (u64)`
   - Relay checks `SHA-256(token)` against its bounded-staleness in-memory cache of valid `dest_inbox_id` token hashes (and PoW when `auth_mode == 0x02` or under overload).
   - Relay atomically checks per-inbox queue limits (`1,000` msgs / `16 MiB`) and enqueues the opaque tuple `(envelope_id, crypto_version, relay_ts_bucket, sealed_payload)` with `72h` TTL.
2. **`0x11` `RELAY_ACCEPT_ACK` (Relay -> Client):**
   `envelope_id (16 B) || status (u8 = 0x00)`
   - Receipt of `RELAY_ACCEPT_ACK` transitions the sender's memory-only outbox from `Sending` to `Sent` and permanently stops outbox retries for `envelope_id`.
3. **`0x12` `DELIVER` (Relay -> Recipient):**
   `delivery_id (16 B) || relay_ts_bucket (u64) || crypto_version (u8) || sealed_len (u32) || sealed_payload (sealed_len B)`
   - `relay_ts_bucket`: `floor(now_ms / 60_000) * 60_000` (1-minute coarse bucket to avoid leaking sub-second server timing).
   - Envelopes are claimed atomically into per-connection in-flight state under `delivery_id` before transmission.
4. **`0x13` `DELIVER_ACK` (Recipient -> Relay):**
   `delivery_id (16 B)`
   - Relay atomically removes the in-flight item from RAM. If the socket closes or `DELIVER_ACK` times out (`30,000 ms`), the relay reclaims the envelope back to the pending inbox queue (recipient `@orbit/client-sdk` deduplicates by `envelope_id`).

### 3.3 Keepalive & Errors (`0x20`, `0x21`, `0x7F`)

1. **`0x20` `PING` / `0x21` `PONG`:** `ts_ms (u64)`
2. **`0x7F` `ERROR` (Relay -> Client):**
   `error_code (u16) || ref_id (16 B) || retry_after_ms (u32)`

| `error_code` | Name | Meaning |
|---|---|---|
| `0x0001` | `BAD_FRAME` | Malformed binary frame, unsupported version, or invalid opcode |
| `0x0002` | `UNAUTHORIZED` | Unauthenticated connection or failed `AUTH_RESPONSE` |
| `0x0003` | `INVALID_TOKEN` | Delivery or request token hash not recognized for `dest_inbox_id` |
| `0x0004` | `POW_REQUIRED` | Missing or insufficient adaptive PoW for current load / `auth_mode` |
| `0x0005` | `QUEUE_FULL` | Recipient inbox reached `1,000` messages or `16 MiB` RAM cap |
| `0x0006` | `RETRY_LATER` | Relay is draining (`SIGTERM`) or temporarily overloaded (`retry_after_ms` set) |
| `0x0007` | `PAYLOAD_TOO_LARGE` | `sealed_len` exceeds `65,536 B` or frame exceeds `MAX_WS_FRAME_BYTES` |
| `0x0008` | `RATE_LIMITED` | Per-connection or per-IP token bucket exhausted |

---

## 4. RAM-Only Redis Queue Semantics & Bounds

1. **Fail-Closed Startup Verification:** Before binding the WebSocket listener, `@orbit/relay` MUST run `CONFIG GET save` and `CONFIG GET appendonly` against Redis. If `save` is non-empty or `appendonly` is not `"no"`, startup **MUST fail immediately**.
2. **Configurable Per-Inbox Defaults:**
   - `QUEUE_TTL_MS = 259_200_000` (`72h`)
   - `QUEUE_MAX_MESSAGES = 1_000`
   - `QUEUE_MAX_BYTES = 16_777_216` (`16 MiB`)
3. **Atomic Enqueue / Claim / Ack / Reclaim:** Executed via Redis Lua scripts (evaluated in P3a/P3b under ADR 0006) so concurrent producers/consumers never observe partial states or lose un-ACKed messages (`rpop`-without-ACK defect eliminated).
4. **Backpressure:** Each WebSocket connection enforces a bounded write buffer (`MAX_SOCKET_BUFFERED_BYTES = 1_048_576 B`). When exceeded, the relay pauses `DELIVER` dispatching for that connection until `drain`.

---

## 5. Adaptive Light Proof-of-Work (PoW)

- **Purpose:** Deters un-tokened request-mode spam (`auth_mode = 0x02`) and burst DoS without requiring CAPTCHAs or IP reputation lists.
- **Verification Formula:**
  `digest = SHA-256(lp("Orbit-PoW-v1") || dest_inbox_id (16 B) || envelope_id (16 B) || pow_epoch_bucket (u64) || pow_nonce (u64))`
  Valid iff `leadingZeroBits(digest) >= required_difficulty` and `|now_bucket - pow_epoch_bucket| <= 1` (`pow_epoch_bucket = floor(now_ms / 60_000)`).
- **Adaptive Difficulty:** Baseline `16` leading zero bits (`~65k` hashes, `<10 ms` in JS/WebWorker) for `auth_mode = 0x02`; scales up to `22` bits under global queue pressure (`ERROR(POW_REQUIRED)` communicates required difficulty via `retry_after_ms` / challenge refresh).

---

## 6. Graceful `SIGTERM` Drain & Loss Semantics

1. Upon receiving `SIGTERM` or `SIGINT`:
   - Set relay state to `DRAINING`.
   - Immediately reject all incoming `SEND` frames with `ERROR(RETRY_LATER, envelope_id, retry_after_ms = 5000)`.
   - Continue delivering and receiving `DELIVER_ACK` on already-authenticated sockets for up to **`15,000 ms`**.
   - Close remaining connections with WS code `1012` (`Service Restart`), close Redis client, and exit `0`.
2. **Permanent Loss Disclosure:** Any envelope still in Redis RAM when `72h` expires, `QUEUE_FULL` occurs, or the relay/Redis process restarts is **permanently lost**. Sender outboxes stop retrying once `RELAY_ACCEPT_ACK` (`Sent`) is received.

---

## 7. Minimal Key Directory Contract (P3b)

1. **Stored Fields Only:** `inbox_id`, `auth_pub_hash`, `delivery_token_hashes[]`, `request_token_hash`, public identity keys (`IK_dh`, `IK_sig`), `id_binding_sig`, rotating `EPK_env`, signed prekey (`SPK`), last-resort `PQ_PK_lr`, signed one-time prekeys (`opk[]`, `pqOt[]`), `bundle_seq`, and hashed operator block-list IDs.
2. **Authenticated Prekey Fetch (Resolves `G-02` / §6.8 #11):**
   - `GET /v1/directory/bundle/:inboxId` requires caller authentication + valid `delivery_token` or `request_token` + per-caller/per-target OPK rate limiting.
   - Atomically pops at most one `(opk, pqOt)` pair if available; otherwise serves `SPK + PQ_PK_lr` last-resort keys.
   - Unauthenticated requests MUST return `401 Unauthorized` without consuming any one-time prekey.

