# Orbit v1 — External Security & Cryptography Review Package

> **Status:** Pre-audit **Core v1 (`core-v1-rc3`)** / **Relay Framing (`@orbit/relay-protocol`)**.  
> **Note:** Drafted for independent cryptographic/security review. Do not treat as audited production software yet.

---

## 1. Review Scope

- **In Scope:**
  - **`@orbit/core`** (`packages/core/`): identity key derivation (`Ed25519` + `X25519` + `inbox_id`), BIP-39 24-word recovery + onboarding verification, prekey bundle generation/rotation/restore/verification (`SPK`, `EPK_env`, `PQ_PK_lr`, signed `OPK` / `PQ_PK_ot`), PQXDH hybrid handshake (`X25519` + `ML-KEM-768`) with partitioned init replay cache & glare resolution, Double Ratchet (`XChaCha20-Poly1305`) with bounded `MKSKIPPED` & retired DH tracking, Sealed Sender Option B (`ss_mac` + `id_binding_sig` + `receiveEnvelope` / `prepareOutbound` + `PendingNonInitBuffer` + `QuarantineStore`), `EPK_UPDATE` signed records, and safety numbers.
  - **`@orbit/relay-protocol`** (`packages/relay-protocol/`): binary WebSocket framing codec (`AUTH_CHALLENGE`, `AUTH_RESPONSE`, `AUTH_OK`, `SEND_CHALLENGE`, `SEND`, `RELAY_ACCEPT_ACK`, `DELIVER`, `DELIVER_ACK`, `PING`, `PONG`, `ERROR`), frame caps (`70,656 B` sealed payload / `73,728 B` WS frame), and test vectors.
  - **Symbolic Formal Model (`model/`):** 6 `ProVerif 2.05` models (`orbit_protocol.pv`, `orbit_protocol_replay.pv`, `orbit_turn2.pv`, `orbit_turn3_pcs.pv`, `orbit_hybrid_classical_leak.pv`, `orbit_hybrid_pq_leak.pv`) and committed raw outputs under `model/results/`.
- **Out of Scope (In Progress / Next):**
  - `apps/relay` WebSocket server + Redis Lua queue + Postgres directory (P3b milestone).
  - `packages/client-sdk` encrypted Tier-1/Tier-2 storage, outbox, and E2E CLI harness.
  - Browser ("convenience tier") origin-compromise defenses beyond CSP/SRI.

---

## 2. Threat Model & Key Tradeoffs

See [`docs/THREAT_MODEL.md`](THREAT_MODEL.md) and [`docs/spec/ORBIT_PROTOCOL.md`](spec/ORBIT_PROTOCOL.md):
- **Trust Boundaries:** Device holds all plaintext, ratchet keys, and contacts. Relay/directory/blob store are untrusted for confidentiality and integrity (blind routing over `XChaCha20-Poly1305` sealed envelopes; directory holds only public keys, prekey signatures, and hashed `receive_secret`).
- **Sealed Sender Option B (ADR 0003):** Static-DH `ss_mac` authenticates sender identity tuples after outer `EPK_env` decryption without revealing sender identity to the relay, with explicit Key-Compromise Impersonation (KCI) documentation if recipient `IK_dh_priv` is compromised.
- **~18-Day Retired Prekey Retention:** Active and retired `SPK`/`EPK_env`/`PQ_PK_lr` private keys are retained for `expiresAtMs + 5m skew + 72h QUEUE_TTL + 24h MAX_OUTBOX_RETRY_WINDOW` (~18d) across >= 2 rotations (`THREAT_MODEL.md` §7.1). One-time `OPK`/`PQ_PK_ot` keys are zeroized immediately on init AEAD success.
- **Sequence Plausibility (`<= now + 1d`):** Prevents a compromised directory from pinning `2^53 - 1`; devices with clocks > 1 day ahead must correct NTP and rotate inbox epoch (`THREAT_MODEL.md` §7.2).

---

## 3. Specification & ADR Index

| Document | Purpose |
|---|---|
| [`docs/spec/ORBIT_PROTOCOL.md`](spec/ORBIT_PROTOCOL.md) | Wire formats, signature catalog, PQXDH, Double Ratchet, Sealed Sender, `EPK_UPDATE`, glare ownership |
| [`docs/spec/RELAY_PROTOCOL.md`](spec/RELAY_PROTOCOL.md) | `OWNER` vs. `SEND` sessions, origin/TLS-exporter binding, queue partitioning, directory API, 19-item P3b test list |
| [`docs/THREAT_MODEL.md`](THREAT_MODEL.md) | Adversaries, metadata inventory, JS zeroization limits, ~18d retention & clock-skew tradeoffs |
| [`docs/adr/0001–0011`](adr/) | Key decisions: primitives (0001), no header enc (0002), Option B MAC (0003), strict Ed25519 (0004), `ws` (0005), Redis RAM queue (0006), perf targets (0007), Postgres directory (0008), rate limits without IP logs (0009), restore-safe seq (0010), incremental `MKSKIPPED` (0011) |
| [`docs/REVIEW_TRACKER.md`](REVIEW_TRACKER.md) | Complete finding tracker (`R-01`..`R-60`) across all internal review rounds |

---

## 4. Code Map (`@orbit/core` & `@orbit/relay-protocol`)

- `packages/core/src/identity.ts` — `deriveLongTermIdentity`, `generateRecoveryPhrase`, `pickRecoveryVerificationIndices`, `verifyRecoveryWords` (required `expectedIndices`), `verifyIdentityBinding`.
- `packages/core/src/bundles.ts` — `generatePrekeyBundle`, `rotatePrekeyBundle`, `restorePrekeyBundle`, `nextMonotonicSeq`, `verifyPrekeyBundle`.
- `packages/core/src/pqxdh.ts` — `pqxdhInitiate` / `pqxdhRespond`, `PartitionedReplayCache` (known-contact reservation + unknown quotas), `resolveHandshakeGlare`, `createGlareSessionPair`, `pruneGlarePair`, `receiveOnGlarePair`.
- `packages/core/src/ratchet.ts` — `initSenderRatchet`, `initResponderRatchet`, `ratchetEncrypt`, `ratchetDecrypt`, `encodeRatchetState` / `decodeRatchetState` (`STATE_FORMAT_VERSION = 0x02`), `assertRatchetInvariants`, `commitRatchetTransitionAsync`, `zeroizeRatchetState`.
- `packages/core/src/sealedSender.ts` — Public entry points `prepareOutbound` and `receiveEnvelope`, `PendingNonInitBuffer`, `QuarantineStore`, `openSealedEnvelope` / `sealEnvelope`.
- `packages/core/src/payload.ts` — Inner `TEXT` / `DELIVERY_RECEIPT` / `EPK_UPDATE` codecs, `applyEpkUpdate`, `shouldSendDeliveryReceipt`, `padPlaintext`.
- `packages/core/src/errors.ts`, `constants.ts`, `codec.ts`, `primitives.ts`, `safetyNumber.ts`, `index.ts`, `internal.ts`, `testing.ts`.
- `packages/relay-protocol/src/index.ts` — Binary relay frame encoder/decoder + constants.

---

## 5. How to Run Tests, Vectors, & ProVerif

```bash
# 1. Install dependencies & build
pnpm install
pnpm build
pnpm lint
pnpm check:licenses
pnpm check:secrets

# 2. Run full TypeScript test suite (unit, KAT vectors, property-based, fuzz, OpenSSL 3.5 ML-KEM-768 interop)
pnpm test

# 3. Run independent Python 3 KAT cross-check (requires cryptography / pynacl or standard env in WSL2)
python3 packages/core/scripts/verify_vectors.py

# 4. Run ProVerif 2.05 symbolic models (WSL2 / Linux with proverif 2.05 installed)
for f in model/*.pv; do proverif "$f"; done

# 5. Run Stryker mutation testing (WSL2 recommended)
pnpm exec stryker run --concurrency 4
```

---

## 6. Known Gaps & Questions for Reviewers

### Known Gaps
1. **JS Runtime Memory Zeroization:** `Uint8Array.fill(0)` is best-effort in V8/WebKit/SpiderMonkey due to GC heap copies (`THREAT_MODEL.md` §5).
2. **Relay & Client SDK Implementation:** `apps/relay` and `packages/client-sdk` are currently being implemented against `core-v1-rc3` and `@orbit/relay-protocol`.
3. **Unmodelled ProVerif Properties:** Sender-hiding observational equivalence (`choice[...]`), KCI on `IK_dh`, Unknown-Key-Share (UKS), TOFU onboarding, rotating `EPK_UPDATE`, and recovery-phrase restore are outside the symbolic ProVerif models (`model/README.md` §2).

### Specific Questions for Reviewers
1. **PQXDH Transcript & Option B MAC (`pqxdh.ts`, `sealedSender.ts`):** Does binding `(ikSigPub, ikDhPub, deviceId)` in `buildSealedMacData` and `AD` prevent any cross-device or unknown-key-share confusion when `inbox_id` is spoofed?
2. **18-Day Prekey Retention (`bundles.ts`, `THREAT_MODEL.md` §7.1):** Is `expiresAtMs + 5m + 72h + 24h` the tightest safe retention bound given a 72h relay TTL and 24h outbox retry window?
3. **Glare Dual-Session Ownership (`pqxdh.ts`, `ORBIT_PROTOCOL.md` §4.3):** Are there any race or crash-recovery edge cases in persisting `glarePair` via `commitRatchetTransitionAsync`, pruning via pure `pruneGlarePair`, persisting `losingState: null`, and then calling `zeroizeRatchetState`?
4. **Handshake State Machine (`sealedSender.ts` `prepareOutbound` / `receiveEnvelope`):** Does capping `isInit = true` at `DEFAULT_MAX_INIT_MESSAGES = 4` (≤512 B) and `INIT_HANDSHAKE_TIMEOUT_MS = 24h` (requiring `handshakeStartedAtMs`) cleanly prevent silent hangs and oversized init leakage?

