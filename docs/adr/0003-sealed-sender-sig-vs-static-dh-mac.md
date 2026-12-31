# ADR 0003: Sealed Sender Inner Authentication — Static-DH `HMAC-SHA-256` (`ss_mac`)

- **Status:** **Accepted (Option B — Owner Decision at P2b Gate)**
- **Date:** 2026-12-05
- **Related:** [ADR 0001](0001-cryptographic-primitives-and-protocol.md), [ADR 0002](0002-no-header-encryption-rely-on-sealed-sender.md), [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §7, [`model/orbit_protocol.pv`](../../model/orbit_protocol.pv)

---

## Context

In Orbit's Sealed Sender design ([`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §7), the outer box is encrypted using an ephemeral `EK_ss` (`X25519`) to the recipient's rotating `EPK_env`. Because `EK_ss` is anonymous/ephemeral, the outer AEAD tag proves only that *someone* who knew `EPK_env_pub` encrypted the envelope — **not** who sent it.

At the P2b gate, we evaluated keeping an Ed25519 signature (`ss_sig`, 64 B) versus replacing it with a **static-DH `HMAC-SHA-256` tag (`ss_mac`, 32 B)** keyed from `X25519(IK_A_dh_priv, IK_B_dh_pub)`.

---

## Options Considered

1. **Option A: Keep Ed25519 Signature (`ss_sig`, 64 B)**
   - *Pros:* Non-repudiable against recipient `IK_B_dh` compromise; simpler signature-only model.
   - *Cons:* **Destroys cryptographic deniability** — any recipient or device leak yields a third-party verifiable signature binding Alice's `IK_A_sig` to the envelope. Larger wire size (`64 B`).
2. **Option B: Replace `ss_sig` with Static-DH `HMAC-SHA-256` (`ss_mac`, 32 B) (Selected)**
   - *Pros:* **The sealed layer creates no third-party-verifiable proof of authorship** (recipient Bob can compute the exact same static DH secret, so a leaked envelope never proves third-party authorship); saves `32 B` per envelope; binds the entire inner plaintext and outer routing context; blocks all third-party/relay spoofing and `SESSION_BREAK` DoS.
   - *Cons / Tradeoff:* Compromise of the **recipient's `IK_dh` private key** (alongside an active `EPK_env` or forged outer box) enables forging the sealed sender layer *toward that recipient* — though it **cannot** forge or compromise the PQXDH handshake (which requires `SS_kem` + `EK_A` / `SPK` / `OPK`) or existing Double Ratchet sessions!

---

## Decision

**Adopt Option B (Static-DH `HMAC-SHA-256` `ss_mac`)** with the following binding rules:

1. **Static-DH Key & Domain-Separated MAC Key:**
   - Compute `k_static = X25519(IK_A_dh_priv, IK_B_dh_pub)` (sender) / `X25519(IK_B_dh_priv, IK_A_dh_pub)` (recipient), rejecting all-zero low-order outputs.
   - Derive `k_mac (32 B) = HKDF-SHA-256(salt = k_static, ikm = EK_ss_pub, info = lp("Orbit-SS-MAC-v1") || protocol_version (1B) || suite_id (2B) || sender_IK_sig (32B) || sender_IK_dh (32B) || sender_device_id (4B) || recipient_IK_sig (32B) || recipient_IK_dh (32B) || recipient_device_id (4B))`.
2. **Full Inner + Outer Tag Coverage (`ss_mac`, 32 B):**
   - `ss_mac = HMAC-SHA-256(k_mac, lp("Orbit-SS-MacTag-v1") || dest_inbox_id || envelope_id || epk_id || EK_ss_pub || sender_inbox_id || sender_IK_sig || sender_IK_dh || sender_device_id || sender_id_binding_sig || is_init || [PQXDHHeader] || inner_ratchet_packet)`.
3. **Early Pinning Check Before Expensive Operations:**
   - Recipient opens the sealed box, verifies `sender_id_binding_sig` and `ss_mac`, and resolves contact pinning via `resolveSealedSenderContact` (`KEY_CHANGED` / `"unverified_claim"` quarantine) **before** running any expensive `ML-KEM-768` decapsulation or Double Ratchet operations.
4. **Explicit Compromise Tradeoff:**
   - Compromising Bob's `IK_B_dh_priv` allows an attacker who can also craft outer boxes (to Bob's `EPK_env_pub`) to forge `ss_mac` *toward Bob*, whereas it **does not** break PQXDH or Double Ratchet confidentiality/authenticity of prior or future sessions (and Bob's own local keys are already compromised in that scenario).

---

## Why (Plain-Language Explanation)

Think of `ss_sig` like a **notarized wax seal** using Alice's pen: only Alice can make it, so Bob knows for sure it came from Alice — *but* if Bob shows that letter to a reporter or judge later, anyone can verify Alice's signature and prove Alice sent it.

A **static-DH MAC (`ss_mac`)** is like a **shared secret handshake stamp** that only Alice and Bob both know how to carve. Bob still knows a message from outside couldn't be faked by a stranger or the relay server, because nobody else knows their shared secret. Yet if Bob ever leaks the message, nobody else can tell whether Alice wrote it or Bob stamped it himself — giving Alice plausible deniability, just like a private spoken conversation.
