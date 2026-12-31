import {
  MAX_PENDING_NON_INIT_PER_IDENTITY,
  MAX_PENDING_NON_INIT_TOTAL_BYTES,
  MAX_PENDING_NON_INIT_TOTAL_ENTRIES,
  MAX_QUARANTINE_ENTRIES,
  MAX_QUARANTINE_UI_NOTIFY_ENTRIES,
  PENDING_NON_INIT_TTL_MS,
  QUARANTINE_UI_RATE_LIMIT_MS,
} from "./constants.js";
import { type PublicIdentityTuple } from "./identity.js";
import { type GlareSessionPair } from "./pqxdh.js";
import { type RatchetState } from "./ratchet.js";
import { type SealedEnvelope } from "./sealedBox.js";

export interface SessionEntry {
  readonly sessionId: string;
  readonly state: RatchetState;
  readonly identity: PublicIdentityTuple;
  readonly latestPeerSentAtMs?: number | undefined;
  readonly awaitingFirstReply?: boolean | undefined;
  readonly glarePair?: GlareSessionPair | undefined;
}

export interface PendingNonInitEntry {
  readonly envelope: SealedEnvelope;
  readonly receivedAtMs: number;
  readonly byteLength: number;
}

/**
 * Bounded buffer for non-init (`isInit = false`) envelopes arriving from an
 * unknown/unestablished identity before the initial handshake completes (Items 3 & 4).
 * Enforces per-identity + global entry/byte caps and sweeps ALL identities on expiry.
 */
export class PendingNonInitBuffer {
  private readonly byIdentity = new Map<string, PendingNonInitEntry[]>();
  private readonly maxPerIdentity: number;
  private readonly maxTotalEntries: number;
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private _totalEntries = 0;
  private _totalBytes = 0;

  public constructor(
    options: {
      readonly maxPerIdentity?: number;
      readonly maxTotalEntries?: number;
      readonly maxTotalBytes?: number;
      readonly ttlMs?: number;
    } = {}
  ) {
    this.maxPerIdentity = options.maxPerIdentity ?? MAX_PENDING_NON_INIT_PER_IDENTITY;
    this.maxTotalEntries = options.maxTotalEntries ?? MAX_PENDING_NON_INIT_TOTAL_ENTRIES;
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_PENDING_NON_INIT_TOTAL_BYTES;
    this.ttlMs = options.ttlMs ?? PENDING_NON_INIT_TTL_MS;
  }

  public add(identityHash: string, envelope: SealedEnvelope, nowMs: number = Date.now()): void {
    this.sweep(nowMs);
    const byteLength = envelope.sealedCiphertext.length + 96;
    const list = this.byIdentity.get(identityHash) ?? [];
    if (list.length >= this.maxPerIdentity) {
      const removed = list.shift();
      if (removed) {
        this._totalEntries--;
        this._totalBytes -= removed.byteLength;
      }
    }
    const maxEvictions = this._totalEntries;
    for (let i = 0; i < maxEvictions; i += 1) {
      if (
        this._totalEntries <= 0 ||
        (this._totalEntries < this.maxTotalEntries && this._totalBytes + byteLength <= this.maxTotalBytes)
      ) {
        break;
      }
      this.evictOldestGlobal();
    }
    list.push({ envelope, receivedAtMs: nowMs, byteLength });
    this.byIdentity.set(identityHash, list);
    this._totalEntries++;
    this._totalBytes += byteLength;
  }

  public drain(identityHash: string, nowMs: number = Date.now()): readonly SealedEnvelope[] {
    this.sweep(nowMs);
    const list = this.byIdentity.get(identityHash) ?? [];
    for (const item of list) {
      this._totalEntries--;
      this._totalBytes -= item.byteLength;
    }
    this.byIdentity.delete(identityHash);
    return list.map((e) => e.envelope);
  }

  public countForIdentity(identityHash: string, nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this.byIdentity.get(identityHash)?.length ?? 0;
  }

  public totalEntries(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this._totalEntries;
  }

  public totalBytes(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this._totalBytes;
  }

  public sweep(nowMs: number = Date.now()): void {
    for (const [idHash, list] of this.byIdentity.entries()) {
      const kept: PendingNonInitEntry[] = [];
      for (const item of list) {
        if (nowMs - item.receivedAtMs <= this.ttlMs) {
          kept.push(item);
        } else {
          this._totalEntries--;
          this._totalBytes -= item.byteLength;
        }
      }
      if (kept.length === 0) {
        this.byIdentity.delete(idHash);
      } else if (kept.length !== list.length) {
        this.byIdentity.set(idHash, kept);
      }
    }
  }

  private evictOldestGlobal(): void {
    let oldestId: string | null = null;
    let oldestTs = Infinity;
    for (const [idHash, list] of this.byIdentity.entries()) {
      const head = list[0];
      if (head && head.receivedAtMs < oldestTs) {
        oldestTs = head.receivedAtMs;
        oldestId = idHash;
      }
    }
    if (oldestId === null) return;
    const list = this.byIdentity.get(oldestId);
    const removed = list?.shift();
    if (removed) {
      this._totalEntries--;
      this._totalBytes -= removed.byteLength;
    }
    if (!list || list.length === 0) {
      this.byIdentity.delete(oldestId);
    }
  }
}

export function createPendingNonInitBuffer(options?: {
  readonly maxPerIdentity?: number;
  readonly maxTotalEntries?: number;
  readonly maxTotalBytes?: number;
  readonly ttlMs?: number;
}): PendingNonInitBuffer {
  return new PendingNonInitBuffer(options);
}

/**
 * Bounded quarantine store + bounded UI notification rate-limiter (Items 3 & 6).
 * Sweeps expired UI notify timestamps and enforces global caps.
 */
export class QuarantineStore {
  private readonly entries = new Map<string, { readonly claimedInboxHex: string; readonly senderHash: string; readonly recordedAtMs: number }>();
  private readonly lastUiNotifyByInbox = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly maxUiNotifyEntries: number;
  private readonly uiRateLimitMs: number;

  public constructor(
    options: {
      readonly maxEntries?: number;
      readonly maxUiNotifyEntries?: number;
      readonly uiRateLimitMs?: number;
    } = {}
  ) {
    this.maxEntries = options.maxEntries ?? MAX_QUARANTINE_ENTRIES;
    this.maxUiNotifyEntries = options.maxUiNotifyEntries ?? MAX_QUARANTINE_UI_NOTIFY_ENTRIES;
    this.uiRateLimitMs = options.uiRateLimitMs ?? QUARANTINE_UI_RATE_LIMIT_MS;
  }

  public record(
    claimedInboxHex: string,
    senderHash: string,
    nowMs: number = Date.now()
  ): { readonly notifyUi: boolean; readonly size: number } {
    this.sweep(nowMs);
    const key = `${claimedInboxHex}:${senderHash}`;
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { claimedInboxHex, senderHash, recordedAtMs: nowMs });
    const lastNotify = this.lastUiNotifyByInbox.get(claimedInboxHex);
    const notifyUi = lastNotify === undefined || nowMs - lastNotify >= this.uiRateLimitMs;
    if (notifyUi) {
      if (!this.lastUiNotifyByInbox.has(claimedInboxHex) && this.lastUiNotifyByInbox.size >= this.maxUiNotifyEntries) {
        const oldestInbox = this.lastUiNotifyByInbox.keys().next().value;
        if (oldestInbox !== undefined) {
          this.lastUiNotifyByInbox.delete(oldestInbox);
        }
      }
      this.lastUiNotifyByInbox.set(claimedInboxHex, nowMs);
    }
    return { notifyUi, size: this.entries.size };
  }

  public sweep(nowMs: number = Date.now()): void {
    for (const [inbox, ts] of this.lastUiNotifyByInbox.entries()) {
      if (nowMs - ts >= this.uiRateLimitMs) {
        this.lastUiNotifyByInbox.delete(inbox);
      }
    }
  }

  public uiNotifyMapSize(nowMs: number = Date.now()): number {
    this.sweep(nowMs);
    return this.lastUiNotifyByInbox.size;
  }

  public get size(): number {
    return this.entries.size;
  }
}

export function createQuarantineStore(options?: {
  readonly maxEntries?: number;
  readonly maxUiNotifyEntries?: number;
  readonly uiRateLimitMs?: number;
}): QuarantineStore {
  return new QuarantineStore(options);
}

