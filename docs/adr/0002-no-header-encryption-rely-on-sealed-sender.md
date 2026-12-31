# ADR 0002: Defer Inner Ratchet Header Encryption in v1 — Rely on Rotating Sealed Sender

- **Status:** Accepted (Revised at P1 Gate Review)
- **Date:** 2026-12-05
- **Related:** [ADR 0001](0001-cryptographic-primitives-and-protocol.md), [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §7, [`THREAT_MODEL.md`](../THREAT_MODEL.md)

---

## Context

In Signal's Double Ratchet specification, each message carries a ratchet header `(dh, n, pn)`. Keeping it inside the authenticated-but-unencrypted ratchet header avoids trial-decryption complexity (`HK` / `NHK` header keys), while Orbit wraps every message in an outer **Sealed Sender** layer so the relay cannot read sender identity or ratchet headers.

Initially, outer Sealed Sender was drafted to encrypt toward the recipient's long-term `IK_dh`. During P1 review, we evaluated whether outer Sealed Sender should target long-term `IK_dh` or a **rotating prekey (`EPK_env` / `SPK`)**.

---

## Options Considered

1. **Full Double Ratchet Header Encryption (`HK` / `NHK`) inside Sealed Sender:**
   - *Pros:* Hides `dh`, `n`, `pn` even if the outer layer key is compromised.
   - *Cons:* Requires rotating header keys + `O(N)` trial decryption across skipped header keys on out-of-order bursts; larger state machine & audit surface for v1.
2. **No Inner Header Encryption; Outer Sealed Sender Encrypted to Long-Term `IK_dh`:**
   - *Cons:* If `IK_dh` (or the 24-word recovery seed) leaks **years later**, an attacker with stored relay captures can decrypt **all historical outer envelopes**, revealing every sender identity and ratchet header (`dh`, `n`, `pn`).
3. **No Inner Header Encryption; Outer Sealed Sender Encrypted to Recipient's Dedicated Rotating Signed Envelope Key (`EPK_env`, `7d` active + `7d` grace) (Selected for v1):**
   - *Pros:* Keeps the Double Ratchet state machine fast (`O(1)`) and auditable without trial decryption, **and eliminates retroactive long-term `IK_dh` / seed compromise exposure** on past outer sealed envelopes once each window's `EPK_env` private key expires (`<= 14 days`) and is wiped!
   - *Cons (Cost Documented Below):* Slightly higher bundle-refresh frequency and a `4 B` `epk_id` epoch indicator visible on the outer wire shell.

---

## Decision

1. **Do NOT implement inner Double Ratchet Header Encryption in v1** (rely on Sealed Sender, reserving `protocol_version` / `flags` if added later).
2. **Encrypt the Sealed Sender outer layer to the recipient's rotating signed envelope key (`EPK_env`)** (32-byte `X25519` key signed by `IK_sig`, rotated every **7 days** with a **7-day grace retention** window before zeroization), **NEVER** to long-term `IK_dh`.

---

## Consequences, Window Exposure & Costs

1. **Exposure Bounded to One Rotation Window:**
   - An attacker who later compromises the user's **24-word seed / `IK_dh`** still **CANNOT decrypt previously captured Sealed Sender outer envelopes** from expired rotation windows whose `EPK_env` private keys were wiped!
   - Only if an adversary steals a **currently live `EPK_env` private key from active device storage** can they unwrap outer envelopes (revealing sender identity + unencrypted `(dh, n, pn)` headers — **not** message bodies, which remain protected by Double Ratchet Forward Secrecy) from **that single `7–14` day window**.
2. **Operational & Metadata Costs:**
   - **Bundle Refresh Cost:** Senders must fetch/refresh a recipient's bundle at least once per 7-day rotation window when sending offline bursts (already natural alongside 7-day `SPK` rotation).
   - **14-Day Offline Limit for Outer Boxes:** An offline sender holding a stale `EPK_env` longer than 14 days (7d active + 7d grace) will have its outer envelope fail decryption on the recipient, prompting bundle refresh + `SESSION_BREAK` / re-send.
   - **4-Byte Epoch Hint (`epk_id`):** Relay wire headers expose which recipient `epk_id` (`u32`) encrypted the sealed box, letting a relay distinguish pre-rotation vs post-rotation packets for a given inbox (`~7d` buckets), which is an acceptable trade-off for bounding compromise forward secrecy.

---

## Why (Plain-Language Explanation)

Suppose every sealed envelope mailed to Bob is locked with Bob's **permanent front-door key (`IK_dh`)**. If someone steals Bob's spare key years later, they can open **every old outer envelope** they ever intercepted and see *who* wrote to Bob and *how many turns* each chat had.

Instead, we lock outer envelopes with a **weekly disposable mailbox key (`EPK_env`)** that Bob replaces every 7 days and shreds 7 days later. Now, even if someone steals Bob's permanent recovery phrase next year, those shredded weekly locks keep old sender lists and conversation counters hidden too — at the small cost that senders refresh Bob's weekly mailbox key periodically and the envelope header carries a weekly key ID tag.
