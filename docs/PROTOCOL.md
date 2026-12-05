# [P0 SKELETON] Orbit Blind-Relay Wire Protocol Overview

> **Status:** **P0 Skeleton** — Authoritative byte-level binary specification (`docs/spec/ORBIT_PROTOCOL.md`) will be authored in **Phase P1** before any `@orbit/core` (P2) or `@orbit/relay` (P3) code is written.  
> **Locked Suite ([ADR 0001](adr/0001-cryptographic-primitives-and-protocol.md)):** `X25519`, `Ed25519`, `ML-KEM-768` (fail-closed hybrid), `HKDF-SHA-256`, `XChaCha20-Poly1305`.  
> **Encoding Rule (Section 6):** Fixed canonical binary encodings with explicit byte lengths everywhere. **No JSON** in anything hashed, signed, or AEAD-authenticated.

---

## 1. Binary Frame Header (`packages/relay-protocol`)

Every relay transport frame begins with an **8-byte big-endian fixed header** followed by `payload_len` bytes:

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

- `version` (`uint8`): Wire protocol version (`0x01`); unknown versions MUST be rejected cleanly (`ERROR`).
- `frame_type` (`uint8`):
  - `0x01` `AUTH_CHALLENGE` / `0x02` `AUTH_RESPONSE` / `0x03` `AUTH_OK` / `0x04` `AUTH_ERR` (challenge-response using domain-separated `receive_secret` proof — secret never crosses the wire).
  - `0x10` `SEND` -> `0x11` `RELAY_ACCEPT_ACK` (`envelope_id` accepted/queued, NOT a user read receipt).
  - `0x12` `DELIVER` -> `0x13` `DELIVER_ACK` (recipient acknowledges `delivery_id` only after local processing).
  - `0x20` `PING` / `0x21` `PONG` (liveness only; zero presence/typing/read receipts).
  - `0x7F` `ERROR` (uniform error codes preventing user-existence/oracle leaks).
- `flags` (`uint16`): Reserved metadata hardening / padding / PoW indicator bits (unknown critical flags rejected).
- `payload_len` (`uint32`): Bounded strictly (`payload_len <= MAX_FRAME_BYTES`) before allocation.

---

## 2. Inbox Identity & Delivery Tokens (Section 7.1)

- `inbox_id`: Client-generated random **128-bit** (`16`-byte) public routing identifier.
- `receive_secret`: Client-generated random **256-bit** (`32`-byte) secret. Key Directory stores only a domain-separated hash. Authenticated via server-nonce **challenge-response**. Knowledge of `inbox_id` alone grants zero read/ack/auth capability.
- **Delivery tokens:** Recipient issues per-contact delivery capabilities inside invites; relay checks token hash before queuing/forwarding. Revocation deletes the token hash.
- **Request tokens:** Optional public token paired with Proof-of-Work and strict caps when recipient opts into Requests mode (Closed mode is default).

---

## 3. Envelope & Sealed Sender Structure (Drafted in Detail in P1 `ORBIT_PROTOCOL.md`)

1. **Relay-Visible Shell (`SEND`):** `envelope_id` (`16 B`), `dest_inbox_id` (`16 B`), `token` / `pow_nonce`, `protocol_version`, `suite_id`, `device_id` (`1` in v1), and opaque sealed ciphertext (plus optional size-bucket padding). **Sender `inbox_id` is NEVER in the plaintext relay routing header.**
2. **Sealed Sender & Inner PQXDH/Ratchet Payload (`packages/core`):**
   - Sender identity keys (`IK_dh`, `IK_sig`), `device_id`, X3DH/PQXDH ephemeral + ML-KEM-768 ciphertext (on initial message), Double Ratchet header (`dh`, `n`, `pn`), and `XChaCha20-Poly1305`-encrypted message/media-reference payload.
   - Exact transcript hash, binary field offsets, skipped-key global/per-step bounds, safety number iteration counts, and size buckets will be specified with test vectors in **Phase P1 (`docs/spec/ORBIT_PROTOCOL.md`)**.
