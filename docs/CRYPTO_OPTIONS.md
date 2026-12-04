# [DRAFT] Orbit Cryptographic Library & Protocol Gate Options

> **Status:** **DRAFT — CRYPTO GATE (Awaiting Owner Selection & Spike Validation)**  
> **Verification Date:** 2026-12-04 (facts verified via web search against crates.io, npm, Matrix.org, OpenMLS/Phoenix R&D, Cure53/Trail of Bits, and GitHub; any detail not confirmed from primary sources is explicitly marked **`UNVERIFIED`**).  
> **Owner Constraints Stated So Far:** `AGPL acceptable: NO`. *(Pending answers from owner: `groups within a year: [YES/NO]`; `Rust crypto core acceptable: [YES/NO]`.)*  
> **Rule:** **Do NOT start writing production `packages/core` crypto code until a choice is locked after this gate.** Orbit targets **Apache-2.0** ([LICENSE](../LICENSE), [NOTICE](../NOTICE), [CLAIMS.md](CLAIMS.md) C-08).

---

## 1. Requirements & Evaluation Criteria

From [PRODUCT.md](PRODUCT.md), [THREAT_MODEL.md](THREAT_MODEL.md), and [CLAIMS.md](CLAIMS.md):
1. **License:** Permissive only (Apache-2.0 / MIT / ISC / BSD). **No AGPL or GPL** (`AGPL acceptable: NO`).
2. **Runtime:** Shared `@orbit/core` supporting **Browser SPA** (Web / WebWorker), **Node.js/TypeScript** tests/CLI, and **Tauri 2** (Desktop + Mobile).
3. **1:1 E2EE Properties:** Asynchronous offline session setup, Forward Secrecy (FS), Post-Compromise Security (PCS), AEAD message integrity, out-of-order / skipped-key resilience, and verifiable out-of-band safety numbers / TOFU alerts.
4. **Group Path (Nexus):** Future group E2EE without hand-rolled group sender keys.
5. **Auditability & Ownership:** Prefer audited state machines over unaudited custom ratchet code where feasible.

---

## 2. Detailed Option Breakdown (Verified Facts & Links)

### Option (i): `@signalapp/libsignal-client` — **ELIMINATED (AGPL-3.0 + No Browser WASM)**
- **License:** **AGPL-3.0** ([github.com/signalapp/libsignal](https://github.com/signalapp/libsignal), [npmjs.com/package/@signalapp/libsignal-client](https://www.npmjs.com/package/@signalapp/libsignal-client)).
  - **AGPL-3.0 Implications:** Section 13 (Remote Network Interaction) requires making the complete source code of the network-interacting application/combined work available to all remote users under AGPL-3.0. This directly blocks releasing Orbit under Apache-2.0 (unless Orbit relicenses under AGPL-3.0 or obtains a commercial exception from Signal Foundation). Fails owner constraint (`AGPL acceptable: NO`).
- **Audit / Maintenance:** Actively maintained by Signal Messenger; core Rust `libsignal` follows peer-reviewed X3DH/PQXDH + Double Ratchet specs, though consolidated standalone third-party PDF audits covering every recent npm release were not located (`UNVERIFIED`).
- **Browser / WASM / Tauri / Mobile:** Uses **native Node-API (`node-gyp` + Rust `cargo`) `.node` addons** for Node/Electron and Java/Swift for Android/iOS. Does **not** ship an official drop-in browser WASM bundle; `node-gyp` fails in web browsers.

---

### Option (ii): `vodozemac` (Matrix Pure-Rust Olm / Megolm)
- **Crate & License:** **`vodozemac`** ([crates.io/crates/vodozemac](https://crates.io/crates/vodozemac), [github.com/matrix-org/vodozemac](https://github.com/matrix-org/vodozemac)) — **Apache-2.0** (verified on crates.io; matches Orbit's license cleanly).
- **Version & Audit History:**
  - **Latest crates.io version:** **`v0.11.2`** (verified on crates.io as of 2026-12-04).
  - **Independent Audit:** Audited by **Least Authority TFA GmbH**; report dated **30 March 2022** (initial review Dec 2021–Jan 2022; verification March 2022).
  - **Audit PDF Link:** [Least Authority — Matrix `vodozemac` Final Audit Report (PDF)](https://matrix.org/media/Least%20Authority%20-%20Matrix%20vodozemac%20Final%20Audit%20Report.pdf).
  - **Revision Gap Warning:** Audit verified commits `7c11a501bc316a0bf92a5fe06fee8582aad24897` and `57d8d87a747653d6d7b8d8f8de48285` (pre-`1.0` 2022 codebase). Changes between those 2022 revisions and current **`v0.11.2`** have **`UNVERIFIED`** standalone third-party re-audit status (beyond ongoing upstream Matrix engineering & RustCrypto updates).
- **How Olm Key Agreement Differs from Signal X3DH:**
  - **Signal X3DH:** Uses Identity Key ($IK_B$) + **mandatory medium-term Signed Prekey ($SPK_B$)** (periodically rotated and signed by $IK_B$) + optional One-Time Prekey ($OPK_B$), performing 3 or 4 DH agreements ($IK_A \cdot SPK_B \parallel EK_A \cdot IK_B \parallel EK_A \cdot SPK_B [\parallel EK_A \cdot OPK_B]$).
  - **Olm (`vodozemac`):** Uses 3DH ($I_A \cdot E_B \parallel E_A \cdot I_B \parallel E_A \cdot E_B$) where $E_B$ is a **One-Time Key** or, when a recipient's OTK pool is exhausted, a server-held **Fallback Key** (`vodozemac::olm::Account` tracks a *current* and *previous* fallback key window for in-flight concurrency). Olm does **not** mandate a separate signed medium-term SPK in every handshake — Matrix binds identity keys via a separate Ed25519 cross-signing/fingerprint layer (Orbit must bind/sign uploaded Curve25519 keys with the user's Ed25519 identity key cleanly). Sessions started using a reused fallback key have weaker forward secrecy than OTK-established sessions if the device fallback key is later compromised.
- **Browser / WASM Availability & Bundle Size:**
  - **Official full-SDK package:** `@matrix-org/matrix-sdk-crypto-wasm` ([npmjs.com](https://www.npmjs.com/package/@matrix-org/matrix-sdk-crypto-wasm), Apache-2.0, actively maintained with millions of monthly npm downloads), wrapping `matrix-sdk-crypto` + `vodozemac`. **Size caveat:** `matrix_sdk_crypto_wasm_bg.wasm` is **~7.96 MB** (verified on GitHub) because it ships the entire Matrix client crypto state machine, cross-signing, IndexedDB stores, and Megolm.
  - **Slim `vodozemac`-only WASM:** Upstream `vodozemac` targets Rust (`wasm32-unknown-unknown` compatible); **there is no official slim `vodozemac`-only npm package** maintained directly by Matrix.org (`UNVERIFIED` gzipped size of a minimal custom `wasm-bindgen` wrapper exposing only `vodozemac::olm` until measured in the 1-day spike).
  - **Tauri / Mobile:** Native Rust `vodozemac` can run directly in Tauri's Rust backend (keeping private keys out of WebView JS heap!) while Web SPA runs WASM.
- **FS & PCS:** Full 1:1 Double Ratchet (Olm) FS + PCS.
- **Group Path:** Megolm (bundled, FS-only / weak PCS) OR pair later with OpenMLS (RFC 9420) for post-v1 groups.
- **Protocol Design Owned by Orbit:** **Low–Medium** (audited ratchet state machine & `zeroize` live in Rust; Orbit owns prekey directory auth, Ed25519 key signatures, safety numbers, and thin WASM/Tauri bridge).

---

### Option (iii): Composed Primitives in TypeScript (`@noble/curves` + `@noble/ciphers` or `libsodium-wrappers`)
- **Packages & License:**
  - **`@noble/curves` + `@noble/ciphers` + `@noble/hashes`:** **MIT** (zero-dependency pure TS/JS; actively maintained 2025–2026 by Paul Miller).
  - **`libsodium-wrappers` / `libsodium.js`:** **ISC** (Emscripten WASM + JS wrapper around C `libsodium`; `~300–375 KB` gzipped bundle size).
- **Audit Status:**
  - **Primitives ARE audited:** `@noble/curves` audited by Trail of Bits & Kudelski Security; `@noble/ciphers` audited by **Cure53** (September 2024, OpenSats-funded); `libsodium` C core historically audited.
  - **Protocol State Machine IS UNAUDITED:** Orbit's custom TypeScript X3DH + Double Ratchet glue code would be **completely unaudited** until Orbit commissions an external audit. Running ratchet secrets in a garbage-collected JS heap also weakens deterministic memory zeroization compared to native Rust/C.
- **Browser / WASM / Tauri / Mobile:** 100% pure-TS compatibility everywhere with `@noble/*` (tree-shakable, smallest bundle, zero Rust toolchain required); `libsodium-wrappers` runs via standard WASM everywhere.
- **FS & PCS:** Full X3DH + Double Ratchet FS & PCS **if and only if** Orbit implements the Signal X3DH & Double Ratchet specs bug-free (including skipped-key ring buffers, out-of-order replay checks, header integrity, and crash-safe state persistence).
- **Group Path:** Add `OpenMLS` (WASM) later for Nexus groups.
- **Protocol Design Owned by Orbit:** **Very High** (highest bug and audit-cost surface).

---

### Option (iv-A): `OpenMLS` (Rust IETF MLS — RFC 9420)
- **Crate & License:** **`openmls`** ([crates.io/crates/openmls](https://crates.io/crates/openmls), [github.com/openmls/openmls](https://github.com/openmls/openmls)) — **MIT** (relicensed early from GPLv3; Apache-2.0 compatible).
- **Version & Audit History:**
  - **Latest crates.io version:** **`v0.9.2`** (verified on crates.io as of 2026-12-04).
  - **Independent Audit:** *OpenMLS Security Assurance Assessment* (`SRL-OpenMLS_baseline_assurance-report`) by **Security Research Labs (SRLabs)**, sponsored by the **Sovereign Tech Agency**, assessed **16 Oct 2025 – 3 Mar 2026** (final report v1.1 issued March 2026).
  - **Audit Links:** [OpenMLS Official Site / Blog (`openmls.tech`)](https://openmls.tech/) and [Phoenix R&D Audit Overview (`phoenix-rd.de/blog/openmls-security-audit/`)](https://phoenix-rd.de/blog/openmls-security-audit/) (`phnx.im`).
  - **Findings & Version Gap:** Identified **8 issues** (1 High severity MAC authentication bug + 7 lower-severity); 7 of 8 fixed across **`0.7.3` / `0.8.1`** era releases. Delta between the audited revisions and **`v0.9.2`** has **`UNVERIFIED`** independent re-audit coverage.
- **Browser / WASM Availability & Bundle Size:**
  - Supports `wasm32-unknown-unknown` via `js` feature flag (`web_sys` RNG/time), **but core OpenMLS maintainers do NOT publish an official npm WASM package** (projects compile via `wasm-pack` themselves or build custom wrappers). Exact minified+gzipped WASM bundle size is **`UNVERIFIED`** until measured in the 1-day spike.
- **FS & PCS:** RFC 9420 TreeKEM provides FS + epoch-based PCS for both 2-party ("1:1 group of 2") and $N$-party groups (PCS refreshes on `Commit`/`Update` rather than every Diffie-Hellman turn unless configured per message/epoch).
- **Group Path:** **Native** — unifies 1:1 and multi-member groups cleanly.
- **Protocol Design Owned by Orbit:** **Medium–High** (TreeKEM crypto lives in audited Rust, but Orbit must build WASM bindings, KeyPackage lifecycle + last-resort KeyPackages, and an **ordered Delivery Service** for commits — see Section 3).

---

### Option (iv-B): `ts-mls` (Pure-TS IETF MLS — RFC 9420)
- **Package & License:** **`ts-mls`** ([github.com/LukaJCB/ts-mls](https://github.com/LukaJCB/ts-mls), [npmjs.com/package/ts-mls](https://www.npmjs.com/package/ts-mls)) — **MIT License** (verified on GitHub); pure TypeScript built on `@hpke/core` (Node 20+, modern browsers). Latest exact npm version tag and minified bundle size: **`UNVERIFIED`** (requires npm registry lookup in spike).
- **Audit Status:** **UNAUDITED.** Maintains an explicit security warning in repository docs stating it has **not** undergone a formal independent security audit and should be used with caution in security-critical production systems. Same MLS Delivery Service ordering burden as OpenMLS.

---

## 3. Relay Implications per Option (RAM-Only Impact)

All options can keep **message ciphertext payloads RAM-only** (ephemeral Redis queue with RDB/AOF off + TTL + ACKed delivery per [ARCHITECTURE.md](ARCHITECTURE.md)). However, **Key Directory & Sequencing State** differs substantially:

| Option | Durable Directory State Required | Relay Hot-Path Sequencing Required? | Impact on Blind / RAM-Only Relay Design |
| :--- | :--- | :--- | :--- |
| **`vodozemac` (Olm)** | Per `inbox_id`: Ed25519 + Curve25519 identity pubkeys, pool of single-use OTKs, **plus 1 current + 1 previous Fallback Key** (`fallback_key` must be kept & rotated when OTKs hit 0), and `H(receive_secret)`. | **None.** Relay is purely stateless per envelope (`SEND` -> atomic RAM queue -> `DELIVER_ACK`). Clients handle out-of-order decryption asynchronously. | **Zero structural change** to RAM-only relay. Relay tracks only opaque prekey counts and pops OTKs / falls back cleanly (needs per-requester OTK rate limit). |
| **Composed X3DH + DR (`@noble/*` / `libsodium`)** | Per `inbox_id`: identity pubkey, signed prekey (`SPK` + signature), pool of `OPK`s, and `H(receive_secret)`. | **None.** Pure stateless blind forwarding / RAM queue. | **Zero structural change** to RAM-only relay; `SPK` eliminates separate fallback-key rotation window on server. |
| **`OpenMLS` / `ts-mls` (RFC 9420)** | Per `inbox_id`: larger serialized MLS **KeyPackages** (including last-resort KeyPackage). **PLUS per-group / per-1:1 conversation epoch state** (`group_id`, current `epoch` counter, member ordering/DS state) if concurrent commits must be serialized. | **YES — Delivery Service (DS) Ordering.** RFC 9420 requires all members to apply `Commit` messages in a single total order per epoch. Without a server-side epoch sequencer (atomic `CAS` on `epoch` or serialized ordered commit stream), two offline/concurrent peers updating keys simultaneously **fork their group state** and fail decryption. | **Weakens pure statelessness for the relay:** Relay must either enforce **durable/consistent per-conversation `epoch` CAS** (a persistent metadata table mapping `conversation_id -> epoch`!) **or** accept that `Commit` contention must be recovered client-side (very fragile in 2-party offline UX). Also reveals which `group_id` / conversation two endpoints share on Commit frames unless wrapped carefully. |

---

## 4. 1-Day Finalist Spike Plan (Scratch Only — No Production Adoption)

Before choosing permanently, run a **1-day time-boxed experiment** in `scratch/crypto-spike/` (disposable benchmark only, zero changes to `packages/core` or `apps/relay`) for the two realistic Apache-2.0/MIT finalists (`vodozemac` via thin `wasm-bindgen` + `@noble/curves`/`@noble/ciphers` minimal X3DH/DR, plus `OpenMLS` `wasm-pack` if `groups within a year: YES`):

1. **Test Harness (Same Scenario Across Each Candidate):**
   - Initialize **Alice** and **Bob** identities in memory.
   - Bob publishes prekey bundle / KeyPackage to an in-memory mock directory.
   - **Offline step 1:** Alice initiates **1:1 handshake** against Bob's bundle while Bob is offline and produces **Message 1** (`"m1"`) and **Message 2** (`"m2"`).
   - Bob comes online, drains both queued envelopes from an in-memory queue (including **out-of-order delivery test**: deliver `m2` then `m1`), decrypts both, and replies with **Message 3** (`"m3"`) -> Alice decrypts `m3` (confirming ratchet / epoch advance).
2. **Exact Measurements to Record:**
   - **Bundle Size:** Raw `.wasm` size + `.js` glue size, minified and **gzipped** (and **brotli** if applicable) using Vite/esbuild.
   - **Cold Init Time (ms):** Time from module import to WASM instantiation + first keygen in Node.js and Chromium browser WebWorker.
   - **Handshake Latency (`p50`/`p95` ms):** Alice `initSession` + Bob first decrypt.
   - **Steady-State Latency (`p50`/`p95` ms):** Encrypt + decrypt per message (`256 B` and `16 KB` payloads) over 1,000 iterations.
   - **Build Ergonomics:** Confirm Windows/Linux build steps cleanly (`wasm-pack` + `cargo` vs pure `tsc`) and confirm whether private keys can stay in native Rust in Tauri 2.

---

## 5. Gate Decision Checklist (Waiting for Owner Input)

To pick the right finalist for the 1-day spike (and finalize the protocol choice):
1. **Groups within a year:** `[YES / NO]` *(If YES and unified group+1:1 protocol outweighs Delivery Service complexity, run the `OpenMLS` spike alongside `vodozemac`; if NO, focus 1:1 on `vodozemac` vs composed `@noble/*`.)*
2. **Rust crypto core acceptable (`cargo` + `wasm-pack` in build/CI):** `[YES / NO]` *(If YES, **`vodozemac` (Apache-2.0)** and **`OpenMLS` (MIT)** give audited Rust state machines + Tauri native Strong-Tier key isolation. If NO, pure TypeScript (`@noble/*` primitives) is required and an external protocol audit of our TS Double Ratchet code becomes mandatory before launch.)*
3. **AGPL acceptable:** **`NO`** *(Confirmed — `@signalapp/libsignal-client` permanently ruled out.)*
