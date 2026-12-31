# Orbit Wire & Cryptographic Protocol Specification (`ORBIT_PROTOCOL.md`)

- **Version:** `0x01` (`ORBIT_PROTO_V1`)
- **Status:** **P2c HARDENED** (ADR 0003 Option B static-DH `ss_mac`, individually signed OTKs with fallback, monotonic `bundle_seq`, strict RFC 8032 Ed25519)
- **Cryptographic Suite (`suite_id = 0x0001`):** `X25519 + ML-KEM-768 + Ed25519 + HKDF-SHA-256 + XChaCha20-Poly1305` ([ADR 0001](../adr/0001-cryptographic-primitives-and-protocol.md), [ADR 0002](../adr/0002-no-header-encryption-rely-on-sealed-sender.md))
- **Reference Specifications:** Signal X3DH, Signal PQXDH, Signal Double Ratchet, NIST FIPS 203 (`ML-KEM-768`), BIP-39 (24-word 256-bit mnemonic), RFC 7748, RFC 8032, RFC 5869, RFC 8439 / `draft-irtf-cfrg-xchacha`.

---

## 1. Conventions, Reserved Fields & Canonical Binary Encoding

1. **No JSON in authenticated, signed, or hashed data:** Every protocol signature, HKDF input/info, hash, AEAD `AAD`, and wire frame MUST use canonical big-endian binary encoding with explicit fixed sizes or `u16`/`u32` byte-length prefixes.
2. **Integers:** Big-endian unsigned integers: `u8` (1B), `u16` (2B), `u32` (4B), `u64` (8B).
3. **Reserved Constants (v1):**
   - `protocol_version: u8 = 0x01`
   - `suite_id: u16 = 0x0001` (`ORBIT_PQXDH_X25519_MLKEM768_ED25519_XCHACHA20POLY1305`)
   - `device_id: u32 = 0x00000001` (v1 supports a single active device per identity; `device_id` is encoded in identity bindings, bundles, AAD, and sealed envelopes so multi-device later requires zero wire redesign).
   - `seed_version: u8 = 0x01` (v1: 24-word 256-bit seed without passphrase; reserved for future derivation upgrades).
4. **Strict Rejection:** Unknown `protocol_version`, unsupported `suite_id`, unsupported `seed_version`, unknown critical flags, trailing unparsed bytes, or invalid public-key encodings (including all-zero `X25519` DH shared outputs) MUST fail closed immediately.

The SDK emits v1 contact invitations as `orbit://invite?` followed by the query parameters. A legacy URL parser may report the literal `//invite` as a path with an empty hostname. A client can accept that representation for the exact `orbit://invite?` prefix and apply the same query validation and identity pinning.

---

## 2. Identity, Seed Derivation & Three-Tier Storage Model

### 2.1 Identity Key Structure
Each active identity holds:
- **`IK_sig` (`Ed25519` keypair, `32 B` public):** Signs identity binding, prekey bundles, and sealed-sender envelopes.
- **`IK_dh` (`X25519` keypair, `32 B` public):** Long-term Diffie-Hellman identity key used in PQXDH (`DH1`, `DH2`).
- **Cross-Signature Binding (`id_binding_sig`, `64 B`):**
  `Ed25519.Sign(IK_sig_priv, "Orbit-IdBind-v1" || protocol_version || suite_id || device_id || IK_sig_pub || IK_dh_pub)`
  Verifiers MUST reject any bundle or initial message whose `id_binding_sig` fails.
- **Routing Credentials:**
  - `inbox_id` (`16 B`, 128-bit public routing ID, rendered with checksum encoding in UI).
  - `receive_secret` (`32 B`, 256-bit client-side secret). Key Directory stores `SHA-256("Orbit-RecvSecret-v1" || inbox_id || receive_secret)`.

### 2.2 Locked Seed Derivation Specification (Option A + C1)
Per owner decision, **zero server backup exists in v1**. A user's long-term identity derives deterministically from a **256-bit CSPRNG `master_seed`** encoded once at onboarding as a **24-word BIP-39 recovery phrase** (no extra passphrase in v1; `seed_version = 0x01`):
- Onboarding UX **MUST** require the user to verify and re-enter **3 randomly selected words** from the 24-word phrase before activating the account.
- Let `lp(s) = u8(len(s)) || s` be the length-prefixed ASCII label helper (all HKDF `info` strings in v1 MUST length-prefix string labels to prevent domain-separation ambiguity).
- Let `info_prefix = lp("Orbit-Seed-v1") || seed_version (1B) || suite_id (2B)`:
  - `IK_sig_seed (32 B)` = `HKDF-SHA-256(salt = 0x00^32, ikm = master_seed, info = info_prefix || lp("IK_sig") || device_id (4B))` -> standard Ed25519 seed keygen.
  - `IK_dh_priv (32 B)` = `HKDF-SHA-256(salt = 0x00^32, ikm = master_seed, info = info_prefix || lp("IK_dh") || device_id (4B))` -> standard X25519 clamping/keypair.
  - Let `inbox_epoch: u32` (default `0`, incremented by client whenever the user rotates their routing inbox without discarding their identity/Safety Number):
    - `inbox_id (16 B)` = first `16` bytes of `HKDF-SHA-256(salt = 0x00^32, ikm = master_seed, info = info_prefix || lp("inbox_id") || inbox_epoch (4B))`.
    - `receive_secret (32 B)` = `HKDF-SHA-256(salt = 0x00^32, ikm = master_seed, info = info_prefix || lp("receive_secret") || inbox_epoch (4B))`.
- **Uniform index sampling:** Recovery word verification indices (`3` distinct indices in `[0, 24)`) MUST use rejection sampling (`byte < 240`, `byte % 24`) to avoid modulo bias.

> [!IMPORTANT]
> **Strict Key-Derivation Separation Invariant (Forward Secrecy):**
> **ONLY** long-term identity material (`IK_sig`, `IK_dh`, `inbox_id`, `receive_secret`) may be derived from `master_seed`. **Prekeys (`SPK`, `OPK`, `EPK_env`, `PQ_PK_lr`, `PQ_PK_ot`), ephemeral handshake keys (`EK_A`, `EK_ss`), and Double Ratchet keys (`DHs`, `RK`, `CK`, `MK`) MUST ALWAYS come from fresh OS/runtime CSPRNG entropy.** `@orbit/core` MUST expose NO seed-derivation path or helper for prekeys, ephemerals, or ratchet keys, verified by dedicated tests.

#### Browser profile backup

A passphrase-encrypted browser backup contains the long-term identity, pinned contacts, their delivery credentials, and the last local bundle sequence. The backup is bound to its relay origin. Restore starts with new prekeys and retains the same inbox and identity fingerprint. It never restores a ratchet, replay cache, one-time prekey private key, or outbox. The first outgoing message establishes a fresh session. Messages still encrypted to the previous envelope key are unrecoverable after device storage is erased and receive no end-to-end delivery confirmation.

### 2.3 Restore Semantics & Seed-Compromise Implications
- **Restore Behaviour:** Entering the 24-word phrase restores `IK_sig`, `IK_dh`, `inbox_id`, and `receive_secret`. **Double Ratchet sessions do NOT survive restore**; restored devices upload fresh random prekeys, automatically replacing any prior active device (`device_id = 1`, single device in v1). Contacts automatically run a fresh PQXDH re-handshake under the **unchanged `IK_sig`/`IK_dh`** (**Safety Numbers do not change**), and both clients display a visible `"session_reset"` notice.
- **Optional Local Encrypted Export:** Users may optionally export/import encrypted contacts and message history locally (encrypted with `Argon2id` + `XChaCha20-Poly1305` under a user-chosen export passphrase; never sent to any server).
- **Seed-Compromise Security Implications (Documented in UI & Docs):**
  1. **Total Future Impersonation & Inbox Hijack:** An attacker who learns the 24 words derives `IK_sig`, `IK_dh`, `inbox_id`, and `receive_secret`, enabling them to take over inbox authentication, drain pending RAM queues, upload rogue prekeys, and impersonate the user on future sessions.
  2. **Message Confidentiality & Outer-Envelope Isolation:** Thanks to the rotating Sealed Sender envelope key (`EPK_env`, §7) and fresh random prekey/ratchet keys, **compromising the seed alone later does NOT decrypt previously captured message contents OR previously captured Sealed Sender outer envelopes whose `EPK_env` window has expired and been erased** — *unless* the attacker also compromised live/exported device state containing those window keys.

### 2.4 Three-Tier Client Storage Model
1. **Tier 1 — Cryptographic State & Contacts (Encrypted at Rest by Default):** Identity keys, active Double Ratchet sessions, skipped-key cache, seen-init replay cache, and local contact list/Safety Number verification state are persisted **encrypted at rest by default** (OS keystore on Tauri native; IndexedDB encrypted via a non-extractable WebCrypto wrapping key in browsers, with explicit threat-model notice that XSS executing in-origin can access active runtime keys).
2. **Tier 2 — Message Plaintext History (NOT Stored by Default):** Plaintext messages remain in volatile memory only by default; persisted encrypted history is strictly an **opt-in local VaultStore** (`Argon2id` + `XChaCha20-Poly1305`).
3. **Tier 3 — Optional Ephemeral Mode:** User opts out of all disk/IndexedDB/OS-keystore persistence; closing/locking wipes all state cleanly, and the user re-enters the 24-word recovery phrase on each launch.

---

## 3. Prekey Bundles & Key Directory Rules

### 3.1 Prekey Inventory Per Registered Inbox
1. **`SPK` (`X25519`, `32 B` + `spk_id: u32`):** Medium-term signed prekey for PQXDH.
   - **Validity vs. Rotation & Retention Window:** `BUNDLE_VALIDITY_MS = 14 days` (`MAX_BUNDLE_EXPIRY_MS = 14d`) is separated from `ROTATION_INTERVAL_MS = 7 days`. Default `generatePrekeyBundle` / `rotatePrekeyBundle` calls use `BUNDLE_VALIDITY_MS` (`14d`). Both active and retired `SPK` private keys are retained for inbound decryption until `expires_at_ms + CLOCK_SKEW_TOLERANCE_MS (5 min) + QUEUE_TTL_MS (72h) + MAX_OUTBOX_RETRY_WINDOW_MS (24h)` (`KEY_RETENTION_GRACE_MS = 96h`, keeping `>= 2` retired generations), while new outbound initiations (`verifyPrekeyBundle`) still reject bundles past `expires_at_ms + 5 min`.
2. **`EPK_env` (`X25519`, `32 B` + `epk_id: u32`):** Dedicated **rotating Sealed Sender envelope key** (ADR 0002 revision).
   - **Rotation, Startup ("Rotate Then Drain"), & `EPK_UPDATE` Distribution:** Generated randomly, signed in the bundle (default & max validity **14 days**), rotated every **7 days** with active and retired `EPK_env` private keys retained until `expires_at_ms + 5 min + 96h` (`KEY_RETENTION_GRACE_MS`, `>= 2` retired generations) before zeroing and deletion. On startup, `@orbit/client-sdk` MUST follow **"rotate then drain"**. Every `EPK_env` rotation and every reply carries a signed in-band `EPK_UPDATE` (`0x03`, `Orbit-EpkUpdate-v1`) record; senders store the latest verified record in a **contact-keyed** store, verify `record.inboxId === contact.inboxId` and `deviceId`, reject lower `record_seq`, expired records, or implausible sequences (`> now_ms + 1 day`), and may also fetch via `GET /v1/directory/envelope-key/:inboxId` (`Cache-Control: no-store`, no OTK consumption). Control messages (`EPK_UPDATE`, `DELIVERY_RECEIPT`) MUST NEVER trigger delivery receipts.
   - **Restore-Safe Monotonic Sequences ([ADR 0010](../adr/0010-restore-safe-monotonic-sequences.md)):** After recovery-phrase restore (`restorePrekeyBundle` / `nextMonotonicSeq`), `bundle_seq` and `EPK_UPDATE.record_seq` use `max(prev_seq + 1, floor(now_ms))` (bounded by plausibility `<= now_ms + 1 day`).
3. **`OPK` pool (`X25519`, `32 B` each + `opk_id: u32`):** Initial **64 random keys**; replenish when `< 16` remain; server rejects duplicate `opk_id`s per inbox.
4. **`PQ_PK_lr` (`ML-KEM-768` Encapsulation Key, `1184 B` + `pq_lr_id: u32`):** Mandatory **signed random last-resort ML-KEM-768 prekey** (7-day rotation, 14-day validity, active/retired keys kept until `expires_at_ms + 5 min + 96h`, `>= 2` retired generations). Guarantees PQ hybrid handshake even when one-time prekeys are exhausted.
5. **`PQ_PK_ot` pool (`ML-KEM-768` Encapsulation Key, `1184 B` each + `pq_ot_id: u32`):** One-time random ML-KEM-768 prekeys (`16–32` per batch).

### 3.2 Canonical Bundle Encoding, `bundle_seq`, & Exact Signed Bytes
`BundleAuthBytes`:
```text
"Orbit-Bundle-v1" (15 B)
|| protocol_version (1 B)
|| suite_id (2 B)
|| device_id (4 B)
|| inbox_id (16 B)
|| bundle_seq (8 B, u64)
|| IK_sig_pub (32 B)
|| IK_dh_pub (32 B)
|| id_binding_sig (64 B)
|| spk_id (4 B) || SPK_pub (32 B)
|| epk_id (4 B) || EPK_env_pub (32 B)
|| pq_lr_id (4 B) || PQ_PK_lr (1184 B)
|| issued_at_ms (8 B, u64)
|| expires_at_ms (8 B, u64)
```
Signed as `bundle_sig = Ed25519.Sign(IK_sig_priv, BundleAuthBytes)` (verified with strict RFC 8032 `zip215: false` and explicit small-order public key rejection per [ADR 0004](../adr/0004-ed25519-strict-rfc8032-verification.md)).
- **Monotonic `bundle_seq` & Clock Checks:** Clients pin the highest `bundle_seq` seen per contact and reject any bundle with `bundle_seq < pinnedMinBundleSeq`. Bundles with `issued_at_ms > now_ms + 5 min` (future-dated beyond clock-skew tolerance) MUST be rejected (`BUNDLE_EXPIRED`).
- **Individually Signed One-Time Prekeys (`OPK` and `PQ_PK_ot`):**
  Every advertised `opk` (`kind = 0x01`) and `pqOt` (`kind = 0x02`) carries its own `64 B` Ed25519 signature (`sig`) over:
  ```text
  lp("Orbit-OTK-v1") (13 B)
  || protocol_version (1 B)
  || suite_id (2 B)
  || device_id (4 B)
  || inbox_id (16 B)
  || IK_sig_pub (32 B)
  || IK_dh_pub (32 B)
  || kind (1 B: 0x01=OPK, 0x02=PQ_OT)
  || key_id (4 B, u32)
  || key_pub (32 B for OPK, 1184 B for PQ_OT)
  || expires_at_ms (8 B, u64)
  ```
  - `verifyPrekeyBundle` MUST verify `opk.sig` and `pqOt.sig` if present (throwing `INVALID_SIGNATURE` on invalid/missing signature).
  - During handshake initiation (`pqxdhInitiate` with fallback enabled / `verifyAndSelectPrekeys`), an invalid or unsigned `opk` / `pqOt` MUST NEVER be used — the initiator strips the unverified one-time key(s) and **falls back to the bundle's signed last-resort keys (`SPK` + `PQ_PK_lr`)**.

#### Complete Protocol Signature Catalog (Cross-Context Domain Separation)
Every Ed25519 signature in Orbit v1 uses a distinct ASCII domain-separation prefix:
1. **`id_binding_sig`:** `"Orbit-IdBind-v1" || protocol_version (1B) || suite_id (2B) || device_id (4B) || IK_sig_pub (32B) || IK_dh_pub (32B)`
2. **`bundle_sig`:** `"Orbit-Bundle-v1" || protocol_version (1B) || suite_id (2B) || device_id (4B) || inbox_id (16B) || bundle_seq (8B) || IK_sig_pub (32B) || IK_dh_pub (32B) || id_binding_sig (64B) || spk_id (4B) || SPK_pub (32B) || epk_id (4B) || EPK_env_pub (32B) || pq_lr_id (4B) || PQ_PK_lr (1184B) || issued_at_ms (8B) || expires_at_ms (8B)`
3. **`otk_sig` (`opk.sig` / `pqOt.sig`):** `lp("Orbit-OTK-v1") || protocol_version (1B) || suite_id (2B) || device_id (4B) || inbox_id (16B) || IK_sig_pub (32B) || IK_dh_pub (32B) || kind (1B) || key_id (4B) || key_pub || expires_at_ms (8B)`
4. **Prekey batch upload auth (P3 Directory):** `"Orbit-PrekeyBatch-v1" || inbox_id (16B) || kind (1B) || count (4B) || [id (4B) || pub || otk_sig (64B)]...`
5. **`epk_update_sig` (`EPK_UPDATE`):** `lp("Orbit-EpkUpdate-v1") || protocol_version (1B) || suite_id (2B) || device_id (4B) || inbox_id (16B) || epk_id (4B) || epk_pub (32B) || expires_at_ms (8B) || record_seq (8B)`

### 3.3 Directory Fetch & Anti-Drain Rules
- Fetching `/prekeys/:inbox_id` **MUST present a valid `delivery_token` OR (`request_token` + PoW)** authorized for `inbox_id`.
- Server enforces **per-token + per-target** one-time prekey budgets and pops `OPK` / `PQ_PK_ot` **atomically**. When exhausted, server omits one-time keys and returns `(SPK, EPK_env, PQ_PK_lr)`.

---

## 4. Hybrid PQXDH Handshake (Fail-Closed)

### 4.1 Initiator (Alice -> Bob)
1. **Verify Bundle, `bundle_seq` & Pinning:** Verify `id_binding_sig`, `bundle_sig`, `issued_at_ms <= now_ms + 5 min`, `now_ms <= expires_at_ms + 5 min`, and `bundle_seq >= pinnedMinBundleSeq`; if Bob is pinned, confirm `(IK_sig_pub, IK_dh_pub, device_id)` match pinned keys (else abort `KEY_CHANGED`). Verify `opk.sig` / `pqOt.sig`; if invalid or missing, discard the untrusted one-time key(s) and fall back to signed last-resort keys (`SPK` + `PQ_PK_lr`).
2. **Random Ephemerals & Fail-Closed KEM:**
   - Generate CSPRNG `EK_A` (`X25519`, `32 B`).
   - Encapsulate against `PQ_PK_ot` (if returned) else `PQ_PK_lr`: `(ct_kem (1088 B), ss_kem (32 B)) = ML-KEM-768.Encap(PQ_PK_B)`. Any error aborts immediately — **no classical fallback**.
3. **DH & IKM:**
   - `DH1 = X25519(IK_A_dh_priv, SPK_B_pub)`, `DH2 = X25519(EK_A_priv, IK_B_dh_pub)`, `DH3 = X25519(EK_A_priv, SPK_B_pub)`, optional `DH4 = X25519(EK_A_priv, OPK_B_pub)`.
   - Reject all-zero X25519 outputs.
   - `F_32 = 0xFF^32`; `IKM = F_32 || DH1 || DH2 || DH3 || (has_opk ? DH4 : empty) || ss_kem`.
4. **Transcript Hash, Root Key & Bound `AD`:**
   - `H_t = SHA-256(lp("Orbit-PQXDH-Transcript-v1") || protocol_version || suite_id || IK_A_sig || IK_A_dh || device_id_A || IK_B_sig || IK_B_dh || device_id_B || spk_id || pq_onetime_flag || pq_key_id || opk_flag || [opk_id] || EK_A_pub || ct_kem)` (note: `epk_id` belongs to the outer Sealed Sender envelope, not PQXDH key agreement).
   - `SK (32 B) = HKDF-SHA-256(salt = 0x00^32, ikm = IKM, info = lp("Orbit-PQXDH-v1") || suite_id || H_t)`.
   - Zero temporary secret buffers (`DH*`, `ss_kem`, `IKM`, `EK_A_priv`).
   - `AD = "Orbit-AD-v1" || protocol_version || suite_id || IK_A_sig || IK_A_dh || device_id_A || IK_B_sig || IK_B_dh || device_id_B`.

### 4.2 Responder (Bob), Atomic Completion, Active-SPK Window & `seen_init_cache`
1. **Initial Header:** `PQXDHHeader = protocol_version || suite_id || spk_id || opk_flag || [opk_id] || pq_onetime_flag || pq_key_id || EK_A_pub (32 B) || ct_kem (1088 B)`.
2. **Active-SPK Acceptance Window:** Responder accepts `spk_id` matching the current active `SPK` while `now_ms <= spk_expires_at_ms + 5 min` (bounded clock-skew tolerance), OR matching any retained retired `SPK` whose `now_ms <= retired_spk.expires_at_ms + 5 min` (`>= 2` retired generations retained). `pqxdhRespond` MUST return fresh copies (`slice()`) of `usedSpkPriv` / `usedSpkPub`, never references to stored `bundleSecrets`.
3. **`seen_init_cache` (Partitioned by `spk_id`, Maps `init_tag -> { sessionId, identityHash }`, Reject-When-Full):**
   - Replay tag `init_tag (32 B) = SHA-256(lp("Orbit-InitReplayTag-v1") || IK_A_dh || spk_id (u32) || has_opk (u8) || [opk_id (u32)] || pq_key_id (u32) || EK_A_pub || ct_kem)`.
   - `seen_init_cache` is **partitioned strictly by `spk_id`** (`Map<spk_id, Map<init_tag, { sessionId, identityHash }>>`), holding active `SPK` + retained retired `SPK` partitions.
   - **Initial-Message Loss, Duplication, & Handshake State Machine:**
     - **Sender (`prepareOutbound`):** Initiator verifies `recipientBundle` on every path (signature, expiry, `minBundleSeq`, `expectedInboxId`, `expectedIdentity` or explicit `{ tofu: true }`) and checks `sessionState.ad` against `buildAssociatedData(senderIdentity, recipientIdentity)`. While `awaitingFirstReply` and `initCountSent < DEFAULT_MAX_INIT_MESSAGES (4)`, `prepareOutbound` attaches `is_init = true` + `PQXDHHeader` for messages `<= 512 B` padded (`MAX_INIT_INNER_BUCKET`). If an outbound payload while `awaitingFirstReply` exceeds `512 B` padded, `prepareOutbound` rejects with `INVALID_PAYLOAD` and the SDK sends a `<= 512 B` hello init message followed by `is_init = false` content message(s). If no reply arrives within `INIT_HANDSHAKE_TIMEOUT_MS` (`24h`), `prepareOutbound` throws `INIT_HANDSHAKE_TIMEOUT` so the sender re-fetches the bundle and starts a fresh PQXDH re-handshake.
     - **Receiver (`receiveEnvelope` + `PendingNonInitBuffer`):** When a repeated init envelope arrives from the **same authenticated identity** with the **same `init_tag`**, `receiveEnvelope` looks up `{ sessionId, identityHash } = seen_init_cache.getEntry(spk_id, init_tag)` and processes the packet as a normal Double Ratchet message on that existing session (returning `{ kind: "duplicate" }` when proven by `seenEnvelopeIds` or `{ kind: "undecryptable", reason: "stale_or_evicted" }` when `ratchetDecrypt` rejects a stale/evicted counter). If the initial envelope is lost and a non-init envelope (`is_init = false`) arrives before any session exists, `receiveEnvelope` buffers it in `PendingNonInitBuffer` (`MAX_PENDING_NON_INIT_PER_IDENTITY = 16`, `MAX_PENDING_NON_INIT_TOTAL_ENTRIES = 1024`, `MAX_PENDING_NON_INIT_TOTAL_BYTES = 4 MiB`, `PENDING_NON_INIT_TTL_MS = 5 min`, sweeping **all** identities) and returns `{ kind: "needs_handshake", ... }`; once a valid `is_init = true` establishes the session, the receiver immediately drains `PendingNonInitBuffer.drain(identityHash)` and replays buffered packets through `receiveEnvelope` in FIFO order. **Unknown-sender rule:** `needs_handshake` and `quarantined` results from valid-MAC unknown or spoofed senders MUST **never** trigger automatic replies or handshakes; `QuarantineStore` (`MAX_QUARANTINE_ENTRIES = 256`, `MAX_QUARANTINE_UI_NOTIFY_ENTRIES = 1024`, `QUARANTINE_UI_RATE_LIMIT_MS = 60s`) sweeps expired UI timestamps.
   - **Expiry:** When an expired `SPK` is dropped (past `expires_at_ms + 5 min + 96h`), **its entire partition is dropped immediately**.
   - **Cap & Overflow Rule (Reserved Known-Contact Capacity + Unknown Quota, No FIFO Eviction):** Each `spk_id` partition (`MAX_INIT_TAGS_PER_SPK = 25,000`) reserves `RESERVED_KNOWN_CONTACT_INIT_TAGS = 15,000` slots exclusively for known contacts, caps unknown identities at `10,000` total and `MAX_INIT_TAGS_PER_UNKNOWN_IDENTITY_PER_SPK = 8` (`IDENTITY_INIT_QUOTA_EXCEEDED`), and caps known contacts at `1,000` per identity. **When full, new `init_tag` entries MUST BE REJECTED instead of evicting older entries.**
4. **Atomic Responder Entry Point (`receiveEnvelope`), Identity-Tuple Keying (`Orbit-IdentityTupleHash-v1`), & Outward Error Uniformity:**
   - Responder MUST use `receiveEnvelope` (with `completeInitialHandshake` kept internal to `@orbit/core`), passing required `sessionId` and `existingSessions: Map<identityHash, SessionEntry>`, and returning discriminated `{ kind: "message" | "quarantined" | "needs_handshake" | "duplicate" | "undecryptable" | "session_break" }`:
     1. Open sealed box (`openSealedEnvelope`, taking NO pre-open `pinnedSender`), verify `id_binding_sig` and `ss_mac`, and return claimed identity.
     2. Resolve contact strictly by authenticated `(sender_IK_sig, sender_IK_dh, sender_device_id)` — **never** by unauthenticated `sender_inbox_id` (`resolveSealedSenderContact`). If an envelope claims a known contact's `inbox_id` with a different identity, return `{ kind: "quarantined", ... }` (and `openSealedEnvelopeOrThrow` / `receiveEnvelopeOrThrow` throws a single outward `OrbitEnvelopeError` with `code = "ENVELOPE_REJECTED"` and non-enumerable `diagnosticCode` accessed via `getDiagnosticCode()` for local logs) before any expensive `ML-KEM-768` decapsulation, OPK consumption, or replay-cache mutation. UI MUST **never** block or alarm the real contact on an unverified claim, and the client MUST **never** emit error-specific protocol messages over the wire.
     3. Check `seen_init_cache`: if `init_tag` maps to `{ sessionId, identityHash }` from the same authenticated identity, decrypt directly on `existingSessions.get(identityHash)`; if `existingSession?.awaitingFirstReply` is true on a fresh crossing `is_init`, wire glare resolution via `resolveHandshakeGlare` + `createGlareSessionPair`; otherwise verify `checkWritable`.
     4. Derive `SK`, `AD`, `init_tag` via `pqxdhRespond` (using key copies) and initialize responder Double Ratchet + decrypt initial packet AEAD.
     5. **ONLY AFTER AEAD verification succeeds:** commit `{ sessionId, identityHash }` into `seen_init_cache`, delete consumed one-time `OPK` / `PQ_PK_ot` private keys, persist the new session keyed by `identityHash`, and return `{ kind: "message", ... }`. If any step fails, zeroize derived secrets and leave `seen_init_cache`, one-time prekeys, and any existing session **completely untouched**.

### 4.3 Glare (Simultaneous Initial Handshake) Rule
If Alice and Bob simultaneously send `is_init = true` handshakes to each other before either completes:
- Compare canonical `IK_sig_pub` bytes lexicographically (`lexCompare(IK_A_sig_pub, IK_B_sig_pub)`).
- **The peer with the lexicographically smaller `IK_sig_pub` is the canonical initiator.**
- **Dual-Session Retirement & Ownership Rule (rc3):**
  - Both peers **receive** on both the canonical session and the losing concurrent session (`receiveOnGlarePair`), **send** outbound messages exclusively on `pair.canonicalState`, and retire the losing session after `GLARE_RETIRE_TIMEOUT_MS = 60,000 ms` or `GLARE_RETIRE_MAX_MESSAGES = 32` received on the losing session (`createGlareSessionPair`, `pruneGlarePair`).
  - **Delayed crossing init:** Track the latest authenticated peer payload timestamp on the canonical session. If a fresh init arrives with a strictly older authenticated payload timestamp, retain the healthy canonical session and receive the init on a bounded losing branch. Compare timestamps only from the same authenticated peer. A session marked for resync still accepts a fresh authenticated init as its replacement. The ratchet counter checks and wire encoding are unchanged.
  - **Persistence & Zeroization Ownership:** When `receiveEnvelope` returns `{ glarePair }`, the SDK caller **MUST** persist both `glarePair.canonicalState` and `glarePair.losingState` atomically in the session store (via `commitRatchetTransitionAsync`) **before** zeroizing any replaced/superseded state. `pruneGlarePair` is pure and returns `{ pair, retiredStates }`: the SDK caller **MUST** persist the pruned `pair` (with `losingState: null`) first, and **only after** persistence commits, call `zeroizeRatchetState(state)` on every entry in `retiredStates`. If the client crashes between persisting `pair` and zeroizing `retiredStates`, re-loading the persisted `pair` sees `losingState: null` and never re-uses the retired state.

---

## 5. Double Ratchet (`XChaCha20-Poly1305`) & Session-Break Recovery

1. **KDFs:**
   - `KDF_RK(rk, dh_out)` -> `HKDF-SHA-256(salt = rk, ikm = dh_out, info = lp("Orbit-DR-Root-v1") || protocol_version || suite_id)` (`64 B` split `[0..32]` / `[32..64]`).
   - `KDF_CK(ck)` -> `new_ck = HMAC-SHA-256(ck, 0x01 || "Orbit-DR-Chain-v1")`, `mk = HMAC-SHA-256(ck, 0x02 || "Orbit-DR-Msg-v1")`.
2. **AEAD & Header:**
   - `Header = dh_pub (32 B) || pn (u32) || n (u32)` (`40 B`). Random `24 B` nonce per message.
   - `AAD = "Orbit-DR-AAD-v1" || AD || Header`. Seal/open via `XChaCha20-Poly1305`.
3. **State Safety & Explicit Defect Fixes:**
   - **Copy-on-Decrypt:** Clone state before decrypting; commit updated state ONLY on AEAD success.
   - **Initial `pn > 0` guard:** If `state.DHr === null || state.CKr === null` (no receiving chain exists yet), reject `pn > 0` cleanly rather than invoking `KDF_CK(null)`.
   - **Stale Counter Rejection:** If `dh_pub == state.DHr` and `n < state.Nr` and `(dh_pub, n)` is absent from `MKSKIPPED` -> reject explicitly (`STALE_OR_REPLAYED_COUNTER`).
   - **Skipped Key Bounds:** `MAX_SKIP_PER_CALL = 100`, `MAX_SKIPPED_GLOBAL = 1,000` (deterministic oldest-inserted eviction), `SKIPPED_KEY_TTL_MS = 7d`.
   - **Gap Exceeding Skip Limits -> Explicit `SESSION_BREAK` + `needsResync` (Never Destroy Healthy State on Unauthenticated Input):**
     If an incoming message's gap `n - Nr > MAX_SKIP_PER_CALL (100)` or `pn - Nr > MAX_SKIP_PER_CALL`:
     - **An unauthenticated counter gap MUST NEVER destroy or overwrite the active ratchet session!** (Protects against forged-header DoS).
     - Keep all existing ratchet keys (`RK`, `DHs`, `DHr`, `CKs`, `CKr`, `MKSKIPPED`) intact; set **`needsResync = true`** on the session metadata and throw/emit **`SESSION_BREAK`** containing context metadata (`expectedNr`, `receivedN`, `receivedPn`). `ratchetDecrypt` MUST preserve `needsResync = true` across subsequent decrypts on that session; `needsResync` is cleared **only** when an authenticated new PQXDH session replaces the state.
     - UI surfaces a visible system notice (*"Some earlier messages could not be recovered (exceeded skip window or expired on relay). Re-establishing encrypted session..."*) and initiates a fresh PQXDH re-handshake; the old session is replaced **only** once an authenticated new PQXDH session completes AEAD verification.
   - **Transactional State Lifecycle Contract (`persist -> send -> zeroizeOld`, required for `@orbit/client-sdk`):**
     1. Compute `nextState` via copy-on-encrypt / copy-on-decrypt without mutating `currentState`.
     2. **Persist `nextState`** to durable encrypted storage **before** transmitting the wire packet (for send) or returning decrypted plaintext (for receive) using `commitRatchetTransitionAsync` (`await` async persistence). If persistence rejects/throws or crashes before persistence commits, `currentState` remains intact and `nextState` is zeroized/discarded.
     3. **Zeroize** superseded secret buffers in `currentState` **only after** `persist(nextState)` succeeds.
   - **Caller Nonce & State Validation:** Public `ratchetEncrypt` / `sealEnvelope` APIs MUST NOT accept caller-supplied nonces (CSPRNG only; deterministic test RNG lives in `@orbit/core/testing`). `decodeRatchetState` MUST invoke `assertRatchetInvariants` (verifying `X25519.getPublicKey(DHsPriv) == DHsPub`, valid `DHr`/`CKs`/`CKr` combinations, non-negative `Nr`/`Ns`/`PN`, `DHr === null => CKr === null && Nr === 0 && PN === 0`, and skipped-key timestamps within `nowMs + CLOCK_SKEW_TOLERANCE_MS`) and wipe all partially decoded secrets on any parse or invariant failure.
   - **Canonical Binary State Serialization:** Versioned magic (`"ORBS" || u8 version`), length-prefixed encoding, `needs_resync (u8)` flag, strict parser checks, best-effort `.fill(0)` key scrubbing.

---

## 6. Safety Numbers & TOFU Pinning

- Contacts are keyed strictly by their authenticated `(IK_sig || IK_dh || device_id)` tuple, never by claimed `sender_inbox_id` (`resolveSealedSenderContact`).
- Sort `(IK_sig || IK_dh || device_id)` tuples lexicographically so both peers get identical ordering.
- Iterate `SHA-512` **`5,200` times**: `h_0 = SHA-512("Orbit-SafetyNum-v1" || suite_id || tuple1 || tuple2)`, `h_i = SHA-512(h_{i-1} || tuple1 || tuple2)` (`i = 1..5199`).
- Format first `60` bytes of `h_5199` as `12` groups of `5` decimal digits (`mod 100000`, zero-padded). QR encodes binary `protocol_version || suite_id || self_tuple || self_inbox_id || peer_tuple || peer_inbox_id`.

---

## 7. Sealed Sender (Rotating `EPK_env` + Static-DH `ss_mac` — ADR 0002 & ADR 0003)

- **Core `SealedEnvelope` Wire Format (Single Source of Truth: Relay `SEND` Frame Carries Token & PoW):**
  `protocol_version (u8 = 0x01) || envelope_id (16 B) || dest_inbox_id (16 B) || epk_id (u32, 4 B) || EK_ss_pub (32 B) || nonce (24 B) || sealed_ciphertext_len (u32, 4 B) || sealed_ciphertext`
  (Relay `token_type`, `token`, and `pow_nonce` live exclusively in the outer `@orbit/relay-protocol` `SEND` frame; `@orbit/core` does not duplicate or transport them).
- **Inner Sealed Box Construction & Outer Bucket Padding:**
  1. Generate CSPRNG single-use `EK_ss` (`X25519`, `32 B`).
  2. Derive `k_ss = HKDF-SHA-256(salt=0^32, ikm=X25519(EK_ss_priv, EPK_env_B_pub), info=lp("Orbit-SealedSender-v1") || suite_id || dest_inbox_id || epk_id (4 B) || EK_ss_pub)` using recipient's **rotating `EPK_env`**, NOT long-term `IK_B_dh`.
  3. Compute static-DH MAC key and tag ([ADR 0003](../adr/0003-sealed-sender-sig-vs-static-dh-mac.md) Option B):
     - `k_static = X25519(IK_A_dh_priv, IK_B_dh_pub)` (reject all-zero).
     - `k_mac = HKDF-SHA-256(salt = k_static, ikm = EK_ss_pub, info = lp("Orbit-SS-MAC-v1") || protocol_version (1B) || suite_id (2B) || IK_A_sig (32B) || IK_A_dh (32B) || device_id_A (4B) || IK_B_sig (32B) || IK_B_dh (32B) || device_id_B (4B))` (note: static DH `k_static` is passed as the HKDF **salt**, with ephemeral `EK_ss_pub` as **ikm**).
     - `ss_mac (32 B) = HMAC-SHA-256(k_mac, lp("Orbit-SS-MacTag-v1") || dest_inbox_id || envelope_id || epk_id || EK_ss_pub || sender_inbox_id || sender_IK_sig || sender_IK_dh || sender_device_id || sender_id_binding_sig || is_init || [PQXDHHeader] || inner_ratchet_packet)`.
  4. Build `RawSealedPlaintext = sender_inbox_id (16 B) || sender_IK_sig (32 B) || sender_IK_dh (32 B) || sender_device_id (4 B) || sender_id_binding_sig (64 B) || ss_mac (32 B) || is_init (u8) || [PQXDHHeader] || inner_ratchet_packet`.
     - Recipient opens the sealed box, verifies `sender_id_binding_sig` and `ss_mac`, and then resolves contact pinning via `resolveSealedSenderContact` (quarantining claimed-inbox spoofing as `"unverified_claim"`) **before** running any expensive `ML-KEM-768` decapsulation or Double Ratchet operations.
     - **Tradeoff ([ADR 0003](../adr/0003-sealed-sender-sig-vs-static-dh-mac.md)):** The sealed layer creates no third-party-verifiable proof of authorship; however, compromise of the recipient's `IK_dh` private key enables forging the Sealed Sender MAC *toward that recipient* (though NOT forging the PQXDH handshake or Double Ratchet).
  5. **Outer Sealed-Box Padding (Hides `is_init` vs Normal Size Difference):** Frame `u32_len (4 B) || RawSealedPlaintext || 0x00*` into fixed outer plaintext buckets: **`2048 B`, `4096 B`, `8192 B`, and multiples of `4096 B` (`<= 69632 B`)**. To prevent `is_init = true` envelopes from ever spilling past `2048 B`, the initial message's inner plaintext bucket is capped at **`512 B`** (`MAX_INIT_INNER_BUCKET = 512`), ensuring `RawSealedPlaintext` (`<= 1,924 B`) always lands in the **`2048 B` outer bucket**. Messages whose first payload exceeds `512 B` padded must be sent as a `<= 512 B` init envelope plus follow-up normal ratchet message(s).
     - **Residual Size Leaks Documented:** Normal messages exceeding `2044 B` `RawSealedPlaintext` spill into `4096 B` (or higher `4096 B` multiples); splitting an oversized initial message leaks a 2-packet burst; `epk_id` still leaks the 7-day key epoch; and traffic burst timing is unpadded unless opt-in jitter is enabled.
  6. Encrypt the padded outer plaintext with `XChaCha20-Poly1305` (`24 B` CSPRNG nonce, `AAD = protocol_version || dest_inbox_id || epk_id || EK_ss_pub`).
  7. Wire `sealed_box_bytes = EK_ss_pub (32 B) || nonce (24 B) || sealed_ciphertext`.
- **Windowed Exposure & Cost ([ADR 0002](../adr/0002-no-header-encryption-rely-on-sealed-sender.md)):** Once an `EPK_env` expires (`7d` active + `7d` grace) and its private key is zeroed, captured outer envelopes from that window remain un-decryptable even if long-term `IK_dh` / seed is later compromised. Cost: `epk_id` reveals the 7-day key epoch in relay wire headers, clients must refresh bundles every `<= 7d`, and an envelope delayed offline >`14d` beyond the grace period fails outer decryption cleanly (caught as expired/unrecoverable).

---

## 8. Padding, E2E Delivery Receipts (User Setting), Sender Outbox & Restart Semantics

### 8.1 Padding
Inner Double Ratchet plaintext is framed `u16_len || inner_payload || 0x00*` into fixed buckets: `256 B`, `512 B`, `1024 B`, `2048 B`, `4096 B`, and multiples of `4096 B` (`<= 65536 B`). Initial messages (`is_init = true`) are capped at the `512 B` inner bucket (`MAX_INIT_INNER_BUCKET = 512`) so the outer sealed box never exceeds `2048 B` (`SEALED_INIT_OUTER_BUCKET`); `@orbit/core` throws `INVALID_PAYLOAD` if an oversized init envelope is built. At the SDK level, if the user's first message exceeds `512 B` padded, `@orbit/client-sdk` sends a short `<= 512 B` handshake init message followed by the content message(s) (`is_init = false`). Optional send jitter (`flags` bit 0) is opt-in only.

### 8.2 Inner Payload Types & Optional Delivery Receipts

The browser shows Queued after the encrypted envelope and ratchet transition are committed to the local vault. Accepted denotes a matching relay acceptance ACK. Delivered denotes a matching end-to-end receipt authenticated as the pinned recipient. It does not indicate that the recipient read the message. A receipt can arrive before the sender processes the relay ACK, so the displayed state never moves backward. On reconnect the browser retries retained envelopes without re-encrypting them. An OWNER close with code 4001 stops automatic reconnect.
`inner_payload` starts with `payload_type (u8) || sent_ts_ms (u64)`:
- `0x01` (`TEXT`): `text_len (u32) || utf8_bytes`.
- `0x02` (`DELIVERY_RECEIPT`): `target_envelope_id (16 B)`.
  - **User Setting:** Sending `0x02` receipts is controlled by `sendDeliveryReceipts: boolean` (user toggle in Settings; receipt envelopes MUST NEVER trigger another receipt).
  - **Metadata Tradeoff:** When enabled, decrypting a message sends a `256 B`-padded sealed response envelope back, which can expose near-real-time decryption timing correlation to the relay/peer if traffic analysis is performed. When disabled, recipients hide decryption timing while senders see only `Sent` (relay receipt).
  - **No read receipts in v1.**
- `0x03` (`EPK_UPDATE`): signed in-band rotating envelope-key record (`Orbit-EpkUpdate-v1`: `inbox_id (16 B) || epk_id (u32) || epk_pub (32 B) || expires_at_ms (u64) || record_seq (u64) || sig (64 B)`), sent on every `EPK_env` rotation and with each reply.
- `0x04` (`MEDIA_REF`, reserved P8): chunked `XChaCha20-Poly1305` blob reference fields.
- `0x05` (`INLINE_FILE`, local beta): `name_len (u16) || utf8_name || content_len (u32) || content`. One encrypted envelope carries at most 32 KiB of file bytes, including empty files. The filename is 1–255 UTF-8 bytes, with no path separators, control characters or bidirectional formatting controls. Decoders reject invalid UTF-8, length violations and trailing bytes. Older clients reject this unknown payload type. Upgraded web clients can return the same optional delivery confirmation as for text.
- `0x06` (`FILE_PART`, local beta): `transfer_id (16 random bytes) || total_bytes (u32) || part_index (u16, zero-based) || name_len (u16) || utf8_name || content_len (u32) || content`. Files larger than 32 KiB and up to 2 MiB use 60 KiB parts except for the exact final remainder. Each part repeats the filename and total and uses the existing authenticated and encrypted message path. Filename rules match INLINE_FILE. Decoders reject invalid bounds, indexes, lengths and trailing bytes. Older clients reject this type. Parts do not request delivery receipts.

The web client assembles parts in RAM in any order, scoped to the verified contact, authenticated session and transfer ID. It displays only completed files. Partial transfers expire after ten minutes, with up to four globally. Local wipe clears partial and completed files and revokes preview URLs. Sender wipe stops further preparation. Previously queued encrypted envelopes follow normal delivery and expiry. Copies saved outside Orbit remain. The relay can observe the padded envelope sizes and count.

  The browser keeps the decoded attachment in the open local transcript. Closing that chat removes its preview and bytes from application state. Saved copies and the other participant's transcript remain under their owners' control. Queued encrypted envelopes follow the existing retry and expiry rules. Filenames and file bodies are excluded from outbox delivery metadata and vault backups.

The web beta sends a voice note as an `INLINE_FILE` named `orbit-voice-note.webm`, with WebM/Opus audio and the same 32 KiB limit. This name is a playback hint; it makes no claim about how the sender obtained the audio. Older attachment clients can receive the file. Playback requires a user action. The local transcript wipe also stops playback and releases the player's local URL.

### 8.3 Sender Outbox, Delivery States & Relay Loss Semantics
- **Distinct Protocol/UI States:**
  1. **`Sending`:** Held in sender's **memory-only outbox** (not in Tier 2 disk history unless vault opt-in); retries automatically on network failure / missing `RELAY_ACCEPT_ACK` using capped exponential backoff + jitter.
  2. **`Sent`:** Relay returned `RELAY_ACCEPT_ACK(envelope_id)`. **Outbox retry stops permanently on `Sent`**, strictly decoupled from optional `DELIVERY_RECEIPT`s!
  3. **`Delivered`:** Sender decrypted E2E `0x02` `DELIVERY_RECEIPT(target_envelope_id)` (shown when peer has receipts enabled).
- **Queue Bounds (`72h` TTL, `1,000` msgs, `16 MiB` per inbox, configurable) & Restart Behaviour:**
  - On `SIGTERM`, relay rejects new `SEND`s (`RETRY_LATER`), drains active WebSockets (`DELIVER` -> `DELIVER_ACK`) for up to `15s`, and exits cleanly.
  - Because queues are RAM-only (no Redis RDB/AOF), **un-delivered envelopes are permanently dropped on relay/Redis restart, `72h` expiry, or inbox overflow (`QUEUE_FULL`)**.
  - **UI Wording Requirements:**
    - On `QUEUE_FULL`: *"Recipient's offline queue is full; your message wasn't accepted by the relay. Retry later."* (stays in retryable outbox / explicit failed state).
    - On `Sent` without `Delivered` / expired TTL hint: *"Accepted by relay (RAM-only). Unread offline messages expire after 72 hours or if the relay restarts."*

---

## 9. Traceability Matrix: All 14 Old-Design Review Findings -> Spec & Planned Tests

| # | Legacy Defect (`learning/legacy-client-crypto` / `legacy/backend-v1`) | Addressed in Spec Section | Planned Failing-First Test Name (`P2` / `P3`) |
|---|---|---|---|
| **1** | No identity pinning; new initial message silently replaces session | §4.1 #1, §4.2 #3, §6 | `pqxdh_blocks_changed_identity_key_until_verified` |
| **2** | Replay of initial message without OPK rolls back session | §4.2 #2 | `pqxdh_rejects_replayed_initial_message_even_without_opk` |
| **3** | Identities not bound into KDF / Associated Data | §4.1 #4, §5 #2 | `pqxdh_and_ratchet_fail_aead_if_sender_or_receiver_identity_swapped` |
| **4** | Signing key unbound to identity key; `sigKey \|\| ik` fallback | §2.1, §3.2 | `bundle_rejects_missing_or_unbound_id_binding_signature` |
| **5** | JSON used as authenticated data | §1 #1, §4.1 #4, §5 #2 | `binary_codec_zero_json_and_canonical_aad_vector_match` |
| **6** | Ratchet state mutated before AEAD verification succeeds | §5 #3 | `ratchet_state_unchanged_on_tampered_ciphertext_or_header` |
| **7** | Crash when first received message has `pn > 0` and `CKr == null` | §5 #3 | `ratchet_handles_initial_message_with_nonzero_pn_without_crash` |
| **8** | Stale counters (`n < Nr`) not rejected; unbounded `MKSKIPPED` | §5 #3 | `ratchet_rejects_stale_counter_and_evicts_skipped_keys_at_global_cap` |
| **9** | Ratchet private keys created `extractable: true` despite comments | §2.2, §5 #3 | `core_zeroizes_ephemeral_and_chain_key_buffers_after_step` |
| **10** | No SPK rotation schedule; no last-resort prekey | §3.1, §4.1 #2 | `bundle_enforces_spk_expiry_retains_prev_and_uses_last_resort_pq` |
| **11** | `GET /api/prekeys/bundle/:userId` lets anyone drain OPKs | §3.3 | `directory_denies_unauthenticated_prekey_fetch_and_rate_limits_opks` (P3) |
| **12** | Hybrid KEM silently downgraded to classical on failure | §4.1 #2 | `pqxdh_fails_closed_on_mlkem_error_never_falls_back_classical` |
| **13** | Soft sealed sender used an HMAC token the server never had | §7 | `sealed_sender_hides_sender_and_verifies_inner_ed25519_sig` |
| **14** | Short 4-digit device-link SAS without commitment | `KNOWN_ISSUES.md` §3 | *Deferred to post-v1 multi-device design (`device_id = 1` in v1)* |
