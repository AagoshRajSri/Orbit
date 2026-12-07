# Orbit Formal Verification Model (`model/`)

- **Tool:** `ProVerif 2.05` (built from official INRIA source `proverif2.05.tar.gz` in WSL2 Ubuntu `24.04`)
- **Model Files:**
  - [`orbit_protocol.pv`](orbit_protocol.pv) — PQXDH + Sealed Sender Option B (`ss_mac`) + Msg1 + `phase 1` Forward Secrecy
  - [`orbit_turn2.pv`](orbit_turn2.pv) — Turn-2 Double Ratchet + Post-Compromise Security (`rk1` leaked, fresh `dhsA`/`dhsB` heals)
- **Execution Date:** 2026-12-06

---

## 1. Verbatim ProVerif 2.05 Query Results

### `proverif model/orbit_protocol.pv`
```text
Verification summary:
Query not attacker_bitstring_p1(secret_m1[]) is true.
Query event(RecvMsg1(a,b,m)) ==> event(SendMsg1(a,b,m)) is true.
```

### `proverif model/orbit_turn2.pv`
```text
Verification summary:
Query not attacker_bitstring(secret_m2[]) is true.
Query event(RecvRatchetTurn2(b,a,m)) ==> event(SendRatchetTurn2(b,a,m)) is true.
```

---

## 2. Property Coverage Matrix (Honest Audit Scope)

| Target Security Property | Status | What IS Modelled vs. Gaps / Out of Scope |
|---|---|---|
| **Secrecy of Msg1 (`secret_m1`) & Forward Secrecy (`phase 1`)** | **Proved (`is true`)** | `Initiator` -> `Responder` PQXDH (`DH1..DH4 + ML-KEM-768`) + Sealed Sender (`EPK_env` + Option B `ss_mac`) + `phase 1` compromise of `IK_A_sig, IK_A_dh, IK_B_sig, IK_B_dh`. |
| **Msg1 Entity & Message Authentication (`RecvMsg1 ==> SendMsg1`)** | **Proved (`is true`)** | Identity-keyed contact pinning (`(IK_A_sig, IK_A_dh)` — ignoring claimed `idA_claim`), `id_bind_sig`, Option B static-DH `ss_mac`, transcript binding, and `AD`. |
| **Turn-2 Secrecy & PCS (`secret_m2`, `RecvRatchetTurn2 ==> SendRatchetTurn2`)** | **Proved (`is true`)** | `orbit_turn2.pv` leaks prior `rk1` to the attacker and proves fresh `dhsB`/`dhsA` DH ratchet step restores secrecy and authenticity of `secret_m2`. |
| **Replay Table (`seen_init`) & Injective (`inj-event`) Correspondence** | **Concrete Tests Only** | `table seen_init` under unbounded `!Responder` causes Horn-clause explosion in ProVerif; replay rejection and `MAX_INIT_TAGS_PER_SPK` are verified in `@orbit/core` tests (`section68_regressions.test.ts`, `m1_mutation_killers.test.ts`). |
| **KCI (compromised `IK_B` in `phase 0`) & Classical-Broken PQ-Only** | **Not Yet Automated in ProVerif** | Out of current ProVerif query set; PQXDH fail-closed hybrid design is verified in `pqxdh.ts` + `p2c_hardening.test.ts`. |
| **Bit-level encodings, `u16`/`u32` framing, `pn > 0` / `n < Nr`, `MKSKIPPED` bounds** | **Out of Scope for ProVerif** | Verified by `fast-check`, fuzzing, Python KAT cross-checks, and OpenSSL 3.5.0 interop tests in `@orbit/core`. |
