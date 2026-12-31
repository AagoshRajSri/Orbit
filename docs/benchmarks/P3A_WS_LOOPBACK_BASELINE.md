# P3a Benchmark Report: `ws` Opaque-Payload Loopback Baseline

- **Date:** 2026-12-06
- **Environment:** Node `v22.13.1` (`win32/x64`), `ws ^8.23.1` (`perMessageDeflate: false`), `127.0.0.1` loopback
- **Script:** [`ws-loopback-bench.mjs`](ws-loopback-bench.mjs) (`node --expose-gc docs/benchmarks/ws-loopback-bench.mjs`)
- **Scope:** Opaque 8-byte binary header + random payload bytes only (**zero relay feature code**).

---

## 1. Round-Trip Latency (`1,000` frames per bucket, `50` warmup)

| Payload Size (B) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---:|---:|---:|---:|---:|
| 256 | 0.35 | 0.84 | 1.56 | 2.40 |
| 1,024 | 0.37 | 1.13 | 2.13 | 2.53 |
| 4,096 | 0.27 | 0.64 | 0.98 | 2.30 |
| 16,384 | 0.49 | 0.98 | 2.00 | 5.74 |

## 2. Sustained Pipelined Throughput (`5,000` frames, window = `64`)

| Payload Size (B) | Elapsed (s) | Throughput (msgs/sec) | Bandwidth (MiB/sec) |
|---:|---:|---:|---:|
| 256 | 0.616 | 8,116 | 2.04 |
| 1,024 | 0.581 | 8,606 | 8.47 |
| 4,096 | 0.874 | 5,722 | 22.39 |
| 16,384 | 1.675 | 2,986 | 46.67 |

## 3. Connection Scaling & Memory (`500` concurrent `ws` sockets)

- **Connect time (`500` sockets):** `1,364.25 ms`
- **RSS delta per connection:** `9.37 KB/conn`
- **Heap delta per connection:** `5.23 KB/conn`

## 4. Slow-Consumer Backpressure

- Paused server socket read stream; client sent `15` frames (`16,384 B` payload) until `bufferedAmount` hit `65,600 B` (`> 64 KiB` high-water threshold), then resumed and verified `drainedToZero: true`.

## 5. P3a Assessment

`ws` comfortably clears sub-2.2 ms p99 loopback round-trip latency across all tested payload sizes with `~9.4 KB` RSS per connection and clean `bufferedAmount` backpressure visibility. Per [ADR 0005](../adr/0005-relay-websocket-transport-ws.md), **`ws` remains the P3b baseline** and `uWebSockets.js` is not needed.

