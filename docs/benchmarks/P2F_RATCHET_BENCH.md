# P2f Double Ratchet Latency Benchmark & `decodeRatchetState` Profile (N8 / Item 9)

Measured in **WSL2 (`linux x64`, Node.js `v22.13.1`)** against compiled `@orbit/core` (`packages/core/dist/index.js`), with explicit warm-up, **randomized tier execution order** per run, and **`12` independent runs** (`20` iterations/run, `256 B` plaintext, `XChaCha20-Poly1305` + `HKDF`/`HMAC-SHA-256`).

## 1. Measured Latency (`ms`, WSL2)

### In-Memory (`ratchetEncrypt` / `ratchetDecrypt`, including `cloneState`)

| Skipped Keys (`MKSKIPPED`) | Op | Runs | Mean (ms) | Stddev (ms) | p99 (ms) |
|---:|---|---:|---:|---:|---:|
| `0` | `ratchetEncrypt` | 12 | `0.0398` | `0.0135` | `0.0786` |
| `0` | `ratchetDecrypt` | 12 | `0.0342` | `0.0137` | `0.0626` |
| `100` | `ratchetEncrypt` | 12 | `0.0509` | `0.0224` | `0.1075` |
| `100` | `ratchetDecrypt` | 12 | `0.0602` | `0.0188` | `0.0949` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetEncrypt` | 12 | `0.1004` | `0.0392` | `0.2003` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetDecrypt` | 12 | `0.2616` | `0.0529` | `0.3585` |

### With Full-Blob Persistence Roundtrip (`encodeRatchetState` + `decodeRatchetState`)

| Skipped Keys (`MKSKIPPED`) | Op + Serialize/Deserialize | Runs | Mean (ms) | Stddev (ms) | p99 (ms) |
|---:|---|---:|---:|---:|---:|
| `0` | `ratchetEncrypt` + encode/decode | 12 | `0.3405` | `0.0551` | `0.4772` |
| `0` | `ratchetDecrypt` + encode/decode | 12 | `0.3466` | `0.0580` | `0.4990` |
| `100` | `ratchetEncrypt` + encode/decode | 12 | `0.3550` | `0.0660` | `0.5354` |
| `100` | `ratchetDecrypt` + encode/decode | 12 | `0.9938` | `0.2400` | `1.6553` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetEncrypt` + encode/decode | 12 | `0.4721` | `0.0404` | `0.5595` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetDecrypt` + encode/decode | 12 | `6.4586` | `0.3619` | `7.0802` |

## 2. `decodeRatchetState` Profiling (`100` runs, WSL2)

| Operation | Mean (ms) | Stddev (ms) | p99 (ms) |
|---|---:|---:|---:|
| `x25519PublicFromPrivate` (alone) | `0.2851` | `0.0543` | `0.6385` |
| `decodeRatchetState` (`0` skipped keys) | `0.2824` | `0.0459` | `0.4979` |
| `decodeRatchetState` (`1000` skipped keys) | `2.2813` | `0.5343` | `5.1406` |

## 3. Architectural Conclusions ([ADR 0011](../adr/0011-ratchet-state-validation-and-skipped-key-persistence.md))

- **Eager `cloneState` stays:** Even at `1,000` skipped keys, in-memory `ratchetDecrypt` takes `0.2616 ms` mean (`0.3585 ms` p99), so copy-on-write is unnecessary and eager deep-copying preserves strict buffer isolation for `commitRatchetTransitionAsync` zeroization.
- **`x25519PublicFromPrivate` dominates `0`-skipped decode:** At `0` skipped keys, `x25519PublicFromPrivate` (`~0.28 ms`) accounts for virtually 100% of `decodeRatchetState`. Per ADR 0011, `@orbit/client-sdk` validates once at session load into memory (relying on AEAD-at-rest integrity and keeping `RatchetState` in memory during active sessions).
- **Incremental skipped-key persistence:** Full-blob `encodeRatchetState` + `decodeRatchetState` at `1,000` skipped keys (`6.46 ms`) is dominated by rewriting all `1,000` `MKSKIPPED` entries; ADR 0011 specifies storing core ratchet state separately from incremental skipped-key records in `@orbit/client-sdk`.
