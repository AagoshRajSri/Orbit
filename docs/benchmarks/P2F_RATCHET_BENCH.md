# P2f Double Ratchet Latency Benchmark (N8)

Measured on Node.js `v22.13.1` (Windows x64) against compiled `@orbit/core` (`packages/core/dist/index.js`), `100` sequential encrypt/decrypt iterations per skipped-key tier (`256 B` plaintext, `XChaCha20-Poly1305` + `HKDF`/`HMAC-SHA-256`).

## Measured Latency (`ms`)

### In-Memory (`ratchetEncrypt` / `ratchetDecrypt`, including `cloneState`)

| Skipped Keys (`MKSKIPPED`) | Op | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) |
|---:|---|---:|---:|---:|---:|
| `0` | `ratchetEncrypt` | `0.2346` | `0.1366` | `0.4739` | `2.6388` |
| `0` | `ratchetDecrypt` | `0.1959` | `0.1006` | `0.4861` | `2.3428` |
| `100` | `ratchetEncrypt` | `0.0709` | `0.0553` | `0.1769` | `0.3051` |
| `100` | `ratchetDecrypt` | `0.0756` | `0.0477` | `0.2405` | `0.8399` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetEncrypt` | `0.0588` | `0.0583` | `0.0816` | `0.1806` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetDecrypt` | `0.2406` | `0.1857` | `1.0339` | `1.5915` |

### With State Persistence Roundtrip (`encodeRatchetState` + `decodeRatchetState`)

| Skipped Keys (`MKSKIPPED`) | Op + Serialize/Deserialize | Mean (ms) | p50 (ms) | p95 (ms) | p99 (ms) |
|---:|---|---:|---:|---:|---:|
| `0` | `ratchetEncrypt` + encode/decode | `1.4494` | `1.2174` | `2.7837` | `3.3251` |
| `0` | `ratchetDecrypt` + encode/decode | `1.4592` | `1.2135` | `2.7001` | `4.4374` |
| `100` | `ratchetEncrypt` + encode/decode | `0.7064` | `0.6458` | `1.2066` | `1.4817` |
| `100` | `ratchetDecrypt` + encode/decode | `1.4478` | `1.2779` | `2.7164` | `4.1641` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetEncrypt` + encode/decode | `0.6612` | `0.5812` | `1.6073` | `1.7927` |
| `1000` (`MAX_SKIPPED_GLOBAL`) | `ratchetDecrypt` + encode/decode | `5.7584` | `5.7066` | `7.1510` | `8.0929` |

## Assessment (`cloneState` Copy-on-Write)

- At the hard cap of `1,000` skipped keys, in-memory `ratchetDecrypt` (which invokes `cloneState`) takes `0.2406 ms` mean (`0.1857 ms` p50), adding only `~0.14 ms` over `100` skipped keys (`0.0756 ms`).
- State persistence (`encodeRatchetState` + `decodeRatchetState` across `1,000` entries) dominates total per-message cost (`5.7584 ms` mean) by more than an order of magnitude.
- **Decision:** Keep eager deep-copy `cloneState` rather than introducing copy-on-write complexity, because eager cloning preserves strict buffer isolation for `commitRatchetTransitionAsync` zeroization (`zeroize(oldState)`) with negligible (`< 0.25 ms`) overhead.

