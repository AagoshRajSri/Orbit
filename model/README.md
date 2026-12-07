# Orbit Symbolic Protocol Model (`model/`)

- **Tool:** `ProVerif 2.05` (built from official INRIA source `proverif2.05.tar.gz` in WSL2 Ubuntu `24.04`)
- **Model Files:**
  - [`orbit_protocol.pv`](orbit_protocol.pv) — PQXDH + Sealed Sender Option B (`ss_mac`) + Msg1 + `phase 1` Forward Secrecy + sanity checks
  - [`orbit_turn2.pv`](orbit_turn2.pv) — Turn-2 Double Ratchet + Post-Compromise Security (`rk1` leaked, fresh `dhsA`/`dhsB` heals) + sanity checks
- **Execution Date:** 2026-12-07

---

## 1. Verbatim ProVerif 2.05 Query Results

### `proverif model/orbit_protocol.pv`
```text
Verification summary:
Query not attacker_bitstring_p1(secret_m1[]) is true.
Query not attacker_bitstring_p1(secret_sanity_static_dh[]) is false.
Query not event(RecvMsg1(a,b,m)) is false.
Query event(RecvMsg1(a,b,m)) ==> event(SendMsg1(a,b,m)) is true.
```

### `proverif model/orbit_turn2.pv`
```text
Verification summary:
Query not attacker_bitstring(secret_m2[]) is true.
Query not event(RecvRatchetTurn2(b,a,m)) is false.
Query event(RecvRatchetTurn2(b,a,m)) ==> event(SendRatchetTurn2(b,a,m)) is true.
```

---

## 2. Symbolic Coverage Table (FS, PCS, KCI, Replay)

| Property | Coverage Status | What Is Modelled vs. Partial / Out of Scope |
|---|---|---|
| **Forward Secrecy (FS)** | **Modelled (`is true`)** | `orbit_protocol.pv` leaks `(ikA_sig, ikA_dh, ikB_sig, ikB_dh)` in `phase 1` after Msg1; `secret_m1` remains secret (`is true`) while `secret_sanity_static_dh` is recovered (`is false`). Assumes ephemeral `ekA`, `r_pq`, `dhsA`, `spkB`, `opkB`, `pqB` are not leaked. |
| **Post-Compromise Security (PCS)** | **Modelled (Turn-2, `is true`)** | `orbit_turn2.pv` leaks prior root key `rk1` in `phase 0`; fresh `dhsB`/`dhsA` DH ratchet step restores secrecy and authenticity of `secret_m2`. Multi-turn arbitrary ratchet chains are out of symbolic scope (tested via `fast-check` in `properties.test.ts`). |
| **Msg1 & Turn-2 Entity/Message Authentication** | **Modelled (Non-Injective `is true`)** | Identity-keyed contact pinning (`(IK_sig, IK_dh)`, ignoring claimed `idA_claim`), `id_bind_sig`, Option B `ss_mac`, transcript binding, and `AD`. |
| **Key-Compromise Impersonation (KCI)** | **Out of Scope in ProVerif** | Not yet automated as a `phase 0` `IK_B` compromise query in ProVerif. |
| **Replay / Injective Correspondence (`inj-event`)** | **Out of Scope in ProVerif (Concrete Tests Only)** | `table seen_init` under unbounded `!Responder` causes Horn-clause explosion in ProVerif, so `inj-event` is omitted from the unbounded symbolic model. Replay rejection and `MAX_INIT_TAGS_PER_SPK` are tested concretely in `@orbit/core` (`section68_regressions.test.ts`, `m1_mutation_killers.test.ts`). |
| **Bit-level encodings, `u16`/`u32` framing, `pn > 0` / `n < Nr`, `MKSKIPPED` bounds** | **Out of Scope for ProVerif** | Verified by `fast-check`, fuzzing, Python KAT cross-checks, and WSL2 `OpenSSL 3.5.0` interop tests in `@orbit/core`. |
