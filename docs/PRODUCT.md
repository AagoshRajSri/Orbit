# [DRAFT] Orbit Product Vision & v1 Scope

> **Status:** **DRAFT** — Pre-audit, pre-release transformation (active strip & refactor).  
> **Tagline:** *Private by design. Fast by default.*  
> **Internal Codename:** Orbit *(public brand name subject to trademark clearance — see [LEGAL_CHECKLIST.md](LEGAL_CHECKLIST.md))*.

---

## 1. Core Thesis

Orbit is a **blind-relay, end-to-end encrypted messenger** engineered around two invariants:

1. **The relay and app store no readable user data by default.** Messages, media decryption keys, and contact lists never live in readable form on Orbit servers, and client state is memory-only unless the user explicitly enables an encrypted local vault.
2. **Lowest practical delivery latency.** Persistent warm connections, binary framing, prekey prefetching, and a zero-DB-hop relay hot path keep p50/p95/p99 end-to-end latency minimal, with optional metadata hardening available as an opt-in mode.

---

## 2. Target Audience (v1)

- **18+ Adults Only:** v1 is strictly for adults aged 18 and older. Onboarding requires an explicit 18+ age confirmation and acceptance of Terms of Service and Acceptable Use Policy.
- **Initial Rollout:** General adult public via invite-only adult beta following security audit and legal review; higher-risk / high-profile user workflows are planned after v1 core reliability and audit hardening.
- **Youth explicitly out of v1:** No youth-targeted features, copy, or onboarding flows.

---

## 3. Platforms & Security Tiers

Orbit ships two client tiers sharing a common TypeScript core (`@orbit/core`) and explicitly discloses the trust difference in UI and documentation:

| Tier | Platform | Binary / Code Integrity | Key Storage | Trust Disclosure |
| :--- | :--- | :--- | :--- | :--- |
| **Strong Tier** | Native Desktop & Mobile (Tauri 2) | Signed native installers / store packages | OS Keystore (Keychain / Keystore / DPAPI) + memory-only default | Preferred for users concerned about server-compromise JS injection. |
| **Convenience Tier** | Web SPA (Browser) | Server-delivered JavaScript + strict CSP/SRI | Non-extractable WebCrypto `CryptoKey`s in memory (or Argon2id-encrypted local vault) | A compromised origin server can serve modified JS to a browser session; disclosed openly in UI and docs. |

---

## 4. v1 Feature Scope

### Included in v1
- **Keypair Identity (No Account / No Email / No Phone):**
  - Identity is a client-generated cryptographic keypair.
  - Public `inbox_id` for envelope routing + separate 256-bit client-generated `receive_secret` for inbox authentication (server stores only a domain-separated hash of `receive_secret`).
  - Explicit key-loss / recovery flow (recovery phrase and/or device linking — design finalized before implementation).
- **1:1 End-to-End Encrypted Messaging:**
  - Audited cryptographic primitives (choice between `libsodium` or audited JS/WASM equivalents — see Step 8 gate) providing forward secrecy, post-compromise security (ratchet), real signed prekeys & one-time prekeys, authenticated encryption, and replay protection.
  - Trust-on-first-use (TOFU) key-change warnings and out-of-band safety-number verification.
  - Contact discovery strictly via explicit QR code or handle exchange (zero public directory or user search).
- **End-to-End Encrypted Media (Step 14, after text relay stabilizes):**
  - Client-side EXIF/metadata stripping, on-device compression/transcoding before encryption, tiny inline thumbnail (`~1 KB`), size-bucket padding, and chunked authenticated encryption with a **random per-file key**.
  - Decryption key travels solely inside the E2EE message envelope; S3-compatible blob store holds opaque ciphertext with mandatory TTL expiry (`24–72h` default) and optional 1:1 burn-after-read.
- **RAM-Only Relay & Binary Protocol:**
  - Stateless/RAM-only message relay with Redis queues (persistence OFF, short TTL) and Postgres/SQLite directory storing **only** public keys, prekeys, and hashed `receive_secret` / hashed abuse block-list entries.
- **Client Storage Modes:**
  - **Default:** Memory-only (wiped on close, lock, or configurable background timeout).
  - **Opt-in Encrypted Vault:** Argon2id(passphrase) + OS keystore (where available), per-chat persistence toggles (text/media), disappearing messages, and local panic wipe (own device only).
  - Current storage mode is prominently surfaced in Settings UI.
- **Opt-in Metadata Hardening:**
  - Fast mode is default; fixed-size envelope padding and randomized relay/client send delays are opt-in ("metadata hardening").
- **Safety & Abuse Baseline:**
  - Client-side block and mute; per-inbox rate limits and proof-of-work (PoW) against spam/unsolicited contact floods; voluntary client-side **Report** forwarding; operator inbox block-list by hashed `inbox_id` and blob takedown by `blobId` with zero content/IP logging.
- **Dark Visual Theme:**
  - Minimal, accessible dark CSS design system (without heavy 3D canvases, audio engines, or unverified third-party fonts/assets).

### Explicitly Deferred or Out of Scope for v1
- **Group Messaging (Nexus):** Deferred to post-v1 (planned via MLS, not hand-rolled sender keys).
- **Push Notifications (APNs/FCM):** Deferred pending privacy and legal review of content-free wake-up metadata leaks.
- **Self-Hostable Relay:** Deferred (operators carry independent legal obligations).
- **Tor / Onion Routing Mode:** Kept behind a build flag, default OFF; not shipped or advertised in v1.
- **Always-on Presence, Typing Indicators, Read Receipts:** Stripped; may return later strictly as opt-in features (off by default).
- **Social Feed, GraphQL, Spotify Rooms, Biometric Star/Face Auth:** Permanently removed from the messenger.

---

## 5. Known Limitations (v1)

- **Pre-audit / Beta:** Do not rely on Orbit for high-stakes life-safety secrecy until external cryptographic and security audits are complete.
- **Relay Metadata Visibility:** The relay observes routing `inbox_id`, socket connection timing, IP addresses transiently in network memory (never persisted/logged by Orbit), and message sizes/arrival times (unless metadata hardening is enabled). See [THREAT_MODEL.md](THREAT_MODEL.md).
- **Web Tier Trust:** Browser users depend on the web server delivering unmodified JavaScript at load time.

