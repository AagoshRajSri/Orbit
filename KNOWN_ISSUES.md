# Known Issues (`strip/blind-relay`)

## 1. No Client Yet (End-to-End Verification Pending)
- The legacy `frontend/` client has been deleted to make way for a ground-up strict-TypeScript client and shared `packages/core` library (legacy WebCrypto modules are archived for reference only under `learning/legacy-client-crypto/`).
- Because there is currently no active client, the golden-path relay smoke check (`backend/scripts/smoke-dm.js`) sends a **placeholder ciphertext payload** (`v: 3` base64 stub values) rather than real X3DH/Double-Ratchet ciphertext.
- The blind relay **cannot be verified end to end** (real client key exchange → encryption → relay delivery → decryption) until `packages/core` and a CLI test client exist.

## 2. Pre-Strip Backend Caveats Pending Upcoming Commits
- `GET /health` in `backend/src/index.js` checks `global.mongoose?.connections`, which is not assigned by `backend/src/lib/db.js`, causing `services.mongodb` to report `"disconnected"` even when Mongoose is connected.
- Strip Commits 4–9 remain pending (admin/telemetry, comms providers, Cloudinary, server contacts/presence/receipts, Starweave/Constellation, and legacy crypto/wire formats/fallbacks).

