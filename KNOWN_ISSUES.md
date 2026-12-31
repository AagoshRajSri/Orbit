# Known issues

- Orbit is pre-audit. The core has vectors, simulation tests, and symbolic models with bounded claims. See [the review package](docs/REVIEW_PACKAGE.md) and [model scope](model/README.md).
- The 19 baseline relay checks and PostgreSQL cache-miss target passed locally. See [relay coverage](docs/RELAY_COVERAGE.md) for the test scope and timing limits. Hosted CI and production-load behavior remain unverified.
- Existing directory registrations created before the owner-pin migration lack a trusted auth key. They fail owner authentication. There is no automatic migration that can infer a trustworthy pin.
- Relay acceptance means the envelope reached a volatile queue. Redis restart or queue expiry can drop pending messages. The SDK retries retained outbound entries on explicit flush and deduplicates incoming deliveries in memory.
- File Tier-1 storage is single-writer Node storage. Receive replay/dedupe state and application message delivery have separate lifecycles. The web client uses a separate passphrase-encrypted IndexedDB vault. Browser and Node vault files are not interchangeable. Neither vault integrates with an OS keychain.
- The old Express/MongoDB deployment files and code are archived under [legacy](legacy/). The historical security review is in [LIVE_APP_NOTES.md](docs/LIVE_APP_NOTES.md).
