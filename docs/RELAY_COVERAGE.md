# Relay milestone coverage

All 19 baseline relay checks have local evidence. The local PostgreSQL latency target and full workspace suite also passed. “Covered” refers to the behavior directly exercised by the named tests.

| # | Specification check | Status | Evidence and remaining scope |
|---|---|---|---|
| 1 | Volatile Redis startup | Covered | Startup rejects RDB persistence with live Redis. Negative guard fixtures exercise snapshots, AOF, maxmemory, and eviction policy. |
| 2 | Anonymous SEND isolation | Covered | Relay test rejects queue ACK on a SEND socket. The SEND frame has no source inbox field. |
| 3 | Owner origin and TLS exporter binding | Covered | Rejects mismatched canonical origins and a signed OWNER response carrying the wrong exporter over a real TLS socket. |
| 4 | Owner authentication without exporter | Covered | A registered owner authenticates with a valid signature and canonical origin. |
| 5 | Exporter guard and origin canonicalization | Covered | Relay tests exercise the direct-TLS guard and canonical port, case, trailing slash, and IDN handling. |
| 6 | Owner supersede | Covered | Two TLS relay instances share Redis. A new valid owner closes the old socket with 4001, and unacknowledged delivery resumes on the new owner. Redis fences claims and ACKs. |
| 7 | Reserved byte and flag rejection | Covered | Shared codec tests cover reserved-byte and unknown-flag rejection. |
| 8 | Maximum padded envelope | Covered | Core verifies the exact sealed byte size. SDK sends and decrypts a maximum-sized padded text over the real WebSocket relay. |
| 9 | Envelope dedupe and full dedupe set | Covered | Checks duplicate accept and rejects a new envelope ID at the dedupe set cap. |
| 10 | PoW scope and expiry | Covered | Tests stale buckets, a mismatched destination, and a mismatched server nonce. |
| 11 | Request quota and token revocation | Covered | Request flooding leaves delivery-token capacity. Token revocation is tested in the relay and directory. |
| 12 | Global queue budget | Covered | Relay returns `RETRY_LATER` at capacity without evicting queued messages. |
| 13 | Disconnect reclaim and delivery ACK | Covered | Relay integration checks redelivery after reconnect and removal after ACK. |
| 14 | Orphan reaper on worker failure | Covered | A separate worker claims Redis items and is killed without cleanup. The surviving reaper recovers the expired leases in FIFO order. |
| 15 | SIGTERM drain | Covered | A relay subprocess receives SIGTERM under live traffic. SEND returns RETRY_LATER, an OWNER ACK removes its queued item, and the process exits after the sockets close. |
| 16 | Prekey access and atomic fetch | Covered | HTTP tests cover request and delivery access, invalid tokens, and discarded-response retry. The PostgreSQL integration checks distinct concurrent claims with SKIP LOCKED. |
| 17 | Registration and directory lifecycle | Covered | HTTP tests verify registration proofs and signed directory mutations. Live PostgreSQL covers pinning, rotation, token invalidation, and deletion. |
| 18 | Invite fingerprint | Covered | A valid bundle under a first-claimed inbox ID with a different identity fails the invite fingerprint check. |
| 19 | IP-free rate-limit telemetry | Covered | Tests exercise connection and SEND limits with differing forwarded headers, observe aggregate counts only, and assert no connection-limit logs or queued peer data. |

Checks added or numbered after the baseline table

| Check | Status | Evidence and remaining scope |
|---|---|---|
| Owner pin, unknown inbox, expired challenge, replay, and supersede rejection | Covered functionally | Relay test checks identical errors and a shared rejection-time floor. This does not establish identical network timing under load. |
| 20. Auth timestamp skew | Covered | Relay rejects more than 60 seconds of skew. |
| 21. In-flight window, FIFO, and timestamp bucket | Covered | Relay test checks a 64-envelope in-flight window and one-hour timestamp buckets. |
| 22. Idle timeout and connection cap | Covered | Relay test checks idle eviction and connection caps. |
| 23. Token-cache miss latency | Measured locally | PostgreSQL 17.12 measured 0.699 ms p99 against the <5 ms target. The run used 20 warmups and 1,000 sequential misses with the verifier cache cleared before every request. |
| Browser return invite and first-message accessibility | Covered in Android emulator | On Android 14 with Chrome 113, both invites verified and both messages reached Delivered over the local TLS relay. TalkBack announced the sender and first-message text. The physical-handset flow remains unverified. [Test evidence](verification-android-talkback-tls.txt) |

Source tests are under [relay tests](../apps/relay/tests), [relay codec tests](../packages/relay-protocol/tests), and [core tests](../packages/core/tests).

## Verification evidence

- The [desktop beta dry run](verification-desktop-beta-tls.txt) used two fresh desktop Chromium profiles against the local TLS relay. It covered reciprocal invite verification, manual copy, delivery after reconnect, and recovery after clearing site data. The full local suite passed 124 tests across 28 files with zero skips.

- The [browser backup and recovery run](verification-recovery-tls.txt) wiped one Chromium profile's site data, rejected a tampered file and a wrong passphrase, restored the original identity fingerprint and pinned contact, and exchanged fresh messages with the other profile. Older queued ciphertext did not block the restored profile.

- The [desktop and mobile keyboard run](verification-accessibility-tls.txt) used two isolated Chromium profiles at 1366 px and 320 px against the local TLS relay. Keyboard checks covered opening the vault, making an invite, cancelling and reopening review, verifying fingerprints, returning an invite, and sending the first message. The run checked focus order, focus visibility, layout overflow, and the incoming-message live region. The mobile layout was emulated in Chromium.

- The [local NVDA run](verification-screen-reader-tls.txt) verified reciprocal invites and first-message delivery between two Chromium profiles. NVDA's speech log confirmed the verification heading, fingerprint instructions, mismatch and match feedback, and the incoming message. A separate Chromium accessibility-tree check confirmed that a mismatch exposed the invalid state and disabled approval.

- The [Android emulator run](verification-android-talkback-tls.txt) verified the Chrome 113 invite parser fix in `2924c10` and captured the first-message announcement. The accompanying local workspace run passed 124 tests across 28 files with zero skips.

- The physical Android check reached the local TLS relay over private Wi-Fi and registered a disposable vault. The phone hit a reachability issue during the return-invite handoff. First-message delivery and TalkBack output on the handset remain unverified.

- The [browser reconnect and delivery run](verification-delivery-tls.txt) passed 123 workspace tests with zero skips and the two-profile Chromium smoke test. Alice queued a message offline and the relay accepted it while Bob remained offline. Bob reconnected and his authenticated receipt advanced the sender to Delivered. The test also verified that disabling confirmations leaves the sender at Accepted and that an OWNER superseded by another tab does not reconnect automatically.

- The [local beta invite smoke run](verification-invite-tls.txt) opens an invite in a fresh Chromium profile and the return invite in an already-unlocked tab. Both profiles reject a mismatched fingerprint without fetching a bundle, then approve a matching fingerprint and exchange encrypted messages over the local TLS relay. The test also checks that the invite fragments do not appear in HTTP navigation requests.

- The [browser/TLS smoke run](verification-web-tls.txt) used two isolated Chromium contexts against the local TLS relay. Both exchanged messages. Bob reopened the encrypted IndexedDB vault after a reload, restored the contact, and sent the reply. A wrong vault passphrase was rejected.

- The [CLI/TLS full Linux run](verification-cli-tls.txt) passed 123 tests with zero skips. Two separate vault profiles registered over HTTPS, exchanged delivery-token invites, retrieved a signed envelope key, exchanged text over WSS, acknowledged both envelopes, and rejected a revoked token.

- [Focused Linux relay verification](verification-relay-gaps.txt) passed 19 tests with zero skips against live Redis 7.0.15, PostgreSQL 17.12, and OpenSSL 3.5.0, including relay codec and client SDK checks. All services were disposable and local.
- The latest [full Linux workspace run](verification-ratchet-full-suite.txt) passed 123 tests across 27 files with zero skips and no worker timeout. It used live Redis 7.0.15, PostgreSQL 17.12, and OpenSSL 3.5.0.
- The [earlier full run](verification-relay-full-suite.txt) logged the Vitest worker update timeout alongside 63 fast-check shrinks. The [isolated pre-fix case](verification-ratchet-before.txt) reproduced the ratchet failure in under 10 seconds without the timeout. The final full run passed at the existing timeout settings. The evidence is consistent with the long failing run contributing to the timeout.
- Re-run the [PostgreSQL measurement](verification-postgres-p99.txt) with `ORBIT_BENCH_POSTGRES=1 pnpm exec vitest run apps/relay/tests/relay_p3b_m2.test.ts -t "runs PostgreSQL migrations"` using disposable local services. It measures a warm connection to loopback PostgreSQL with the verifier cache cleared on every sample. It does not measure production latency under load.
- [ProVerif outputs](../model/results) record the earlier run against their stamped source base.
