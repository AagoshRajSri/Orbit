# Orbit Symbolic Protocol Model (`model/`)

- **Tool:** `ProVerif 2.05` (built from official INRIA source `proverif2.05.tar.gz` in WSL2 Ubuntu `24.04`)
- **Model Files:**
  - [`orbit_protocol.pv`](orbit_protocol.pv) — PQXDH + Sealed Sender Option B (`ss_mac`) + Msg1 (`new m1` per session) + `phase 1` Forward Secrecy + sanity checks
  - [`orbit_protocol_replay.pv`](orbit_protocol_replay.pv) — PQXDH + `table seen_init` replay table + `inj-event` injective correspondence (`new m1` per session)
  - [`orbit_turn2.pv`](orbit_turn2.pv) — **Root-key leak alone is insufficient** (`rk1` leaked, `dhsA` uncompromised; do NOT claim ratchet-state PCS from this 2-turn model) + `seen_turn2` + `inj-event`
  - [`orbit_turn3_pcs.pv`](orbit_turn3_pcs.pv) — **3-Turn Ratchet-State Compromise & Passive-Adversary Healing** (`rk1` + `dhsA` leaked without identity-key compromise: Turn 2 secrecy `FALSE` [attack found], Turn 3 secrecy `TRUE` + `inj-event` `TRUE` after fresh `dhsA2`; on a real compromised device where identity keys also leak, recovery holds only against a passive adversary afterwards)
  - [`orbit_hybrid_classical_leak.pv`](orbit_hybrid_classical_leak.pv) — Hybrid handshake with ALL classical private keys leaked (`m1` stays secret due to ML-KEM-768)
  - [`orbit_hybrid_pq_leak.pv`](orbit_hybrid_pq_leak.pv) — Hybrid handshake with ML-KEM-768 secret key `pqB` leaked (`m1` stays secret due to classical DH)
- **Execution Date:** 2026-12-11. The six raw results record the source Git HEAD used for the rerun.

---

## 1. Verbatim ProVerif 2.05 Query Results

### `proverif model/orbit_protocol.pv`
```text
Verification summary:

Query not (event(SendMsg1(a,b,m1_2)) && attacker_bitstring_p1(m1_2)) is true.

Query not attacker_bitstring_p1(secret_sanity_static_dh[]) is false.

Query not event(RecvMsg1(a,b,m)) is false.

Query event(RecvMsg1(a,b,m)) ==> event(SendMsg1(a,b,m)) is true.
```

### `proverif model/orbit_protocol_replay.pv`
```text
Verification summary:

Query not (event(SendMsg1(a,b,m1_2)) && attacker_bitstring(m1_2)) is true.

Query not event(RecvMsg1(a,b,m)) is false.

Query inj-event(RecvMsg1(a,b,m)) ==> inj-event(SendMsg1(a,b,m)) is true.
```

### `proverif model/orbit_turn2.pv` *(Root-key leak alone is insufficient)*
```text
Verification summary:

Query not (event(SendRatchetTurn2(b,a,m)) && attacker_bitstring(m)) is true.

Query not event(RecvRatchetTurn2(b,a,m)) is false.

Query inj-event(RecvRatchetTurn2(b,a,m)) ==> inj-event(SendRatchetTurn2(b,a,m)) is true.
```

### `proverif model/orbit_turn3_pcs.pv` *(Full-state compromise `rk1 + dhsA` -> Turn 2 FALSE, Turn 3 TRUE)*
```text
Verification summary:

Query not (event(SendTurn2(b,a,m2_2)) && attacker_bitstring(m2_2)) is false.

Query not (event(SendTurn3(a,b,m3_2)) && attacker_bitstring(m3_2)) is true.

Query not event(RecvTurn3(a,b,m3_2)) is false.

Query inj-event(RecvTurn3(a,b,m3_2)) ==> inj-event(SendTurn3(a,b,m3_2)) is true.
```

### `proverif model/orbit_hybrid_classical_leak.pv` *(All classical keys leaked)*
```text
Verification summary:

Query not (event(SendHybridClassicalLeak(m1_2)) && attacker_bitstring(m1_2)) is true.

Query not event(RecvHybridClassicalLeak(m1_2)) is false.
```

### `proverif model/orbit_hybrid_pq_leak.pv` *(ML-KEM secret key `pqB` leaked)*
```text
Verification summary:

Query not (event(SendHybridPqLeak(m1_2)) && attacker_bitstring(m1_2)) is true.

Query not event(RecvHybridPqLeak(m1_2)) is false.
```

---

## 2. Symbolic Coverage Table (What Is Modelled vs. NOT Modelled)

| Property | Coverage Status | Details |
|---|---|---|
| **Forward Secrecy (FS)** | **Identity-key leakage only (`is true`)** | `orbit_protocol.pv` uses per-session `new m1` and leaks `(ikA_sig, ikA_dh, ikB_sig, ikB_dh)` in `phase 1`; `m1` remains secret (`is true`) while `secret_sanity_static_dh` is recovered (`is false`). The approximately 18-day SPK/EPK retention window and leakage during it are outside this model. |
| **Hybrid Resilience (Classical Leak & PQ Leak)** | **Modelled (`is true`)** | `orbit_hybrid_classical_leak.pv` leaks all classical keys (`m1` secret via ML-KEM-768); `orbit_hybrid_pq_leak.pv` leaks `pqB` (`m1` secret via classical DH). |
| **Ratchet-State Compromise Recovery (3-Turn, Uncompromised Identity Keys)** | **Modelled (`Turn 2 false`, `Turn 3 true`)** | `orbit_turn3_pcs.pv` leaks Turn-1 ratchet state `(rk1, dhsA)` **without** leaking identity keys: Turn 2 secrecy is `false` (attack found), and after fresh `dhsA2` Turn 3 secrecy and `inj-event` are `true`. **Real-device caveat:** on a real compromised device, long-term identity keys leak alongside ratchet state, so post-compromise recovery covers **only a passive adversary** afterwards (an active adversary with `IK_sig`/`IK_dh` can impersonate). `orbit_turn2.pv` is explicitly scoped as *root-key leak alone is insufficient*. |
| **Injective Correspondence & Replay Table** | **Modelled (`is true` in phase 0 of these symbolic models)** | `orbit_protocol_replay.pv` (`table seen_init`) and `orbit_turn2.pv` (`table seen_turn2`) prove `inj-event` (`is true`) with per-session fresh secrets (`new m1`, `new m2`). |
| **Sender-Hiding / Unlinkability** | **NOT Modelled** | Observational equivalence (`choice[...]`) for Sealed Sender metadata unlinkability across multiple senders/recipients is not modelled in ProVerif. |
| **Key-Compromise Impersonation (KCI)** | **NOT Modelled** | Compromise of the recipient's own `IK_B_dh` allowing an attacker to forge `ss_mac` toward that recipient (documented in ADR 0003) is not queried in ProVerif. |
| **Unknown-Key-Share (UKS)** | **NOT Modelled** | Multi-party identity confusion / UKS attacks across >2 honest principals are not modelled in ProVerif. |
| **TOFU Path (`unverified_tofu`)** | **NOT Modelled** | ProVerif models pinned identity verification (`ikA_sig_pinned`, `ikA_dh_pinned`) only; TOFU onboarding and `UNVERIFIED_CLAIM` quarantine are tested in `@orbit/core` (`p2d_hardening.test.ts`, `p2e_hardening.test.ts`). |
| **Rotating `EPK_env` Distribution (`EPK_UPDATE`)** | **NOT Modelled** | In-band signed `EPK_UPDATE` (`Orbit-EpkUpdate-v1`) rotation, `record_seq` monotonicity, and directory `/envelope-key/:inboxId` fetch are verified in `@orbit/core` (`p2f_hardening.test.ts`, `p2g_freeze.test.ts`, `vectors.test.ts`, `verify_vectors.py`). |
| **Recovery-Phrase Restore Flow** | **NOT Modelled** | Recovery-phrase derivation (`mnemonicToMasterSeed`), `restorePrekeyBundle` / `nextMonotonicSeq`, and post-restore contact acceptance are verified in `@orbit/core` (`p2g_freeze.test.ts`, ADR 0010). |
| **Bit-level encodings, `u16`/`u32` framing, `MKSKIPPED` bounds** | **NOT Modelled** | Verified by `fast-check`, fuzzing, Python KAT cross-checks, and WSL2 `OpenSSL 3.5.0` interop tests in `@orbit/core`. |

Raw ProVerif 2.05 outputs (with tool version and git hash) are committed under [`model/results/`](results/).
