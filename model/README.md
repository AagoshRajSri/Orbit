# Orbit Formal Verification Model (`model/`)

- **Tool:** ProVerif (symbolic Dolev-Yao model)
- **Model File:** [`orbit_protocol.pv`](orbit_protocol.pv)
- **Local Verification Status:** **NOT YET EXECUTED** — `proverif` is not installed on this workstation (`PROVERIF_MISSING`); **zero properties are claimed proved yet**.

---

## 1. Property Coverage Matrix (Honest Audit Scope)

| Target Security Property | Status in `orbit_protocol.pv` | What IS Modelled vs. Gaps / Out of Scope |
|---|---|---|
| **Secrecy of initial message payload (`secret_m1`)** | **Modelled (Query present; Unexecuted)** | `Initiator` -> `Responder` PQXDH (`DH1..DH4 + ML-KEM-768`) + Sealed Sender (`EPK_env`) + message 1 AEAD (`secret_m1`). Needs `proverif` execution in P2/formal-audit environment. |
| **Mutual Authentication & UKS Resistance on Msg 1 (`RecvMsg1 ==> SendMsg1`)** | **Modelled (Injective query declared)** | Transcript includes `(IK_A_sig, IK_A_dh, IK_B_sig, IK_B_dh, spk, epk_env, pq, ekA, ct_kem)` and inner `ss_sig`; **replay table for `seen_init_cache` is NOT yet instantiated in the P1 skeleton**, so injective correspondence currently relies on unique `OPK` or must be extended with an explicit ProVerif `table` in P2. |
| **Forward Secrecy (FS) on long-term compromise (`IK_sig`, `IK_dh`)** | **Partially Modelled (Skeleton)** | `secret_m1` & queries exist, but the explicit `phase 1` compromise leak process (`out(c, IK_A_sig); out(c, IK_B_dh); ...`) is commented/pending expansion before ProVerif runs. |
| **Post-Compromise Security (PCS) (`secret_m2`, Turn 2)** | **Out of Execution Scope in P1 Skeleton** | `SendRatchetTurn2` / `RecvRatchetTurn2` events and `secret_m2` queries are declared, **but** no `Responder -> Initiator` Turn-2 DH ratchet process or `CompromiseRatchetState` event is implemented in the skeleton yet. Must be completed before claiming ratchet PCS proofs. |
| **Key-Compromise Impersonation (KCI) Resistance** | **Out of Execution Scope in P1 Skeleton** | Query intent documented; explicit honest-Alice vs leaked-Bob-key `phase 0` process is not yet written in the skeleton. |
| **Rotating Sealed-Sender Compromise Window (ADR 0002)** | **Partially Modelled (Revised to `EPK_env`)** | Model now binds outer sealing key to rotating `EPK_env` rather than `IK_B_dh`. Explicit old-vs-new window compromise phases remain to be wired when ProVerif is run. |
| **Bit-level encodings, `u16`/`u32` framing, `pn > 0` / `n < Nr`, `MKSKIPPED` bounds** | **Out of Scope for ProVerif** | ProVerif assumes idealized abstract terms; concrete byte parsing, state mutation safety, and bounds are verified by `fast-check`, fuzzing, and Python KAT cross-checks (`@orbit/core` P2). |
| **Side channels, clock skew, PoW, RAM TTL, browser XSS** | **Out of Scope for ProVerif** | Covered in `THREAT_MODEL.md`, `GAPS.md`, and P3–P5 runtime tests. |

---

## 2. Modeling Assumptions

- Assumes idealized Dolev-Yao cryptographic primitives: collision-free `SHA-256`/`HKDF`, unforgeable `Ed25519` (`checksign`), IND-CCA `ML-KEM-768` (`kem_decap`), ideal Diffie-Hellman `X25519` (`dh`), and `XChaCha20-Poly1305` (`aead_dec`) with non-repeating nonces.
- Models hybrid secrecy via `kdf_pqxdh` taking both classical DH outputs (`dh1..dh4`) and `ss_kem`, without independently introducing an equational discrete-log break rule unless separately tested under a classical-broken attacker scenario.
