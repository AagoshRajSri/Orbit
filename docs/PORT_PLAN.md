# Legacy Backend Reference & Port Plan (`legacy/backend-v1` -> Target Stack)

> **Status:** `backend/` moved to [`legacy/backend-v1/`](../legacy/backend-v1/) in Phase P0 and **frozen as a historical reference**. Do NOT deploy `legacy/backend-v1`.  
> **Rule:** Master Prompt V2 Section 3 Guardrails and [CLAIMS.md](CLAIMS.md) supersede legacy patterns.

---

## 1. Claims & Guardrail Conflicts in `legacy/backend-v1`

1. **IP Storage & Logging (Violates Claim 1 / Legal Data Minimization):**
   - `security.service.js`, `auditLog.model.js`, `blockedIP.model.js`, `threat-detection.middleware.js`, `deviceRegistry.model.js`, `logger.js`, and `rate-limit.middleware.js` log or persist client IPs, `User-Agent`, and fingerprints. `anomalyDetector.js` (unused middleware) sends client IPs to `https://ipapi.co/`.
   - **Verdict:** **Discard completely** in `apps/relay`.
2. **Durable Message Persistence (Violates Claim 1 — RAM-Only Relay):**
   - `message.model.js` and `message.controller.js` write every DM envelope to MongoDB and expose `GET /api/message/:id`.
   - **Verdict:** **Discard** Mongo persistence; keep only the strict reject-plaintext validation principle in P3 binary envelope codecs.
3. **Email/Password Accounts & ObjectId Public IDs (Violates Claim 2 & Section 7.1):**
   - `auth.controller.js`, `user.model.js`, and `session.model.js` tie identity to email/password, expose Mongo ObjectIds, and return predictable `sessionId`s (note `refreshAccessToken`'s `sessionId` vulnerability documented in [LIVE_APP_NOTES.md](LIVE_APP_NOTES.md)).
   - **Verdict:** **Discard** in P3; replace with 128-bit `inbox_id` + 256-bit `receive_secret` challenge-response auth.
4. **KeyVault & DeviceRegistry Mismatches:**
   - `legacy/backend-v1/src/controllers/keyVault.controller.js` accepts `signature`/`deviceId` without actually verifying ECDSA signatures or checking `DeviceRegistry.revoked`, and `device.controller.js` silently sets `revoked: false` on re-registration.
   - **Verdict:** **Discard**. In v1, single active `device_id`, memory-only client storage by default, opt-in local encrypted VaultStore (server backup default: none per Section 4 pending owner decision).

---

## 2. Reusable Concepts & Regression Assets

| Asset in `legacy/backend-v1` | Verdict | Target Location | Notes |
| :--- | :--- | :--- | :--- |
| Fail-closed env validation (`src/lib/env.js`, `scripts/test-env-config.js`) | **Port pattern** | `apps/relay` (P3) | Extend to check Redis `save ""` / `appendonly no` + key directory secrets. |
| Security response headers (`helmet`, strict CORS, CSP) in `src/index.js` | **Rewrite stricter** | `apps/relay` & `apps/web` (P3/P5) | Drop `'unsafe-inline'`, `'unsafe-eval'`, Google Fonts CDNs, and permissive origin wildcards. |
| Prekey bundle management (`prekey.controller.js`) | **Rewrite** | `apps/relay` directory (P3) | Port to Postgres/SQLite keyed by `inbox_id`, require delivery/request token, add per-requester/target rate limits & last-resort KEM/SPK keys. |
| Negative wire-format validation (`scripts/test-message-validation.js`) | **Port pattern** | `packages/relay-protocol` & `apps/relay` (P3) | Enforce strict fail-closed rejection of plaintext/legacy/oversized binary frames. |
| E2E golden-path smoke check (`scripts/smoke-dm.js`) | **Freeze in legacy; supersede in P4** | `apps/cli` integration tests (P4) | Replace HTTP history fetch & base64 stubs with two `@orbit/cli` clients performing real PQXDH + Double Ratchet + RAM-only queue ACK drain. |
| Everything else (`auth`, `message`, `device`, `keyVault`, `security.service`, `anomalyDetector`, `csrf`, `cluster`, ad-hoc DB scripts) | **Freeze & Discard** | Remains frozen in `legacy/backend-v1/` | Historical reference only. |
