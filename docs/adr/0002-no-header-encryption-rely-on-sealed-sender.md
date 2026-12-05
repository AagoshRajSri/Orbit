# ADR 0002: Defer Inner Ratchet Header Encryption in v1 — Rely on Sealed Sender

- **Status:** Accepted (Owner decision at P0 Gate / P1)
- **Date:** 2026-12-05
- **Related:** [ADR 0001](0001-cryptographic-primitives-and-protocol.md), [`docs/spec/ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md), [`docs/THREAT_MODEL.md`](../THREAT_MODEL.md)

---

## Context

In the Signal Double Ratchet specification, every message carries a ratchet header containing the sender's current DH ratchet public key (`dh`), chain counter (`n`), and previous chain length (`pn`). Signal defines two variants:

1. **Standard Double Ratchet:** `dh`, `n`, `pn` are authenticated in AEAD `AAD` but sit unencrypted inside the ratchet layer.
2. **Double Ratchet with Header Encryption (`HE`):** `dh`, `n`, `pn` are additionally encrypted under rotating symmetric header keys (`HK_s`/`HK_r`, `NHK_s`/`NHK_r`). Because a receiver does not know which ratchet turn a message belongs to before decrypting its header, incoming messages on a new chain require trial-decryption against `HK_r`, `NHK_r`, and stored skipped-message header keys.

Meanwhile, Orbit already wraps every outgoing Double Ratchet message in a **Sealed Sender outer envelope** encrypted for the recipient (`dest_inbox_id` only visible to the relay). We must decide whether to add Signal-style Header Encryption inside the Double Ratchet in v1.

---

## Options Considered

1. **Double Ratchet Header Encryption (`HK` / `NHK`) inside Sealed Sender:**
   - *Pros:* Even if a recipient's long-term identity DH key (`IK_dh`) is later compromised and recorded relay traffic is unwrapped, the attacker still cannot see ratchet `dh` keys or counters (`n`, `pn`) — reducing turn-correlation inside an intercepted conversation.
   - *Cons:* More complex Double Ratchet state machine (`HK`/`NHK` key evolution, header-key skipped-key table, `O(N)` trial decryption across skipped header keys under out-of-order bursts), larger state serialization surface, and higher custom-protocol bug risk prior to external audit.
2. **Standard Double Ratchet wrapped inside Sealed Sender Outer Layer (Selected for v1):**
   - *Pros:* Simpler, easier-to-audit Double Ratchet state machine (`O(1)` lookup on `dh:n` in `MKSKIPPED`, deterministic state transitions), lower latency on hot paths, and `dh`, `n`, `pn` are already hidden from passive network observers, the relay, and Redis dumps by TLS 1.3 + the Sealed Sender outer AEAD envelope.
   - *Cons (Critical Long-Term Key Compromise Tradeoff):* See Consequences below.

---

## Decision

- **Do NOT implement Double Ratchet Header Encryption in v1.**
- Rely on **Sealed Sender** (`ORBIT_PROTOCOL.md` Section 7) to conceal sender identity and ratchet headers (`dh`, `n`, `pn`) from the relay and network observers, while reserving `flags` / `protocol_version` space so Header Encryption can be added in a future protocol version if needed.

---

## Consequences & Explicit Security Tradeoff

1. **What stays hidden:** During normal operation (and on relay DB/RAM dumps), the relay sees **only** `dest_inbox_id`, `envelope_id`, delivery/request token, and the outer sealed ciphertext length bucket — never `sender_inbox_id`, `IK_sig`, `dh`, `n`, or `pn`.
2. **Explicit Tradeoff on Long-Term Key Compromise:** Because Orbit's v1 Sealed Sender outer layer is encrypted using ephemeral `X25519` ECDH (`EK_ss`) against the recipient's **long-term** `IK_dh` key:
   - **If an adversary records encrypted Sealed Sender traffic AND later compromises the recipient's long-term `IK_dh` key** (e.g., via seed extraction or device compromise), the adversary **can unwrap the outer sealed-sender layer** of previously captured envelopes targeting that recipient.
   - That exposes **who sent the envelope (`sender_IK_sig` / `sender_inbox_id`) and the Double Ratchet headers (`dh`, `n`, `pn`)** (conversation cadence and turn structure).
   - **Message contents remain unreadable:** The inner Double Ratchet plaintext stays protected by Forward Secrecy (and Post-Compromise Security after subsequent DH ratchet turns), provided the ephemeral ratchet secrets / skipped keys were erased.
3. **Engineering Benefit:** Eliminating header trial-decryption keeps `@orbit/core`'s state machine smaller and easier to verify cleanly in ProVerif and external audits during v1.

---

## Why (Plain-Language Explanation)

Imagine mailing a locked diary page inside a sealed outer envelope:
- **Sealed Sender** is the outer opaque envelope addressed only to `Bob's PO Box`. The post office (our relay) sees it goes to Bob, not who sent it or what page number it is.
- **Header Encryption** would be writing even the page number (`message #4 from key X`) in a second rotating secret code inside that outer envelope.
- In v1, we skip the second secret code on the page header because checking multiple rotating header keys on out-of-order messages makes the protocol engine noticeably more complex and harder to audit safely. The honest downside: if someone steals Bob's master mailbox key later and already saved copies of his old sealed envelopes, they can open the outer envelopes and see *who* wrote to Bob and *when/how often*, though the locked diary messages themselves remain unreadable thanks to the Double Ratchet.
