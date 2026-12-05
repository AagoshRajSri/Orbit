# Orbit Formal Verification Model (`model/`)

- **Tool:** ProVerif (symbolic Dolev-Yao model)
- **Model Skeleton:** [`orbit_protocol.pv`](orbit_protocol.pv)
- **Phase:** Skeleton authored in P1; expanded with replay table, turn-2 PCS step, and automated ProVerif verification run in Phase P2.

---

## 1. Security Properties Targeted for Proof

1. **Message & Key Secrecy:** `secret_m1` and post-ratchet `secret_m2` remain unknown to an active Dolev-Yao network adversary (`query attacker(...)`).
2. **Injective Mutual & Message Authentication:** Every `RecvMsg1(A, B, m)` / `RecvRatchetTurn2(B, A, m)` corresponds uniquely to an earlier honest `SendMsg1` / `SendRatchetTurn2` (preventing replay, unknown-key-share, and reflection attacks).
3. **Forward Secrecy (FS):** Even when long-term identity keys (`IK_sig`, `IK_dh`, `SPK`) are leaked to the adversary in a later `phase 1`, prior messages (`secret_m1`) remain secret.
4. **Post-Compromise Security (PCS):** After exposing mid-session ephemeral ratchet state, a subsequent DH ratchet turn with uncompromised fresh ephemeral keys restores confidentiality (`secret_m2` holds).
5. **Key-Compromise Impersonation (KCI) Resistance:** Leaking Bob's long-term keys does not enable an active attacker to impersonate honest Alice to Bob.
6. **Sealed-Sender Outer Tradeoff Verification (ADR 0002):** Confirm sender unlinkability when `IK_B_dh` is uncompromised, and explicitly verify the documented compromise boundary when `IK_B_dh` leaks.

---

## 2. Explicit Modeling Assumptions & Non-Covered Areas

- **What ProVerif Assumes:** Idealized cryptographic primitives (perfect black-box `X25519` ECDH, unforgeable `Ed25519`, IND-CCA `ML-KEM-768`, collision-resistant `HKDF`/`SHA-256`, and unbreakable `XChaCha20-Poly1305` under unique nonces).
- **What ProVerif Does NOT Cover:**
  - Byte-level serialization bugs or off-by-one array bounds -> covered in P2 by **property-based tests (`fast-check`) + fuzzing + independent Python vector cross-check**.
  - Implementation side-channels (JS JIT timing, GC secret retention) -> mitigated by `XChaCha20-Poly1305` ([ADR 0001](../docs/adr/0001-cryptographic-primitives-and-protocol.md)) and `.fill(0)` cleanup + Tauri OS keystore tier.
  - Quantum attacker solving discrete log symbolically without PQ model tweaks -> modeled independently by including `ML-KEM-768` (`kem_encap_ss`) directly inside `kdf_pqxdh` so compromising DH keys alone still requires breaking `ML-KEM-768` (or vice versa).
  - Real-world clock skew, rate limits, PoW economics, or browser XSS -> covered in [`docs/THREAT_MODEL.md`](../docs/THREAT_MODEL.md) and [`docs/GAPS.md`](../docs/GAPS.md).
