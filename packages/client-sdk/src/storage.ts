import {
  aeadOpen,
  aeadSeal,
  MAX_OUTBOX_RETRY_WINDOW_MS,
  QUEUE_TTL_MS,
  randomBytes,
  XCHACHA_NONCE_BYTES,
  type ContactRecord,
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
}

export interface OptionalVault {
  sealRecord(key32: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array;
  openRecord(key32: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array;
}

export class XChaChaVault implements OptionalVault {
  public sealRecord(key32: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Uint8Array {
    const nonce = randomBytes(XCHACHA_NONCE_BYTES);
    const ct = aeadSeal(key32, nonce, plaintext, aad);
    const out = new Uint8Array(nonce.length + ct.length);
    out.set(nonce, 0);
    out.set(ct, nonce.length);
    return out;
  }

  public openRecord(key32: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Uint8Array {
    if (sealed.length <= XCHACHA_NONCE_BYTES) {
      throw new Error("Truncated vault record");
    }
    const nonce = sealed.subarray(0, XCHACHA_NONCE_BYTES);
    const ct = sealed.subarray(XCHACHA_NONCE_BYTES);
    return aeadOpen(key32, nonce, ct, aad);
  }
}

export class InMemoryTier1Store implements Tier1SecretStore {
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
