# Known Issues (`strip/blind-relay`)

## 1. No Client, Unverified Accounts & Relay Persistence (End-to-End Verification Pending)
- **accounts are unverified in this branch until step 7; DO NOT DEPLOY this branch.** (Signup/login temporarily run without email/OTP verification after comms provider removal until `email` is stripped in plan step 7 / keypair identity.)
- The legacy `frontend/` client has been deleted to make way for a ground-up strict-TypeScript client and shared `packages/core` library (legacy WebCrypto modules are archived for reference only under `learning/legacy-client-crypto/`).
- Messages are still persisted in MongoDB and `backend/scripts/smoke-dm.js` verifies history via `GET /api/message/:id`; both change in the relay rewrite (plan step 9), when the smoke test must verify delivery via Socket.IO plus the Redis offline queue instead.
- **Relay-rewrite design inputs (plan step 9):**
  1. Offline queue is **at-most-once**: the reconnect drain in `backend/src/socket/socket.js` calls `rpop` then `socket.emit` with no client ack, so a socket drop in between loses the message. `emitToUser` also has a check-then-emit race (`fetchSockets`, then emit or queue). The rewrite must be ack-based with atomic in-flight state.
  2. With the directory/search/profile endpoints gone (Commit 7), there is no way for a client to learn another user's ID; this is expected until keypair identity (plan step 7). Currently `backend/scripts/smoke-dm.js` depends on the IDs returned by signup.
- Because there is currently no active client, the golden-path relay smoke check (`backend/scripts/smoke-dm.js`) sends a **placeholder ciphertext payload** (`v: 3` base64 stub values) rather than real X3DH/Double-Ratchet ciphertext.
- The blind relay **cannot be verified end to end** (real client key exchange → encryption → relay delivery → decryption) until `packages/core` and a CLI test client exist.

## 2. Health Endpoint & Redirect Caveats (To Rebuild Later)
- `GET /health` in `backend/src/index.js` checks `global.mongoose?.connections`, which is not assigned by `backend/src/lib/db.js`, and uses a static `isRedisAvailable` flag rather than a live ping; in production/container runs without Redis or under standard Mongoose initialization, `/health` can report `mongodb: "disconnected"` / `redis: "disconnected"` regardless of actual state.
- `/health` is exempted from the production HTTPS redirect by exact `req.path !== "/health"` match so local/Docker container healthchecks receive `200 OK`.
- Both `/health` dependency checks (real live probes + tests) and production TLS/proxy redirect behavior must be rebuilt cleanly after the strip.
- **Raw IDs in interim (Commit 9):** `obfuscation.js` (`orb_*` ID encryption + `orbit-default-obfuscation-secret`) and `idResolver.middleware.js` were deleted. HTTP routes, payloads, and Socket.IO events now pass/return raw Mongo ObjectIds directly until keypair identity replaces ObjectId identifiers in plan step 7.
  - Note: raw MongoDB ObjectIds are public identifiers and partly predictable (first 4 bytes are creation timestamp).
- **Post-strip hardening caveats (Phase 2 cleanup):**
  - `GET /api/prekeys/bundle/:userId` lets any authenticated user pop/drain one-time prekeys (only IP-level rate limiting applies today; needs per-requester limits and a last-resort key).
  - `AuditLog`, `BlockedIP`, `GET /api/auth/security-logs`, and `DeviceRegistry` (`registrationIp`, `lastSeenIp`) store IP addresses in MongoDB, contradicting the no-IP-logging claim in `docs/CLAIMS.md`.
  - `PUT /api/auth/update-profile` and email/password/session auth are temporary until plan step 7 (keypair identity).
  - Messages are persisted in MongoDB (temporary until plan step 9 RAM-only relay rewrite).
- All 9 backend strip commits (`strip-complete`) plus the Nexus seal (`sealed/nexus` branch, `strip-complete-2` tag) are complete. Next phase: design gate (crypto choice, RAM-only relay architecture, port plan, protocol skeleton), then `packages/core` and `apps/relay`.

## 3. Open DM Send Authorization & Removed Server Abuse Controls (Commit 7 & Commit 9)
- `POST /api/message/send/:id` (`sendMessage` in `backend/src/controllers/message.controller.js`) never enforced contact membership or `blockedContacts` checks; only `protectRoute` gates delivery.
- Removing contacts, `blockedContacts`, `reportContact`, and `User.moderationFlags` in Commit 7 removes the only server-side block/report controls, leaving **no server-side sender blocklist, allowlist, or per-pair anti-spam gate** against unsolicited DMs from any authenticated user who knows a `receiverId` until sealed-sender / client-side blocking / relay rate controls are designed.
- In Commit 9, `User.isLocked` (which had zero remaining writers after admin removal) was also deleted from `User`, `auth.middleware.js`, and `lib/utils.js`.

## 4. Removed Plaintext & Legacy Crypto Surface (Commit 9)
- DM `POST /api/message/send/:id` accepts strictly `v: 3` Double Ratchet envelopes (`.strict()` schema); group messaging (Nexus) has been sealed to branch `sealed/nexus` (`strip-complete-2`).
- Plaintext `text`/`image` fields, v1 RSA-OAEP, v2 ECDH, unknown fields, and `PATCH /api/message/:messageId` (`updateMessage`) are removed and rejected with `400 VALIDATION_ERROR` (no silent stripping).
- `hybridKem` (`/api/prekeys/hybrid-bundle`) and unused `lib/encryption.js` were deleted.

## 4. PII in Logs (To Sanitize After Strip)
Audit of remaining `logger.*` and `console.*` calls in `backend/src/` (intentionally left untouched in Commit 4):
- **HTTP request / error metadata (`ip`, `userId`, `User-Agent`):** `backend/src/lib/logger.js:104-112` (`requestLogger` logs `ip: req.ip`, `userId: req.user?._id?.toString()`, `userAgent`, `path`, `method`), `backend/src/middleware/error.middleware.js:9-15` (`logger.error("API Error", ...)` logs `ip: req.ip`, `path`, `method`, `stack`).
- **Emails:** `backend/src/controllers/starweave.controller.js:383,395,404` (logs `email` + canonical pattern).
- **IP & `userId`-with-identity/device in security & middleware:** `backend/src/services/security.service.js:36,52` (`[AUDIT]` logs `userId`, `ip`, `riskScore`, `details`; `blockIp` logs `ip`), `backend/src/middleware/csrf.middleware.js:119` (logs `req.ip`), `backend/src/middleware/anomalyDetector.js:77,105,123,131` (logs `userId`, `deviceId`, `distKm`, `riskScore`), `backend/src/middleware/auth.middleware.js:112,118` (logs `decoded.userId`).
- **User/conversation/message IDs:** `backend/src/controllers/prekey.controller.js:274` (`req.user._id`), `backend/src/controllers/nexus.controller.js:359,368` (`userId`, `nexus._id`), `backend/src/socket/socket.js:213,220,419,473,495,507,580,619,659,685,692,743` (`socket.userId`, `messageId`, `nexusId`, offline count).
- **Message size / ciphertext:** no `logger.*` or `console.*` call currently logs raw ciphertext or byte size.

