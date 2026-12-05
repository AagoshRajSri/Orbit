# Orbit Protocol Test, Vector & Verification Plan (`P2–P4`)

> **Scope:** Verification blueprint for [`ORBIT_PROTOCOL.md`](ORBIT_PROTOCOL.md) (no code written until P2/P3/P4).  
> **Rule:** Every P2 defect & security invariant MUST be written as a **failing Vitest test FIRST** before implementing the corresponding module in `packages/core/`.

---

## 1. Test Pyramid Overview

1. **Known-Answer Test Vectors (KAT JSON + Independent Python Cross-Check):**
   - Committed under `packages/core/tests/vectors/orbit_v1_vectors.json`.
   - Generated/cross-checked by an independent Python script (`packages/core/scripts/verify_vectors.py`, using standard `hashlib`/`hmac` + `cryptography`/`kyber-py` or pinned pure-Python reference) that derives identical outputs byte-for-byte from raw inputs without sharing TypeScript code:
     - Canonical binary encoders (`BundleAuthBytes`, `PQXDHHeader`, `AD`, `Header`, `AAD`, `SealedBox`, padding buckets)
     - Identity cross-binding signature (`id_binding_sig`)
     - Bundle Ed25519 signature (`bundle_sig`)
     - Safety Number 5200-round iterated `SHA-512` + 60-digit formatting & QR binary payload
     - PQXDH `DH1..DH4 || ss_kem`, transcript hash `H_t`, and `SK` derivation (both with-OPK and last-resort-PQ-only cases)
     - Double Ratchet `KDF_RK`, `KDF_CK`, `XChaCha20-Poly1305` seal/open (fixed test nonce vectors only — production uses CSPRNG `24 B` nonces)
     - Sealed Sender ECDH + Ed25519 inner signature + `XChaCha20-Poly1305` seal/open.

2. **14 Mandatory Failing-First Regression Tests (Section 6.8 Defect Mapping):**
   - Each test from [`ORBIT_PROTOCOL.md` §9](ORBIT_PROTOCOL.md#9-traceability-matrix-all-14-old-design-review-findings---spec--planned-tests) is committed failing in the first P2 test commit, then turned green as modules land:
     1. `pqxdh_blocks_changed_identity_key_until_verified`
     2. `pqxdh_rejects_replayed_initial_message_even_without_opk`
     3. `pqxdh_and_ratchet_fail_aead_if_sender_or_receiver_identity_swapped`
     4. `bundle_rejects_missing_or_unbound_id_binding_signature`
     5. `binary_codec_zero_json_and_canonical_aad_vector_match`
     6. `ratchet_state_unchanged_on_tampered_ciphertext_or_header`
     7. `ratchet_handles_initial_message_with_nonzero_pn_without_crash`
     8. `ratchet_rejects_stale_counter_and_evicts_skipped_keys_at_global_cap` (`100` per-call, `1,000` global FIFO, `7d` TTL expiry)
     9. `core_zeroizes_ephemeral_and_chain_key_buffers_after_step`
     10. `bundle_enforces_spk_expiry_retains_prev_and_uses_last_resort_pq` (`7d` rotation + `7d` prev SPK retention)
     11. `directory_denies_unauthenticated_prekey_fetch_and_rate_limits_opks` (P3)
     12. `pqxdh_fails_closed_on_mlkem_error_never_falls_back_classical`
     13. `sealed_sender_hides_sender_and_verifies_inner_ed25519_sig`
     14. Multi-device SAS commitment noted in `KNOWN_ISSUES.md` (deferred while `device_id = 1` in v1).

3. **Property-Based Tests (`fast-check` in P2):**
   - **Arbitrary delivery schedules:** Random sequences of Alice/Bob turns, message drops, out-of-order reordering within `[1..100]` gap, duplicate deliveries, and crossing/interleaved DH ratchets -> assert lossless ordered plaintext recovery for delivered messages and strict replay rejection for duplicates.
   - **Boundary stress:** Exceeding `MAX_SKIP_PER_CALL = 100` throws cleanly without mutating state; inserting `> 1,000` skipped keys across multiple chains triggers deterministic oldest-key eviction (`size === 1000`); stale entries older than `7d` expire on step.
   - **Serialization roundtrips:** `encodeSessionState -> decodeSessionState` identity invariance across random states; bit-flipping any byte in serialized state rejects cleanly without crashes.

4. **Parser & Decrypt Fuzz Harness (`P2`):**
   - Feed `100,000+` mutated/truncated/oversized/malformed `Uint8Array` buffers into every binary decoder (`decodeBundle`, `decodePQXDHHeader`, `decodeRatchetPacket`, `decodeSealedBox`, `decodeSessionState`, `ratchetDecrypt`) and assert:
     - Zero uncaught crashes / hangs / OOMs
     - Explicit typed failure returned
     - Persisted session state checksum unchanged before/after every malformed input.

5. **Seed Derivation, Replay Partitioning, `SESSION_BREAK` & Receipt Tests (`P2–P5`):**
   - **Seed separation & rotation (`P2`):** Verify 24-word BIP-39 phrase determinism across `seed_version` / `inbox_epoch`; assert `@orbit/core` exposes **zero** derivation path from `master_seed` for `SPK`, `OPK`, `EPK_env`, `PQ_PK_*`, `EK_*`, or ratchet keys (forward secrecy invariant).
   - **Partitioned `seen_init_cache` flood tests (`P2`):** Verify `init_tag` entries partition by `spk_id`, expire/drop cleanly when an `SPK` expires, and **reject** new entries (`INIT_CACHE_FULL`) without evicting previously recorded tags when a partition reaches `25,000`.
   - **`SESSION_BREAK` & automatic re-handshake (`P2` / `P4`):** Simulate counter gap `> MAX_SKIP_PER_CALL (100)` (e.g., after queue TTL expiry or overflow) -> assert explicit `SESSION_BREAK` event, stale ratchet teardown, automatic fresh PQXDH handshake under unchanged pinned identity, and clean subsequent decryption.
   - **Rotating `EPK_env` Sealed Sender (`P2`):** Verify sealing against `EPK_env` + `epk_id`, decryption across active + 7d grace `EPK_env`, rejection after expiry/zeroing, and that compromising `IK_dh` alone fails to unwrap expired `EPK_env` boxes.
   - **Delivery receipts setting & outbox decoupling (`P2`–`P5`):** Verify transitions `Sending -> Sent` (only on `RELAY_ACCEPT_ACK`, stopping outbox retry even when peer receipts are OFF) -> `Delivered` (only when peer enables `sendDeliveryReceipts` and `0x02` `DELIVERY_RECEIPT` passes AEAD); receipt envelopes never trigger receipt loops.
   - **Queue TTL, caps & graceful restart (`P3`–`P5`):** `72h` expiry, `1,000` msgs / `16 MiB` `QUEUE_FULL`, `SIGTERM` drain (`DELIVER` -> `DELIVER_ACK`), Redis restart loss + UI wording (`Sent -> not yet delivered` explanation).
   - **Verification UI (`P5`):** Playwright E2E test confirming 3-word recovery check, unverified badge -> QR/60-digit verification, 3-tier storage modes, and `KEY_CHANGED` send block.
