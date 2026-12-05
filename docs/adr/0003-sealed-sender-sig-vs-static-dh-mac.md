# ADR 0003: Sealed Sender Inner Authentication — Ed25519 `ss_sig` vs Static-DH MAC

- **Status:** **Proposed (ASK ME — Awaiting Owner Decision at P2b Gate)**
- **Date:** 2026-12-05
- **Related:** [ADR 0001](0001-cryptographic-primitives-and-protocol.md), [ADR 0002](0002-no-header-encryption-rely-on-sealed-sender.md), [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §7, [`model/orbit_protocol.pv`](../../model/orbit_protocol.pv)

---

## Context

In Orbit's Sealed Sender design ([`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §7), the outer box is encrypted using an ephemeral `EK_ss` (`X25519`) to the recipient's rotating `EPK_env`. Because `EK_ss` is anonymous/ephemeral, the outer AEAD tag proves only that *someone* who knew `EPK_env_pub` encrypted the envelope — **not** who sent it.

Therefore, the inner `SealedPlaintext` currently includes a sender-authentication proof (`ss_sig`, 64 bytes):

- **Current implementation:** `ss_sig = Ed25519.Sign(IK_A_sig_priv, ...)` signed by the sender's long-term Ed25519 identity key.
- **Alternative under evaluation:** Replace `ss_sig` with a **symmetric MAC** (e.g., `HMAC-SHA-256` or `HKDF` + `Poly1305`/AEAD tag, 32 bytes) keyed from the **static Diffie-Hellman shared secret** `X25519(IK_A_dh_priv, IK_B_dh_pub)` between sender and recipient identity keys (similar to Signal's Sealed Sender / key-exchange-derived authentication).

Before locking the v1 wire format for P3+, we present both options and their tradeoffs for owner decision.

---

## Options Considered

### Option A: Keep Ed25519 Signature (`ss_sig`) Covering Full Inner Plaintext

- **Mechanism:** Sender computes `ss_sig = Ed25519.Sign(IK_A_sig_priv, transcript_bytes)` where `transcript_bytes` covers `dest_inbox_id`, `envelope_id`, `epk_id`, `EK_ss_pub`, `sender_inbox_id`, `sender_IK_sig`, `sender_IK_dh`, `sender_device_id`, `is_init`, `[PQXDHHeader]`, and `inner_ratchet_packet` (entire inner plaintext excluding `ss_sig` itself).
- **Deniability:** **Non-repudiable (NO cryptographic deniability).**
  - Any recipient (or anyone who compromises Bob's device/logs and obtains the decrypted `SealedPlaintext`) holds an Ed25519 signature under Alice's public `IK_A_sig_pub` binding Alice's identity to the exact `envelope_id`, `dest_inbox_id`, and `inner_ratchet_packet` (and indirectly the message ciphertext). A third party (e.g., a court or leak verifier) can mathematically verify that Alice signed that envelope.
- **Spoof / DoS Resistance (Interaction with `SESSION_BREAK` / `needsResync`):**
  - **Third parties and malicious relays:** Cannot forge `ss_sig` without `IK_A_sig_priv`.
  - **Even a compromised recipient (`Bob`):** Cannot forge a valid `ss_sig` claiming to be from `Alice` to frame `Alice` or inject fake `needsResync` triggers under `Alice`'s `IK_sig`.
  - **Interaction with `SESSION_BREAK` (#1):** Because `ss_sig` authenticates the sender *before* the Double Ratchet step is evaluated, an unauthenticated packet or tampered counter from a relay cannot trigger `SESSION_BREAK` / `needsResync`; and if a malicious peer cannot forge `IK_A_sig_priv`, only the real holder of `IK_A_sig_priv` can produce a `ss_sig`-valid packet.
- **Whole Inner Plaintext Coverage:**
  - Straightforward: sign canonical bytes of all inner fields (`sender_*`, `is_init`, `[PQXDHHeader]`, `inner_ratchet_packet`) plus outer context (`dest_inbox_id`, `envelope_id`, `epk_id`, `EK_ss_pub`). Currently `ss_sig` omits `sender_inbox_id`, `sender_IK_sig`, `sender_IK_dh`, `sender_device_id`, `is_init`, and `PQXDHHeader` — whichever option is chosen, we should bind **all** inner plaintext fields.
- **Formal-Model Impact (`model/orbit_protocol.pv`):**
  - Minimal change: ProVerif already models `ed25519_sign` / `ed25519_verify` with public-key correspondence (`inj-event(recvSealed) ==> inj-event(sendSealed)`). Expanding the signed tuple to cover all inner fields strengthens the injective correspondence query without adding new equational theories.

### Option B: Replace `ss_sig` with Static-DH Symmetric MAC (`X25519(IK_A_dh_priv, IK_B_dh_pub)`)

- **Mechanism:** Sender and recipient compute `k_static = X25519(IK_A_dh_priv, IK_B_dh_pub)` (rejecting all-zero output), derive `k_mac = HKDF-SHA-256(salt=k_static, ikm=EK_ss_pub, info="Orbit-SS-MAC-v1" || ...)` (32 bytes), and compute `ss_mac = HMAC-SHA-256(k_mac, full_inner_plaintext_and_context)` (32 bytes, saving 32 bytes per envelope vs Ed25519's 64 bytes).
- **Deniability:** **Cryptographically deniable (between Alice and Bob).**
  - Because Bob can compute the exact same `X25519(IK_B_dh_priv, IK_A_dh_pub) == X25519(IK_A_dh_priv, IK_B_dh_pub)`, Bob could have manufactured any `ss_mac` himself. Therefore, a leaked `(SealedPlaintext, ss_mac)` does **not** prove to a third party that Alice sent it (matching Signal's deniability design goal).
  - *Caveat:* Deniability applies to the Sealed Sender layer; for **initial handshakes**, note that `PQXDH` uses `IK_A_dh` (already deniable) and `id_binding_sig` (which only signs Alice's own `(IK_sig, IK_dh)` identity binding, not any message to Bob!). Thus replacing `ss_sig` with a static-DH MAC makes **the entire Orbit messaging protocol deniable**!
- **Spoof / DoS Resistance (Interaction with `SESSION_BREAK` / `needsResync`):**
  - **Third parties and malicious relays:** Cannot forge `ss_mac` without either `IK_A_dh_priv` or `IK_B_dh_priv`. So external spoof/DoS resistance against `SESSION_BREAK` / `needsResync` is **identical** to `ss_sig` against any third-party/relay attacker!
  - **Recipient self-forgery:** Bob *can* compute `ss_mac` himself, which only affects Bob's own local state (a user DoS-ing their own session has no security benefit).
  - **Key-compromise nuance:** If `IK_B_dh_priv` (Bob's key) leaks to an attacker *while* `EPK_env_priv` is also live (or an attacker can forge outer envelopes to `EPK_env_pub`), the attacker could forge `ss_mac` toward Bob; with `ss_sig`, compromising Bob's `IK_B_dh_priv` still wouldn't let the attacker forge Alice's `IK_A_sig_priv`. However, an attacker who controls `IK_B_dh_priv` already holds Bob's identity key and could inject messages locally anyway.
- **Whole Inner Plaintext Coverage:**
  - `HMAC-SHA-256` (or `KMAC`/AEAD) over the full canonical inner plaintext + outer AAD context (`dest_inbox_id || envelope_id || epk_id || EK_ss_pub || sender_* || is_init || [PQXDHHeader] || inner_ratchet_packet`) covers everything cleanly, and saves **32 bytes** per envelope (`32 B` MAC vs `64 B` signature).
- **Formal-Model Impact (`model/orbit_protocol.pv`):**
  - Requires adding a symmetric MAC/key-derivation step using `x25519(ik_a_dh, ik_b_dh)` to `orbit_protocol.pv`. Authentication correspondence (`recvSealed ==> sendSealed`) holds as long as neither `IK_A_dh` nor `IK_B_dh` is compromised (`not attacker(ik_a_dh) && not attacker(ik_b_dh)`). ProVerif can also explicitly model **off-the-record / forgeability by Bob** if desired, whereas with `ss_sig` authentication holds even if Bob's `IK_B_dh` is compromised (provided `IK_A_sig` is uncompromised).

---

## Comparison Summary

| Dimension | Option A: Keep Ed25519 `ss_sig` (64 B) | Option B: Static-DH `HMAC-SHA-256` `ss_mac` (32 B) |
| :--- | :--- | :--- |
| **Deniability** | **No** — third-party verifiable proof Alice sent the envelope | **Yes** — Bob can equally compute the MAC; full protocol deniability |
| **External Spoof / `SESSION_BREAK` DoS** | Strong (requires `IK_A_sig_priv`) | Strong (requires `IK_A_dh_priv` or `IK_B_dh_priv`) |
| **Resistance if Bob's `IK_dh` leaks** | Attacker still cannot spoof Alice to Bob | Attacker with Bob's `IK_B_dh_priv` can spoof `ss_mac` toward Bob |
| **Wire Overhead** | 64 bytes | 32 bytes (-32 B) |
| **Whole Inner Plaintext Coverage** | Yes (needs spec/code update to include `sender_*` & `PQXDHHeader`) | Yes (cover full inner plaintext & outer context) |
| **ProVerif Impact** | Existing signature rule; holds even if Bob's `IK_dh` leaks | Adds `dh(IK_A_dh, IK_B_dh)` MAC rule; requires `IK_B_dh` honest for auth |

---

## Decision

**PENDING OWNER DECISION (`ASK ME`):**
- **Choose Option A** if non-repudiable sender proof even under recipient-key compromise is preferred (simpler security proof, no deniability).
- **Choose Option B** if cryptographic deniability (off-the-record messaging, matching Signal Sealed Sender) + 32 B smaller inner payload is preferred.

*(Note: P2b keeps the existing `ss_sig` wire structure updated to cover full inner plaintext OR awaits your choice at the P2b Gate before P3 relay/wire freeze.)*

---

## Why (Plain-Language Explanation)

Think of `ss_sig` like a **notarized wax seal** using Alice's pen: only Alice can make it, so Bob knows for sure it came from Alice — *but* if Bob shows that letter to a reporter or judge later, anyone can verify Alice's signature and prove Alice sent it.

A **static-DH MAC** is like a **shared secret handshake stamp** that only Alice and Bob both know how to carve. Bob still knows a message from outside couldn't be faked by a stranger or the relay server, because nobody else knows their shared secret. Yet if Bob ever leaks the message, nobody else can tell whether Alice wrote it or Bob stamped it himself — giving Alice plausible deniability, just like a private spoken conversation.

