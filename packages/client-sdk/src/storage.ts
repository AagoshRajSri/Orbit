import {
  aeadOpen,
  aeadSeal,
  argon2idDerive,
  concatBytes,
  constantTimeEqual,
  MAX_OUTBOX_RETRY_WINDOW_MS,
  OrbitCryptoError,
  QUEUE_TTL_MS,
  randomBytes,
  UTF8_ENCODER,
  XCHACHA_NONCE_BYTES,
  zeroize,
  type ContactRecord,
  type GlareSessionPair,
  type LongTermIdentity,
  type PublicPrekeyBundle,
  type RatchetState,
  type SealedEnvelope,
  type SignedEpkUpdate,
  type BundleSecrets,
} from "@orbit/core";

export interface OutboxEntry {
  readonly envelopeIdHex: string;
  readonly destInboxId: Uint8Array;
  readonly authMode: 1 | 2;
  readonly token: Uint8Array;
  readonly wireBytes: Uint8Array;
  readonly createdAtMs: number;
  readonly nextRetryAtMs: number;
  readonly attempts: number;
  readonly textDelivery?: { readonly contactId: string; readonly identityHash: string; readonly text: string };
}

export interface ClientContact extends ContactRecord {
  readonly deliveryToken?: Uint8Array | undefined;
  readonly requestToken?: Uint8Array | undefined;
  readonly minBundleSeq?: number | undefined;
  readonly latestEpkUpdate?: SignedEpkUpdate | undefined;
  readonly latestBundle?: PublicPrekeyBundle | undefined;
}

export interface ClientSessionRecord {
  readonly sessionId: string;
  readonly identityHash: string;
  readonly state: RatchetState;
  readonly awaitingFirstReply: boolean;
  readonly latestPeerSentAtMs?: number | undefined;
  readonly glarePair?: GlareSessionPair | undefined;
  readonly handshakeStartedAtMs?: number | undefined;
  readonly initCountSent: number;
  readonly lastPqxdhHeaderBytes?: Uint8Array | undefined;
}

export interface Tier1SecretStore {
  getIdentity(): Promise<LongTermIdentity | null>;
  setIdentity(identity: LongTermIdentity): Promise<void>;
  getBundleSecrets(): Promise<BundleSecrets | null>;
  setBundleSecrets(secrets: BundleSecrets): Promise<void>;
  getContact(contactId: string): Promise<ClientContact | null>;
  listContacts(): Promise<readonly ClientContact[]>;
  upsertContact(contact: ClientContact): Promise<void>;
  getSession(identityHash: string): Promise<ClientSessionRecord | null>;
  listSessions(): Promise<readonly ClientSessionRecord[]>;
  saveSession(session: ClientSessionRecord): Promise<void>;
  commitInbound?(session: ClientSessionRecord, secrets: BundleSecrets): Promise<void>;
  deleteSession(identityHash: string): Promise<void>;
  commitOutbound(session: ClientSessionRecord, entry: OutboxEntry): Promise<void>;
  listOutbox(): Promise<readonly OutboxEntry[]>;
  removeOutbox(envelopeIdHex: string): Promise<void>;
}

export const VAULT_MAGIC = UTF8_ENCODER.encode("ORBV");
export const VAULT_FORMAT_VERSION = 0x01;
export const VAULT_KDF_RAW = 0x00;
export const VAULT_KDF_ARGON2ID = 0x01;
export const VAULT_SALT_BYTES = 16;
export const VAULT_HEADER_BYTES = 34; // magic(4) + ver(1) + kdf(1) + m(4) + t(4) + p(4) + salt(16)

export interface VaultKdfParams {
  readonly m: number;
  readonly t: number;
  readonly p: number;
}

export const DEFAULT_VAULT_KDF_PARAMS: VaultKdfParams = {
  m: 65536,
  t: 3,
  p: 1,
};

export interface OptionalVault {
  sealRecord(key32: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, nonce24?: Uint8Array): Uint8Array;
  openRecord(key32: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array;
  sealWithPassword(
    password: string | Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
    options?: { readonly kdfParams?: VaultKdfParams; readonly salt16?: Uint8Array; readonly nonce24?: Uint8Array }
  ): Uint8Array;
  openWithPassword(password: string | Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array;
}

function buildVaultHeader(kdfId: number, kdf: VaultKdfParams, salt16: Uint8Array): Uint8Array {
  const hdr = new Uint8Array(VAULT_HEADER_BYTES);
  hdr.set(VAULT_MAGIC, 0);
  hdr[4] = VAULT_FORMAT_VERSION;
  hdr[5] = kdfId;
  const view = new DataView(hdr.buffer);
  view.setUint32(6, kdf.m >>> 0, false);
  view.setUint32(10, kdf.t >>> 0, false);
  view.setUint32(14, kdf.p >>> 0, false);
  hdr.set(salt16, 18);
  return hdr;
}

function parseVaultHeader(sealed: Uint8Array): {
  readonly header: Uint8Array;
  readonly kdfId: number;
  readonly kdfParams: VaultKdfParams;
  readonly salt16: Uint8Array;
  readonly nonce24: Uint8Array;
  readonly ciphertext: Uint8Array;
} {
  if (sealed.length < VAULT_HEADER_BYTES + XCHACHA_NONCE_BYTES + 16) {
    throw new OrbitCryptoError("INVALID_LENGTH", "Truncated vault blob");
  }
  const magic = sealed.subarray(0, 4);
  if (!constantTimeEqual(magic, VAULT_MAGIC)) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid vault magic");
  }
  const version = sealed[4];
  if (version !== VAULT_FORMAT_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported vault format version ${String(version)}`);
  }
  const kdfId = sealed[5] ?? -1;
  if (kdfId !== VAULT_KDF_RAW && kdfId !== VAULT_KDF_ARGON2ID) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", `Unsupported vault KDF id ${String(kdfId)}`);
  }
  const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const kdfParams: VaultKdfParams = {
    m: view.getUint32(6, false),
    t: view.getUint32(10, false),
    p: view.getUint32(14, false),
  };
  const header = sealed.subarray(0, VAULT_HEADER_BYTES);
  const salt16 = sealed.subarray(18, VAULT_HEADER_BYTES);
  const nonce24 = sealed.subarray(VAULT_HEADER_BYTES, VAULT_HEADER_BYTES + XCHACHA_NONCE_BYTES);
  const ciphertext = sealed.subarray(VAULT_HEADER_BYTES + XCHACHA_NONCE_BYTES);
  return { header, kdfId, kdfParams, salt16, nonce24, ciphertext };
}

export class XChaChaVault implements OptionalVault {
  public sealRecord(key32: Uint8Array, plaintext: Uint8Array, aad: Uint8Array, nonce24?: Uint8Array): Uint8Array {
    const nonce = nonce24 ?? randomBytes(XCHACHA_NONCE_BYTES);
    const header = buildVaultHeader(VAULT_KDF_RAW, { m: 0, t: 0, p: 0 }, new Uint8Array(VAULT_SALT_BYTES));
    const ct = aeadSeal(key32, nonce, plaintext, concatBytes(header, aad));
    return concatBytes(header, nonce, ct);
  }

  public openRecord(key32: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array {
    const parsed = parseVaultHeader(sealed);
    if (parsed.kdfId !== VAULT_KDF_RAW) {
      throw new OrbitCryptoError("INVALID_PAYLOAD", "Expected raw-key vault record");
    }
    return aeadOpen(key32, parsed.nonce24, parsed.ciphertext, concatBytes(parsed.header, aad));
  }

  public sealWithPassword(
    password: string | Uint8Array,
    plaintext: Uint8Array,
    aad: Uint8Array,
    options: { readonly kdfParams?: VaultKdfParams; readonly salt16?: Uint8Array; readonly nonce24?: Uint8Array } = {}
  ): Uint8Array {
    const kdfParams = options.kdfParams ?? DEFAULT_VAULT_KDF_PARAMS;
    const salt = options.salt16 ?? randomBytes(VAULT_SALT_BYTES);
    const nonce = options.nonce24 ?? randomBytes(XCHACHA_NONCE_BYTES);
    const header = buildVaultHeader(VAULT_KDF_ARGON2ID, kdfParams, salt);
    const key = argon2idDerive(password, salt, { ...kdfParams, dkLen: 32 });
    try {
      const ct = aeadSeal(key, nonce, plaintext, concatBytes(header, aad));
      return concatBytes(header, nonce, ct);
    } finally {
      zeroize(key);
    }
  }

  public openWithPassword(password: string | Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array {
    const parsed = parseVaultHeader(sealed);
    if (parsed.kdfId !== VAULT_KDF_ARGON2ID) {
      throw new OrbitCryptoError("INVALID_PAYLOAD", "Expected password-derived vault record");
    }
    const key = argon2idDerive(password, parsed.salt16, { ...parsed.kdfParams, dkLen: 32 });
    try {
      return aeadOpen(key, parsed.nonce24, parsed.ciphertext, concatBytes(parsed.header, aad));
    } finally {
      zeroize(key);
    }
  }
}

export class InMemoryTier1Store implements Tier1SecretStore {
  private readonly outgoing = new Map<string, OutboxEntry>();

  public deleteSession(identityHash: string): Promise<void> {
    this.sessions.delete(identityHash);
    return Promise.resolve();
  }

  public commitOutbound(session: ClientSessionRecord, entry: OutboxEntry): Promise<void> {
    this.sessions.set(session.identityHash, session);
    this.outgoing.set(entry.envelopeIdHex, entry);
    return Promise.resolve();
  }

  public listOutbox(): Promise<readonly OutboxEntry[]> {
    return Promise.resolve([...this.outgoing.values()]);
  }

  public removeOutbox(envelopeIdHex: string): Promise<void> {
    this.outgoing.delete(envelopeIdHex);
    return Promise.resolve();
  }
  private identity: LongTermIdentity | null = null;
  private bundleSecrets: BundleSecrets | null = null;
  private readonly contacts = new Map<string, ClientContact>();
  private readonly sessions = new Map<string, ClientSessionRecord>();

  public getIdentity(): Promise<LongTermIdentity | null> {
    return Promise.resolve(this.identity);
  }

  public setIdentity(identity: LongTermIdentity): Promise<void> {
    this.identity = identity;
    return Promise.resolve();
  }

  public getBundleSecrets(): Promise<BundleSecrets | null> {
    return Promise.resolve(this.bundleSecrets);
  }

  public setBundleSecrets(secrets: BundleSecrets): Promise<void> {
    this.bundleSecrets = secrets;
    return Promise.resolve();
  }

  public getContact(contactId: string): Promise<ClientContact | null> {
    return Promise.resolve(this.contacts.get(contactId) ?? null);
  }

  public listContacts(): Promise<readonly ClientContact[]> {
    return Promise.resolve(Array.from(this.contacts.values()));
  }

  public upsertContact(contact: ClientContact): Promise<void> {
    this.contacts.set(contact.contactId, contact);
    return Promise.resolve();
  }

  public getSession(identityHash: string): Promise<ClientSessionRecord | null> {
    return Promise.resolve(this.sessions.get(identityHash) ?? null);
  }

  public listSessions(): Promise<readonly ClientSessionRecord[]> {
    return Promise.resolve(Array.from(this.sessions.values()));
  }

  public saveSession(session: ClientSessionRecord): Promise<void> {
    this.sessions.set(session.identityHash, session);
    return Promise.resolve();
  }
}

export class BoundedEnvelopeDedupeStore {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  public constructor(maxEntries = 10_000, ttlMs = QUEUE_TTL_MS) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  public has(envelopeIdHex: string, nowMs: number = Date.now()): boolean {
    this.sweep(nowMs);
    const exp = this.seen.get(envelopeIdHex);
    return exp !== undefined && exp > nowMs;
  }

  public add(envelopeIdHex: string, nowMs: number = Date.now()): void {
    this.sweep(nowMs);
    if (!this.seen.has(envelopeIdHex) && this.seen.size >= this.maxEntries) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(envelopeIdHex, nowMs + this.ttlMs);
  }

  public sweep(nowMs: number = Date.now()): void {
    for (const [k, exp] of this.seen.entries()) {
      if (nowMs >= exp) this.seen.delete(k);
    }
  }

  public size(): number {
    return this.seen.size;
  }

  public toSet(nowMs: number = Date.now()): Set<string> {
    this.sweep(nowMs);
    return new Set(this.seen.keys());
  }
}

export class OutboxStore {
  private readonly entries = new Map<string, OutboxEntry>();
  private readonly maxRetryWindowMs: number;

  public constructor(maxRetryWindowMs = MAX_OUTBOX_RETRY_WINDOW_MS) {
    this.maxRetryWindowMs = maxRetryWindowMs;
  }

  public enqueue(entry: OutboxEntry): void {
    this.entries.set(entry.envelopeIdHex, entry);
  }

  public expiredItems(nowMs: number): readonly OutboxEntry[] {
    return [...this.entries.values()].filter((item) => nowMs - item.createdAtMs > this.maxRetryWindowMs);
  }

  public dueItems(nowMs: number): readonly OutboxEntry[] {
    const due: OutboxEntry[] = [];
    for (const item of this.entries.values()) {
      if (nowMs - item.createdAtMs > this.maxRetryWindowMs) {
        this.entries.delete(item.envelopeIdHex);
        continue;
      }
      if (item.nextRetryAtMs <= nowMs) {
        due.push(item);
      }
    }
    return due;
  }

  public markAcked(envelopeIdHex: string): void {
    this.entries.delete(envelopeIdHex);
  }

  public markRetry(envelopeIdHex: string, nowMs: number): void {
    const cur = this.entries.get(envelopeIdHex);
    if (!cur) return;
    const backoffMs = Math.min(60_000, 500 * Math.pow(2, Math.min(cur.attempts, 7)));
    this.entries.set(envelopeIdHex, {
      ...cur,
      attempts: cur.attempts + 1,
      nextRetryAtMs: nowMs + backoffMs,
    });
  }

  public size(): number {
    return this.entries.size;
  }
}

export type { SealedEnvelope };
