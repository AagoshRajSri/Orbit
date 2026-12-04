# [DRAFT] Orbit Cryptographic Library & Protocol Gate Options

> **Status:** **DRAFT — CRYPTO GATE (Decision Pending)**  
> **Verification Date:** 2026-12-04 (facts checked via web search on npm, GitHub, and audit announcements; anything not conclusively confirmed in primary PDF/repo text is marked `UNVERIFIED`).  
> **Rule:** **Do NOT start implementing E2EE protocol code in `packages/core` until an option is selected.** Orbit plans to release under **Apache-2.0** (see [LICENSE](../LICENSE) and [CLAIMS.md](CLAIMS.md) C-08), so copyleft licensing is a hard decision gate.

---

## 1. Requirements & Evaluation Criteria

From [PRODUCT.md](PRODUCT.md), [THREAT_MODEL.md](THREAT_MODEL.md), and [CLAIMS.md](CLAIMS.md):
1. **Apache-2.0 compatibility:** No unapproved GPL/AGPL dependencies in client or shared `packages/core` bundles.
2. **Shared `@orbit/core` runtime:** Must run in **Browser SPA** (Web / WebWorker), **Node.js / TypeScript tests**, and **Tauri 2** (Desktop + Mobile).
3. **1:1 E2EE properties:** Asynchronous offline session setup (X3DH-equivalent with identity key, signed prekey, one-time prekeys + last-resort fallback), Forward Secrecy (FS), Post-Compromise Security (PCS / Diffie-Hellman ratchet), AEAD integrity, out-of-order / skipped-key resilience, and verifiable out-of-band safety numbers.
4. **Future group path (post-v1):** Clean upgrade path for Nexus groups without hand-rolling long-term group crypto.
5. **Auditability & protocol ownership:** Minimize bespoke cryptographic state machines unless reviewed by external auditors before public beta.

---

## 2. Option Matrix

### Option (i): Official Signal Bindings (`@signalapp/libsignal-client`)

- **Overview:** Signal Foundation's official Rust implementation of the Signal Protocol (X3DH / PQXDH + Double Ratchet + Sealed Sender + zkgroup) with bindings for Java, Swift, and Node.js.
- **License:** **AGPL-3.0** *(HARD LICENSE FLAG)* — treats network interaction as distribution. Incompatible with redistributing Orbit as Apache-2.0 without relicensing Orbit (or affected components) under AGPL-3.0 or obtaining a commercial license from Signal Foundation.
- **Independent Audit Status:** Core Signal protocol designs are extensively peer-reviewed in academic cryptography literature; Signal maintains continuous security engineering (`libsignal` Rust rewrite). However, standalone public third-party audit PDFs specifically certifying the latest `@signalapp/libsignal-client` npm releases were not located cleanly (`UNVERIFIED` consolidated audit report date for current npm versions).
- **Maintenance Activity:** Very active; officially maintained by Signal Messenger (`@signalapp/libsignal-client`, replacing deprecated `@signalapp/signal-client`).
- **Browser / WASM / Tauri / Mobile Support:**
  - **Node.js / Electron:** Supported via `node-gyp` native N-API `.node` addon compiled from Rust (`cargo` + C toolchain).
  - **Browser SPA:** **Not supported out of the box.** `@signalapp/libsignal-client` does not publish an official browser WASM package; `node-gyp` native addons fail in browsers, and custom `wasm32-unknown-unknown` builds of `libsignal` require stripping threading/native RNG/sys dependencies.
  - **Tauri / Mobile:** Rust core compiles for iOS/Android/Desktop native targets, though still governed by AGPL-3.0.
- **FS & PCS:** Full X3DH (+ PQXDH) + Double Ratchet (strongest reference FS + PCS for 1:1).
- **Group Path:** Signal Sender Keys (weaker PCS on sender compromise until sender rotates keys) or Signal Private Groups (built around Signal's zkgroup credentials).
- **Protocol Design Owned by Orbit:** **Low** for protocol mechanics (state machine is inside `libsignal`), **High** for browser compatibility hacks unless you abandon the web tier.

---

### Option (ii-A): Composed Primitives (`@noble/curves` + `@noble/ciphers` or `libsodium-wrappers`) Implementing X3DH + Double Ratchet in TypeScript

- **Overview:** Implement Signal's X3DH + Double Ratchet specifications directly in strict TypeScript inside `@orbit/core`, using audited low-level primitives rather than an audited state-machine crate.
  - **Sub-choice A1 (`@noble/curves` + `@noble/ciphers` + WebCrypto):** Pure zero-dependency JS/TS (X25519, Ed25519, HKDF-SHA256, ChaCha20-Poly1305 / AES-GCM).
  - **Sub-choice A2 (`libsodium-wrappers` / `libsodium.js`):** C `libsodium` compiled via Emscripten to WASM + JS fallback (`~300–375 KB` gzipped bundle overhead), including Argon2id.
- **License:**
  - `@noble/curves` / `@noble/ciphers`: **MIT**.
  - `libsodium-wrappers`: **ISC**.
  - Both are fully compatible with **Apache-2.0**.
- **Independent Audit Status:**
  - **Primitives:** `@noble/curves` audited by **Trail of Bits** and **Kudelski Security**; `@noble/ciphers` audited by **Cure53** (Sept 2024, OpenSats-funded); `libsodium` C core audited historically (e.g., Cryptography Engineering / Matthew Green).
  - **Protocol State Machine:** **UNAUDITED.** Orbit's own TypeScript X3DH + Double Ratchet implementation is custom protocol glue and would carry real subtle-bug risk (DH ratchet ordering, skipped-key eviction, nonce reuse, header integrity, constant-time/zeroization caveats under JS GC) until externally audited. *(Note: JS/WASM memory garbage collection makes strict secret zeroization weaker in browsers than in native Rust/C.)*
- **Maintenance Activity:**
  - `@noble/*`: Actively maintained by Paul Miller (`v2` ecosystem release Aug 2025; active TS typing updates in 2026).
  - `libsodium-wrappers`: Stable (`libsodium` upstream C maintains long-term releases; npm wrapper release cadence is slower than `@noble/*` — verify latest npm release before locking).
- **Browser / WASM / Tauri / Mobile Support:**
  - **Universal.** Pure TS (`@noble/*`) runs identically in Browsers, WebWorkers, Node.js, Tauri WebViews, and mobile engines with tree-shaking and zero `node-gyp`/WASM loader friction. `libsodium-wrappers` runs across Browsers + Node via WASM (requires async `sodium.ready`).
- **FS & PCS:** Full X3DH + Double Ratchet FS & PCS **if** implemented strictly to Signal specs and tested against reference vectors.
- **Group Path:** Pair with **OpenMLS (WASM)** when Nexus returns post-v1 (do not resurrect hand-rolled Nexus sender keys).
- **Protocol Design Owned by Orbit:** **Very High** — you own every line of prekey verification, X3DH transcript binding, Double Ratchet serialization, skipped-key ring buffer, and TOFU / safety-number encoding.

---

### Option (ii-B): Audited Rust Double Ratchet (`vodozemac` / `@matrix-org/matrix-sdk-crypto-wasm`)

- **Overview:** Use Matrix.org Foundation's memory-safe pure-Rust implementation of the **Olm** Double Ratchet (`vodozemac`, official replacement for deprecated C `libolm`), either via Rust/WASM bindings (`wasm-bindgen`) around `vodozemac` directly or via `@matrix-org/matrix-sdk-crypto-wasm`.
- **License:** **Apache-2.0** (matches Orbit).
- **Independent Audit Status:** Audited by **Least Authority** (reviews covered Olm Double Ratchet state transitions, Megolm, key management, side-channel hygiene, and explicit secret zeroization via `zeroize`; low-severity fixes landed).
- **Maintenance Activity:** Very active; maintained by Element / Matrix.org Foundation (`@matrix-org/matrix-sdk-crypto-wasm` sees millions of monthly npm downloads and active 2025–2026 maintenance). *(Note: `matrix-sdk-crypto-wasm` bundles full Matrix state machinery; using raw `vodozemac` Rust crate with thin Orbit `wasm-bindgen` bindings avoids Matrix-specific room overhead, though Orbit would maintain that thin Rust->WASM bridge.)*
- **Browser / WASM / Tauri / Mobile Support:**
  - **Browser & Node.js:** Runs via WASM (`wasm32-unknown-unknown`).
  - **Tauri Desktop & Mobile:** Can call `vodozemac` natively inside Tauri's Rust core (Strong Tier keeps private keys out of WebView JS heap!) **or** share the WASM build inside `@orbit/core`.
- **FS & PCS:** Olm implements the **Double Ratchet** for 1:1 (full FS + PCS). Note: Olm differs slightly from Signal X3DH in prekey structure (1-time keys + fallback key in `vodozemac` rather than Signal's SPK signature + 4-DH X3DH transcript — inspect `vodozemac::olm::Account` API details to confirm exact handshake semantics before adopting).
- **Group Path:** Bundles Megolm (forward secrecy, weak PCS), or Orbit can defer groups to OpenMLS (RFC 9420) post-v1.
- **Protocol Design Owned by Orbit:** **Low–Medium** — audited Rust handles all ratchet state transitions, key derivation, and zeroization (`zeroize`); Orbit owns only envelope routing, safety-number formatting, and thin WASM/Tauri bindings.

---

### Option (iii): IETF MLS (RFC 9420) — `OpenMLS` (Rust -> WASM) vs `ts-mls` (Pure TS)

- **Overview:** Standard IETF Messaging Layer Security (RFC 9420) TreeKEM protocol usable for **both** 1:1 ("2-member MLS group") and $N$-member groups using a single unified cryptographic state machine.
- **License:**
  - `OpenMLS`: **MIT** (relicensed early from GPLv3; Apache-2.0 compatible).
  - `ts-mls`: Permissive (reported MIT on npm; verify `LICENSE` file in repo before any adoption).
- **Independent Audit Status:**
  - **`OpenMLS`:** Audited by **SRLabs** (funded by Sovereign Tech Agency; 8 findings including 1 High remediated in crates v7.3 / v8.1).
  - **`ts-mls`:** **UNAUDITED** — maintainers explicitly disclaim production security guarantees without an audit.
- **Maintenance Activity:** `OpenMLS` is actively maintained (2025–2026); `ts-mls` is actively developed on npm with pure-TS RFC 9420 + PQ ciphersuite support.
- **Browser / WASM / Tauri / Mobile Support:**
  - `OpenMLS` compiles to WASM (`web_sys` RNG/time) for Browsers/Node and natively for Tauri Rust; no official one-size-fits-all Orbit npm wrapper exists out of the box, so Orbit builds/owns a Rust->WASM crate wrapper.
  - `ts-mls` runs natively in Browser/Node/Tauri WebView JS with zero WASM build chain.
- **FS & PCS:** Strong TreeKEM FS and epoch-based PCS for both 2-party and group sessions. Tradeoff for 1:1: PCS updates require explicit `Commit`/`Update` proposals rather than automatic every-turn DH ratchet headers, and concurrent commits require an ordered Delivery Service (DS) per group epoch.
- **Group Path:** **Built-in** (RFC 9420 native — solves deferred Nexus groups seamlessly).
- **Protocol Design Owned by Orbit:** **Medium–High** — RFC 9420 tree crypto is standardized, but Orbit must own Delivery Service epoch ordering, KeyPackage consumption/last-resort KeyPackages, Welcome delivery, and WASM persistence adapters.

---

### Option (iv): Noise Protocol Framework (`snow` in Rust / `@chainsafe/libp2p-noise` in TS)

- **Overview:** Trevor Perrin's Noise Protocol Framework (`Noise_XX`, `Noise_IK`, etc.), typically compiled as `snow` (Rust) or `@chainsafe/libp2p-noise` (TS).
- **License:** Spec is **Public Domain**; `snow` is MIT/Apache-2.0 (`UNVERIFIED` exact dual clause without inspecting `Cargo.toml`); `@chainsafe/libp2p-noise` is Apache-2.0 OR MIT.
- **Independent Audit Status:** `snow` underwent an audit by Trail of Bits; `@chainsafe/libp2p-noise` had a historical vulnerability (CVE-2022-24759, patched).
- **Support:** Rust native / WASM (`snow`) and JS/TS (`@chainsafe/libp2p-noise`).
- **Critical Architectural Gap for Orbit 1:1:** Noise is a **synchronous channel/transport handshake**, **not** an asynchronous offline Double Ratchet! Using Noise alone gives **no** out-of-order message decryption over an offline queue and **no** continuous per-message PCS. You would still have to design and audit a Double Ratchet on top of Noise. Therefore, Noise is **unsuitable as a standalone 1:1 messaging protocol** (useful only if you ever wanted an extra E2E transport tunnel, which TLS 1.3 already provides between client and relay).

---

## 3. Side-by-Side Comparison

| Option | License | Audited? | Browser SPA | Tauri Native | 1:1 Async FS+PCS | Future Group Path | Protocol Risk Owned |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`@signalapp/libsignal-client`** | **AGPL-3.0 (FLAG)** | Battle-tested (Signal Rust) | **No** (`node-gyp`) | Rust/C FFI | Yes (X3DH + DR) | Sender Keys / ZkGroup | Low (blocked by license & web) |
| **Composed `@noble/*` + DR** | MIT | Primitives audited; **DR glue unaudited** | Yes (Pure TS) | Yes | Yes (must build DR) | Add OpenMLS WASM later | **Very High** (own full DR) |
| **Composed `libsodium` + DR** | ISC | C core audited; **DR glue unaudited** | Yes (WASM ~350KB) | Yes | Yes (must build DR) | Add OpenMLS WASM later | **Very High** (own full DR) |
| **`vodozemac` (Olm WASM/Rust)** | **Apache-2.0** | **Least Authority audited** | Yes (WASM) | Yes (Native Rust!) | Yes (Olm DR) | Megolm or OpenMLS later | **Low–Medium** (audited DR crate) |
| **`OpenMLS` (RFC 9420 WASM/Rust)** | **MIT** | **SRLabs audited** | Yes (via custom WASM) | Yes (Native Rust!) | Epoch-based (needs DS ordering) | **Native RFC 9420** | Medium–High (DS/KeyPackage lifecycle) |
| **`ts-mls` (RFC 9420 Pure TS)** | MIT (verify) | **Unaudited** | Yes (Pure TS) | Yes | Epoch-based | **Native RFC 9420** | High (unaudited crypto + DS) |
| **Noise (`snow` / `libp2p-noise`)** | Permissive | `snow` (ToB) | Yes | Yes | **No** (sync transport only) | None | N/A — wrong layer |

---

## 4. Recommendation & Tradeoffs (Awaiting Decision)

**Do NOT use `@signalapp/libsignal-client`** (AGPL-3.0 violates Apache-2.0 distribution intent, and native `.node` addons block browser execution), **`ts-mls`** (unaudited), or **Noise** (no async offline ratchet).

Two realistic choices remain depending on how much cryptographic state machine code you want Orbit to own vs how much Rust->WASM toolchain complexity you accept:

1. **Recommended if prioritizing Audited Double Ratchet State Machine (`vodozemac` Rust -> WASM + Tauri Native):**
   - **Why:** `vodozemac` is **Apache-2.0**, **independently audited by Least Authority**, actively maintained by Matrix/Element, runs in **WASM for Web** and **native Rust inside Tauri 2 (Strong Tier)** so desktop/mobile private keys need never enter JS memory, and avoids shipping an unaudited hand-rolled Double Ratchet. Groups post-v1 can still use `OpenMLS` (MIT, SRLabs-audited).
   - **Tradeoff:** You maintain a small Rust crate + `wasm-bindgen` wrapper exposing only `vodozemac::olm` (not the full Matrix SDK) and adapt your prekey directory to Olm's signed/one-time/fallback key model (plus Argon2id via `@noble/hashes` or `argon2` crate for the optional local vault).

2. **Alternative if prioritizing Pure-TypeScript Learning & Zero Rust Build Chain (`@noble/curves` + `@noble/ciphers` + `@noble/hashes`):**
   - **Why:** Minimal, audited MIT primitives, clean TS ergonomics, trivial bundling everywhere, and gives you full conceptual ownership while learning X3DH + Double Ratchet directly.
   - **Tradeoff:** **Orbit owns 100% of the X3DH + Double Ratchet protocol bugs** (state persistence races, skipped-key limits, transcript AAD binding, header replay) until an external audit is completed — making [CLAIMS.md](CLAIMS.md) pre-audit warnings mandatory and raising audit scope/cost later.

3. **Alternative if targeting Unified 1:1 + Group Protocol Early (`OpenMLS` Rust -> WASM):**
   - **Why:** MIT-licensed, SRLabs-audited RFC 9420 handles both 2-party chats and Nexus groups under one standard.
   - **Tradeoff:** 1:1 messaging must serialize `Commit` state transitions (requires Relay/Delivery Service epoch sequencing) and adds KeyPackage replenishment complexity for a single-user 1:1 MVP.

---

## 5. Sources Referenced (2026-12-04)
- Signal `libsignal` repository & `@signalapp/libsignal-client` npm package (`AGPL-3.0`, Node-API native addon).
- Matrix.org Foundation `vodozemac` (Apache-2.0) and Least Authority audit publication (`matrix.org` blog / `github.com/matrix-org/vodozemac`, `@matrix-org/matrix-sdk-crypto-wasm`).
- `OpenMLS` (MIT) and SRLabs / Sovereign Tech Agency security audit announcements (`openmls.tech`, `phnx.im`).
- `ts-mls` npm / GitHub audit disclaimer.
- Paul Miller `@noble/curves` (MIT; Trail of Bits & Kudelski audits) and `@noble/ciphers` (MIT; Cure53 audit, Sept 2024).
- `libsodium` / `libsodium-wrappers` (ISC; historic C audits).
- Noise Protocol Framework specification (public domain), `snow` (Trail of Bits audit), `@chainsafe/libp2p-noise` (Apache-2.0/MIT).
