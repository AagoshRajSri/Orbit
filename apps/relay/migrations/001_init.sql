-- Orbit Blind Relay Key Directory Schema (P3b Milestone 2)
-- Reference: docs/spec/RELAY_PROTOCOL.md & docs/adr/0008-key-directory-store-postgres.md

CREATE TABLE IF NOT EXISTS inboxes (
  inbox_id           BYTEA PRIMARY KEY CHECK (octet_length(inbox_id) = 16),
  ik_sig_pub         BYTEA NOT NULL CHECK (octet_length(ik_sig_pub) = 32),
  ik_dh_pub          BYTEA NOT NULL CHECK (octet_length(ik_dh_pub) = 32),
  device_id          INTEGER NOT NULL CHECK (device_id >= 1),
  epoch              INTEGER NOT NULL DEFAULT 1 CHECK (epoch >= 1),
  created_at_ms      BIGINT NOT NULL,
  last_active_at_ms  BIGINT NOT NULL,
  deleted_at_ms      BIGINT
);

CREATE TABLE IF NOT EXISTS bundles (
  inbox_id           BYTEA PRIMARY KEY REFERENCES inboxes(inbox_id) ON DELETE CASCADE,
  bundle_seq         BIGINT NOT NULL CHECK (bundle_seq >= 0),
  epk_id             INTEGER NOT NULL CHECK (epk_id >= 0),
  epk_pub            BYTEA NOT NULL CHECK (octet_length(epk_pub) = 32),
  epk_expires_at_ms  BIGINT NOT NULL,
  epk_record_seq     BIGINT NOT NULL CHECK (epk_record_seq >= 0),
  bundle_json        JSONB NOT NULL,
  updated_at_ms      BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS one_time_keys (
  id                 BIGSERIAL PRIMARY KEY,
  inbox_id           BYTEA NOT NULL REFERENCES inboxes(inbox_id) ON DELETE CASCADE,
  key_id             INTEGER NOT NULL CHECK (key_id >= 0),
  otk_json           JSONB NOT NULL,
  UNIQUE (inbox_id, key_id)
);

CREATE TABLE IF NOT EXISTS pq_one_time_keys (
  id                 BIGSERIAL PRIMARY KEY,
  inbox_id           BYTEA NOT NULL REFERENCES inboxes(inbox_id) ON DELETE CASCADE,
  key_id             INTEGER NOT NULL CHECK (key_id >= 0),
  pq_otk_json        JSONB NOT NULL,
  UNIQUE (inbox_id, key_id)
);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash         BYTEA PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  inbox_id           BYTEA NOT NULL REFERENCES inboxes(inbox_id) ON DELETE CASCADE,
  auth_mode          SMALLINT NOT NULL CHECK (auth_mode IN (1, 2)),
  created_at_ms      BIGINT NOT NULL,
  expires_at_ms      BIGINT NOT NULL,
  revoked_at_ms      BIGINT
);

CREATE INDEX IF NOT EXISTS idx_tokens_inbox_active ON tokens (inbox_id) WHERE revoked_at_ms IS NULL;
CREATE INDEX IF NOT EXISTS idx_otk_inbox_id ON one_time_keys (inbox_id, id);
CREATE INDEX IF NOT EXISTS idx_pq_otk_inbox_id ON pq_one_time_keys (inbox_id, id);

