# ADR 0006: RAM-Only Redis Queue Architecture & Adaptive Proof-of-Work

- **Status:** **PROVISIONAL** (Initial Redis `v7.0.15` primitive comparison recorded in [`P3A_REDIS_QUEUE_BENCH.md`](../benchmarks/P3A_REDIS_QUEUE_BENCH.md); remains PROVISIONAL until the full P3b Lua `enqueue`/`claim`/`ack`/`reclaim` scripts and crashed-instance orphan reaper are benchmarked and chaos-tested)
- **Date:** 2026-12-06
- **Related:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) §3–§5, [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §8.3, [`RELAY_PROTOCOL.md`](../spec/RELAY_PROTOCOL.md) §4–§6, [`GAPS.md`](../GAPS.md) `G-05`, `G-09`

---

## Context

`legacy/backend-v1` suffered from message loss during `rpop`-without-ACK and multi-worker socket lookup races. Meanwhile, Orbit's privacy model requires that undelivered envelopes live **only in RAM** (never persisted to Redis RDB/AOF disk) with strict per-inbox bounds and spam/DoS resistance without CAPTCHAs.

---

## Decisions

### 1. Fail-Closed RAM-Only Redis Enforcement
- At startup, `@orbit/relay` executes `CONFIG GET save` and `CONFIG GET appendonly`.
- If `save` is non-empty or `appendonly` is not `"no"`, the relay **refuses to start**.
- Undelivered envelopes expire automatically after `72h` (`259,200s`) or are permanently lost on relay/Redis restart (`RELAY_PROTOCOL.md` §6).

### 2. Per-Inbox Queue Bounds & Atomic Lua State Machine
- Configurable per-inbox defaults: **`72h` TTL**, **`1,000` messages**, and **`16 MiB` (`16,777,216 B`)**.
- Exceeding message count or byte cap returns `ERROR(QUEUE_FULL)` immediately; `SEND` is not accepted.
- **Redis Lists + Processing Hash + Lua vs Redis Streams:**
  - *Candidate A (Lists + In-Flight Processing Key + Lua):* `RPUSH`/`LPOP` replaced by atomic Lua enqueue (updating byte counter + TTL), Lua claim (moving item to per-connection in-flight hash with `delivery_id` + expiry timestamp), Lua ACK (deleting from in-flight + decrementing byte counter), and Lua reclaim (returning timed-out/disconnected items to the head of the pending list).
  - *Candidate B (Redis Streams `XADD`/`XREADGROUP`/`XACK`+`XDEL`):* Built-in consumer groups, but requires extra `XTRIM`/`XDEL` Lua bookkeeping to enforce exact `16 MiB` per-inbox byte caps and `72h` per-item expiry without leaving stream tombstones/radix metadata.
  - **P3 Baseline Choice:** Start P3b with **Atomic Lua over Redis Lists + Per-Connection In-Flight Hash** (exact `O(1)` byte-cap accounting, zero consumer-group metadata leaks after `DELIVER_ACK`, simple reclaim on disconnect/timeout), and benchmark against Redis Streams in P3b if needed.

### 3. Adaptive Light Proof-of-Work (`Orbit-PoW-v1`)
- Contact-to-contact messages (`auth_mode = 0x01`) present a pre-shared `delivery_token` (checked via bounded-staleness in-memory hash cache; zero DB round-trips per message).
- Request-mode messages (`auth_mode = 0x02`) and overload states require an adaptive SHA-256 PoW (`Orbit-PoW-v1`): baseline `16` leading zero bits (`~215 ms` desktop `@noble/hashes`), capped interactively at `18` bits (`~858 ms` desktop; mobile Web Worker `UNVERIFIED`), preferring `ERROR(RETRY_LATER)` beyond `18` bits.

### 4. Graceful `SIGTERM` Drain (`15s`)
- On `SIGTERM`, relay rejects new `SEND`s with `ERROR(RETRY_LATER)`, drains active `DELIVER` -> `DELIVER_ACK` cycles for up to `15,000 ms`, closes remaining sockets (`1012`), and exits cleanly.

---

## Why (Plain-Language Explanation)

To prevent messages from being lost mid-delivery without ever writing user messages to disk, the relay keeps each user's offline queue in Redis RAM with strict size and time limits (`72h`, `1,000` messages, `16 MiB`). An envelope is only deleted from RAM *after* the recipient's app sends back a `DELIVER_ACK` receipt. If the recipient's connection drops before acknowledging, the message goes right back into the RAM queue; if the server restarts or the `72h` timer runs out, the RAM queue vanishes cleanly by design.

