# ADR 0009: Rate Limiting Without IP Logging

- **Status:** Accepted (process-local connection and SEND limits implemented)
- **Date:** 2026-12-06
- **Related:** [`THREAT_MODEL.md`](../THREAT_MODEL.md), [`CLAIMS.md`](../CLAIMS.md) C-04, [`RELAY_PROTOCOL.md`](../spec/RELAY_PROTOCOL.md) §3–§5

---

## Context

Orbit guarantees **zero IP logging** in application logs, databases, and Redis (`CLAIMS.md` C-04). At the same time, an unauthenticated WebSocket/HTTP endpoint exposed to the public internet must resist connection-flood DoS, prekey-drain spam, and `SEND` flooding.

---

## Decision

1. **Primary Rate Limits (Identity/Token-Scoped, Zero IP Involvement):**
   - **Per-connection frame/message token bucket:** Caps `SEND` frames/sec and bytes/sec per authenticated WebSocket connection (`ERROR(RATE_LIMITED)`).
   - **Per-token / per-target-inbox OPK & `SEND` limits:** Directory `GET /v1/directory/bundle/:inboxId` and relay `SEND` enforce per-caller and per-`dest_inbox_id` token buckets in Redis RAM (short TTL `<= 60s`), plus adaptive `Orbit-PoW-v1` (`16`–`20` bits interactive cap) for request-mode or overload traffic.
2. **Supported Deployment & Coarse In-Memory-Only IP Connection Guard (Direct TLS, No Reverse Proxy):**
   - **Supported Deployment:** `@orbit/relay` terminates TLS 1.3 **directly** on the origin Node process with **no** reverse proxy in front and **zero** `X-Forwarded-For` / `Forwarded` IP header handling (using only the raw TCP `socket.remoteAddress` for the RAM-only pre-auth guard).
   - To prevent single-source TCP/TLS socket exhaustion *before* `AUTH_RESPONSE`, the relay process maintains a **fixed-size, RAM-only** per-`/24` (IPv4) / `/48` (IPv6) or hashed-ephemeral-keyed sliding-window connection counter using a per-boot random SipHash/HMAC key (`boot_ephemeral_key`).
   - **Strict Privacy Invariant:** Raw IP addresses and IP-derived counters are **NEVER** written to stdout/stderr logs, error reports, metrics exporters, SQLite/Postgres, or Redis. On process exit, `boot_ephemeral_key` and all in-memory counters vanish.

---

## Current implementation

The TCP admission guard uses a per-boot HMAC of the raw peer address, a one-minute window, and a bounded in-process table. SEND uses per-connection frame and payload-byte limits. The server exposes aggregate rejection counts without address labels. Shared Redis rate-limit buckets per token and target inbox, plus adaptive PoW, remain deferred.

## Tradeoffs Documented

- **NAT / CGNAT / Tor Collateral:** Coarse per-IP or per-subnet connection caps can temporarily throttle legitimate users behind shared carrier-grade NATs or Tor exit nodes during an attack. Mitigated by keeping the pre-auth IP cap generous (e.g., concurrent-socket & handshake-rate ceiling rather than tight message quotas) and shifting all per-message throttling to authenticated connection/token buckets + adaptive PoW.
- **Counter Reset on Restart & Abuse Tradeoff:** Because all pre-auth IP counters and `boot_ephemeral_key` live strictly in process RAM, **counters reset to zero on every process restart**, and there are no persistent IP bans. A persistent attacker rotating connections across relay restarts must be absorbed by adaptive `Orbit-PoW-v1` and host-level firewalling if needed.

---

## Why (Plain-Language Explanation)

Orbit enforces message and prekey rate limits primarily on **authenticated connections and tokens**, not IP addresses. For raw socket floods before login, the server keeps only short-lived counters in temporary process memory keyed with a random per-boot secret — never writing IP addresses to logs, databases, or Redis.

