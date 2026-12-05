# [DRAFT] Orbit Privacy Policy (Pre-Audit v1 Target — Requires Legal Counsel Review)

> **Status:** **DRAFT** — Reflects target v1 blind-relay architecture. Must receive qualified legal review before any public launch ([`LEGAL_CHECKLIST.md`](LEGAL_CHECKLIST.md) Section 5).  
> **Eligibility:** Adults **18+** only.

---

## 1. Summary: Minimal Data by Architecture

Orbit (internal codename; final public brand subject to trademark clearance) is engineered so the server operator cannot read your messages and holds as little durable data as possible:

- **End-to-End Encrypted Content:** Text messages, delivery receipts, and attachments (when added) are encrypted on your device before leaving it. The relay and key directory never receive message plaintext or private keys.
- **No Accounts with Personal Identifiers:** Orbit does not ask for or store your email address, phone number, legal name, contact list, or user profile.
- **No Server-Side Recovery Backups in v1:** Losing your recovery phrase/device without your own optional local encrypted export means losing access to your identity and un-saved local history.

---

## 2. What Data Is Processed & Stored

### A. Key Directory (Durable Until Inbox Deletion)
- `inbox_id` (random 128-bit public routing ID)
- Domain-separated hash of your `receive_secret` (used for challenge-response authentication)
- Public identity keys (`Ed25519` + `X25519`), signed prekey, one-time prekeys, and post-quantum `ML-KEM-768` prekeys
- Hashes of active delivery/request tokens
- Operator abuse block-list hashes (storing **no message content and no IP addresses**)

Deleting your inbox removes its directory keys, token hashes, and queued envelopes.

### B. Message Relay Queue (Strictly RAM-Only — Zero Disk Persistence)
- Sealed encrypted envelopes queued while a recipient is offline live **only in RAM** (Redis with persistence disabled).
- Default limits (configurable): **`72 hours` TTL**, max **`1,000` messages** or **`16 MiB`** per inbox.
- **Message-Loss Semantics:** Because queued envelopes are never written to disk, if the relay restarts, crashes, hits inbox capacity, or your contact stays offline past `72 hours`, **undelivered queued envelopes are permanently dropped**.

### C. Host Infrastructure & Network IP Visibility (Important Disclosure)
- Orbit connects directly to a **TLS 1.3 origin server** with **no CDN or WAF proxy** in v1/beta so no third-party CDN sees your connections.
- **Orbit application code never logs or persists your IP address.** However, **the hosting provider, datacenter network routers, and operating-system TCP/TLS stack necessarily observe your source IP address, port, TLS handshake timing, and encrypted packet sizes** while your connection is active. Orbit does not hide from your ISP or hosting infrastructure that you are connected to the relay.

### D. Encrypted Media Blobs (Planned Phase P8 — Not Yet Active)
- Ciphertext-only objects stored under random `128`-bit IDs with `24–72h` lifecycle TTL and optional 1:1 burn-after-first-download.

---

## 3. Abuse Reports (Voluntary User Action)

If you choose to report an abusive message, your client voluntarily decrypts and packages that specific message and context for review by the Trust & Safety operator. Unreported messages cannot be read by Orbit operators.

---

## 4. Client Storage & Tiers

- **Tier 1 — Keys & Contacts (Encrypted at Rest by Default):** Long-term keys, session ratchets, and your local contact list are stored encrypted locally (OS keystore in native builds; IndexedDB wrapped by a non-extractable browser key, subject to same-origin XSS limits).
- **Tier 2 — Message History (Not Stored by Default):** Plaintext conversation history is kept in memory only unless you opt into a local encrypted vault/export (`Argon2id` + `XChaCha20-Poly1305`).
- **Tier 3 — Optional Ephemeral Mode:** Nothing is persisted on device; you restore your identity via your 24-word recovery phrase each launch.
- **Browser ("Convenience Tier") vs. Native ("Strong Tier"):** Browser sessions execute JavaScript served by the web server; native Tauri builds (planned) ship signed local binaries using OS keystores.
