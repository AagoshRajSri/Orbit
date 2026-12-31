# ADR 0011: Ratchet State Validation at Load & Incremental Skipped-Key Persistence

- **Status:** Accepted
- **Date:** 2026-12-08

## Context
Benchmarking and profiling `decodeRatchetState` in WSL2 (`P2F_RATCHET_BENCH.md`) showed two distinct costs:
1. `assertRatchetInvariants` calls `x25519PublicFromPrivate(state.DHsPriv)` on every `decodeRatchetState` call (~`0.12 ms` per load) to verify `DHsPriv`/`DHsPub` consistency.
2. Serializing the entire `MKSKIPPED` map (up to `1,000` entries × `76 B` = `76 KiB`) on every message encrypt/decrypt dominates latency at `1,000` skipped keys (`~5.7 ms` vs `~0.66 ms` at `0` skipped keys).

## Decision
1. **Validate-Once-at-Load (`decodeRatchetState`):**
   `decodeRatchetState` continues to run `assertRatchetInvariants` (including `x25519PublicFromPrivate` check) once when loading a session from encrypted storage into memory (`@orbit/client-sdk` keeps the live `RatchetState` in memory during an active session rather than re-decoding on every message). Tier-2 storage is already protected by AEAD-at-rest (`XChaCha20-Poly1305`), so in-memory transitions do not re-run `decodeRatchetState`.
2. **Incremental Skipped-Key Persistence (for `@orbit/client-sdk`):**
   `@orbit/client-sdk` SHOULD persist the core ratchet header/chains (`RK`, `DHs`, `DHr`, `CKs`, `CKr`, `Ns`, `Nr`, `PN`, `retiredRemoteDhPubs`, `needsResync`, `~200 B`) separately from `MKSKIPPED` records (keyed by `(sessionId, dhPubHex, n)` in IndexedDB / SQLite), inserting/deleting only the delta skipped keys touched by a `ratchetDecrypt` transition rather than rewriting all `1,000` entries on every message.

## Tradeoffs
- **Slightly more storage schema complexity in `@orbit/client-sdk`:** Two tables/stores (`ratchet_sessions` + `ratchet_skipped_keys`) committed inside one IndexedDB/SQLite transaction, in exchange for `O(1)` per-message persistence latency regardless of `MKSKIPPED` size.
- **Core binary format (`encodeRatchetState` / `decodeRatchetState`) stays self-contained:** Useful for atomic export/backup and property testing.

