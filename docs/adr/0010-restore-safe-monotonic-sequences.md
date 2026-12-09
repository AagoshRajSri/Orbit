# ADR 0010: Restore-Safe Monotonic Sequences (`bundle_seq` & `EPK_UPDATE.record_seq`)

- **Status:** Accepted
- **Date:** 2026-12-08

## Context
Peers pin `minBundleSeq` and `EPK_UPDATE.recordSeq` per contact to prevent rollback attacks. If a user wipes local device storage and restores from their 24-word recovery phrase (`mnemonicToMasterSeed`), a fresh device starting at `bundle_seq = 1` and `record_seq = 1` would be rejected by existing contacts with `INVALID_PAYLOAD` / rollback errors.

## Decision
1. **Restore-Safe Monotonic Formula:**
   `nextMonotonicSeq(prevSeq, nowMs) = max(prevSeq + 1, floor(nowMs))` (exported in `@orbit/core` as `nextMonotonicSeq` and `restorePrekeyBundle`).
   - On normal in-session rotation, `prevSeq + 1` guarantees strict monotonicity even if the wall clock steps backward.
   - On recovery-phrase restore (`prevSeq = 0` locally), `floor(nowMs)` produces a sequence strictly greater than any prior sequence generated at an earlier wall-clock timestamp (provided the restored device's clock is ahead of the last pre-wipe publication).
2. **Directory Enforcement (`PUT /v1/directory/bundle`):**
   The directory enforces `new_bundle_seq > current_seq` in PostgreSQL. If a restored device's clock is behind `current_seq` (e.g. clock skew or rapid restore within the same millisecond), the directory rejects with `409 Conflict` including `current_seq`, and the client retries with `nextMonotonicSeq(current_seq, nowMs)`.

## Tradeoffs
- **Wall-clock dependence on restore:** Assumes the restored device's clock is not skewed hours/days behind the wiped device's last publication; directory `409` feedback resolves clock-skew edge cases when online.
- **No extra server secret / state in mnemonic:** Keeps the 24-word BIP-39 recovery phrase deterministic and stateless.

