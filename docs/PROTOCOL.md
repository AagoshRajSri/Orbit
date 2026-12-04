# [DRAFT] Orbit Blind-Relay Wire Protocol Skeleton (v1)

> **Status:** **DRAFT SKELETON — CRYPTO-DEPENDENT FIELDS `TBD`**  
> **Gate Dependency:** Ciphertext framing, key-exchange transcripts, signature algorithms, and prekey/ratchet header sizes remain `TBD` until a cryptographic suite is chosen at the [CRYPTO_OPTIONS.md](CRYPTO_OPTIONS.md) gate.  
> **Authority:** Master Brief Section 15 (media payload fields), [PRODUCT.md](PRODUCT.md), [THREAT_MODEL.md](THREAT_MODEL.md), and [CLAIMS.md](CLAIMS.md).

---

## 1. Binary Frame Header (Crypto-Agnostic)

Every WebSocket / WebTransport message on the relay connection uses an **8-byte big-endian fixed binary header** followed immediately by `payload_len` bytes of frame body:

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|    version    |  frame_type   |            flags              |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                          payload_len                          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    payload (payload_len bytes)                |
~                              ...                              ~
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | Size | Type | Description |
| :--- | :--- | :--- | :--- |
| `version` | 1 byte | `uint8` | Wire protocol version (`0x01` for v1 relay framing). Relay MUST reject unknown versions cleanly with `ERROR(UNSUPPORTED_VERSION)`. |
| `frame_type` | 1 byte | `uint8` | Frame opcode (see Section 2). |
| `flags` | 2 bytes | `uint16` | Bitmask: `bit 0` = metadata-hardened padded envelope (`1` if padded bucket); `bit 1` = `pow_nonce` attached in envelope header; bits `2–15` reserved (`0`, reject non-zero unknown critical flags or define negotiation). |
| `payload_len` | 4 bytes | `uint32` | Unsigned byte length of `payload`. Relay enforces strict `payload_len <= MAX_FRAME_BYTES` (e.g., `128 KiB` for text/control frames) before allocation. |

### Frame Opcodes (`frame_type`)

| Opcode | Name | Direction | Purpose |
| :--- | :--- | :--- | :--- |
| `0x01` | `AUTH` | Client -> Relay | Authenticate connection for an `inbox_id` using `receive_secret` proof. |
| `0x02` | `AUTH_OK` | Relay -> Client | Confirms authenticated session and begins queue drain (`DELIVER`). |
| `0x03` | `AUTH_ERR` | Relay -> Client | Authentication rejected (bad proof, malformed frame, rate-limited). |
| `0x10` | `SEND` | Client -> Relay | Submit a sealed envelope targeting `dest_inbox_id`. |
| `0x11` | `RELAY_ACCEPT_ACK` | Relay -> Client | Confirms relay accepted/queued `envelope_id` (NOT a user read receipt). |
| `0x12` | `DELIVER` | Relay -> Client | Relay delivers an envelope with server-assigned `delivery_id` awaiting `DELIVER_ACK`. |
| `0x13` | `DELIVER_ACK` | Client -> Relay | Recipient confirms durable/in-memory receipt of `delivery_id`; relay removes item from in-flight state. |
| `0x20` | `PING` | Bidirectional | Liveness keepalive frame (no presence broadcast to other users). |
| `0x21` | `PONG` | Bidirectional | Keepalive reply. |
| `0x7F` | `ERROR` | Relay -> Client | Explicit structured error (`code`, optional `ref_id`: e.g., `UNSUPPORTED_VERSION`, `VALIDATION_ERROR`, `FRAME_TOO_LARGE`, `RATE_LIMITED`, `POW_REQUIRED`, `QUEUE_FULL`). |

*(Note: Typing indicators, global online-user lists, presence status broadcasts, and read receipts are excluded by default per [PRODUCT.md](PRODUCT.md).)*

---

## 2. Inbox Identity & Authentication (`inbox_id` + `receive_secret`)

Orbit replaces email/password accounts and MongoDB ObjectIds with **keypair-linked blind inboxes**:

1. **`inbox_id`:** Fixed-length public routing identifier (`32 bytes` or `TBD` length derived from/bound to the client's public identity key, e.g., `SHA-256` / BLAKE2b over identity pubkey, verified at prekey registration).
2. **`receive_secret`:** Separate `256-bit` (`32-byte`) CSPRNG secret generated client-side.
   - **Registration:** Key Directory stores `receive_secret_hash = H("orbit-receive-secret-v1" || inbox_id || receive_secret)` (exact hash/HMAC construction `TBD` — SHA-256 over high-entropy 256-bit random secret needs no slow KDF).
   - **Critical Invariant (Claim C-04):** Knowledge of `inbox_id` alone MUST NOT allow authenticating a socket, draining queued envelopes, or acknowledging deliveries.

### `AUTH` Frame Payload (Conceptual)

| Field | Size / Type | Notes |
| :--- | :--- | :--- |
| `inbox_id` | Fixed bytes (e.g., `32 B`) | Target inbox to bind this connection to. |
| `auth_proof` | `32 B` or challenge-bound MAC (`TBD`) | `receive_secret` presented over TLS 1.3 OR HMAC over server-supplied connection challenge nonce (exact choice finalized in Step 7). |
| `capabilities` | `uint32` bitmask (`4 B`) | Optional transport hints (e.g., batch window size, padding support). |

---

## 3. Envelope Fields (`SEND` / `DELIVER`)

Relay inspects **only** the outer routing shell; any non-sealed / plaintext field causes immediate rejection (`ERROR(VALIDATION_ERROR)`).

### `SEND` Envelope Shell

| Field | Type | Visibility to Relay | Notes |
| :--- | :--- | :--- | :--- |
| `envelope_id` | `16 B` random UUIDv4/bytes | Visible | Sender-chosen unique ID for `RELAY_ACCEPT_ACK` and receiver-side deduplication. |
| `dest_inbox_id` | Fixed bytes (`TBD`, e.g. `32 B`) | Visible | Destination inbox for routing / Redis queueing. |
| `pow_nonce` | Optional (`TBD` bytes) | Visible | Proof-of-Work solution when destination inbox is rate-gated against spam. |
| `crypto_version` | `uint8` | Visible | Current strict protocol envelope version only (legacy/unknown rejected). Value `TBD` pending crypto gate. |
| `crypto_payload` | Opaque bytes (capped) | **Opaque ciphertext** | **All E2EE cryptographic fields are `TBD` pending the [CRYPTO_OPTIONS.md](CRYPTO_OPTIONS.md) gate** (ratchet DH key / counters / X3DH prekey header or Olm / MLS ciphertext + AEAD tag). |
| `padding` | Optional opaque zero-padded bucket bytes | Visible as length bucket | Opt-in metadata hardening fixed bucket padding (stripped/ignored inside decrypted payload framing per `crypto_payload` design). |

### `DELIVER` Frame Payload (Relay -> Recipient)

| Field | Type | Notes |
| :--- | :--- | :--- |
| `delivery_id` | `16 B` / `uint64` | Relay-assigned unique delivery ID for `DELIVER_ACK` (in-flight tracking). |
| `relay_ts_ms` | `uint64` | Relay enqueue/arrival timestamp in UTC ms (coarse/bucketed if metadata hardening enabled). |
| `envelope` | Bytes | Sealed `SEND` envelope (stripped of any relay-only hints like `pow_nonce`; sender `inbox_id` is **not** exposed by relay envelope header unless inside E2EE `crypto_payload` `TBD`). |

---

## 4. Ack & Delivery States

1. **`ACCEPTED` (on `SEND`):** Relay validates header, `dest_inbox_id` existence/limits/PoW, enqueues atomically (or marks in-flight if online), and returns `RELAY_ACCEPT_ACK(envelope_id)`.
2. **`IN_FLIGHT` (on `DELIVER`):** Relay atomically transitions queued envelope to in-flight for the recipient's connection (`delivery_id`) and sends `DELIVER`.
3. **`ACKNOWLEDGED` (on `DELIVER_ACK`):** Client sends `DELIVER_ACK(delivery_id)` **after** persisting to its active memory store (or opt-in encrypted vault); relay deletes the item from Redis in-flight storage immediately.
4. **`EXPIRED` (TTL):** If the recipient remains offline beyond the queue TTL, Redis evicts the envelope automatically (zero durable message storage).

---

## 5. End-to-End Encrypted Media Payload Fields (Step 14 — Strictly Inside `crypto_payload`)

Per Master Brief Section 15 and [PRODUCT.md](PRODUCT.md), media attachments use an **upload-then-send** flow over HTTPS to an S3-compatible ciphertext blob store. **Neither the relay nor the blob store ever sees these fields**; they are serialized strictly inside the encrypted message plaintext inside `crypto_payload` (exact serialization e.g. canonical JSON/CBOR/Protobuf `TBD`):

| Field | Type | Purpose |
| :--- | :--- | :--- |
| `type` | Literal (e.g., `"media_v1"`) | Distinguishes media attachment message from plain text message inside decrypted payload. |
| `blobId` | `string` (128-bit opaque ID) | Server-issued random blob identifier for download (`GET /api/media/:blobId`); URL never contains keys. |
| `mediaKey` | `bytes` (32 B / base64) | Random per-file master key generated on sender device. |
| `nonceBase` | `bytes` (`12 B` / `24 B`, `TBD`) | Base nonce combined deterministically with `chunkIndex` for per-chunk AEAD. |
| `chunkSize` | `uint32` | Plaintext chunk byte size (e.g., `262144` or `524288`) used to verify chunk boundaries & stream decryption. |
| `chunkCount` | `uint32` | Expected total chunks (`AAD` binds `blobId || chunkIndex || isFinal` to prevent truncation/reordering). |
| `ciphertextBytes` | `uint64` | Total ciphertext blob size (size-bucket padded before upload). |
| `mimeType` | `string` | Sanitized MIME type after client-side EXIF strip & re-encoding. |
| `width` / `height` / `durationMs` | Optional `uint32` | Media dimensions / duration for layout before fetch. |
| `inlineThumb` | Optional `bytes` (~1 KB) | Tiny blurred preview image embedded directly inside the E2EE envelope (never uploaded separately). |
| `burn` | `boolean` | If `true` (1:1 only in v1), instructs server to delete blob immediately after first complete download. |
| `expiresAt` | `uint64` (UTC ms) | Client display hint matching mandatory blob TTL (`24–72h`). |

