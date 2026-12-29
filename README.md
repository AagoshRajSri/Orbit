# Orbit

Orbit is a pre-audit TypeScript prototype for 1:1 end-to-end encrypted messaging. The SDK and relay exchange sealed text envelopes over WebSockets. The web and CLI packages are scaffolds.

The protocol uses seed-derived identity, signed prekeys, an X25519 + ML-KEM-768 handshake, Double Ratchet, and sealed sender. The relay routes ciphertext through volatile Redis queues. PostgreSQL holds directory records, public keys, and token hashes. The relay can observe routing IDs, message sizes, and connection timing. Follow the [claims ledger](docs/CLAIMS.md) and [threat model](docs/THREAT_MODEL.md) when describing privacy or security guarantees.

## Development

Use Node 22 and pnpm 10. Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm lint`, and `pnpm test`. See [AGENTS.md](AGENTS.md) for live-service tests, vectors, and formal models. The [relay coverage table](docs/RELAY_COVERAGE.md) tracks the specification checks and outstanding work.

## Relay

`pnpm --filter @orbit/relay start` runs the TLS relay after build. Provide `ORBIT_RELAY_ORIGIN`, `ORBIT_TLS_KEY_FILE`, `ORBIT_TLS_CERT_FILE`, `ORBIT_REDIS_URL`, and `ORBIT_DATABASE_URL` through the process environment. Apply [the migrations](apps/relay/migrations) in order before startup. The root Compose stack initializes an empty PostgreSQL volume and runs Redis without snapshots or AOF. Set `ORBIT_DB_PASSWORD_FILE` and use a matching database URL. Existing PostgreSQL volumes require applying new migrations explicitly.

`FileTier1SecretStore` persists encrypted local SDK state and outbound envelopes with a caller-provided 32-byte key. Use one writer per vault file. Invoke `flushOutbox()` after reconnect or restart to retry persisted sends. See [known issues](KNOWN_ISSUES.md) for the current integration limits.

The archived Express and MongoDB application is under [legacy](legacy/). Orbit is licensed under [Apache 2.0](LICENSE).
