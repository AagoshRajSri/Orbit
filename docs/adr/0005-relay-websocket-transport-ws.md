# ADR 0005: Relay WebSocket Transport — `ws` Baseline (MIT) vs `uWebSockets.js`

- **Status:** Accepted (`ws` baseline for P3; `uWebSockets.js` remains conditional/blocked)
- **Date:** 2026-12-06
- **Related:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) §3 & §5, [`GAPS.md`](../GAPS.md), [`RELAY_PROTOCOL.md`](../spec/RELAY_PROTOCOL.md)

---

## Context

`@orbit/relay` (`apps/relay`) needs a WebSocket server supporting:
1. Binary frames (`opcode = 0x2`) with zero JSON overhead on the data plane.
2. Predictable backpressure (`bufferedAmount` inspection + pause/resume) for slow consumers.
3. Clean license compatibility with Orbit's `Apache-2.0` workspace and `ignore-scripts=true` security posture (zero native C++ build steps on developer machines or CI).

---

## Options Considered

1. **`ws` (MIT, pure JavaScript/Node.js) — Selected for P3 Baseline**
   - *Pros:* MIT-licensed, pure JS (`ignore-scripts=true` compatible, zero native `.node` prebuilds), battle-tested Node.js `http`/`https` TLS 1.3 integration, direct `ws.bufferedAmount` backpressure visibility, zero ABI breakage across Node 22 upgrades.
   - *Cons:* Higher per-connection JS object overhead and lower raw loopback ceiling than C++ `uWebSockets.js`.
2. **`uWebSockets.js` (Conditional / Blocked in P3a)**
   - *Pros:* Higher raw C++ throughput and lower per-socket memory overhead.
   - *Cons:* Ships prebuilt native C++ binaries / non-standard npm GitHub distribution; primary-source license & binary provenance audit status is **`UNVERIFIED`**; incompatible with `ignore-scripts=true` native build workflows unless explicitly audited and approved.

---

## Decision

1. **Start P3 with `ws` (`^8.23.1`, MIT)** and binary framing (`@orbit/relay-protocol`).
2. **Benchmark Gate (P3a):** Measure `ws` on Linux (`WSL2`) in separate client/server processes over TLS 1.3 (`wss://`) with opaque binary payloads ([`P3A_TLS_TRANSPORT_BENCH.md`](../benchmarks/P3A_TLS_TRANSPORT_BENCH.md); earlier `P3A_WS_LOOPBACK_BASELINE.md` was a single-process smoke test only), comparing `ws` vs `Socket.IO` and binary vs JSON framing against [ADR 0007](0007-p3-relay-performance-targets.md).
3. **Escalation Rule:** `uWebSockets.js` will **only** be reconsidered if `ws` misses numeric P3/P4 latency or throughput targets **AND** `uWebSockets.js`'s primary-source license and binary distribution terms are explicitly verified acceptable by the owner.

---

## Why (Plain-Language Explanation)

`ws` is pure JavaScript, MIT-licensed, and works out of the box on Node 22 without downloading or compiling native C++ binaries. Rather than prematurely taking on native C++ build/license complexity, we benchmark `ws` first with real binary frames to verify whether it already clears our latency and throughput needs with plenty of headroom.

