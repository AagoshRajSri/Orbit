# Known Issues (`strip/blind-relay` / P0 Housekeeping)

## 1. Frozen Legacy Reference (`legacy/backend-v1`) — Not Deployable
- `backend/` was moved to [`legacy/backend-v1/`](legacy/backend-v1/) in Phase P0 and is **frozen strictly as a historical reference** (not deployable).
- Because the legacy `frontend/` client has been deleted and `packages/core` / `apps/relay` are P0 scaffolds only, **no end-to-end live encrypted message flow exists yet**.
- `legacy/backend-v1/scripts/smoke-dm.js` sends base64 placeholder ciphertext stubs, relies on signup-returned ObjectIds, persists encrypted messages in MongoDB, and requires live local `127.0.0.1:27017` (MongoDB) and `127.0.0.1:6379` (Redis) services to run full integration steps.
- `legacy/backend-v1/src/socket/socket.js` uses at-most-once `rpop` queue drain without client `ack` and has a `fetchSockets()` check-then-emit race; both are replaced cleanly in Phase P3 (`apps/relay`).
- `GET /health` in `legacy/backend-v1/src/index.js` checks unset `global.mongoose?.connections` and static `isRedisAvailable`; real dependency probes + Redis persistence-off guards are built in Phase P3.

## 2. Live App (`archive/pre-strip` / `main`) Critical Findings
- Verified on `archive/pre-strip`: `refreshAccessToken` accepts a public 24-hex ObjectId `req.body?.sessionId` fallback without `refresh_jwt`, and `admin.auth.controller.js` / `socket.js` contain hardcoded admin credentials and `"fallback_secret"`.
- Detailed in [`docs/LIVE_APP_NOTES.md`](docs/LIVE_APP_NOTES.md) with a review-only patch at [`docs/patches/archive-pre-strip-hotfix.patch`](docs/patches/archive-pre-strip-hotfix.patch).

## 3. Legacy Crypto & Server Caveats Tracked for Greenfield P1–P4
- **14 Legacy Client Crypto Defects (`learning/legacy-client-crypto/`):** Missing identity pinning/TOFU, replay without OPK, missing identity binding in KDF/AAD, `sigKey || ik` fallback bug, JSON AAD, pre-AEAD state mutation, first-msg `pn > 0` crash, unrejected `n < Nr` + unbounded `MKSKIPPED`, extractable `DHs`, missing SPK schedule & last-resort prekey, OPK drain endpoint, silent PQ fallback, server-less sealed sender HMAC, and short 4-digit unverified device-link SAS (`deviceTrust.js`). Tracked in Master Prompt V2 Section 6.8 to become failing tests first in P2 (`packages/core`), with multi-device SAS deferred until post-v1 multi-device support returns.
- **IP & PII in `legacy/backend-v1`:** `AuditLog`, `BlockedIP`, `DeviceRegistry`, `logger.js`, and `anomalyDetector.js` store or transmit IP addresses; none of these modules are carried into `apps/relay` (P3).
- **Pre-Audit Cryptographic Dependencies:** Per [ADR 0001](docs/adr/0001-cryptographic-primitives-and-protocol.md) and [`docs/DEPENDENCIES.md`](docs/DEPENDENCIES.md), `@noble/post-quantum` (`ML-KEM-768`) has no independent third-party audit yet (`UNAUDITED` — self-audited `v0.6.1`), and `@noble/hashes/argon2` independent audit scope must be verified before P4 `VaultStore`.
- **Untracked Local `backend/.env`:** The user's pre-existing `backend/.env` remains gitignored on disk outside version control; `gitleaks` scans must target tracked/workspace source directories (`gitleaks dir packages apps docs scripts legacy`) rather than unscoped directory scans.
