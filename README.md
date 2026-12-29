# Orbit

Orbit is a pre-audit TypeScript prototype for 1:1 end-to-end encrypted messaging. The SDK and relay exchange sealed text envelopes over WebSockets. The Node CLI supports local messaging. The web package is a scaffold.

The protocol uses seed-derived identity, signed prekeys, an X25519 + ML-KEM-768 handshake, Double Ratchet, and sealed sender. The relay routes ciphertext through volatile Redis queues. PostgreSQL holds directory records, public keys, and token hashes. The relay can observe routing IDs, message sizes, and connection timing. Follow the [claims ledger](docs/CLAIMS.md) and [threat model](docs/THREAT_MODEL.md) when describing privacy or security guarantees.

## Development

Use Node 22 and pnpm 10. Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm lint`, and `pnpm test`. See [AGENTS.md](AGENTS.md) for live-service tests, vectors, and formal models. The [relay coverage table](docs/RELAY_COVERAGE.md) tracks the specification checks and outstanding work.

## Relay

`pnpm --filter @orbit/relay start` runs the TLS relay after build. Provide `ORBIT_RELAY_ORIGIN`, `ORBIT_TLS_KEY_FILE`, `ORBIT_TLS_CERT_FILE`, `ORBIT_REDIS_URL`, and `ORBIT_DATABASE_URL` through the process environment. Apply [the migrations](apps/relay/migrations) in order before startup. The root Compose stack initializes an empty PostgreSQL volume and runs Redis without snapshots or AOF. Set `ORBIT_DB_PASSWORD_FILE` and use a matching database URL. Existing PostgreSQL volumes require applying new migrations explicitly.

`FileTier1SecretStore` persists encrypted local SDK state and outbound envelopes with a caller-provided 32-byte key. Use one writer per vault file. Invoke `flushOutbox()` after reconnect or restart to retry persisted sends. See [known issues](KNOWN_ISSUES.md) for the current integration limits.

The archived Express and MongoDB application is under [legacy](legacy/). Orbit is licensed under [Apache 2.0](LICENSE).

## Local CLI

Build from the workspace root with `pnpm build`. Start the local TLS relay and use its HTTPS origin in `ORBIT_RELAY_ORIGIN`. For a local certificate, set `ORBIT_TLS_CA_FILE` to the trusted PEM certificate or CA. The CLI validates the certificate and hostname for both HTTPS and WebSockets.

Set `ORBIT_VAULT_FILE` and `ORBIT_VAULT_KEY` for each profile. The file's parent directory must exist. Supply a different 32-byte hex key and vault path for each profile. Run one command at a time per profile.

Use `node apps/cli/dist/main.js` with one of these commands.

| Command | Behavior |
|---|---|
| `init` | Creates a profile in the encrypted vault, registers it with the directory, and prints the inbox ID. |
| `invite` | Issues a delivery token that expires after 24 hours and prints an invite URI. |
| `accept CONTACT` | Reads the invite URI from stdin, verifies its identity, and saves it under `CONTACT`. |
| `send CONTACT` | Reads message text from stdin and waits for the relay to accept it. |
| `receive` | Waits up to 15 seconds for a message and prints a JSON record with the sender's contact name and text. |
| `flush` | Retries eligible messages in the persisted outbox. |

Exchange invites through a trusted channel. For a two-profile smoke test, initialize Alice and Bob, exchange invites in both directions, send from Alice, receive as Bob, then send a reply and receive as Alice. The CLI currently uses delivery-token invites and one-message receive. It has no recovery command or long-running chat session.
