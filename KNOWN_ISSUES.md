# Known Issues (`strip/blind-relay`)

## 1. No Client Yet (End-to-End Verification Pending)
- The legacy `frontend/` client has been deleted to make way for a ground-up strict-TypeScript client and shared `packages/core` library (legacy WebCrypto modules are archived for reference only under `learning/legacy-client-crypto/`).
- Because there is currently no active client, the golden-path relay smoke check (`backend/scripts/smoke-dm.js`) sends a **placeholder ciphertext payload** (`v: 3` base64 stub values) rather than real X3DH/Double-Ratchet ciphertext.
- The blind relay **cannot be verified end to end** (real client key exchange → encryption → relay delivery → decryption) until `packages/core` and a CLI test client exist.

## 2. Health Endpoint & Redirect Caveats (To Rebuild Later)
- `GET /health` in `backend/src/index.js` checks `global.mongoose?.connections`, which is not assigned by `backend/src/lib/db.js`, and uses a static `isRedisAvailable` flag rather than a live ping; in production/container runs without Redis or under standard Mongoose initialization, `/health` can report `mongodb: "disconnected"` / `redis: "disconnected"` regardless of actual state.
- `/health` is exempted from the production HTTPS redirect by exact `req.path !== "/health"` match so local/Docker container healthchecks receive `200 OK`.
- Both `/health` dependency checks (real live probes + tests) and production TLS/proxy redirect behavior must be rebuilt cleanly after the strip.
- Strip Commits 5–9 remain pending (comms providers, Cloudinary, server contacts/presence/receipts, Starweave/Constellation, and legacy crypto/wire formats/fallbacks).

## 3. `user.isLocked` Orphaned Readers
- After removing admin endpoints in Commit 4, **zero writers remain** for `user.isLocked` (`User` schema + `auth.middleware.js` + `lib/utils.js` only read it; `moderationFlags` on `User` also has zero writers).
- Marked with `TODO` comments; remove `isLocked` in Commit 9 unless re-wired to automated abuse controls.

## 4. PII in Logs (To Sanitize After Strip)
Audit of remaining `logger.*` and `console.*` calls in `backend/src/` (intentionally left untouched in Commit 4):
- **HTTP request / error metadata (`ip`, `userId`, `User-Agent`):** `backend/src/lib/logger.js:104-112` (`requestLogger` logs `ip: req.ip`, `userId: req.user?._id?.toString()`, `userAgent`, `path`, `method`), `backend/src/middleware/error.middleware.js:9-15` (`logger.error("API Error", ...)` logs `ip: req.ip`, `path`, `method`, `stack`).
- **Emails, phone numbers & OTPs:** `backend/src/controllers/auth.controller.js:334,336,1279,1437,1550` (logs `validation.data.email` and raw `otp` on dispatch failure), `backend/src/controllers/starweave.controller.js:383,395,404` (logs `email` + canonical pattern), `backend/src/lib/mailer.js:213,279` (logs recipient `to` email), `backend/src/lib/sms.js:49,52,59` (logs `formattedNumber`).
- **IP & `userId`-with-identity/device in security & middleware:** `backend/src/services/security.service.js:36,52` (`[AUDIT]` logs `userId`, `ip`, `riskScore`, `details`; `blockIp` logs `ip`), `backend/src/middleware/csrf.middleware.js:119` (logs `req.ip`), `backend/src/middleware/anomalyDetector.js:77,105,123,131` (logs `userId`, `deviceId`, `distKm`, `riskScore`), `backend/src/middleware/auth.middleware.js:112,118` (logs `decoded.userId`).
- **User/conversation/message IDs:** `backend/src/controllers/prekey.controller.js:274` (`req.user._id`), `backend/src/controllers/nexus.controller.js:359,368` (`userId`, `nexus._id`), `backend/src/socket/socket.js:213,220,419,473,495,507,580,619,659,685,692,743` (`socket.userId`, `messageId`, `nexusId`, offline count).
- **Message size / ciphertext:** no `logger.*` or `console.*` call currently logs raw ciphertext or byte size.

