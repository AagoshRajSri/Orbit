BEGIN;
-- Existing rows have no trustworthy OWNER key pin and remain fail-closed.
ALTER TABLE inboxes ADD COLUMN auth_pub_hash BYTEA CHECK (octet_length(auth_pub_hash) = 32);
ALTER TABLE bundles ALTER COLUMN epk_id TYPE BIGINT;
ALTER TABLE one_time_keys ALTER COLUMN key_id TYPE BIGINT;
ALTER TABLE pq_one_time_keys ALTER COLUMN key_id TYPE BIGINT;
COMMIT;
