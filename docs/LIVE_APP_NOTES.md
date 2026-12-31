# Live App Security Notes (`archive/pre-strip` Investigation)

> **Status:** Read-only audit of tag `archive/pre-strip` (represents the legacy deployed application).  
> **Safety Rule:** No edits were made to `main` or `archive/pre-strip`. A review-only unified diff patch is drafted in [`docs/patches/archive-pre-strip-hotfix.patch`](patches/archive-pre-strip-hotfix.patch).

---

## 1. Summary of Findings on `archive/pre-strip`

| Issue | Present on `archive/pre-strip`? | Exact Location | Severity |
| :--- | :--- | :--- | :--- |
| Refresh-by-`sessionId` bypass (token refresh without `refresh_jwt` cookie) | **YES** | `backend/src/lib/utils.js:L72-L79` | **Critical** |
| Hardcoded admin email + password | **YES** | `backend/src/controllers/admin.auth.controller.js:L4-L5` | **Critical** |
| Hardcoded `"fallback_secret"` JWT signing/verification secret | **YES** | `backend/src/controllers/admin.auth.controller.js:L14`, `backend/src/socket/socket.js:L172` | **Critical** |

*(Additional hardcoded fallback noted outside admin auth: `STARWEAVE_SECRET = process.env.STARWEAVE_SECRET || 'starweave_fallback_secret_123'` at `archive/pre-strip:backend/src/controllers/starweave.controller.js:L48`.)*

---

## 2. Refresh-by-`sessionId` Fallback & `sessionId` Format

### Exact Behaviour
1. **Where `sessionId` is created:** `generateToken()` (`archive/pre-strip:backend/src/lib/utils.js:L22-L55`) inserts a Mongoose `Session` document (`archive/pre-strip:backend/src/models/session.model.js:L3-L15`) and returns `sessionId: session._id.toString()`.
2. **Format of `sessionId`:** Standard **24-character hex MongoDB ObjectId** (12 bytes: 4-byte Unix timestamp seconds + 5-byte process/random + 3-byte monotonic counter). It is **not** a cryptographic secret and has sequential/timestamp structure.
3. **Where `sessionId` is leaked/returned:** `auth.controller.js` (`L370`, `L592`, `L1234`, `L1605`, `L1836`) returns `sessionId` in JSON responses (`signup`, `login`, `checkAuth`).
4. **The vulnerability (`archive/pre-strip:backend/src/lib/utils.js:L72-L79`):**
   ```js
   // Fallback for mobile devices / cross-origin setups where httpOnly cookies are stripped by browser
   if (!session && req.body?.sessionId) {
     const reqSessionId = req.body.sessionId;
     const existingSession = await Session.findOne({ _id: reqSessionId, isValid: true });
     if (existingSession && (Date.now() - existingSession.lastActive.getTime() < 7 * 24 * 60 * 60 * 1000)) {
       session = existingSession;
     }
   }
   ```
   - `POST /api/auth/refresh` is also exempted from CSRF in `archive/pre-strip:backend/src/middleware/csrf.middleware.js:L20`.
   - Any attacker who learns or predicts a `sessionId` of an active session can `POST /api/auth/refresh` with `{ "sessionId": "<24-hex-oid>" }` (with no `refresh_jwt` cookie) and receive a brand-new `accessToken`, `authToken`, and rotated `refresh_jwt` cookie for that user.

### Frontend Dependency Caveat (Why the Draft Patch Matters)
- `archive/pre-strip:frontend/src/lib/axios.jsx:L107-L108` and `archive/pre-strip:frontend/src/lib/socket.js:L111-L112` send `{ sessionId }` to `POST /auth/refresh` as a fallback when third-party cookies are blocked in cross-origin Vercel + Render deployments.
- **Implication for applying to `main`:** Removing the `sessionId` fallback stops unauthenticated session takeover immediately, **and** if mobile/Safari cross-origin users still lose `refresh_jwt` cookies, the clean replacement is either:
  1. Serve frontend & API from the same site (`SameSite=Lax` / `Strict` first-party cookies) so `refresh_jwt` cookies are not stripped, **OR**
  2. Have the client retain and submit the actual high-entropy `refreshToken` (256-bit random token checked against `SHA-256` `Session.refreshTokenHash`), never a public MongoDB ObjectId. *(In-memory/header transport exposes the refresh token to XSS if JS can read it, so same-site `httpOnly` cookie is strongly preferred.)*

---

## 3. Hardcoded Admin Credentials & `"fallback_secret"`

1. **`archive/pre-strip:backend/src/controllers/admin.auth.controller.js:L4-L16`:**
   - `const ADMIN_USERNAME = "aagosh0000@gmail.com";`
   - `const ADMIN_PASSWORD = "Aagosh_0000";`
   - `jwt.sign({ role: "admin", username }, process.env.JWT_SECRET || "fallback_secret", { expiresIn: "12h" });`
2. **`archive/pre-strip:backend/src/socket/socket.js:L172`:**
   - `const decoded = jwt.verify(token, process.env.JWT_SECRET || (socket.isAdmin ? "fallback_secret" : process.env.JWT_SECRET));`
3. **Risk:** Because these literals are present in git history, anyone with repo access (or historical commit visibility) can log into the legacy admin panel, and if `JWT_SECRET` is ever unset, forge arbitrary admin tokens signed with `"fallback_secret"`.
4. **Operational Note:** Because `ADMIN_PASSWORD = "Aagosh_0000"` and `"aagosh0000@gmail.com"` existed on `main`/`archive/pre-strip`, **rotate that password anywhere it was reused**, invalidate all existing `admin_jwt` tokens (or rotate `JWT_SECRET`), and set `ADMIN_USERNAME` + `ADMIN_PASSWORD` (or a bcrypt hash) purely via runtime environment variables.

---

## 4. Reviewing & Applying the Draft Patch

- Patch file: [`docs/patches/archive-pre-strip-hotfix.patch`](patches/archive-pre-strip-hotfix.patch)
- **Before applying to the live app:**
  1. Confirm `JWT_SECRET`, `ADMIN_USERNAME`, and `ADMIN_PASSWORD` are configured in the live hosting environment (the patched code **fails closed** when any of them are missing).
  2. Rotate `JWT_SECRET` and any reused admin password immediately upon deploy.
  3. Confirm whether the live deployment runs same-origin/first-party cookies; if third-party cookies are still required, update the frontend client to send a cryptographically random `refreshToken` or migrate to same-site routing rather than restoring `sessionId`.
