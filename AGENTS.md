# Working on Orbit

- Work locally. Keep edits and verification in the workspace. Do not push, publish, deploy, or trigger remote CI.
- Never read real `.env` files or print environment secrets. Use documented variable names and disposable test configuration.
- Start protocol changes in [the core spec](docs/spec/ORBIT_PROTOCOL.md) or [the relay spec](docs/spec/RELAY_PROTOCOL.md). Add focused regressions at the affected trust boundary and keep wire, vectors, and callers in sync.
- Follow the [claims ledger](docs/CLAIMS.md). Distinguish implemented behavior, measured results, symbolic results, and unresolved review items. Keep the [review tracker](docs/REVIEW_TRACKER.md) and [relay coverage](docs/RELAY_COVERAGE.md) accurate.

## Layout

- `packages/core` contains identity, bundles, hybrid handshake, ratchet, and sealed-envelope logic without network or storage I/O.
- `packages/relay-protocol` holds the shared binary WebSocket codec.
- `apps/relay` contains TLS/WebSocket transport, Redis delivery queues, PostgreSQL directory, migrations, and the startup entry point.
- `packages/client-sdk` contains the Node SDK, invite handling, and Tier-1 memory/file storage.
- `apps/web` and `apps/cli` are scaffolds. `legacy` and `learning` hold historical code.

## Verification

Use Node 22 and the pnpm version in `package.json`. Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, and `pnpm test` from the root. Run `pnpm check:licenses` and `pnpm check:secrets` for dependency and secret hygiene.

The root typecheck uses TypeScript build mode. Referenced projects emit declarations for their dependents.

Set `ORBIT_TEST_REDIS_URL` and `ORBIT_TEST_DATABASE_URL` to disposable local services for live tests. Use Redis with persistence off, a positive maxmemory, and noeviction. Put OpenSSL 3.5+ on PATH. Missing dependencies fail in CI and can skip locally. PostgreSQL tests create and drop an isolated schema.

Use `pnpm exec vitest run packages/core/tests/vectors.test.ts packages/relay-protocol/tests/codec.test.ts packages/client-sdk/tests/vault_v1.test.ts` for committed vectors. Run `python3 packages/core/scripts/verify_vectors.py` for the independent cross-check. Run each `model/*.pv` with ProVerif 2.05, save raw output under `model/results`, and record the source Git hash and any relevant uncommitted model edits.
