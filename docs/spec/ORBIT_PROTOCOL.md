# Orbit Wire & Cryptographic Protocol Specification (`ORBIT_PROTOCOL.md`)

- **Version:** `0x01` (`ORBIT_PROTO_V1`)
- **Status:** **P1 DRAFT FOR GATE REVIEW** (authoritative before Phase P2 `@orbit/core` and Phase P3 `@orbit/relay`)
- **Cryptographic Suite (`suite_id = 0x0001`):** `X25519 + ML-KEM-768 + Ed25519 + HKDF-SHA-256 + XChaCha20-Poly1305` ([ADR 0001](../adr/0001-cryptographic-primitives-and-protocol.md), [ADR 0002](../adr/0002-no-header-encryption-rely-on-sealed-sender.md))
- **Reference Specifications:** Signal X3DH, Signal PQXDH, Signal Double Ratchet, NIST FIPS 203 (`ML-KEM-768`), RFC 7748, RFC 8032, RFC 5869, RFC 8439 / `draft-irtf-cfrg-xchacha`.

---

## 1. Conventions, Reserved Fields & Canonical Binary Encoding

1. **No JSON in authenticated, signed, or hashed data:** Every protocol signature, HKDF input/info, hash, AEAD `AAD`, and wire frame MUST use canonical big-endian binary encoding with explicit fixed sizes or `u16`/`u32` byte-length prefixes.
2. **Integers:** Big-endian unsigned integers: `u8` (1B), `u16` (2B), `u32` (4B), `u64` (8B).
3. **Reserved Constants (v1):**
   - `protocol_version: u8 = 0x01`
   - `suite_id: u16 = 0x0001` (`ORBIT_PQXDH_X25519_MLKEM768_ED25519_XCHACHA20POLY1305`)
   - `device_id: u32 = 0x00000001` (v1 supports a single active device per identity; `device_id` is encoded in every identity binding, bundle, AAD, and sealed envelope so multi-device later requires zero wire redesign).
4. **Strict Rejection:** Unknown `protocol_version`, unsupported `suite_id`, non-zero unknown critical flags, trailing unparsed bytes, or invalid public-key encodings (e.g., all-zero `X25519` shared secret) MUST fail closed immediately.

---

## 2. Identity, Cross-Signing & Seed-Derived Recovery (**ASK ME BEFORE FINALIZING**)

### 2.1 Identity Key Structure
Each user device holds:
- **`IK_sig` (`Ed25519` private/public, `32 B` pub):** Signs identity binding, prekey bundles, and sealed-sender envelopes.
- **`IK_dh` (`X25519` private/public, `32 B` pub):** Diffie-Hellman identity key used in PQXDH (`DH1`, `DH2`) and Sealed Sender outer decryption.
- **Cross-Signature Binding (`id_binding_sig`, `64 B`):** `Ed25519.Sign(IK_sig_priv, "Orbit-IdBind-v1" || protocol_version || suite_id || device_id || IK_sig_pub || IK_dh_pub)`. Every verifier MUST reject a bundle or initial message whose `id_binding_sig` fails, preventing key substitution or legacy `sigKey || ik` confusion.
- **Routing Credentials:**
  - `inbox_id` (`16 B`, 128-bit public routing ID; displayed with checksum encoding in UI).
  - `receive_secret` (`32 B`, 256-bit secret kept client-side only). Key Directory stores `HMAC/SHA-256("Orbit-RecvSecret-v1" || inbox_id || receive_secret)`.

### 2.2 Seed-Derived Identity Options & Tradeoffs (**ASK ME AT P1 GATE BEFORE FINALIZING**)
Because **v1 has zero server-side key/history backups**, the identity is derived from a high-entropy seed shown once as a recovery phrase (plus optional local encrypted export of contacts/history). Restoring from seed recovers the **same long-term identity keys (`IK_sig`, `IK_dh`) so contacts keep matching Safety Numbers**, while old Double Ratchet sessions are discarded and re-handshaked automatically under the pinned identity.

| Dimension | Option A: Pure BIP-39 24-Word Seed (256-bit) -> Domain-Separated HKDF | Option B: 12-Word (128-bit) or 24-Word Seed + Optional Argon2id Passphrase ("25th word") | Option C: Seed Derives `IK_sig`/`IK_dh` Only vs. Also Deriving `inbox_id` + `receive_secret` |
| :--- | :--- | :--- | :--- |
| **Mechanism** | Generate 256-bit CSPRNG `master_seed`; encode as 24 BIP-39 words (with SHA-256 checksum); derive `IK_sig`, `IK_dh`, `inbox_id`, `receive_secret` via `HKDF-SHA-256(salt=0^32, ikm=master_seed, info=...)`. | Derive `master_seed = PBKDF2/Argon2id(mnemonic, "orbit-seed-v1" \|\| optional_passphrase)`. | **Sub-option C1 (Derive Inbox Too):** Restore reclaims the *exact same* `inbox_id` and `receive_secret` and uploads a fresh prekey bundle. **Sub-option C2 (Fresh Inbox on Restore):** Contacts know `IK_sig` stays same, but must learn a new `inbox_id`. |
| **Tradeoffs** | **Pros:** Fast, deterministic, zero Argon2 tuning variance across devices, full 256-bit entropy.<br>**Cons:** Anyone who reads the 24 words gets total identity compromise immediately. | **Pros:** Optional 25th passphrase protects against someone photographing the 24 words; 12 words easier to write down.<br>**Cons:** 128-bit entropy reduces PQ margin (Grover -> 64-bit search if weak? No, brute-forcing mnemonic entropy; 256-bit safer against multi-target). User forgetting optional passphrase loses identity. | **C1 Pros:** Existing contacts keep routing to the same `inbox_id` seamlessly on restore.<br>**C1 Cons:** Seed compromise lets attacker take over live `inbox_id` auth unless rotated.<br>**C2 Cons:** Without server contact list, contacts cannot find your new `inbox_id` automatically! **C1 strongly preferred if seed recovery preserves reachability.** |

### 2.3 Mandatory Seed-Compromise Security Implications
Users MUST be warned before displaying/exporting the recovery phrase:
1. **Identity Impersonation:** With `IK_sig`, an attacker can forge new PQXDH bundles, sign messages, and impersonate the user on new sessions.
2. **Inbox Hijack (if `receive_secret` derived from seed):** Attacker can authenticate as `inbox_id`, drain queued messages from RAM, and publish forged prekeys.
3. **Past Outer Sealed-Sender Exposure (`IK_dh`):** If an attacker recorded past relay traffic and later steals the seed (`IK_dh`), they can unwrap past Sealed Sender outer envelopes targeting this user to learn **sender identities and ratchet headers (`dh`, `n`, `pn`)** ([ADR 0002](../adr/0002-no-header-encryption-rely-on-sealed-sender.md)).
4. **What Remains Protected:** **Past message plaintext bodies remain unreadable** (protected by Double Ratchet Forward Secrecy and consumed OPKs), assuming the attacker did not also steal the device's active ratchet session state / exported Vault.

---

## 3. Prekey Bundles & Key Directory Rules

### 3.1 Prekey Inventory Per Registered Inbox
1. **`SPK` (`X25519`, `32 B` + `spk_id: u32`):** Medium-term signed prekey.
   - **Rotation schedule:** Client uploads a new `SPK` every **7 days** (configurable, max expiry **30 days**).
   - **Previous-SPK retention window:** Client keeps the *previous* `SPK` private key locally for **7 days** after rotation to decrypt delayed/in-flight initial messages, then zeroes and deletes it.
2. **`OPK` pool (`X25519`, `32 B` each + `opk_id: u32`):** Initial upload **64 keys**; replenish threshold **`< 16`** remaining; server rejects duplicate `opk_id`s per inbox.
3. **`PQ_PK_lr` (`ML-KEM-768` Encapsulation Key, `1184 B` + `pq_lr_id: u32`):** Mandatory **signed last-resort ML-KEM-768 prekey** (rotated with `SPK` every **7 days**, retained **7 days** after rotation). Ensures hybrid PQ handshake works even when one-time prekeys are temporarily exhausted.
4. **`PQ_PK_ot` pool (`ML-KEM-768` Encapsulation Key, `1184 B` each + `pq_ot_id: u32`):** Optional one-time ML-KEM-768 prekeys uploaded in batches (e.g. `16–32` keys); consumed atomically alongside or independently of `OPK`.

### 3.2 Canonical Bundle Encoding & Signature
`BundleAuthBytes`:
```text
"Orbit-Bundle-v1" (15 B)
|| protocol_version (1 B)
|| suite_id (2 B)
|| device_id (4 B)
|| IK_sig_pub (32 B)
|| IK_dh_pub (32 B)
|| id_binding_sig (64 B)
|| spk_id (4 B) || SPK_pub (32 B)
|| pq_lr_id (4 B) || PQ_PK_lr (1184 B)
|| issued_at_ms (8 B, u64)
|| expires_at_ms (8 B, u64)
```
Signed as `bundle_sig = Ed25519.Sign(IK_sig_priv, BundleAuthBytes)`. Individual one-time `OPK` / `PQ_PK_ot` batches are signed identically with `"Orbit-PrekeyBatch-v1" || inbox_id || count || [id || pub]...` so a compromised directory cannot swap in rogue one-time keys.

### 3.3 Directory Fetch & Anti-Drain Rules
- Fetching `/prekeys/:inbox_id` **MUST present a valid `delivery_token` OR (`request_token` + PoW solution)** authorized for that inbox. Unauthenticated or arbitrary cross-user bundle draining is rejected.
- Server enforces **per-token + per-target** OPK pop rate limits and executes OPK + `PQ_PK_ot` pop **atomically** (single SQL `DELETE ... RETURNING` / conditional transaction). When one-time keys are empty, server returns `SPK + PQ_PK_lr` only (`has_opk = 0`).

---

## 4. Hybrid PQXDH Handshake (Fail-Closed)

### 4.1 Initiator (Alice -> Bob)
1. **Verify Authenticity & Expiry:** Verify `id_binding_sig` and `bundle_sig` under Bob's `IK_sig_pub`; if contact is already pinned, verify `IK_sig_pub` & `IK_dh_pub` match pinned keys (otherwise hard-block `KEY_CHANGED`). Check `current_time <= expires_at_ms` (allowing documented `±5 min` skew budget in GAPS).
2. **Ephemeral Keys & KEM Encapsulation:**
   - Generate ephemeral `EK_A` (`X25519`, `32 B`).
   - Select `PQ_PK_B` = `PQ_PK_ot` if present, else `PQ_PK_lr` (and `pq_is_onetime` flag + `pq_key_id`).
   - Run `(ct_kem, ss_kem) = ML-KEM-768.Encap(PQ_PK_B)`. (`ct_kem` = `1088 B`, `ss_kem` = `32 B`). **FAIL CLOSED:** Any validation/encap error aborts handshake immediately — **zero classical-only fallback**.
3. **DH Calculations & Input Key Material (`IKM`):**
   - `DH1 = X25519(IK_A_dh_priv, SPK_B_pub)` (`32 B`)
   - `DH2 = X25519(EK_A_priv, IK_B_dh_pub)` (`32 B`)
   - `DH3 = X25519(EK_A_priv, SPK_B_pub)` (`32 B`)
   - `DH4 = X25519(EK_A_priv, OPK_B_pub)` (`32 B`, included iff `has_opk == 1`)
   - Reject if any DH result is the all-zero low-order point!
   - Prefix `F_32 = 0xFF^32` (32 bytes of `0xFF`, domain separation per Signal spec).
   - `IKM = F_32 || DH1 || DH2 || DH3 || (has_opk ? DH4 : empty) || ss_kem`.
4. **Transcript Hash & Session Key Derivation:**
   - `H_t = SHA-256("Orbit-PQXDH-Transcript-v1" || protocol_version || suite_id || IK_A_sig || IK_A_dh || device_id_A || IK_B_sig || IK_B_dh || device_id_B || spk_id || pq_key_id || opk_flag || (has_opk ? opk_id : empty) || EK_A_pub || ct_kem)`.
   - `SK (32 B) = HKDF-SHA-256(salt = 0x00^32, ikm = IKM, info = "Orbit-PQXDH-v1" || suite_id || H_t)`.
   - Overwrite `DH1..DH4`, `ss_kem`, `IKM`, `EK_A_priv` views with zeros immediately.
5. **Associated Data (`AD`):**
   - `AD = "Orbit-AD-v1" || protocol_version || suite_id || IK_A_sig || IK_A_dh || device_id_A || IK_B_sig || IK_B_dh || device_id_B`.
   - `AD` is permanently stored in session state and prepended to **every** Double Ratchet `AAD` for the life of the session.

### 4.2 Responder (Bob) Replay Protection & Session Reset Rules
1. **Initial Message Header (`PQXDHHeader`):** Fixed binary `(protocol_version, suite_id, spk_id, opk_flag, [opk_id], pq_onetime_flag, pq_key_id, EK_A_pub (32 B), ct_kem (1088 B))`.
2. **Replay Cache (`seen_init_cache`):** Bob computes `init_tag = SHA-256(IK_A_dh || EK_A_pub || ct_kem)`. Before accepting an initial message, Bob checks `seen_init_cache` (bounded LRU max **`50,000`** entries across contacts, TTL **`14 days`** matching max `SPK` + retention lifetime).
   - If `init_tag` was already seen -> **REJECT (`INITIAL_REPLAY_DETECTED`)**, even when no OPK was used!
   - Commit `init_tag` + consumed OPK/`PQ_PK_ot` deletion **only after** the enclosed first Double Ratchet message verifies AEAD!
3. **Contact Key Pinning & Session Reset:**
   - Unknown sender (in Requests mode): accept as unverified TOFU request (`verified = false`).
   - Pinned sender with **different `IK_sig` or `IK_dh`**: **HARD BLOCK (`KEY_CHANGED`)** — discard/quarantine state change and trigger "Safety number changed" interruption.
   - Pinned sender with **matching `IK_sig`/`IK_dh`**, non-replayed `init_tag`, and valid inner AEAD decryption: accept re-key, replace old session only on AEAD success, and emit visible `"session_reset"` system event in conversation.

---

## 5. Double Ratchet (`XChaCha20-Poly1305`)

Follows the Signal Double Ratchet state machine with these exact Orbit parameters:
1. **Key Derivation Functions:**
   - `KDF_RK(rk: 32B, dh_out: 32B) -> (new_rk: 32B, ck: 32B)`:
     `HKDF-SHA-256(salt = rk, ikm = dh_out, info = "Orbit-DR-Root-v1" || protocol_version || suite_id)` -> `64 B` split `[0..32]` / `[32..64]`.
   - `KDF_CK(ck: 32B) -> (new_ck: 32B, mk: 32B)`:
     `new_ck = HMAC-SHA-256(key = ck, msg = 0x01 || "Orbit-DR-Chain-v1")`, `mk = HMAC-SHA-256(key = ck, msg = 0x02 || "Orbit-DR-Msg-v1")`.
2. **Message AEAD & Header:**
   - `Header = dh_pub (32 B X25519) || pn (u32, 4 B) || n (u32, 4 B)` (total `40 B`).
   - Random `nonce` (`24 B` CSPRNG per encryption).
   - `AAD = "Orbit-DR-AAD-v1" || AD || Header`.
   - `ciphertext = XChaCha20-Poly1305.Seal(key = mk, nonce = nonce, plaintext = padded_payload, aad = AAD)` (ciphertext + `16 B` tag).
3. **Critical State-Machine & Security Rules (Fixing Legacy Section 6.8 Bugs):**
   - **Copy-on-Decrypt / Atomic Commit:** `decrypt()` MUST clone session state into a staging copy; perform all DH, KDF, and AEAD checks on the staging copy; and persist/commit the updated session state **ONLY AFTER AEAD tag authentication succeeds**. Forged/corrupted packets MUST leave persisted state and `MKSKIPPED` untouched.
   - **No receiving chain yet (`DHr == null`, `CKr == null`):** Before calling `skipMessageKeys(pn)` on a DH ratchet turn, check `if (state.DHr !== null && state.CKr !== null)`! A first message carrying `pn > 0` MUST NOT pass `null` into `KDF_CK` — reject malformed initial `pn > 0` or handle only existing receiving chain cleanly.
   - **Explicit Stale / Replay Counter Rejection:** If `dh_pub == state.DHr` and `n < state.Nr`, look up `(dh_pub, n)` in `MKSKIPPED`. If absent -> **REJECT explicitly (`STALE_OR_REPLAYED_COUNTER`)** without advancing `CKr`!
   - **Skipped-Key Bounds & Expiry:**
     - `MAX_SKIP_PER_CALL = 100` (single packet gap limit)
     - `MAX_SKIPPED_GLOBAL = 1,000` (total stored skipped keys per session; deterministic FIFO/oldest-inserted eviction when full)
     - `SKIPPED_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000` (7 days; expired entries pruned on load/step).
   - **Canonical State Serialization:** Binary versioned serialization (`magic = "ORBS" || version || ...`) with explicit lengths and checksum/validation on decode. Secrets zeroed best-effort via `.fill(0)` on `Uint8Array` (documenting JS GC constraints honestly).

---

## 6. Safety Numbers & TOFU Pinning

- Both parties sort their tuples `(IK_sig || IK_dh || device_id)` lexicographically so `A` and `B` compute identical output symmetrically.
- Compute `fingerprint = SHA-512` iterated **`5,200`** times:
  - `h_0 = SHA-512("Orbit-SafetyNum-v1" || suite_id || party1_tuple || party2_tuple)`
  - `h_{i} = SHA-512(h_{i-1} || party1_tuple || party2_tuple)` for `i = 1 .. 5199`.
- **Digit Display:** Split first `30` bytes of `h_5199` into `6` chunks of `5` bytes? Or standard `12` chunks of `5` digits from `60` bytes of `SHA-512` (`60 bytes` -> `12 * 5B` chunks mod `100000`, zero-padded `00000–99999` = `60` decimal digits). *(Use `60` bytes of the `64`-byte `SHA-512` output -> `12` groups of `5` digits cleanly!)*
- **QR Payload:** Versioned binary `protocol_version || suite_id || my_tuple || my_inbox_id || expected_peer_tuple || peer_inbox_id` (total verification of both ends).

---

## 7. Sealed Sender (Outer Layer & ADR 0002 Tradeoff)

- **Relay-Visible `SEND` Envelope Shell:**
  `envelope_id (16 B) || dest_inbox_id (16 B) || token_type (u8: 0x01 delivery, 0x02 request) || token (32 B) || pow_nonce (8 B, all-zero if unneeded) || crypto_version (u8 = 0x01) || sealed_box_bytes`
- **Inner Sealed Box Construction:**
  1. Generate single-use ephemeral `EK_ss` (`X25519`, `32 B`).
  2. Derive sealing key `k_ss = HKDF-SHA-256(salt=0^32, ikm=X25519(EK_ss_priv, IK_B_dh_pub), info="Orbit-SealedSender-v1" || suite_id || dest_inbox_id || EK_ss_pub)`.
  3. Sign inner handshake/message binding with sender's identity key:
     `ss_sig = Ed25519.Sign(IK_A_sig_priv, "Orbit-SS-Sig-v1" || dest_inbox_id || envelope_id || EK_ss_pub || inner_ratchet_packet)`.
  4. Encrypt `SealedPlaintext = sender_inbox_id (16 B) || sender_IK_sig (32 B) || sender_IK_dh (32 B) || sender_device_id (4 B) || ss_sig (64 B) || is_init (u8) || [PQXDHHeader] || inner_ratchet_packet` using `XChaCha20-Poly1305` (`24 B` random nonce, `AAD = crypto_version || dest_inbox_id || EK_ss_pub`).
  5. Wire `sealed_box_bytes = EK_ss_pub (32 B) || nonce (24 B) || sealed_ciphertext`.
- **Receiver Verification:** Bob checks `ss_sig` under `sender_IK_sig` and enforces `sender_IK_sig`/`sender_IK_dh` == PQXDH/pinned identity before committing inner decrypt.
- **Residual Leaks:** Relay sees `dest_inbox_id`, `token` hash grouping (mitigated by multi-token rotation in P6), arrival time, and padded bucket length. Per [ADR 0002](../adr/0002-no-header-encryption-rely-on-sealed-sender.md), later compromise of `IK_B_dh` exposes `sender_*` and unencrypted ratchet header (`dh`, `n`, `pn`) on captured outer envelopes, while message bodies stay protected by Double Ratchet FS.

---

## 8. Padding, End-to-End Delivery Receipts, Sender Outbox & Queue Semantics

### 8.1 Padding (`SealedPlaintext` Level)
Before Double Ratchet AEAD encryption, plaintext `inner_payload` is formatted as `u16_len || inner_payload || zero_padding` and padded to the smallest bucket in:
- Buckets: `256 B`, `512 B`, `1024 B`, `2048 B`, `4096 B`, then multiples of `4096 B` up to `MAX_PLAINTEXT_FRAME` (`65536 B`).
- `flags` bit 0 signals metadata-hardening mode; optional opt-in randomized client send jitter (`e.g. 50–500 ms`, default `0 ms`) is deferred cleanly behind user opt-in.

### 8.2 Inner Payload Types, E2E Delivery Receipts & Media Reservation
Inside Double Ratchet plaintext (`inner_payload`):
- `payload_type: u8` + `sent_ts_ms: u64` + body:
  - `0x01` (`TEXT`): `text_len (u32)` + UTF-8 plaintext bytes.
  - `0x02` (`DELIVERY_RECEIPT`): `target_envelope_id (16 B)` — automatically generated by recipient SDK **only after** AEAD decryption + local persistence/display succeeds. Sent back over the E2EE Double Ratchet + Sealed Sender channel (`distinct` from relay `RELAY_ACCEPT_ACK`!).
  - `0x03` (`MEDIA_REF`, reserved for P8): binary encoding of `{ blobId (16B), mediaKey (32B), nonceBase (24B), chunkSize (u32), chunkCount (u32), ciphertextBytes (u64), mimeType, dims, inlineThumb, burn (u8), expiresAtMs (u64) }`.
- **Distinct Delivery States in SDK/UI:**
  1. `Sending`: Envelope built & held in sender's **memory-only outbox** (retry with exponential backoff + jitter until relay returns `RELAY_ACCEPT_ACK` or user/session closes).
  2. `Sent`: Relay returned `RELAY_ACCEPT_ACK(envelope_id)` (envelope accepted into recipient's RAM queue or delivered to live relay socket).
  3. `Delivered`: Sender decrypted peer's end-to-end `DELIVERY_RECEIPT(target_envelope_id)`. *(Zero read receipts in v1.)*

### 8.3 Queue Bounds, Graceful Relay Restart & Loss Semantics
- **Relay Inbox Queue Caps (Configurable defaults):** `72 hours` TTL, max **`1,000` messages**, max **`16 MiB`** total queued ciphertext bytes per inbox. Exceeding caps returns uniform `QUEUE_FULL` error to sender outbox.
- **Graceful Shutdown / Restart:** On `SIGTERM`, relay stops accepting new `SEND` frames (`503/RETRY_LATER`), drains active WebSocket recipients (`DELIVER` -> `DELIVER_ACK`) for up to `15s`, then exits cleanly. Any envelopes still un-delivered in Redis RAM at exit (or crash, or past `72h` TTL) are **permanently lost** because persistence is disabled by Claim C-01.
- **UI & SDK Behaviour + Copy:**
  - If sender outbox hits `QUEUE_FULL`: keep in local retry or surface *"Recipient's inbox is temporarily full; retry when they reconnect."*
  - If a `Sent` message receives no `DELIVERY_RECEIPT` past the TTL window (`> 72h`) or relay reports session/epoch restart hint: show unambiguous status wording — *"Sent to relay, not yet confirmed delivered. Offline messages expire from relay memory after 72 hours or if the relay restarts."*

---

## 9. Traceability Matrix: All 14 Old-Design Review Findings -> Spec & Planned Tests

| # | Legacy Defect (`learning/legacy-client-crypto` / `legacy/backend-v1`) | Addressed in Spec Section | Planned Failing-First Test Name (Phase P2/P3) |
|---|---|---|---|
| **1** | No identity pinning; new initial message silently replaces session | §4.2 #3, §6 | `pqxdh_blocks_changed_identity_key_until_verified` |
| **2** | Replay of initial message without OPK rolls back session | §4.2 #2 | `pqxdh_rejects_replayed_initial_message_even_without_opk` |
| **3** | Identities not bound into KDF / Associated Data | §4.1 #4–#5, §5 #2 | `pqxdh_and_ratchet_fail_aead_if_sender_or_receiver_identity_swapped` |
| **4** | Signing key unbound to identity key; `sigKey \|\| ik` fallback | §2.1, §3.2 | `bundle_rejects_missing_or_unbound_id_binding_signature` |
| **5** | JSON used as authenticated data (canonicalization risk) | §1 #1, §4.1 #5, §5 #2 | `binary_codec_zero_json_and_canonical_aad_vector_match` |
| **6** | Ratchet state mutated before AEAD verification succeeds | §5 #3 (Copy-on-Decrypt) | `ratchet_state_unchanged_on_tampered_ciphertext_or_header` |
| **7** | Crash when first received message has `pn > 0` and `CKr == null` | §5 #3 | `ratchet_handles_initial_message_with_nonzero_pn_without_crash` |
| **8** | Stale counters (`n < Nr`) not rejected; unbounded `MKSKIPPED` | §5 #3 (`STALE_OR_REPLAYED`, caps `100`/`1000`/`7d`) | `ratchet_rejects_stale_counter_and_evicts_skipped_keys_at_global_cap` |
| **9** | Ratchet private keys generated `extractable: true` despite comments | §5 #3 (`Uint8Array` zeroization) | `core_zeroizes_ephemeral_and_chain_key_buffers_after_step` |
| **10** | No SPK rotation schedule; no last-resort prekey | §3.1 (`7d` rot + `7d` prev, `PQ_PK_lr`) | `bundle_enforces_spk_expiry_retains_prev_and_uses_last_resort_pq` |
| **11** | `GET /api/prekeys/bundle/:userId` lets anyone drain OPKs | §3.3 (token auth + rate budget) | `directory_denies_unauthenticated_prekey_fetch_and_rate_limits_opks` (P3) |
| **12** | Hybrid KEM silently downgraded to classical on failure | §4.1 #2 (Fail closed) | `pqxdh_fails_closed_on_mlkem_error_never_falls_back_classical` |
| **13** | Soft sealed sender used an HMAC token the server never had | §7 (per-contact delivery token hash + sealed ECDH/Ed25519 box) | `sealed_sender_hides_sender_and_verifies_inner_ed25519_sig` |
| **14** | Short 4-digit device-link SAS without commitment | Documented in `KNOWN_ISSUES.md` §3 | *Deferred to post-v1 multi-device design (v1 `device_id = 1`)* |
