# ADR 0007: P3/P4 Relay Performance & Resource Targets

- **Status:** Accepted (P3a Gate Baseline — defined prior to transport/Redis benchmark evaluation)
- **Date:** 2026-12-06
- **Related:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) §5, [ADR 0005](0005-relay-websocket-transport-ws.md), [ADR 0006](0006-ram-only-redis-queue-and-adaptive-pow.md), [`P3A_WS_LOOPBACK_BASELINE.md`](../benchmarks/P3A_WS_LOOPBACK_BASELINE.md)

---

## Context

Per [`ARCHITECTURE.md`](../ARCHITECTURE.md) §5, `@orbit/relay` starts with MIT-licensed `ws` and binary framing, and will only reconsider `uWebSockets.js` if `ws` misses explicit numeric targets **and** `uWebSockets.js`'s license/binary terms are verified acceptable. Defining numeric targets first prevents moving the goalposts after running benchmarks.

---

## Decision: Numeric Targets (Single-Node 4 vCPU / 4 GiB RAM Linux Origin, TLS 1.3)

| Metric | Target | Measurement Scope & Conditions |
|---|---|---|
| **Relay-hop `p50` latency** | `<= 2.0 ms` | Separate client/relay processes over `wss://` (TLS 1.3), `1,024 B`–`2,048 B` binary envelope, warm socket |
| **Relay-hop `p95` latency** | `<= 5.0 ms` | Same as above (`>= 10` runs) |
| **Relay-hop `p99` latency** | `<= 10.0 ms` | Same as above (`>= 10` runs) |
| **End-to-end relay + crypto overhead `p99`** | `<= 15.0 ms` above path RTT | Sender `@orbit/core` `ratchetEncrypt` + `sealEnvelope` -> `wss://` relay processing + Redis Lua -> Recipient `openSealedEnvelope` + `ratchetDecrypt`, **measured from a remote host** over real WAN (excluding baseline network RTT) |
| **Sustained throughput (`msgs/sec`)** | `>= 5,000 msgs/sec` | Single Node 22 process (`ws` binary frames, `2,048 B` outer bucket, `TLS 1.3`) |
| **Connections per GB RAM** | `>= 20,000 conns / GiB` (`<= 50 KB RSS/conn`) | Idle authenticated `wss://` sockets (Node + OpenSSL TLS session + `ws` state) |
| **Reconnect & drain time (`1,000` queued msgs)** | `<= 250 ms` | Reconnect TLS handshake + `AUTH_CHALLENGE`/`AUTH_RESPONSE` + drain `1,000` queued `2 KiB` envelopes |
| **First-message latency (incl. prekey fetch)** | `<= 80.0 ms` | Directory `GET /v1/directory/bundle/:inboxId` + `pqxdhInitiate` (`ML-KEM-768` + `X25519`) + `sealEnvelope` + `wss://` relay hop + `completeInitialHandshake` |

---

## Escalation & Measurement Caveat

- **One-Hop Echo & Remote-Host Caveat:** The P3a [`P3A_TLS_TRANSPORT_BENCH.md`](../benchmarks/P3A_TLS_TRANSPORT_BENCH.md) numbers are a **one-hop loopback echo benchmark** without `OWNER`/`SEND` authentication, Redis Lua queue round-trips, or a real WAN/VPS network hop, so observed latencies and `msgs/sec` are far better than production targets. Do **not** quote P3a `msgs/sec` figures outside `docs/benchmarks/` until re-measured with full auth + Redis **from a remote host** (two distinct machines or a VPS) in P3b/P4.
- If `ws` + Redis Lua meets **all** targets above under realistic auth + Redis + network load, `uWebSockets.js` stays **rejected/unneeded**.
- If `ws` misses any target by >25% under realistic TLS + Redis load, we profile JS hot paths first (`Buffer` pooling, `perMessageDeflate: false`, pipelining) before any transport re-evaluation.

---

## Why (Plain-Language Explanation)

Setting concrete numbers upfront — under 10 ms p99 at the relay, at least 5,000 messages/second on one server, and at least 20,000 connections per gigabyte of RAM — gives us an objective pass/fail bar for `ws` before we decide whether native C++ WebSockets are ever worth the added build and licensing risk.

