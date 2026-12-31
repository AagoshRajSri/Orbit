# P3a Benchmark Report: Separate-Process Linux TLS 1.3 Transport Comparison

- **Date:** 2026-12-06
- **Environment:** `Linux 6.18.58.1-microsoft-standard-WSL2 (x64)`, Node `v22.13.1`, `13th Gen Intel(R) Core(TM) i7-1360P` (`16` logical cores, `7.58 GiB` RAM)
- **Setup:** Separate client and server OS processes (`p3a-tls-server.mjs` + `p3a-tls-transport-bench.mjs`), `TLS 1.3` enabled (`wss://127.0.0.1`), `perMessageDeflate: false`, `200` warmup frames, `10` independent runs (`500` frames/run, `2,048 B` opaque outer-bucket payload). *Note: earlier `ws-loopback-bench.mjs` Windows single-process numbers are retained only as a smoke test.*

---

## 1. Latency Comparison (`ws` Binary vs `ws` JSON vs `Socket.IO` Binary, TLS 1.3)

| Transport & Framing | Mean (ms) | Stddev (ms) | p50 (ms) | p95 (ms) | p99 (ms) | ADR 0007 Target |
|---|---:|---:|---:|---:|---:|---|
| **`ws` Binary (`2,048 B`)** | **0.094** | **0.104** | **0.079** | **0.166** | **0.314** | `p50<=2.0 / p95<=5.0 / p99<=10.0` (**PASS**) |
| `ws` JSON (`2,048 B` base64) | 0.109 | 0.084 | 0.088 | 0.227 | 0.415 | `+32%` p99 & `+33%` wire bytes |
| `Socket.IO` Binary (`2,048 B`) | 0.186 | 0.142 | 0.155 | 0.372 | 0.621 | `~2x` slower than `ws` binary |

## 2. Sustained Throughput (`ws` Binary, TLS 1.3, `10` runs x `5,000` frames, window `64`)

- **Mean:** `84,351 msgs/sec` (`stddev: 12,581 msgs/sec`)
- **p50:** `89,886 msgs/sec` | **p99:** `103,259 msgs/sec`
- **ADR 0007 Target (`>= 5,000 msgs/sec`):** **PASS** (`>16x` headroom).

## 3. Connection Scaling & Reconnect Drain (`wss://` TLS 1.3)

- **`500` concurrent TLS sockets:** `1,313.36 ms` total connect time; **`35.63 KB` server RSS delta per connection** (`~29,427` connections per GiB RAM).
  - **ADR 0007 Target (`>= 20,000 conns / GiB`):** **PASS**.
- **Reconnect + drain `1,000` queued `2 KiB` frames (`10` runs):** `mean 16.41 ms`, `stddev 2.23 ms`, `p99 22.25 ms`.
  - **ADR 0007 Target (`<= 250 ms`):** **PASS**.

## 4. Conclusion

`ws` with canonical binary framing clears every transport target in [ADR 0007](../adr/0007-p3-relay-performance-targets.md) with large headroom under TLS 1.3 in separate Linux processes. `uWebSockets.js` remains **not needed / blocked**.

