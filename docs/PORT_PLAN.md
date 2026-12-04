# [DRAFT] Legacy Backend Component Port Plan (`legacy/backend-v1` -> Target Stack)

> **Status:** **DRAFT** — Audit of every surviving file in `backend/src/`, `backend/scripts/`, `backend/tests/`, and build/CI config as of `strip-complete-2`.  
> **Verdict Key:**
> - **Keep & Port:** Core behavior/logic ports directly into strict TypeScript (`apps/relay` or `packages/core`) with minor type cleanup.
> - **Rewrite:** Concept stays, but legacy implementation violates blind-relay invariants, uses Express/Mongoose patterns, or has bugs.
> - **Discard:** Belongs to pre-strip password/session/ObjectId architecture or contradicts verifiable security claims.

---

## 1. Verifiable Claims Conflicts (Flagged)

Three surviving subsystems in `backend/` directly conflict with [CLAIMS.md](CLAIMS.md) and [THREAT_MODEL.md](THREAT_MODEL.md) and **MUST NOT** be ported as-is:

1. **IP Storage & Logging Conflicts (Violates Claim C-04 & No-IP-Logging):**
   - [security.service.js](../backend/src/services/security.service.js), [auditLog.model.js](../backend/src/models/auditLog.model.js), [blockedIP.model.js](../backend/src/models/blockedIP.model.js), [threat-detection.middleware.js](../backend/src/middleware/threat-detection.middleware.js), and `GET /api/auth/security-logs` persist `ip`, `userAgent`, and browser fingerprints in MongoDB.
   - [device.controller.js](../backend/src/controllers/device.controller.js) & [deviceRegistry.model.js](../backend/src/models/deviceRegistry.model.js) persist `registrationIp` and `lastSeenIp` in MongoDB.
   - [anomalyDetector.js](../backend/src/middleware/anomalyDetector.js) sends client source IPs to third-party `https://ipapi.co/${ip}/json/`.
   - [logger.js](../backend/src/lib/logger.js) logs `req.ip`, `userId`, and `userAgent` on every HTTP request, and [rate-limit.middleware.js](../backend/src/middleware/rate-limit.middleware.js) keys rate limits by IP.
2. **Message Persistence Conflict (Violates Claim C-01):**
   - [message.model.js](../backend/src/models/message.model.js) and [message.controller.js](../backend/src/controllers/message.controller.js) write every DM ciphertext envelope (`Message.save()`) to MongoDB and serve history via `GET /api/message/:id`. In target Step 9, the relay is RAM-only (Redis with RDB/AOF disabled + TTL expiry).
3. **Key Vault Scope Conflict (Must Align with Claim C-05):**
   - [keyVault.controller.js](../backend/src/controllers/keyVault.controller.js), [keyVault.model.js](../backend/src/models/keyVault.model.js), and [syncManifest.model.js](../backend/src/models/syncManifest.model.js) bind encrypted vaults to Mongo `userId` and default toward cloud sync. Under **C-05**, client storage is **memory-only by default**; any server-stored Argon2id-encrypted key vault backup is strictly **opt-in**, re-keyed by `inbox_id`, stripped of Nexus `senderKeys`, and reviewed before inclusion in v1.

---

## 2. Component-by-Component Inventory

| Legacy Component | Current Role | Verdict | Claims Conflict? | Reason |
| :--- | :--- | :--- | :--- | :--- |
| `src/lib/env.js` + `scripts/test-env-config.js` | Fail-closed startup env validation (`ALLOW_SIGNUP` strict bool, zero fallback secrets) | **Keep and Port** | Aligned (C-08) | Clean fail-closed contract; extend in `apps/relay` to check Redis persistence (`CONFIG GET save/appendonly`), Postgres/SQLite URL, and key directory secrets. |
| `src/index.js` Helmet / CSP / HSTS / Permissions-Policy | Security response headers | **Keep and Port** | — | Keep strict CSP/HSTS/Permissions-Policy; drop `'unsafe-inline'`, `'unsafe-eval'`, `https://fonts.googleapis.com`, `https://fonts.gstatic.com`, and wildcard `ws:`/`https:` `connectSrc`. |
| `src/index.js` `/health` & HTTPS redirect | Liveness probe + HTTP->HTTPS redirect | **Rewrite** | — | Legacy `/health` checks unset `global.mongoose` and static `isRedisAvailable`; replace with live DB + Redis ping + persistence-off check and proxy-aware TLS policy with automated tests. |
| `src/index.js` CORS + `src/middleware/csrf.middleware.js` | CORS allowlist + Double-Submit Cookie CSRF | **Rewrite** | — | Drop hardcoded `orbitnexus.vercel.app`, `onrender.com`, `orbit-ajgs`; keypair signature / bearer `receive_secret` auth removes cookie-CSRF surface (keep strict CORS allowlist). |
| `src/middleware/rate-limit.middleware.js` | Express HTTP rate limits (with RedisStore) | **Rewrite** | **Yes (IP keying)** | Drop dead `aiGenerationLimiter`, dev loopback skip in prod-like tests, and IP keys; replace with per-`inbox_id` counters + stateless Proof-of-Work challenge. |
| `src/middleware/threat-detection.middleware.js` | Tarpitting + IP risk scoring + auto `BlockedIP` | **Discard** | **Yes (C-04 IP logs)** | Persists IPs to Mongo (`BlockedIP`, `AuditLog`) and uses artificial `setTimeout` delays violating C-04 & latency invariants. |
| `src/middleware/anomalyDetector.js` | Unused IP-hopping + third-party GeoIP middleware | **Discard** | **Yes (C-04 IP leak)** | Dead code that leaks client IPs to `ipapi.co` and mutates `DeviceRegistry.lastSeenIp`. |
| `src/services/security.service.js`, `models/auditLog.model.js`, `models/blockedIP.model.js` | IP/UA fingerprinting, DB audit log, IP blocks | **Discard** | **Yes (C-04 IP logs)** | Replaced by redacted structured operational logs (zero IP/PII) and hashed `inbox_id` operator blocklist (`THREAT_MODEL.md`). |
| `src/lib/logger.js`, `middleware/logger.middleware.js`, `middleware/error.middleware.js` | Console/JSON request & error logging | **Rewrite** | **Yes (C-01 / C-04)** | Has `global.__requestId` race across concurrent requests and logs `req.ip`, `userId`, `User-Agent`; replace with `AsyncLocalStorage` request IDs + fail-closed redaction filter. |
| `src/controllers/auth.controller.js`, `routes/auth.route.js`, `models/user.model.js`, `models/session.model.js`, `lib/utils.js`, `middleware/auth.middleware.js` | Email/password signup/login, bcrypt, JWT + DB session revocation, temporary `update-profile` | **Discard** | **Yes (C-04 PII)** | Temporary bridge only; replaced in Step 7 by zero-PII keypair `inbox_id` + `H(receive_secret)` inbox auth and challenge-response proofs. |
| `src/controllers/prekey.controller.js`, `routes/prekey.route.js`, `models/prekeyBundle.model.js` | Publish, replenish, fetch X3DH prekeys (SPK + OPKs) | **Rewrite** | — | Keep protocol concept; port to Postgres/SQLite keyed by `inbox_id`, add per-requester OPK drain limits + last-resort SPK/OPK fallback, and adapt fields to Step 8 crypto gate choice. |
| `src/controllers/message.controller.js`, `routes/message.route.js`, `models/message.model.js` | HTTP DM history + strict `v: 3` Zod validation (`Message.save()`) | **Rewrite** | **Yes (C-01 persistence)** | **Discard** Mongo `Message` persistence and `GET /api/message/:id`; **keep** strict `.strict()` schema fail-closed plaintext/unknown-field rejection spirit in binary/relay validation. |
| `src/socket/socket.js` | Socket.IO auth, Redis adapter, `offline_queue` `rpop`/`lpush` | **Rewrite** | — | At-most-once `rpop` & `fetchSockets()` race must be replaced in Step 9 by atomic ACKed delivery queue + binary framing (after Step 10 transport benchmark). |
| `src/controllers/device.controller.js`, `routes/device.route.js`, `models/deviceRegistry.model.js` | ECDSA device registration & trust/revoke | **Discard** | **Yes (C-04 IP logs)** | Stores `registrationIp` / `lastSeenIp` and ties to `userId`; redesign multi-device linking later cleanly around keypair identity without IP storage. |
| `src/controllers/keyVault.controller.js`, `routes/keyVault.route.js`, `models/keyVault.model.js`, `models/syncManifest.model.js` | Encrypted cloud backup + hash-chained manifest | **Rewrite** | **Review (C-05 opt-in)** | Hash-chain rollback protection is good design, but must be decoupled from `userId`/Nexus `senderKeys`, re-keyed by `inbox_id`, and gated behind explicit user **opt-in** in Settings. |
| `src/middleware/validation.middleware.js`, `validateObjectId.middleware.js` | Body validator & Mongo ObjectId param check | **Rewrite** | — | Keep Zod request validation pattern; replace ObjectId validator with fixed-length `inbox_id` / binary validation. |
| `src/lib/db.js`, `src/lib/redis.js`, `src/cluster.js` | Mongoose setup, ioredis client, Node cluster spawner | **Rewrite** | — | Replace Mongoose with Postgres/SQLite pool; add strict Redis `save ""` / `appendonly no` startup check; evaluate clustering vs stateless containers behind Redis Pub/Sub. |
| `scripts/smoke-dm.js` | Signup -> Login -> v3 DM -> Socket + HTTP verify | **Keep and Port** | Temporarily uses HTTP history | Port in Step 7/9 to keypair `inbox_id` registration -> binary relay send -> offline reconnect ACK drain verification (zero HTTP history fetch). |
| `scripts/test-message-validation.js`, `scripts/test-removed-routes.js` | Negative wire-format & deleted-route 404 tests | **Keep and Port** | Aligned (C-02) | Keep as negative regression harness verifying relay rejects plaintext/legacy/oversized envelopes cleanly. |
| `tests/k6-auth-crypto.js`, `scripts/measure-heap.js` | Legacy load & memory probes | **Rewrite** | — | Replace with Step 10 blind-relay benchmark suite (`p50`/`p95`/`p99`, msgs/sec, RAM/conn, chaos reconnect tests per C-06). |
| `backend/clear-db-completely.js`, `clear-messages.js`, `check-db-keys.js`, `drop-index.js`, `test-token.js`, `src/scripts/*` | Ad-hoc Mongo CLI utilities | **Discard** | — | Archive inside `legacy/backend-v1`; obsolete without MongoDB. |
| `Dockerfile`, `docker-compose.yml`, `.github/workflows/security.yml` | Container build, local stack, CI (`npm audit`, Semgrep, TruffleHog) | **Keep and Port** | Aligned (C-08) | Update for TS monorepo (`packages/core`, `apps/relay`), Redis `--save "" --appendonly no`, Postgres, strict `tsc`/`eslint`/license check/`gitleaks` CI gates. |

