# ADR 0008: Key Directory Store — PostgreSQL Default (With SQLite Dev/Test Fallback)

- **Status:** Accepted (P3a Architecture — no production DB code yet)
- **Date:** 2026-12-06
- **Related:** [`ARCHITECTURE.md`](../ARCHITECTURE.md) §3, [`RELAY_PROTOCOL.md`](../spec/RELAY_PROTOCOL.md) §7, [`GAPS.md`](../GAPS.md) `G-02` (§6.8 #11)

---

## Context

The Orbit Key Directory stores public identity tuples, signed prekeys, last-resort KEM/SPK keys, one-time prekey pools (`opk`, `pqOt`), `bundle_seq`, `auth_pub_hash`, and delivery/request token hashes. It must guarantee:
1. **Atomic single-OPK pop** under concurrent `GET /v1/directory/bundle/:inboxId` requests (no double-allocation of the same `opk_id` or `pq_ot_id`).
2. **Monotonic `bundle_seq` enforcement** at the DB layer (`CHECK` / trigger or conditional `UPDATE ... WHERE bundle_seq < $new_seq`).
3. **Zero PII:** no emails, phone numbers, usernames, IP logs, or social graphs.

---

## Options Considered

1. **PostgreSQL (`pg` / `postgres`) — Selected Production Default**
   - *Pros:* Native `DELETE ... WHERE id = (SELECT id ... FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING ...` for lock-free atomic one-time prekey consumption; strict `CHECK` constraints (`device_id >= 1`, `bundle_seq > 0`), `BYTEA` binary columns (zero JSON/base64 bloat), transactional migrations, and horizontal read-replica / connection-pool readiness.
   - *Cons:* Requires running Postgres in production/staging.
2. **SQLite (`better-sqlite3` / WAL mode) — Local Dev & Single-Node Test Fallback**
   - *Pros:* Zero-ops single-file DB for local unit/integration tests and single-node self-hosting; supports `DELETE ... RETURNING` in SQLite 3.35+.
   - *Cons:* Single-writer lock limits multi-instance horizontal scaling.
3. **MongoDB (`legacy/backend-v1`) — Rejected**
   - *Cons:* Document-oriented JSON/BSON overhead and unnecessary operational complexity for strictly relational key tables.

---

## Decision & Schema Constraints (P3b Migrations)

- **Default:** **PostgreSQL 16+** (`BYTEA` primary/foreign keys, `BIGINT` `bundle_seq` & `expires_at_ms`).
- **Core Tables & Constraints:**
  - `directory_accounts (inbox_id BYTEA PRIMARY KEY, device_id INTEGER NOT NULL CHECK (device_id >= 1), auth_pub_hash BYTEA NOT NULL, bundle_seq BIGINT NOT NULL CHECK (bundle_seq >= 1), ik_sig_pub BYTEA NOT NULL, ik_dh_pub BYTEA NOT NULL, id_binding_sig BYTEA NOT NULL, spk_id BIGINT NOT NULL, spk_pub BYTEA NOT NULL, epk_id BIGINT NOT NULL, epk_env_pub BYTEA NOT NULL, pq_lr_id BIGINT NOT NULL, pq_lr_pub BYTEA NOT NULL, issued_at_ms BIGINT NOT NULL, expires_at_ms BIGINT NOT NULL, bundle_sig BYTEA NOT NULL)`
  - `directory_tokens (inbox_id BYTEA REFERENCES directory_accounts ON DELETE CASCADE, token_hash BYTEA NOT NULL, token_type SMALLINT NOT NULL CHECK (token_type IN (1, 2)), PRIMARY KEY (inbox_id, token_hash))`
  - `directory_opks (inbox_id BYTEA REFERENCES directory_accounts ON DELETE CASCADE, kind SMALLINT NOT NULL CHECK (kind IN (1, 2)), key_id BIGINT NOT NULL, key_pub BYTEA NOT NULL, key_sig BYTEA NOT NULL, expires_at_ms BIGINT NOT NULL, PRIMARY KEY (inbox_id, kind, key_id))`
- **Atomic Bundle Update:** `UPDATE directory_accounts SET ... WHERE inbox_id = $1 AND bundle_seq < $new_seq`.
- **Atomic One-Time Pop:** `DELETE FROM directory_opks WHERE ctid = (SELECT ctid FROM directory_opks WHERE inbox_id = $1 AND kind = $2 ORDER BY key_id ASC LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING key_id, key_pub, key_sig;`

---

## Why (Plain-Language Explanation)

Two people fetching Alice's prekey bundle at the exact same millisecond must never be handed the same one-time prekey. PostgreSQL's `FOR UPDATE SKIP LOCKED` with `DELETE ... RETURNING` pops one key atomically in a single query, while SQL-level `CHECK` and `bundle_seq` constraints prevent stale bundle rollbacks.

