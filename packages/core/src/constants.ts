export const PROTOCOL_VERSION = 0x01;
export const SUITE_ID = 0x0001;
export const DEFAULT_DEVICE_ID = 0x00000001;
export const SEED_VERSION = 0x01;

export const X25519_KEY_BYTES = 32;
export const ED25519_KEY_BYTES = 32;
export const ED25519_SIG_BYTES = 64;
export const INBOX_ID_BYTES = 16;
export const RECEIVE_SECRET_BYTES = 32;
export const MASTER_SEED_BYTES = 32;
export const SYMMETRIC_KEY_BYTES = 32;
export const HMAC_SHA256_BYTES = 32;
export const XCHACHA_NONCE_BYTES = 24;
export const AEAD_TAG_BYTES = 16;
export const ENVELOPE_ID_BYTES = 16;
export const TOKEN_BYTES = 32;
export const POW_NONCE_BYTES = 8;

export const MLKEM768_PK_BYTES = 1184;
export const MLKEM768_SK_BYTES = 2400;
export const MLKEM768_CT_BYTES = 1088;
export const MLKEM768_SS_BYTES = 32;

export const BUNDLE_VALIDITY_MS = 14 * 24 * 60 * 60 * 1000;
export const ROTATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const SPK_ROTATION_INTERVAL_MS = ROTATION_INTERVAL_MS;
export const SPK_GRACE_RETENTION_MS = ROTATION_INTERVAL_MS;
export const MAX_BUNDLE_EXPIRY_MS = BUNDLE_VALIDITY_MS;
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
export const QUEUE_TTL_MS = 72 * 60 * 60 * 1000;
export const MAX_OUTBOX_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const KEY_RETENTION_GRACE_MS = QUEUE_TTL_MS + MAX_OUTBOX_RETRY_WINDOW_MS;
export const MAX_SEQ_FUTURE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_OPK_POOL_SIZE = 64;
export const OPK_REPLENISH_THRESHOLD = 16;
export const DEFAULT_PQ_OT_POOL_SIZE = 16;

export const MAX_SKIP_PER_CALL = 100;
export const MAX_SKIPPED_GLOBAL = 1000;
export const SKIPPED_KEY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_RETIRED_DH_PUBS = 64;

export const MAX_INIT_TAGS_PER_SPK = 25_000;
export const RESERVED_KNOWN_CONTACT_INIT_TAGS = 15_000;
export const MAX_INIT_TAGS_PER_IDENTITY_PER_SPK = 1_000;
export const MAX_INIT_TAGS_PER_UNKNOWN_IDENTITY_PER_SPK = 8;
export const DEFAULT_MAX_INIT_MESSAGES = 4;
export const INIT_HANDSHAKE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const MAX_PENDING_NON_INIT_PER_IDENTITY = 16;
export const MAX_PENDING_NON_INIT_TOTAL_ENTRIES = 1024;
export const MAX_PENDING_NON_INIT_TOTAL_BYTES = 4 * 1024 * 1024;
export const PENDING_NON_INIT_TTL_MS = 5 * 60 * 1000;
export const MAX_QUARANTINE_ENTRIES = 256;
export const MAX_QUARANTINE_UI_NOTIFY_ENTRIES = 1024;
export const QUARANTINE_UI_RATE_LIMIT_MS = 60_000;
export const SAFETY_NUMBER_ROUNDS = 5200;

export const MAX_PLAINTEXT_FRAME = 65_536;
export const PADDING_BUCKETS = [256, 512, 1024, 2048, 4096] as const;
export const MAX_INIT_INNER_BUCKET = 512;
export const SEALED_OUTER_BUCKETS = [2048, 4096, 8192] as const;
export const SEALED_INIT_OUTER_BUCKET = 2048;
export const MAX_SEALED_OUTER_FRAME = 69_632;

export const GLARE_RETIRE_TIMEOUT_MS = 60_000;
export const GLARE_RETIRE_MAX_MESSAGES = 32;

export const F32_DOMAIN_PREFIX = new Uint8Array(32).fill(0xff);
export const ZERO_SALT_32 = new Uint8Array(32);

export const UTF8_ENCODER = new TextEncoder();
export const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

