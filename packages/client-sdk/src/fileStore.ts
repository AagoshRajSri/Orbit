import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { deserialize, serialize } from "node:v8";
import type { BundleSecrets, LongTermIdentity } from "@orbit/core";
import { XChaChaVault, type ClientContact, type ClientSessionRecord, type OutboxEntry, type Tier1SecretStore } from "./storage.js";

interface Snapshot {
  version: 1;
  identity: LongTermIdentity | null;
  secrets: BundleSecrets | null;
  contacts: Map<string, ClientContact>;
  sessions: Map<string, ClientSessionRecord>;
  outbox: Map<string, OutboxEntry>;
}

const AAD = new TextEncoder().encode("Orbit Tier-1 file store v1");

/** Encrypted Node.js vault. The caller owns the key and must use one writer per file. */
export class FileTier1SecretStore implements Tier1SecretStore {
  private readonly vault = new XChaChaVault();
  private tail: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly key: Uint8Array,
    private state: Snapshot
  ) {}

  public static async open(path: string, key: Uint8Array): Promise<FileTier1SecretStore> {
    if (key.length !== 32) throw new Error("Tier-1 vault key must be 32 bytes");
    let state: Snapshot = {
      version: 1, identity: null, secrets: null,
      contacts: new Map(), sessions: new Map(), outbox: new Map(),
    };
    try {
      const sealed = await readFile(path);
      const bytes = new XChaChaVault().openRecord(key, sealed, AAD);
      try {
        const decoded = structuredClone(deserialize(bytes)) as Partial<Snapshot>;
        if (decoded.version !== 1 || !(decoded.contacts instanceof Map) ||
            !(decoded.sessions instanceof Map) || !(decoded.outbox instanceof Map)) {
          throw new Error("Invalid Tier-1 vault snapshot");
        }
        state = decoded as Snapshot;
      } finally {
        bytes.fill(0);
      }
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    return new FileTier1SecretStore(path, key.slice(), state);
  }

  private update(change: (next: Snapshot) => void): Promise<void> {
    const work = this.tail.then(async () => {
      const next = structuredClone(this.state);
      change(next);
      const bytes = serialize(next);
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        const sealed = this.vault.sealRecord(this.key, bytes, AAD);
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(sealed);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temp, this.path);
        this.state = next;
        if (process.platform !== "win32") {
          const directory = await open(dirname(this.path), "r");
          try {
            await directory.sync();
          } finally {
            await directory.close();
          }
        }
      } finally {
        bytes.fill(0);
        await rm(temp, { force: true });
      }
    });
    this.tail = work.catch(() => undefined);
    return work;
  }

  public getIdentity() { return Promise.resolve(structuredClone(this.state.identity)); }
  public setIdentity(identity: LongTermIdentity) {
    return this.update((state) => { state.identity = structuredClone(identity); });
  }
  public getBundleSecrets() { return Promise.resolve(structuredClone(this.state.secrets)); }
  public setBundleSecrets(secrets: BundleSecrets) {
    return this.update((state) => { state.secrets = structuredClone(secrets); });
  }
  public getContact(contactId: string) { return Promise.resolve(structuredClone(this.state.contacts.get(contactId) ?? null)); }
  public listContacts() { return Promise.resolve(structuredClone([...this.state.contacts.values()])); }
  public upsertContact(contact: ClientContact) {
    return this.update((state) => { state.contacts.set(contact.contactId, structuredClone(contact)); });
  }
  public getSession(identityHash: string) {
    return Promise.resolve(structuredClone(this.state.sessions.get(identityHash) ?? null));
  }
  public listSessions() { return Promise.resolve(structuredClone([...this.state.sessions.values()])); }
  public saveSession(session: ClientSessionRecord) {
    return this.update((state) => { state.sessions.set(session.identityHash, structuredClone(session)); });
  }
  public deleteSession(identityHash: string) {
    return this.update((state) => { state.sessions.delete(identityHash); });
  }
  public commitOutbound(session: ClientSessionRecord, entry: OutboxEntry) {
    return this.update((state) => {
      state.sessions.set(session.identityHash, structuredClone(session));
      state.outbox.set(entry.envelopeIdHex, structuredClone(entry));
    });
  }
  public listOutbox() { return Promise.resolve(structuredClone([...this.state.outbox.values()])); }
  public removeOutbox(envelopeIdHex: string) {
    return this.update((state) => { state.outbox.delete(envelopeIdHex); });
  }
}
