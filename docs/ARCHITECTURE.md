# [DRAFT] Orbit Blind-Relay Target Architecture

> **Status:** **DRAFT** — Design blueprint for Phase 2 greenfield build. No greenfield code exists yet; `apps/relay` queue/transport choices await Step 10 benchmark validation.  
> **Rule:** Where design docs conflict, Mission Brief Section 3 (Guardrails) and [THREAT_MODEL.md](THREAT_MODEL.md) win.

---

## 1. Monorepo Layout & Frozen Legacy Reference

Target strict-TypeScript monorepo (`pnpm` or `npm` workspaces, `strict: true`):

```text
Orbit/
├── legacy/
│   └── backend-v1/            # Legacy Express/Mongo backend (moved here before greenfield apps start; frozen reference only)
├── packages/
│   └── core/                  # @orbit/core — strict TS protocol, crypto adapter (post-gate), binary framing, PoW solver, vault crypto
├── apps/
│   ├── relay/                 # Stateless/RAM-only relay + Key Directory HTTP/WS server (TypeScript)
│   ├── web/                   # Later: Convenience-tier React/Vite web client (consumes @orbit/core)
│   ├── desktop/               # Later: Strong-tier Tauri 2 desktop app (OS keystore + @orbit/core / Rust crypto bridge)
│   └── mobile/                # Later: Strong-tier Tauri 2 mobile app
└── docs/
```

---

## 2. System Components & Data Boundaries

1. **Key Directory (Postgres or SQLite):**
   - Stores **only**: `inbox_id`, identity public key, signed prekey + signature, one-time prekeys (with per-requester rate limit & last-resort fallback key to fix prekey-drain risk in [KNOWN_ISSUES.md](../KNOWN_ISSUES.md)), `H(receive_secret)` (`SHA-256` / HMAC domain-separated), PoW challenge nonces (short-lived or in Redis), and hashed abuse block-list entries.
   - **Zero** email addresses, phone numbers, usernames/handles (until optional non-directory exchange), IP logs, contact lists, or message bodies.
2. **RAM-Only Relay (`apps/relay`) + Ephemeral Queue (Redis, persistence OFF):**
   - **Startup Invariant (Fail Closed):** Relay executes Redis `CONFIG GET save` and `CONFIG GET appendonly` at startup; if any RDB snapshot rule or AOF logging is enabled, **process refuses to start** (enforcing Claim C-01 in [CLAIMS.md](CLAIMS.md)).
   - **Zero message persistence:** Relay never writes message payloads or ciphertext envelopes to Postgres/SQLite or disk logs.
3. **Encrypted Media Blob Store (Step 14, S3-compatible):**
   - Stores chunked ciphertext blobs keyed by random 128-bit `blobId`, enforced by bucket lifecycle TTL (`24–72h`) + `burn: true` delete-after-first-complete-download for 1:1. Zero media keys on server.

---

## 3. Solving the v1 At-Most-Once Queue & Check-Then-Emit Race

In `legacy/backend-v1`, DM delivery suffers from two correctness bugs documented in [KNOWN_ISSUES.md](../KNOWN_ISSUES.md):
1. **Drain loss:** Reconnect runs `rpop` -> `socket.emit` with no ACK; a TCP/WebSocket drop between `rpop` and client receipt permanently loses the envelope.
2. **Check-then-emit race:** `emitToUser` inspects `fetchSockets()`, then emits without queuing — if the receiver disconnects between `fetchSockets()` and `emit()`, the message is silently dropped.

### Target Ack-Based State Machine

```text
Sender ---> Relay: SEND(envelope, dest_inbox_id, envelope_id)
  |
  +--> Assign delivery_id, enforce PoW / per-inbox rate limit & frame size cap
  +--> Push to Redis inbox queue (with TTL) BEFORE / ATOMIC WITH online dispatch
  |       (or attempt fast-path in-flight emit tracked atomically by delivery_id;
  |        if ACK timer expires or socket closes before DELIVER_ACK, move/keep in durable-in-RAM queue)
  +--> ACK sender: RELAY_ACCEPT_ACK(envelope_id)

Relay ---> Recipient (when authenticated socket active for dest_inbox_id):
  +--> Atomically claim item into per-connection in-flight state (delivery_id, sent_at)
  +--> Transmit DELIVER(delivery_id, envelope)
  +--> Wait for Recipient -> Relay: DELIVER_ACK(delivery_id)
          - On DELIVER_ACK: remove delivery_id from in-flight state cleanly
          - On socket disconnect OR ACK timeout: requeue unACKed item back to inbox pending queue (deduplicated client-side by envelope_id)
          - On TTL expiry: Redis evicts expired message automatically (privacy bound)
```

---

## 4. Redis Queue Primitive Comparison (Experiment Required)

All queues run in **Redis with `save ""` and `appendonly no`**.

| Dimension | Option A: Redis Lists (`LMOVE` / `BLMOVE` + In-Flight Hash/List + Lua) | Option B: Redis Streams (`XADD` + `XREADGROUP` + `XACK` + `XDEL`) |
| :--- | :--- | :--- |
| **Atomic In-Flight State** | `LMOVE queue:<inbox> inflight:<inbox>:<conn> RIGHT LEFT` inside Lua or pipeline moves item atomically from pending to connection-scoped in-flight list. | `XREADGROUP` natively shifts entries into the Consumer Group's **Pending Entries List (PEL)**. |
| **Redelivery After Crash / Disconnect** | Custom reaper or `disconnect` hook checks `inflight:<inbox>:<conn>` (with enqueue timestamps stored in parallel hash/payload) and `LMOVE`s stale items back to `queue:<inbox>`. | Native `XPENDING` + `XAUTOCLAIM <stream> <group> <consumer> <min-idle-ms>` reclaims orphaned entries from crashed relay workers or dropped sockets automatically. |
| **Per-Inbox FIFO Ordering** | Preserved cleanly when single consumer drains `queue:<inbox>` sequentially (WAIT-for-ACK or pipelined window + head-of-line order). | Preserved by stream entry IDs (`ms-seq`) when draining oldest-first (`0` then `>`); out-of-order ACK holes in PEL need careful `XAUTOCLAIM` sequencing. |
| **TTL & Ephemerality (C-01)** | **Warning:** Redis `EXPIRE` sets TTL on the whole List key, resetting if renewed or expiring the entire inbox queue together; per-message expiry requires wrapping payloads with `expiresAt` and filtering/trimming on read + max queue depth. **On ACK (`LREM`), payload is immediately freed from RAM.** | **Warning:** `XACK` removes only the PEL reference — **the encrypted envelope remains in the Stream radix tree in RAM until `XDEL` or `XTRIM`!** For C-01 privacy compliance, Orbit **MUST** execute `XACK` + `XDEL` in one atomic Lua script (or `MULTI/EXEC`) and enforce `XADD ... MAXLEN ~ N` + key `EXPIRE`. |
| **Backpressure & Memory Caps** | Simple `LLEN queue:<inbox>` check in enqueue Lua script rejects new messages (`429`/`QUEUE_FULL`) once inbox depth hits cap (e.g., `1000` msgs or `64 MB` per inbox). | `XLEN` + `XINFO GROUPS` lag tracking; enqueue Lua checks `XLEN` / byte cap before `XADD`. |
| **Memory Overhead** | Low (~compact listpack/quicklist strings). | Higher per-message RAM (Stream ID radix tree + consumer group PEL bookkeeping) until `XDEL`. |
| **Multi-Instance Fan-out** | Relay nodes subscribe to `notify:<inbox_id>` via Redis Pub/Sub to wake whichever node holds the recipient's live socket; recipient node performs `LMOVE`. | Same Pub/Sub wakeup (`notify:<inbox_id>`) triggers recipient node's `XREADGROUP`. |

---

## 5. Realtime Transport Comparison (Experiment Required)

Browser clients (especially iOS/macOS WebViews/Safari and enterprise networks) dictate transport compatibility:

| Dimension | Socket.IO v4 | Raw WebSockets (`ws` or `uWebSockets.js`) | WebTransport (HTTP/3 over QUIC) |
| :--- | :--- | :--- | :--- |
| **License** | MIT | `ws`: MIT; `uWebSockets.js`: **Apache-2.0** (prebuilt C++ addon for Node; check upstream submodule licenses carefully) | W3C/IETF spec; Node requires native addon (`@fails-components/webtransport` wrapping `libquiche`) |
| **Wire Format & Overhead** | Text-based Engine.IO framing (`42[...]` prefix + JSON by default); high per-socket RAM and handshake roundtrips (HTTP polling -> upgrade unless forced to WS). | Native binary frames (RFC 6455) directly matching [PROTOCOL.md](PROTOCOL.md) 8-byte binary header; zero Engine.IO parser overhead. | HTTP/3 streams & datagrams; eliminates TCP head-of-line blocking across concurrent channels. |
| **Browser & Tauri Support** | 100% universal | 100% universal across all browsers, WebViews, Node, Tauri | Baseline since **Safari 26.4 (March 2026)** alongside Chrome/Edge/Firefox; **still fails on networks blocking UDP/443**, requiring WS fallback. |
| **Node.js Operational Complexity** | Low (standard HTTP server) | `ws`: zero native compilation; `uWebSockets.js`: prebuilt C++ binaries pinned per Node ABI. | High (UDP port 443 routing, TLS cert termination at Node process, native `libquiche` bindings, proxy/CDN caveats). |
| **Reliability & ACKs** | Built-in event ack callbacks | Explicit `DELIVER` / `DELIVER_ACK` binary frames in `@orbit/core` (simpler to audit & match across raw WS / Rust Tauri clients). | Explicit `DELIVER` / `DELIVER_ACK` on reliable bidirectional streams. |

---

## 6. Benchmark Experiments Required Before Selecting Transport & Queue Primitive (Step 10)

No queue engine (`LMOVE` Lua vs `Streams XACK+XDEL`) or WebSocket server (`ws` vs `uWebSockets.js` vs WebTransport) is finalized yet. Step 10 will run reproducible benchmarks comparing candidates against these exact metrics:

1. **Latency percentiles (`p50`, `p95`, `p99`):** Client encrypt -> binary frame send -> relay route -> recipient decrypt (warm connection, single node and 2-node Pub/Sub fan-out).
2. **Sustained throughput & CPU saturation:** Max msgs/sec per vCPU core at fixed envelope sizes (`256 B`, `2 KB`, `32 KB`) with ACK roundtrip enabled.
3. **Memory footprint per connection:** RSS & V8 heap at `1k`, `10k`, and `25k` concurrent idle authenticated sockets + under `10k` queued offline envelopes (verifying `XDEL` vs `LREM` RAM reclamation!).
4. **Chaos / Crash-Recovery Correctness:**
   - Kill recipient TCP socket mid-frame before `DELIVER_ACK` -> assert `0` lost messages, exact redelivery on reconnect, client deduplication via `envelope_id`.
   - `SIGKILL` one relay instance mid-in-flight -> assert queued envelopes reclaim within `min-idle-ms` / reaper interval on surviving node.
   - Flood a single offline `inbox_id` beyond queue cap -> assert backpressure rejection (`QUEUE_FULL`) without OOM or starving other inboxes.

