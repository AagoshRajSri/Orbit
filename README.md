# Orbit

Orbit is a pre-audit TypeScript prototype for 1:1 end-to-end encrypted messaging. The SDK and relay exchange sealed text envelopes over WebSockets. The Node CLI supports local messaging. The browser client supports direct messaging through the local TLS relay.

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

## Local browser client

First-time desktop testers can follow the [local beta guide](docs/LOCAL_BETA_GUIDE.md).

Run `pnpm build` and `pnpm --filter @orbit/web bundle`. Start the local relay with `ORBIT_WEB_ROOT` set to the absolute path to `apps/web/dist/browser`. Open the configured HTTPS relay origin in the browser. The relay serves the app and directory on the same origin, with the message socket on WSS.

### Install on Android or Windows

Open Orbit’s HTTPS origin in Chrome on Android or Chrome or Edge on Windows. Use the browser’s install option to add Orbit to the launcher or Start menu. Open it from the same browser profile to use the vault already on that device.

The installable web app uses the same HTTPS relay origin and needs a reachable relay for messaging. Use a certificate trusted by the device. On Android, the origin must resolve to the relay from the phone itself.

Open a vault with a passphrase of at least 12 characters. On a fresh browser profile this creates and registers an identity. Use **Share an invite** to create a link, then send it directly to your contact. Share the fingerprint separately through a channel you already trust. The recipient opens the link, unlocks or creates a vault, and enters that fingerprint before adding the contact. Use **Share a return invite** to verify the other direction before sending the first message. Invite links expire after 24 hours. The delivery token lives in the URL fragment, which the browser removes from the current address after opening the invite. Each browser profile keeps its own encrypted IndexedDB vault. Contacts, ratchet state, and queued encrypted envelopes survive reload. New browser sends omit the message body from outbox delivery metadata. **Close & wipe** clears the displayed transcript for that contact on this browser. Pending delivery continues, and the recipient controls their own transcript. After a disconnect, the browser reconnects and retries the same encrypted envelopes. Queued means the message is saved in the vault, Accepted by relay means the relay acknowledged it, and Delivered means the recipient sent an authenticated confirmation. Delivery confirmations are optional and do not indicate that someone read the message. Locking the vault closes the owner connection and reloads the app.

Use two separate browser profiles for two accounts, and open each profile in one tab at a time. The IndexedDB store rejects a write if another tab has already advanced its revision. Browser code is served by the relay origin, so trust in that origin remains part of the browser security model.

Run `pnpm --filter @orbit/web test:browser` against a disposable local TLS relay with the app enabled. Set `ORBIT_RELAY_ORIGIN` and `ORBIT_BROWSER_PATH` to its HTTPS origin and a Chromium executable. For a self-signed test certificate, `ORBIT_BROWSER_TEST_CERT` lets the harness pin that certificate’s public key for the test browser.

### Browser vault backup

Open **Back up this vault** and download the encrypted file with a backup passphrase. After clearing site data, open **Restore from a backup** on the same Orbit relay. Select the file and enter its passphrase. It becomes the new browser vault passphrase. If republishing the fresh keys is interrupted, open the vault with that passphrase to retry.

The backup contains your identity and verified contacts. Message history, pending sends, and old session keys do not transfer. Send a fresh message after restore to re-establish the conversation. Contact delivery tokens keep their original expiry.
