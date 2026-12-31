# [DRAFT] Orbit Threat Model (v1)

> **Status:** **DRAFT** — Pre-audit v1 design specification.  
> **Rule:** Where design docs conflict, Section 3 Guardrails win.

---

## 1. System Overview & Trust Boundaries

```text
+-----------------------------------+        TLS / WSS         +-------------------------------+
| Client (@orbit/core + UI Shell)   | <======================> | Blind Relay (TS, RAM-only)    |
| - Keypair identity & ratchet state|   Binary sealed frames   | - Auth via H(receive_secret)  |
| - Contacts (client-only)          |                          | - RAM / Redis-no-disk queues  |
| - Memory-only default / opt-in    |                          | - Zero message/IP disk logs   |
|   Argon2id encrypted local vault  |                          +-------+---------------+-------+
+-----------------------------------+                                  |               |
         |                                                             v               v
         | HTTPS (ciphertext chunks, PoW, no key in URL)      +----------------+ +---------------+
         +--------------------------------------------------> | Key Directory  | | Blob Store    |
                                                              | (Postgres/     | | (S3-compat)   |
                                                              |  SQLite)       | | - Ciphertext  |
                                                              | - Public keys  | | - Random      |
                                                              | - Prekeys      | |   blobId      |
                                                              | - Hash(secret) | | - TTL expiry  |
                                                              +----------------+ +---------------+
```

### Trust Boundaries
1. **Device Boundary:** Plaintext messages, ratchet keys, contact lists, media decryption keys, and unencrypted thumbnails exist **only** inside the sender and recipient devices.
2. **Network Boundary:** All client-to-relay and client-to-blob-store transport uses TLS (HTTPS/WSS), carrying already-encrypted end-to-end sealed payloads.
3. **Relay & Storage Boundary:** The relay, key directory, and blob store are treated as **untrusted for confidentiality and integrity of message content**. They enforce routing, rate limits, PoW, TTL expiry, and authentication of `receive_secret`, without holding plaintext or decryption keys.
4. **Code Delivery Boundary (Web vs Native):** Native Tauri builds execute signed, locally installed binaries ("strong tier"). Browser clients execute server-delivered JavaScript ("convenience tier").

---

## 2. What the Relay & Infrastructure Can See (Metadata Inventory)

Even under blind-relay operation, Orbit operators (and anyone observing relay memory) can observe the following metadata:

| Component | Observable Metadata | Persistence / Retention |
| :--- | :--- | :--- |
| **Relay Socket Layer** | Client source IP address during active TLS 1.3 / WSS connection | **Transient RAM only** inside Orbit app code (Orbit does not log or persist IPs; **no CDN/WAF proxy in v1/beta**). **Explicit Hosting Disclosure:** The hosting provider, hypervisor, and OS network/firewall stack can observe client ingress source IPs, connection timestamps, and byte volumes — disclosed in [`PRIVACY_POLICY.md`](PRIVACY_POLICY.md). |
| **Relay Routing** | Destination `inbox_id`, authenticated connection state for an `inbox_id` (while connected), arrival/delivery timestamps, approximate envelope size (or padded bucket size if metadata hardening is enabled), connection frequency | **Transient RAM / Redis (persistence OFF)**; queued envelopes expire after **`72h` TTL** (capped at **`1,000` msgs / `16 MiB`** per inbox) and are evicted permanently on relay/Redis restart; zero message bodies on disk. |
| **Key Directory** | `inbox_id`, public identity key, signed prekey + signature, one-time prekey public keys, domain-separated hash of `receive_secret`, prekey fetch counts/timestamps, hashed abuse block-list entries | Persisted in Postgres/SQLite until deleted/revoked via inbox deletion endpoint. |
| **Blob Store** | Opaque 128-bit `blobId`, ciphertext byte size (size-bucket padded), upload/download timestamps, access count (`burn` deletes after first complete download) | Persisted as ciphertext only for mandatory TTL (`24–72h` default), then deleted by lifecycle rule + cleanup job. |
| **Rate Limits / PoW** | Per-inbox request counters and PoW challenge/solution nonces | Short-TTL in-memory/Redis counters; no IP logs. |

**What the Relay NEVER Sees:** Message plaintext, media plaintext, media decryption keys (`key`/`nonceBase`), inline thumbnails, sender-receiver social graph on disk (contacts live strictly on the client), email addresses, phone numbers, or user real names.

---

## 3. In-Scope Adversaries (v1)

| Adversary | Threat Scenario | v1 Mitigations |
| :--- | :--- | :--- |
| **1. Passive Network Observer** | Eavesdrops on Wi-Fi, ISP, or transit links to read messages or steal credentials. | TLS 1.3 transport + E2EE message envelopes + E2EE media blobs. `receive_secret` never sent over plaintext channels. |
| **2. Active MITM (Network)** | Intercepts/tampers with connections or attempts key substitution during prekey fetch. | Strict TLS + HSTS; signed prekeys verified against identity key; TOFU key-change warnings; out-of-band safety-number verification. |
| **3. Honest-but-Curious Relay** | Operator inspects relay state, logs, or databases without modifying code. | Blind routing over sealed binary frames; no message bodies or contact tables in DB; structured log redaction (no secrets, IPs, or ciphertext). |
| **4. Compromised Relay** | Attacker gains code execution on the relay server and reads RAM/Redis/DB or injects bad routing. | Message bodies & media keys stay unreadable ciphertext; forward secrecy + post-compromise security (ratchet) limit past/future exposure; replay protection; server-side legacy/plaintext rejection (fail closed). |
| **5. Stolen Server DB / RAM Dump** | Attacker exfiltrates DB snapshot, Redis memory, or blob store bucket. | DB contains only public keys, prekeys, hashed `receive_secret`, and hashed block-list; Redis has RDB/AOF disabled with short TTL; blob store contains only ciphertext with per-file random keys and TTL expiry. |
| **6. Seized Locked Device** | Physical seizure while device is locked / app closed. | **Three-tier storage model:** Keys, sessions, and contacts are encrypted at rest by default (OS keystore native; IndexedDB non-extractable wrap key in browsers). **Message plaintext history is NOT persisted by default** (opt-in local encrypted vault using `Argon2id` + `XChaCha20-Poly1305`). Optional **ephemeral mode** persists nothing on device at all. |
| **7. Malicious Server Shipping Bad JS** | Compromised origin serves backdoored JS to extract keys or plaintext from browser sessions. | **Strong tier (Tauri desktop/mobile):** signed native binaries unaffected by web asset tampering. **Convenience tier (Web):** mitigated partially via strict CSP + SRI, but **not fully preventable** if origin is compromised — explicitly disclosed to users. |

---

## 4. Explicitly Out-of-Scope Adversaries (v1)

The following threats are **outside the security guarantees of Orbit v1**:

1. **Global Passive Adversary / Nation-State:** Adversaries capable of monitoring simultaneous ingress/egress traffic across multiple autonomous systems or IXPs.
2. **Traffic Correlation & Timing Analysis:** Orbit's default mode prioritizes lowest latency (immediate forwarding). Opt-in "metadata hardening" (fixed-size padding + randomized delays) raises the cost of casual size/timing observation, but Orbit is **not** a mixnet or anonymous routing network.
3. **Endpoint Malware / Compromised OS:** Keyloggers, malicious browser extensions, rooted/jailbroken OS spyware, or screen-capture malware running with user privileges.
4. **Seized Unlocked Device in Active Use:** An attacker possessing an already-unlocked device with an active session in RAM or an unlocked vault can read visible state.
5. **Legal Compulsion of the User:** Coercion compelling a user to unlock their device, reveal a passphrase, or surrender safety numbers/vault backups.
6. **Users Skipping Safety-Number Verification:** If a user ignores a key-change warning or never verifies safety numbers out of band, a malicious relay or active key-directory attacker could substitute keys for future sessions (TOFU trade-off).

---

## 5. What This Does NOT Protect Against (Summary)

- Orbit does **not** hide the fact that you are connecting to the Orbit relay from your local network/ISP unless you independently use a VPN or external network privacy layer (Tor/onion mode is not shipped in v1).
- Orbit does **not** make recipients unable to screenshot, copy, or forward messages they legitimately decrypt on their device (including "burn-after-read" media or disappearing messages).
- Orbit does **not** protect browser ("convenience tier") users if the web server itself turns malicious and serves altered JavaScript.
- Orbit is **pre-audit beta software**; cryptographic designs have not yet undergone independent third-party review.
- **JavaScript Runtime Constant-Time & Zeroization Limits:** In JS/TypeScript (V8 / WebKit / SpiderMonkey), JIT compilation, speculative execution, hidden-class transitions, and garbage-collected heap copies mean strict hardware-level constant-time execution and guaranteed physical memory wiping are **best-effort only**. Calling `Uint8Array.fill(0)` scrubs live mutable buffers after use, but prior GC-moved or copied slices (including BigInt/string intermediates if ever created) cannot be deterministically erased by JS userland code. Keep secrets out of strings/JSON, minimize buffer lifetime, and prefer native OS keystores / Tauri Rust boundaries for long-term key storage where available.

---

## 6. Safety & Harassment Mitigations (Adult v1)

- **No Stranger Discovery:** Zero public user directory or username search; contacts require explicit out-of-band QR/handle exchange.
- **Flood & Spam Defense:** Per-inbox rate limits + Proof-of-Work (PoW) on unsolicited contact initiation and media upload-init.
- **Recipient Controls:** Local block/mute (client-side, invisible to server); voluntary user-initiated **Report** forwarding of decrypted evidence + context to Trust & Safety; operator inbox block-list by hashed `inbox_id` (no content/IP audit log).
- **Burn-after-read Trade-off:** `burn: true` media blobs are designed strictly for 1:1 in v1 (multi-recipient burn creates race/fairness leaks and is deferred).

---

## 7. Cryptographic Lifecycle & Clock-Skew Tradeoffs (Core v1 rc3)

### 7.1 ~18-Day Retired Prekey Retention (Forward-Secrecy Tradeoff)
- **Window:** Active and retired bundle private keys (`SPK`, `EPK_env`, and last-resort `PQ_PK_lr`) are retained until `expires_at_ms + CLOCK_SKEW_TOLERANCE_MS (5 min) + QUEUE_TTL_MS (72h) + MAX_OUTBOX_RETRY_WINDOW_MS (24h)` — approximately **18 days + 5 minutes** from key generation (`14d` validity + `4d` delivery/retry grace) across at least two prior generations (`ORBIT_PROTOCOL.md` §3.1).
- **Forward-Secrecy Tradeoff:** Extending retention beyond the 7-day rotation interval prevents false decryption failures for offline recipients whose senders fetched a bundle shortly before expiry and whose envelopes sat in the 72h relay queue plus a 24h sender outbox retry window. However, **until a retired `SPK`/`EPK_env`/`PQ_PK_lr` key expires out of this ~18-day retention window**, a device compromise that extracts Tier-1 private key storage can still decapsulate/open any *in-flight* initial `is_init = true` handshakes or sealed envelopes encrypted to that retained key (normal follow-up Double Ratchet messages remain protected by per-message chain-key deletion and DH ratchet steps).
- **One-Time Prekeys (`OPK` / `PQ_PK_ot`):** Unlike last-resort keys, consumed one-time prekey private keys are zeroized and deleted **immediately** upon initial handshake AEAD verification (`receiveEnvelope`).

### 7.2 Sequence-Plausibility Failure Mode (Device Clock > 1 Day Ahead)
- **Rule:** Both `verifyPrekeyBundle` and `verifyEpkUpdateRecord` / `applyEpkUpdate` reject `bundleSeq` / `recordSeq > nowMs + MAX_SEQ_FUTURE_MS` (`24h`) with `INVALID_PAYLOAD` (`ORBIT_PROTOCOL.md` §3.1 & §5.1) so a compromised directory or misconfigured peer cannot permanently pin an unreachable future sequence (`2^53 - 1`).
- **Failure Mode:** If a user's device clock is set **more than 1 day ahead** of real time (e.g. manual clock change or broken RTC) when publishing a bundle or `EPK_UPDATE`, `nextMonotonicSeq(prevSeq, nowMs)` embeds that future timestamp into `bundleSeq` / `recordSeq`, causing peers with accurate clocks to reject the bundle/record with `INVALID_PAYLOAD`. If the device clock is later corrected back to real time, `restorePrekeyBundle` / `nextMonotonicSeq` will still stay above the directory's pinned `current_seq` (`409 Conflict` recovery), which remains > 1 day ahead until real time catches up.
- **Required SDK Error & Recovery Path:**
  1. `@orbit/client-sdk` MUST surface a distinct, actionable clock-skew error (`CLOCK_SKEW_TOO_LARGE` / `INVALID_PAYLOAD` diagnostic) when `bundleSeq` or `recordSeq` exceeds `nowMs + MAX_SEQ_FUTURE_MS` or when the directory returns `409 Conflict` with `current_seq > localNowMs + MAX_SEQ_FUTURE_MS`.
  2. **Recovery:** The user corrects their system clock via NTP; if an already-published `current_seq` in the directory was poisoned > 1 day in the future, the user rotates their inbox (`DELETE /v1/directory/inbox` + `POST /v1/directory/inbox` or `POST /v1/directory/inbox/rotate` to advance `inbox_epoch`) and notifies contacts out-of-band / via a fresh invite so contacts re-pin from the new epoch.

