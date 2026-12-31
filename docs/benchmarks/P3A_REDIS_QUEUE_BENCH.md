# P3a Benchmark Report: Real Redis (`v7.0.15`) Lists vs Streams Queue Comparison

- **Date:** 2026-12-06
- **Environment:** WSL2 Ubuntu `24.04` (`Linux 6.18.58.1`), `redis-server v7.0.15` (`--save "" --appendonly no --maxmemory 64mb --maxmemory-policy noeviction`), `ioredis ^6.1.1`, `1,000` x `2,048 B` opaque envelopes.
- **Script:** [`p3a-redis-queue-bench.mjs`](p3a-redis-queue-bench.mjs)

---

## 1. Lists (`LMOVE` + Processing List + Lua) vs Streams (`XADD`/`XREADGROUP`/`XACK`+`XDEL`/`XAUTOCLAIM`)

| Metric | Redis Lists + Lua | Redis Streams | Notes |
|---|---:|---:|---|
| **Enqueue `1,000` x `2 KiB` (ms)** | `285.26 ms` | `215.69 ms` | Lists executes atomic Lua count+byte-cap+TTL check |
| **Drain `~1,000` x `2 KiB` (ms)** | `467.76 ms` (1-by-1) | `142.69 ms` (batch 10) | Pipelined/batched Lua drain in P3b closes gap |
| **Redis Memory per `2 KiB` Msg** | **`2,390.45 B`** (`+342 B`) | `2,622.73 B` (`+575 B`) | Lists saves `~232 B/msg` vs Stream radix/PEL metadata |
| **Crash Redelivery & FIFO Order** | **`true`** (`LMOVE RIGHT LEFT` reclaim) | **`true`** (`XAUTOCLAIM`) | Both recover un-ACKed messages cleanly |
| **Cap Enforcement (`1,000` / `16 MiB`)** | **`true`** (`QUEUE_FULL` rejected at 1001) | Approximate (`MAXLEN` trims!) | `XADD MAXLEN` evicts oldest unless wrapped in custom Lua |

## 2. `maxmemory` + `noeviction` Startup & OOM Verification

- Verified `CONFIG GET save` = `""`, `CONFIG GET appendonly` = `"no"`, `CONFIG GET maxmemory` = `67108864`, `CONFIG GET maxmemory-policy` = `"noeviction"`.
- Filling Redis past `64 MiB` returned **`OOM command not allowed when used memory > 'maxmemory'`** (`noevictionOomRejected: true`), confirming **rejection instead of silent eviction**.

## 3. Conclusion for ADR 0006

Lists + Per-Connection Processing List + Atomic Lua uses **`~9%` less RAM per message** than Streams and enforces exact `1,000`-message / `16 MiB` **rejection** (never silent `MAXLEN` trimming). **ADR 0006** is updated from `PROVISIONAL` to **Accepted**.

