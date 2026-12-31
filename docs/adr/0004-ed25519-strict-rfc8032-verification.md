# ADR 0004: Strict RFC 8032 Ed25519 Verification (`zip215: false`) & Small-Order Point Rejection

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** [ADR 0001](0001-cryptographic-primitives-and-protocol.md), [`primitives.ts`](../../packages/core/src/primitives.ts), [`ORBIT_PROTOCOL.md`](../spec/ORBIT_PROTOCOL.md) §1

---

## Context

Ed25519 signature verification has two well-known interoperability/security dialects:
- **ZIP-215 (permissive / batched-friendly):** Accepts non-canonical `R` and `A` encodings, small-order public keys `A`, and cofactor-multiplied verification (`8 * S * B == 8 * R + 8 * k * A`).
- **Strict RFC 8032:** Rejects non-canonical `S >= L`, non-canonical `R` or `A` point encodings, and requires `S * B == R + k * A` without cofactor leniency.

In addition, small-order public keys (`A` of order `1, 2, 4, 8`) can cause signature malleability or degenerate key-binding acceptance if not explicitly rejected alongside strict verification.

---

## Decision

1. **Enforce strict RFC 8032 verification** in `@orbit/core`'s `ed25519Verify` using `@noble/curves`'s `{ zip215: false }` option (`ed25519.verify(sig, message, pub, { zip215: false })`).
2. **Explicitly reject known Curve25519/Ed25519 small-order public keys** (including the identity point and order-2/4/8 torsion points) before accepting any Ed25519 signature.
3. **Never accept non-canonical `S >= L` or non-canonical `R`/`A` encodings.**

---

## Consequences

- Zero signature malleability across `id_binding_sig`, `bundle_sig`, and per-key `otk_sig` signatures.
- All Orbit clients and servers agree on a single canonical `(sig, pub)` byte representation.
- Tested explicitly in `p2c_hardening.test.ts` against non-canonical `S`, non-canonical `R`/`A`, and small-order public keys.

---

## Why (Plain-Language Explanation)

In Ed25519, a slightly permissive verifier can accept two different-looking signatures for the exact same message, or accept "toy" public keys (small-order points) where almost any signature passes. Requiring **strict RFC 8032** and rejecting small-order keys makes signature verification **strict and unambiguous**: only one canonical encoding is ever valid.

