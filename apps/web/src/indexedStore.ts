import { bytesToHex, hexToBytes, type BundleSecrets, type LongTermIdentity } from "@orbit/core";
import {
  XChaChaVault, type ClientContact, type ClientSessionRecord, type OutboxEntry, type Tier1SecretStore,
} from "@orbit/client-sdk/browser";

interface Snapshot {
  identity: LongTermIdentity | null;
  secrets: BundleSecrets | null;
  contacts: Map<string, ClientContact>;
  sessions: Map<string, ClientSessionRecord>;
  outbox: Map<string, OutboxEntry>;
  displayName?: string;
  planet?: string;
  recoveryMinSeq?: number;
}

interface VaultRecord {
  credentialId?: ArrayBuffer;
  revision: number;
  salt: Uint8Array;
  sealed: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("orbit-browser-vault", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("vault"); };
    request.onsuccess = () => { resolve(request.result); };
    request.onerror = () => { reject(new Error(request.error?.message ?? "Could not open IndexedDB")); };
  });
}

export async function deriveBrowserVaultKey(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const password = encoder.encode(passphrase);
  try {
    const key = await crypto.subtle.importKey("raw", password, "PBKDF2", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({
      name: "PBKDF2", hash: "SHA-256", salt: Uint8Array.from(salt), iterations: 600_000,
    }, key, 256));
  } finally {
    password.fill(0);
  }
}

function serialize(snapshot: Snapshot): Uint8Array {
  return encoder.encode(JSON.stringify(snapshot, (_key, value: unknown): unknown => {
    if (value instanceof Map) return { kind: "map", entries: [...value.entries()] };
    if (value instanceof Uint8Array) return { kind: "bytes", bytes: bytesToHex(value) };
    return value;
  }));
}

function deserialize(bytes: Uint8Array): Snapshot {
  return JSON.parse(decoder.decode(bytes), (_key, value: unknown): unknown => {
    if (value && typeof value === "object" && "kind" in value) {
      if (value.kind === "bytes" && "bytes" in value && typeof value.bytes === "string") {
        return hexToBytes(value.bytes);
      }
      if (value.kind === "map" && "entries" in value && Array.isArray(value.entries)) {
        return new Map(value.entries as [string, unknown][]);
      }
    }
    return value;
  }) as Snapshot;
}

function aad(revision: number): Uint8Array {
  return encoder.encode(`Orbit browser Tier-1 v1|${String(revision)}`);
}

export class IndexedDbTier1Store implements Tier1SecretStore {
  private readonly vault = new XChaChaVault();
  private tail: Promise<void> = Promise.resolve();

  private constructor(
    private readonly db: IDBDatabase,
    private readonly key: Uint8Array,
    private readonly salt: Uint8Array,
    private revision: number,
    private state: Snapshot,
    private readonly credentialId?: ArrayBuffer,
  ) {}

  public static async unlockMethod(): Promise<"new" | "passphrase" | ArrayBuffer> {
    const db = await openDatabase();
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction("vault").objectStore("vault").get("profile");
        request.onsuccess = () => {
          const record = request.result as VaultRecord | undefined;
          resolve(record ? record.credentialId ?? "passphrase" : "new");
        };
        request.onerror = () => { reject(new Error("Cannot read your vault.")); };
      });
    } finally { db.close(); }
  }

  public getPlanet() { return this.state.planet ?? "sand"; }

  public getDisplayName() { return this.state.displayName ?? ""; }

  public static async open(passphrase: string, enrollment?: { id?: ArrayBuffer; name: string; planet: string }, expectedCredential?: ArrayBuffer): Promise<IndexedDbTier1Store> {
    const db = await openDatabase();
    let key: Uint8Array | undefined;
    try {
      const stored = await new Promise<VaultRecord | undefined>((resolve, reject) => {
        const request = db.transaction("vault").objectStore("vault").get("profile");
        request.onsuccess = () => { resolve(request.result as VaultRecord | undefined); };
        request.onerror = () => { reject(new Error(request.error?.message ?? "Could not read the browser vault")); };
      });
      if (expectedCredential && (!stored?.credentialId ||
          bytesToHex(new Uint8Array(stored.credentialId)) !== bytesToHex(new Uint8Array(expectedCredential)))) {
        throw new Error("The vault changed during unlock. Reload to continue.");
      }
      if (stored && enrollment) throw new Error("This browser already has a vault.");
      const salt = stored?.salt ?? crypto.getRandomValues(new Uint8Array(16));
      key = await deriveBrowserVaultKey(passphrase, salt);
      let state: Snapshot = { identity: null, secrets: null, contacts: new Map(), sessions: new Map(), outbox: new Map() };
      if (enrollment) {
        state.displayName = enrollment.name;
        state.planet = enrollment.planet;
      }
      if (stored) {
        const plain = new XChaChaVault().openRecord(key, stored.sealed, aad(stored.revision));
        try {
          state = deserialize(plain);
        } finally {
          plain.fill(0);
        }
      }
      return new IndexedDbTier1Store(db, key, salt, stored?.revision ?? 0, state, stored?.credentialId ?? enrollment?.id);
    } catch (error) {
      key?.fill(0);
      db.close();
      throw error;
    }
  }

  public async close(): Promise<void> {
    await this.tail;
    this.key.fill(0);
    this.db.close();
  }

  private update(change: (next: Snapshot) => void): Promise<void> {
    const pending = this.tail.then(async () => {
      const next = structuredClone(this.state);
      change(next);
      const plain = serialize(next);
      const revision = this.revision + 1;
      let sealed: Uint8Array;
      try {
        sealed = this.vault.sealRecord(this.key, plain, aad(revision));
      } finally {
        plain.fill(0);
      }
      await new Promise<void>((resolve, reject) => {
        const tx = this.db.transaction("vault", "readwrite", { durability: "strict" });
        const records = tx.objectStore("vault");
        const current = records.get("profile");
        current.onsuccess = () => {
          if (((current.result as VaultRecord | undefined)?.revision ?? 0) !== this.revision) {
            tx.abort();
            return;
          }
          const record: VaultRecord = { revision, salt: this.salt, sealed };
          if (this.credentialId) record.credentialId = this.credentialId;
          records.put(record, "profile");
        };
        tx.oncomplete = () => { resolve(); };
        tx.onabort = () => { reject(tx.error ?? new Error("Vault changed in another tab. Reload to continue.")); };
      });
      this.state = next;
      this.revision = revision;
    });
    this.tail = pending.catch(() => undefined);
    return pending;
  }

  public beginRecovery(identity: LongTermIdentity, contacts: ClientContact[], sequence: number, displayName = "", planet = "sand") {
    return this.update((state) => {
      if (state.identity) throw new Error("Restore requires an empty browser vault");
      state.identity = structuredClone(identity);
      state.contacts = new Map(contacts.map((contact) => [contact.contactId, structuredClone(contact)]));
      state.displayName = displayName;
      state.planet = planet;
      state.recoveryMinSeq = sequence;
    });
  }

  public getRecoveryMinSeq(): number | undefined { return this.state.recoveryMinSeq; }

  public finishRecovery() {
    return this.update((state) => { delete state.recoveryMinSeq; });
  }

  public getIdentity() { return Promise.resolve(structuredClone(this.state.identity)); }
  public setIdentity(identity: LongTermIdentity) {
    return this.update((state) => { state.identity = structuredClone(identity); });
  }
  public getBundleSecrets() { return Promise.resolve(structuredClone(this.state.secrets)); }
  public setBundleSecrets(secrets: BundleSecrets) {
    return this.update((state) => { state.secrets = structuredClone(secrets); });
  }
  public getContact(id: string) { return Promise.resolve(structuredClone(this.state.contacts.get(id) ?? null)); }
  public listContacts() { return Promise.resolve(structuredClone([...this.state.contacts.values()])); }
  public upsertContact(contact: ClientContact) {
    return this.update((state) => { state.contacts.set(contact.contactId, structuredClone(contact)); });
  }
  public getSession(id: string) { return Promise.resolve(structuredClone(this.state.sessions.get(id) ?? null)); }
  public listSessions() { return Promise.resolve(structuredClone([...this.state.sessions.values()])); }
  public saveSession(session: ClientSessionRecord) {
    return this.update((state) => { state.sessions.set(session.identityHash, structuredClone(session)); });
  }
  public deleteSession(id: string) {
    return this.update((state) => { state.sessions.delete(id); });
  }
  public commitInbound(session: ClientSessionRecord, secrets: BundleSecrets) {
    return this.update((state) => {
      state.sessions.set(session.identityHash, structuredClone(session));
      state.secrets = structuredClone(secrets);
    });
  }
  public commitOutbound(session: ClientSessionRecord, entry: OutboxEntry) {
    return this.update((state) => {
      state.sessions.set(session.identityHash, structuredClone(session));
      state.outbox.set(entry.envelopeIdHex, structuredClone(entry));
    });
  }
  public listOutbox() { return Promise.resolve(structuredClone([...this.state.outbox.values()])); }
  public removeOutbox(id: string) {
    return this.update((state) => { state.outbox.delete(id); });
  }
}
