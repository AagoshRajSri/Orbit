import { RELAY_AUTH_MODE, RELAY_ERROR_CODE, type RelayErrorCode } from "@orbit/relay-protocol";

export interface EnqueueRequest {
  readonly envelopeIdHex: string;
  readonly destInboxHex: string;
  readonly authMode: number;
  readonly cryptoVersion: number;
  readonly sealedPayload: Uint8Array;
  readonly nowMs: number;
}

export type EnqueueResult =
  | { readonly ok: true; readonly status: "queued" | "duplicate"; readonly deliveryIdHex?: string }
  | { readonly ok: false; readonly errorCode: RelayErrorCode; readonly retryAfterMs: number };

export interface QueuedEnvelope {
  readonly deliveryIdHex: string;
  readonly envelopeIdHex: string;
  readonly destInboxHex: string;
  readonly authMode: number;
  readonly cryptoVersion: number;
  readonly sealedPayload: Uint8Array;
  readonly enqueuedAtMs: number;
  readonly expiresAtMs: number;
}

export interface InFlightEnvelope {
  readonly envelope: QueuedEnvelope;
  readonly ownerSessionId: string;
  readonly claimedAtMs: number;
  readonly leaseExpiresAtMs: number;
}

export interface InboxQueueStats {
  readonly count: number;
  readonly bytes: number;
}

export interface RelayQueue {
  enqueue(req: EnqueueRequest): Promise<EnqueueResult>;
  claimBatch(destInboxHex: string, ownerSessionId: string, maxItems: number, nowMs: number): Promise<readonly QueuedEnvelope[]>;
  ack(destInboxHex: string, deliveryIdHex: string, ownerSessionId: string): Promise<boolean>;
  reclaimSession(destInboxHex: string, ownerSessionId: string): Promise<number>;
  reclaimExpiredInFlight(nowMs: number): Promise<number>;
  getInboxStats(destInboxHex: string): Promise<InboxQueueStats>;
  getGlobalBytes(): Promise<number>;
}

export interface InMemoryRelayQueueOptions {
  readonly maxInboxMsgs?: number;
  readonly maxInboxBytes?: number;
  readonly requestSubQuotaMsgs?: number;
  readonly requestSubQuotaBytes?: number;
  readonly maxGlobalBytes?: number;
  readonly maxDedupePerInbox?: number;
  readonly maxInFlightPerInbox?: number;
  readonly envelopeTtlMs?: number;
  readonly claimLeaseMs?: number;
}

const DEFAULT_MAX_INBOX_MSGS = 1000;
const DEFAULT_MAX_INBOX_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_SUB_QUOTA_MSGS = 50;
const DEFAULT_REQUEST_SUB_QUOTA_BYTES = 256 * 1024;
const DEFAULT_MAX_GLOBAL_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_DEDUPE_PER_INBOX = 4096;
const DEFAULT_ENVELOPE_TTL_MS = 72 * 60 * 60 * 1000;
const DEFAULT_CLAIM_LEASE_MS = 30_000;

interface InboxBucket {
  queued: QueuedEnvelope[];
  inFlight: Map<string, InFlightEnvelope>;
  dedupe: Map<string, number>; // envelopeIdHex -> expiresAtMs
  requestMsgs: number;
  requestBytes: number;
  totalMsgs: number;
  totalBytes: number;
}

export class InMemoryRelayQueue implements RelayQueue {
  private readonly maxInboxMsgs: number;
  private readonly maxInboxBytes: number;
  private readonly requestSubQuotaMsgs: number;
  private readonly requestSubQuotaBytes: number;
  private readonly maxGlobalBytes: number;
  private readonly maxDedupePerInbox: number;
  private readonly maxInFlightPerInbox: number;
  private readonly envelopeTtlMs: number;
  private readonly claimLeaseMs: number;
  private readonly inboxes = new Map<string, InboxBucket>();
  private globalBytes = 0;
  private deliverySeq = 0;

  public constructor(options: InMemoryRelayQueueOptions = {}) {
    this.maxInboxMsgs = options.maxInboxMsgs ?? DEFAULT_MAX_INBOX_MSGS;
    this.maxInboxBytes = options.maxInboxBytes ?? DEFAULT_MAX_INBOX_BYTES;
    this.requestSubQuotaMsgs = options.requestSubQuotaMsgs ?? DEFAULT_REQUEST_SUB_QUOTA_MSGS;
    this.requestSubQuotaBytes = options.requestSubQuotaBytes ?? DEFAULT_REQUEST_SUB_QUOTA_BYTES;
    this.maxGlobalBytes = options.maxGlobalBytes ?? DEFAULT_MAX_GLOBAL_BYTES;
    this.maxDedupePerInbox = options.maxDedupePerInbox ?? DEFAULT_MAX_DEDUPE_PER_INBOX;
    this.maxInFlightPerInbox = options.maxInFlightPerInbox ?? 64;
    this.envelopeTtlMs = options.envelopeTtlMs ?? DEFAULT_ENVELOPE_TTL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  }

  private getOrCreateBucket(destInboxHex: string): InboxBucket {
    let b = this.inboxes.get(destInboxHex);
    if (!b) {
      b = {
        queued: [],
        inFlight: new Map(),
        dedupe: new Map(),
        requestMsgs: 0,
        requestBytes: 0,
        totalMsgs: 0,
        totalBytes: 0,
      };
      this.inboxes.set(destInboxHex, b);
    }
    return b;
  }

  private pruneExpired(bucket: InboxBucket, nowMs: number): void {
    for (const [envId, exp] of bucket.dedupe.entries()) {
      if (nowMs >= exp) {
        bucket.dedupe.delete(envId);
      }
    }
    const kept: QueuedEnvelope[] = [];
    for (const item of bucket.queued) {
      if (nowMs >= item.expiresAtMs) {
        bucket.totalMsgs -= 1;
        bucket.totalBytes -= item.sealedPayload.length;
        this.globalBytes -= item.sealedPayload.length;
        if (item.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
          bucket.requestMsgs -= 1;
          bucket.requestBytes -= item.sealedPayload.length;
        }
      } else {
        kept.push(item);
      }
    }
    bucket.queued = kept;
  }

  public enqueue(req: EnqueueRequest): Promise<EnqueueResult> {
    const bucket = this.getOrCreateBucket(req.destInboxHex);
    this.pruneExpired(bucket, req.nowMs);

    const existingExp = bucket.dedupe.get(req.envelopeIdHex);
    if (existingExp !== undefined && existingExp > req.nowMs) {
      return Promise.resolve({ ok: true, status: "duplicate" });
    }
    if (bucket.dedupe.size >= this.maxDedupePerInbox) {
      return Promise.resolve({ ok: false, errorCode: RELAY_ERROR_CODE.QUEUE_FULL, retryAfterMs: 5000 });
    }

    const payloadLen = req.sealedPayload.length;
    if (this.globalBytes + payloadLen > this.maxGlobalBytes) {
      return Promise.resolve({ ok: false, errorCode: RELAY_ERROR_CODE.RETRY_LATER, retryAfterMs: 5000 });
    }

    if (bucket.totalMsgs + 1 > this.maxInboxMsgs || bucket.totalBytes + payloadLen > this.maxInboxBytes) {
      return Promise.resolve({ ok: false, errorCode: RELAY_ERROR_CODE.QUEUE_FULL, retryAfterMs: 5000 });
    }

    if (req.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
      if (
        bucket.requestMsgs + 1 > this.requestSubQuotaMsgs ||
        bucket.requestBytes + payloadLen > this.requestSubQuotaBytes
      ) {
        return Promise.resolve({ ok: false, errorCode: RELAY_ERROR_CODE.QUEUE_FULL, retryAfterMs: 5000 });
      }
      bucket.requestMsgs += 1;
      bucket.requestBytes += payloadLen;
    }

    this.deliverySeq += 1;
    const deliveryIdHex = this.deliverySeq.toString(16).padStart(32, "0");
    const expiresAtMs = req.nowMs + this.envelopeTtlMs;
    const env: QueuedEnvelope = {
      deliveryIdHex,
      envelopeIdHex: req.envelopeIdHex,
      destInboxHex: req.destInboxHex,
      authMode: req.authMode,
      cryptoVersion: req.cryptoVersion,
      sealedPayload: req.sealedPayload.slice(),
      enqueuedAtMs: req.nowMs,
      expiresAtMs,
    };

    bucket.queued.push(env);
    bucket.dedupe.set(req.envelopeIdHex, expiresAtMs);
    bucket.totalMsgs += 1;
    bucket.totalBytes += payloadLen;
    this.globalBytes += payloadLen;

    return Promise.resolve({ ok: true, status: "queued", deliveryIdHex });
  }

  public claimBatch(
    destInboxHex: string,
    ownerSessionId: string,
    maxItems: number,
    nowMs: number
  ): Promise<readonly QueuedEnvelope[]> {
    const bucket = this.inboxes.get(destInboxHex);
    if (!bucket) return Promise.resolve([]);
    this.pruneExpired(bucket, nowMs);

    const availableWindow = Math.max(0, this.maxInFlightPerInbox - bucket.inFlight.size);
    const claimed: QueuedEnvelope[] = [];
    const count = Math.min(maxItems, availableWindow, bucket.queued.length);
    for (let i = 0; i < count; i += 1) {
      const env = bucket.queued.shift();
      if (!env) break;
      bucket.inFlight.set(env.deliveryIdHex, {
        envelope: env,
        ownerSessionId,
        claimedAtMs: nowMs,
        leaseExpiresAtMs: nowMs + this.claimLeaseMs,
      });
      claimed.push(env);
    }
    return Promise.resolve(claimed);
  }

  public ack(destInboxHex: string, deliveryIdHex: string, ownerSessionId: string): Promise<boolean> {
    const bucket = this.inboxes.get(destInboxHex);
    if (!bucket) return Promise.resolve(false);
    const inflight = bucket.inFlight.get(deliveryIdHex);
    if (!inflight || inflight.ownerSessionId !== ownerSessionId) {
      return Promise.resolve(false);
    }
    bucket.inFlight.delete(deliveryIdHex);
    const len = inflight.envelope.sealedPayload.length;
    bucket.totalMsgs -= 1;
    bucket.totalBytes -= len;
    this.globalBytes -= len;
    if (inflight.envelope.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
      bucket.requestMsgs -= 1;
      bucket.requestBytes -= len;
    }
    return Promise.resolve(true);
  }

  public reclaimSession(destInboxHex: string, ownerSessionId: string): Promise<number> {
    const bucket = this.inboxes.get(destInboxHex);
    if (!bucket) return Promise.resolve(0);
    const toRequeue: QueuedEnvelope[] = [];
    for (const [deliveryId, item] of bucket.inFlight.entries()) {
      if (item.ownerSessionId === ownerSessionId) {
        bucket.inFlight.delete(deliveryId);
        toRequeue.push(item.envelope);
      }
    }
    if (toRequeue.length > 0) {
      bucket.queued.unshift(...toRequeue);
    }
    return Promise.resolve(toRequeue.length);
  }

  public reclaimExpiredInFlight(nowMs: number): Promise<number> {
    let reclaimed = 0;
    for (const bucket of this.inboxes.values()) {
      const toRequeue: QueuedEnvelope[] = [];
      for (const [deliveryId, item] of bucket.inFlight.entries()) {
        if (nowMs >= item.leaseExpiresAtMs) {
          bucket.inFlight.delete(deliveryId);
          toRequeue.push(item.envelope);
          reclaimed += 1;
        }
      }
      if (toRequeue.length > 0) {
        bucket.queued.unshift(...toRequeue);
      }
    }
    return Promise.resolve(reclaimed);
  }

  public getInboxStats(destInboxHex: string): Promise<InboxQueueStats> {
    const bucket = this.inboxes.get(destInboxHex);
    if (!bucket) return Promise.resolve({ count: 0, bytes: 0 });
    return Promise.resolve({ count: bucket.totalMsgs, bytes: bucket.totalBytes });
  }

  public getGlobalBytes(): Promise<number> {
    return Promise.resolve(this.globalBytes);
  }
}

