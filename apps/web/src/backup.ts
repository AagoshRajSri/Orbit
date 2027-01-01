import {
  bytesToHex, concatBytes, constantTimeEqual, ed25519FromSeed, hexToBytes, SEED_VERSION, verifyIdentityBinding,
  x25519PublicFromPrivate, type LongTermIdentity,
} from "@orbit/core";
import { decodeOrbitInvite, encodeOrbitInvite, XChaChaVault, type ClientContact } from "@orbit/client-sdk/browser";
import { deriveBrowserVaultKey, type IndexedDbTier1Store } from "./indexedStore.js";

const encoder = new TextEncoder();
const header = encoder.encode("ORBIT-BACKUP-1");
const saltBytes = 16;
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
const vault = new XChaChaVault();

type Recovery = { identity: LongTermIdentity; contacts: ClientContact[]; displayName: string; planet: string; bundleSeq: number };

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid backup record");
  return value as Record<string, unknown>;
}

function bytes(value: unknown, size: number): Uint8Array {
  if (typeof value !== "string" || value.length !== size * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error("Invalid backup key data");
  }
  return hexToBytes(value);
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new Error("Invalid backup sequence");
  }
  return value;
}

function readIdentity(value: unknown): LongTermIdentity {
  const rec = object(value);
  const identity = {
    seedVersion: integer(rec["seedVersion"], 255), deviceId: integer(rec["deviceId"], 0xffff_ffff),
    inboxEpoch: integer(rec["inboxEpoch"], 0xffff_ffff), inboxId: bytes(rec["inboxId"], 16),
    receiveSecret: bytes(rec["receiveSecret"], 32), idBindingSig: bytes(rec["idBindingSig"], 64),
    ikSigPub: bytes(rec["ikSigPub"], 32), ikSigPriv: bytes(rec["ikSigPriv"], 32),
    ikDhPub: bytes(rec["ikDhPub"], 32), ikDhPriv: bytes(rec["ikDhPriv"], 32),
  };
  const signingKey = ed25519FromSeed(identity.ikSigPriv);
  try {
    if (identity.seedVersion !== SEED_VERSION || identity.deviceId < 1 ||
        !constantTimeEqual(signingKey.pub, identity.ikSigPub) ||
        !constantTimeEqual(x25519PublicFromPrivate(identity.ikDhPriv), identity.ikDhPub) ||
        !verifyIdentityBinding(identity, identity.idBindingSig)) throw new Error("Invalid backup identity");
    return identity;
  } finally {
    signingKey.priv.fill(0);
  }
}

export async function sealBackup(store: IndexedDbTier1Store, password: string, origin: string): Promise<Uint8Array> {
  const [identity, secrets, contacts] = await Promise.all([store.getIdentity(), store.getBundleSecrets(), store.listContacts()]);
  if (!identity || !secrets) throw new Error("Open an initialized vault before making a backup");
  const plain = encoder.encode(JSON.stringify({
    origin,
    displayName: store.getDisplayName(),
    planet: store.getPlanet(),
    bundleSeq: secrets.bundleSeq,
    identity: Object.fromEntries(Object.entries(identity).map(([name, value]) =>
      [name, value instanceof Uint8Array ? bytesToHex(value) : value as number])),
    contacts: contacts.map((contact) => ({
      id: contact.contactId,
      minBundleSeq: contact.minBundleSeq ?? 0,
      uri: encodeOrbitInvite({ version: 1, inboxId: contact.inboxId, identity: contact.identity, deliveryToken: contact.deliveryToken }),
    })),
  }));
  const salt = crypto.getRandomValues(new Uint8Array(saltBytes));
  const aad = concatBytes(header, salt);
  let key: Uint8Array | undefined;
  try {
    if (plain.length > MAX_BACKUP_BYTES - 128) throw new Error("Profile is too large for this backup format");
    key = await deriveBrowserVaultKey(password, salt);
    return concatBytes(aad, vault.sealRecord(key, plain, aad));
  } finally {
    key?.fill(0);
    plain.fill(0);
  }
}

export async function openBackup(file: File, password: string, origin: string): Promise<Recovery> {
  const prefixBytes = header.length + saltBytes;
  if (file.size > MAX_BACKUP_BYTES || file.size <= prefixBytes ||
      !constantTimeEqual(header, new Uint8Array(await file.slice(0, header.length).arrayBuffer()))) {
    throw new Error("Select a supported Orbit backup file");
  }
  const blob = new Uint8Array(await file.arrayBuffer());
  const aad = blob.subarray(0, prefixBytes);
  const key = await deriveBrowserVaultKey(password, aad.subarray(header.length));
  let plain: Uint8Array;
  try {
    plain = vault.openRecord(key, blob.subarray(prefixBytes), aad);
  } catch {
    throw new Error("Wrong backup passphrase or damaged backup file");
  } finally {
    key.fill(0);
  }
  try {
    const rec = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)) as unknown);
    if (rec["origin"] !== origin) throw new Error("This backup belongs to a different Orbit relay");
    if (!Array.isArray(rec["contacts"])) throw new Error("Invalid backup contacts");
    const names = new Set<string>();
    const contacts = rec["contacts"].map((value: unknown): ClientContact => {
      const contact = object(value);
      const id = contact["id"];
      const uri = contact["uri"];
      if (typeof id !== "string" || !id.trim() || id.length > 80 || names.has(id) || typeof uri !== "string") {
        throw new Error("Invalid backup contact");
      }
      names.add(id);
      const invite = decodeOrbitInvite(uri);
      if (invite.inboxId.length !== 16 || invite.deliveryToken?.length !== 32 ||
          invite.identity.ikSigPub.length !== 32 || invite.identity.ikDhPub.length !== 32 ||
          !Number.isInteger(invite.identity.deviceId) || invite.identity.deviceId < 1 || invite.identity.deviceId > 0xffff_ffff) {
        throw new Error("Invalid backup contact keys");
      }
      return { contactId: id, inboxId: invite.inboxId, identity: invite.identity,
        deliveryToken: invite.deliveryToken, minBundleSeq: integer(contact["minBundleSeq"]) };
    });
    const displayName = rec["displayName"] ?? "";
    if (typeof displayName !== "string" || displayName.length > 80) throw new Error("Invalid profile name");
    const planet = rec["planet"] ?? "sand";
    if (planet !== "sand" && planet !== "sage" && planet !== "lilac") throw new Error("Invalid profile color");
    return { planet, displayName, identity: readIdentity(rec["identity"]), contacts, bundleSeq: integer(rec["bundleSeq"]) };
  } finally {
    plain.fill(0);
  }
}
