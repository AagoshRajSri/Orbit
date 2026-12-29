import { createHash } from "node:crypto";
import { request } from "node:https";
import {
  bytesToHex, createSignedEpkUpdate, decodePrekeyBundle, ed25519Sign, encodePrekeyBundle, hexToBytes,
  signOneTimePrekey, verifyEpkUpdateRecord, verifyPrekeyBundle,
  type BundleSecrets, type LongTermIdentity, type PublicPrekeyBundle, type SignedEpkUpdate,
} from "@orbit/core";
import { encodeDirectoryMutationTranscript, RELAY_AUTH_MODE } from "@orbit/relay-protocol";
import { relayAuthPublicKeyHash, type DirectoryClient } from "./client.js";
import type { Tier1SecretStore } from "./storage.js";

const hashHex = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const utf8 = new TextEncoder();

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid directory response");
  return value as Record<string, unknown>;
}

function hex(value: unknown, length?: number): string {
  if (typeof value !== "string" || !/^[0-9a-f]+$/.test(value) || value.length % 2 ||
      (length !== undefined && value.length !== length * 2)) throw new Error("Invalid directory hex field");
  return value;
}

function unsignedInteger(value: unknown, upper = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > upper) {
    throw new Error("Invalid directory number field");
  }
  return value;
}

class DirectoryHttpError extends Error {
  public constructor(method: string, public readonly status: number) {
    super(`Directory ${method} failed (HTTP ${String(status)})`);
  }
}

function oneTimeKey(value: unknown, pubBytes: number) {
  if (value === undefined) return undefined;
  const record = object(value);
  const id = unsignedInteger(record["keyId"], 0xffff_ffff);
  return { id, pub: hexToBytes(hex(record["pubHex"], pubBytes)), sig: hexToBytes(hex(record["sigHex"], 64)) };
}

export interface HttpDirectoryOptions {
  readonly origin: string;
  readonly store: Tier1SecretStore;
  readonly tlsCa?: string | Buffer;
  readonly nowFn?: () => number;
}

export class HttpDirectoryClient implements DirectoryClient {
  private readonly origin: URL;
  private readonly now: () => number;

  public constructor(private readonly options: HttpDirectoryOptions) {
    this.origin = new URL(options.origin);
    if (this.origin.protocol !== "https:" || this.origin.username || this.origin.password ||
        this.origin.pathname !== "/" || this.origin.search || this.origin.hash) {
      throw new Error("Directory origin must be an HTTPS origin");
    }
    this.now = options.nowFn ?? Date.now;
  }

  private call(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: Readonly<Record<string, unknown>>,
    token?: Uint8Array
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const json = body && JSON.stringify(body);
      const headers: Record<string, string> = { Accept: "application/json" };
      if (json) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = String(Buffer.byteLength(json));
      }
      if (token) headers["x-orbit-token"] = bytesToHex(token);
      const req = request(new URL(`/v1/directory${path}`, this.origin), {
        method, headers, ca: this.options.tlsCa, minVersion: "TLSv1.3",
        signal: AbortSignal.timeout(10_000),
      }, (response) => {
        void (async () => {
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > 128 * 1024) {
              response.destroy();
              throw new Error("Directory response exceeded the size limit");
            }
            chunks.push(chunk);
          }
          const status = response.statusCode ?? 0;
          if (status < 200 || status >= 300) throw new DirectoryHttpError(method, status);
          resolve(object(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown));
        })().catch(reject);
      });
      req.on("error", reject);
      req.end(json);
    });
  }

  private async identity(): Promise<LongTermIdentity> {
    const identity = await this.options.store.getIdentity();
    if (!identity) throw new Error("Initialize the account first");
    return identity;
  }

  private async mutate(
    method: "POST" | "PUT" | "DELETE", path: string, action: string,
    fields: Record<string, unknown>, target = ""
  ): Promise<void> {
    const identity = await this.identity();
    const inboxHex = bytesToHex(identity.inboxId);
    const body = { ...fields, inboxHex };
    const transcript = encodeDirectoryMutationTranscript(action, inboxHex, body, hashHex, target);
    await this.call(method, path, { ...body, ownerSigHex: bytesToHex(ed25519Sign(transcript, identity.ikSigPriv)) });
  }

  public async registerInbox(bundle: PublicPrekeyBundle, secrets: BundleSecrets): Promise<void> {
    const identity = await this.identity();
    const inboxHex = bytesToHex(identity.inboxId);
    const challenge = await this.call("GET", `/pow-challenge?inboxId=${inboxHex}`);
    const bucket = challenge["powEpochBucket"];
    const difficulty = challenge["difficulty"];
    const mac = hex(challenge["challengeMacHex"], 32);
    if (typeof bucket !== "number" || !Number.isSafeInteger(bucket) || bucket < 0 ||
        typeof difficulty !== "number" || !Number.isInteger(difficulty) || difficulty < 0 || difficulty > 20) {
      throw new Error("Invalid registration challenge");
    }
    const powNonce = this.registrationNonce(inboxHex, mac, difficulty);
    const authPubHashHex = bytesToHex(relayAuthPublicKeyHash(identity.receiveSecret));
    const proof = utf8.encode(`Orbit-Dir-Register-v1|${inboxHex}|${authPubHashHex}`);
    await this.call("POST", "/register", {
      inboxHex, authPubHashHex, powEpochBucket: bucket, challengeMacHex: mac, powNonce,
      ikSigPubHex: bytesToHex(identity.ikSigPub), ikDhPubHex: bytesToHex(identity.ikDhPub),
      deviceId: identity.deviceId, bundleHex: bytesToHex(encodePrekeyBundle(bundle)),
      ownerSigHex: bytesToHex(ed25519Sign(proof, identity.ikSigPriv)),
    });
    const record = (kind: 1 | 2, keyId: number, pub: Uint8Array) => ({
      keyId, pubHex: bytesToHex(pub),
      sigHex: bytesToHex(signOneTimePrekey(identity, kind, keyId, pub, bundle.expiresAtMs)),
    });
    await this.mutate("POST", "/otks", "Otks", {
      otks: [...secrets.opks].map(([id, key]) => record(1, id, key.pub)),
      pqOtks: [...secrets.pqOts].map(([id, key]) => record(2, id, key.pub)),
    });
  }

  private registrationNonce(inboxHex: string, mac: string, difficulty: number): string {
    const prefix = createHash("sha256").update(`Orbit-HTTP-PoW-Sol-v1|${mac}|${inboxHex}|`);
    for (let nonce = 0; nonce < 4_194_304; nonce += 1) {
      const digest = prefix.copy().update(String(nonce)).digest();
      if (digest.readUInt32BE(0) >>> (32 - difficulty) === 0 || difficulty === 0) return String(nonce);
    }
    throw new Error("Registration proof search reached its work limit");
  }

  public async publishBundle(bundle: PublicPrekeyBundle): Promise<void> {
    const identity = await this.identity();
    if (bytesToHex(identity.inboxId) !== bytesToHex(bundle.inboxId)) throw new Error("Bundle belongs to another inbox");
    const bundleHex = bytesToHex(encodePrekeyBundle({ ...bundle, opk: undefined, pqOt: undefined }));
    const epk = createSignedEpkUpdate(identity, {
      epkId: bundle.epkId, epkPub: bundle.epkEnvPub, expiresAtMs: bundle.expiresAtMs,
    }, bundle.bundleSeq, this.now());
    await this.mutate("PUT", "/bundle", "Bundle", {
      bundleSeq: bundle.bundleSeq, epkId: bundle.epkId, epkPubHex: bytesToHex(bundle.epkEnvPub),
      epkExpiresAtMs: bundle.expiresAtMs, epkRecordSeq: bundle.bundleSeq, payloadJson: { bundleHex, epkSigHex: bytesToHex(epk.sig) },
    });
  }

  public async fetchBundle(inboxId: Uint8Array, deliveryToken?: Uint8Array): Promise<PublicPrekeyBundle> {
    if (!deliveryToken || deliveryToken.length !== 32) throw new Error("A valid delivery token is required");
    const inboxHex = bytesToHex(inboxId);
    if (inboxHex.length !== 32) throw new Error("Invalid inbox ID");
    const response = await this.call("GET", `/bundle/${inboxHex}`, undefined, deliveryToken);
    const bundle = decodePrekeyBundle(hexToBytes(hex(object(response["bundle"])["bundleHex"])));
    if (bytesToHex(bundle.inboxId) !== inboxHex) throw new Error("Directory returned a different inbox");
    return verifyPrekeyBundle({
      ...bundle, opk: oneTimeKey(response["otk"], 32), pqOt: oneTimeKey(response["pqOtk"], 1184),
    }, this.now(), { allowOtkFallback: true });
  }

  public async fetchEpk(inboxId: Uint8Array, deliveryToken?: Uint8Array): Promise<SignedEpkUpdate | null> {
    if (inboxId.length !== 16 || deliveryToken?.length !== 32) throw new Error("A valid inbox and delivery token are required");
    const inboxHex = bytesToHex(inboxId);
    const pin = (await this.options.store.listContacts()).find((contact) => bytesToHex(contact.inboxId) === inboxHex);
    if (!pin) throw new Error("Accept the invitation before fetching an envelope key");
    const response = await this.call("GET", `/envelope-key/${inboxHex}`, undefined, deliveryToken).catch((error: unknown) => {
      if (error instanceof DirectoryHttpError && error.status === 404) return null;
      throw error;
    });
    if (!response || response["epkSigHex"] === undefined) return null;
    if (response["inboxHex"] !== inboxHex) throw new Error("Directory returned a different inbox");
    const record = {
      inboxId: inboxId.slice(), epkId: unsignedInteger(response["epkId"], 0xffff_ffff),
      epkPub: hexToBytes(hex(response["epkPubHex"], 32)), sig: hexToBytes(hex(response["epkSigHex"], 64)),
      expiresAtMs: unsignedInteger(response["epkExpiresAtMs"]), recordSeq: unsignedInteger(response["epkRecordSeq"]),
    };
    if (!verifyEpkUpdateRecord(record, pin.identity.ikSigPub, this.now(), { deviceId: pin.identity.deviceId })) {
      throw new Error("Directory envelope key signature failed");
    }
    return record;
  }

  public async issueDeliveryToken(token: Uint8Array, expiresAtMs = this.now() + 86_400_000): Promise<void> {
    if (token.length !== 32 || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= this.now()) {
      throw new Error("Invalid delivery token or expiry");
    }
    await this.mutate("POST", "/tokens", "IssueToken", {
      tokenHashHex: hashHex(token), authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN, expiresAtMs,
    });
  }

  public async revokeDeliveryToken(token: Uint8Array): Promise<void> {
    if (token.length !== 32) throw new Error("Invalid delivery token");
    const hash = hashHex(token);
    await this.mutate("DELETE", `/tokens/${hash}`, "RevokeToken", {}, hash);
  }
}
