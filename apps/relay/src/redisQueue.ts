import { RELAY_ERROR_CODE, type RelayErrorCode } from "@orbit/relay-protocol";
import { type EnqueueRequest, type EnqueueResult, type InboxQueueStats, type QueuedEnvelope, type RelayQueue } from "./queue.js";

export interface RedisClientLike {
  eval(script: string, numkeys: number, ...args: Array<string | number>): Promise<unknown>;
  config(...args: Array<string | number>): Promise<unknown>;
  set(key: string, value: string, expiration: "EX", seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
}

export interface RedisRelayQueueOptions {
  readonly keyPrefix?: string;
  readonly fenceOwners?: boolean;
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

export const OWNER_SUPERSEDE_CHANNEL = "orbit:owner:supersede";
export const QUEUE_READY_CHANNEL = "orbit:queue:ready";

const DEFAULT_KEY_PREFIX = "orbit:relay";
const DEFAULT_MAX_INBOX_MSGS = 1000;
const DEFAULT_MAX_INBOX_BYTES = 16 * 1024 * 1024;
const DEFAULT_REQUEST_SUB_QUOTA_MSGS = 50;
const DEFAULT_REQUEST_SUB_QUOTA_BYTES = 256 * 1024;
const DEFAULT_MAX_GLOBAL_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_DEDUPE_PER_INBOX = 2000;
const DEFAULT_MAX_IN_FLIGHT_PER_INBOX = 64;
const DEFAULT_ENVELOPE_TTL_MS = 72 * 60 * 60 * 1000;
const DEFAULT_CLAIM_LEASE_MS = 30_000;

const LUA_ENQUEUE = `
local globalKey = KEYS[1]
local metaKey = KEYS[2]
local pendingKey = KEYS[3]
local itemsKey = KEYS[4]
local dedupeKey = KEYS[5]

local envId = ARGV[1]
local destInbox = ARGV[2]
local authMode = tonumber(ARGV[3])
local cryptoVersion = tonumber(ARGV[4])
local payloadB64 = ARGV[5]
local payloadLen = tonumber(ARGV[6])
local nowMs = tonumber(ARGV[7])
local expiresAtMs = tonumber(ARGV[8])
local maxGlobalBytes = tonumber(ARGV[9])
local maxInboxMsgs = tonumber(ARGV[10])
local maxInboxBytes = tonumber(ARGV[11])
local reqQuotaMsgs = tonumber(ARGV[12])
local reqQuotaBytes = tonumber(ARGV[13])
local maxDedupe = tonumber(ARGV[14])

redis.call("ZREMRANGEBYSCORE", dedupeKey, "-inf", nowMs)

local existing = redis.call("ZSCORE", dedupeKey, envId)
if existing ~= false and tonumber(existing) > nowMs then
  return {"duplicate"}
end

local dedupeCount = redis.call("ZCARD", dedupeKey)
if dedupeCount >= maxDedupe then
  return {"err", "QUEUE_FULL"}
end

local globalBytes = tonumber(redis.call("GET", globalKey) or "0")
if globalBytes + payloadLen > maxGlobalBytes then
  return {"err", "RETRY_LATER"}
end

local totalMsgs = tonumber(redis.call("HGET", metaKey, "totalMsgs") or "0")
local totalBytes = tonumber(redis.call("HGET", metaKey, "totalBytes") or "0")
if totalMsgs + 1 > maxInboxMsgs or totalBytes + payloadLen > maxInboxBytes then
  return {"err", "QUEUE_FULL"}
end

if authMode == 2 then
  local reqMsgs = tonumber(redis.call("HGET", metaKey, "requestMsgs") or "0")
  local reqBytes = tonumber(redis.call("HGET", metaKey, "requestBytes") or "0")
  if reqMsgs + 1 > reqQuotaMsgs or reqBytes + payloadLen > reqQuotaBytes then
    return {"err", "QUEUE_FULL"}
  end
  redis.call("HINCRBY", metaKey, "requestMsgs", 1)
  redis.call("HINCRBY", metaKey, "requestBytes", payloadLen)
end

local seq = redis.call("HINCRBY", metaKey, "seq", 1)
local deliveryIdHex = string.format("%032x", seq)
local itemJson = cjson.encode({
  deliveryIdHex = deliveryIdHex,
  envelopeIdHex = envId,
  destInboxHex = destInbox,
  authMode = authMode,
  cryptoVersion = cryptoVersion,
  payloadB64 = payloadB64,
  payloadLen = payloadLen,
  enqueuedAtMs = nowMs,
  expiresAtMs = expiresAtMs
})

redis.call("HSET", itemsKey, deliveryIdHex, itemJson)
redis.call("RPUSH", pendingKey, deliveryIdHex)
redis.call("ZADD", dedupeKey, expiresAtMs, envId)
redis.call("HINCRBY", metaKey, "totalMsgs", 1)
redis.call("HINCRBY", metaKey, "totalBytes", payloadLen)
redis.call("INCRBY", globalKey, payloadLen)

return {"queued", deliveryIdHex}
`;

const LUA_CLAIM_BATCH = `
local globalKey = KEYS[1]
local metaKey = KEYS[2]
local pendingKey = KEYS[3]
local itemsKey = KEYS[4]
local inflightKey = KEYS[5]
local deadlinesKey = KEYS[6]

local destInbox = ARGV[1]
local ownerSessionId = ARGV[2]
local maxItems = tonumber(ARGV[3])
local maxInFlight = tonumber(ARGV[4])
local nowMs = tonumber(ARGV[5])
local leaseExpiresAtMs = tonumber(ARGV[6])
if #KEYS == 7 and redis.call("GET", KEYS[7]) ~= ownerSessionId then return {} end

local inFlightCount = redis.call("HLEN", inflightKey)
local avail = maxInFlight - inFlightCount
if avail <= 0 then
  return {}
end
if maxItems < avail then
  avail = maxItems
end

local claimed = {}
for i = 1, avail do
  local deliveryIdHex = redis.call("LPOP", pendingKey)
  if deliveryIdHex == false then
    break
  end
  local itemJson = redis.call("HGET", itemsKey, deliveryIdHex)
  if itemJson ~= false then
    local item = cjson.decode(itemJson)
    if nowMs >= tonumber(item.expiresAtMs) then
      redis.call("HDEL", itemsKey, deliveryIdHex)
      redis.call("HINCRBY", metaKey, "totalMsgs", -1)
      redis.call("HINCRBY", metaKey, "totalBytes", -tonumber(item.payloadLen))
      redis.call("DECRBY", globalKey, tonumber(item.payloadLen))
      if tonumber(item.authMode) == 2 then
        redis.call("HINCRBY", metaKey, "requestMsgs", -1)
        redis.call("HINCRBY", metaKey, "requestBytes", -tonumber(item.payloadLen))
      end
    else
      local inflightJson = cjson.encode({
        ownerSessionId = ownerSessionId,
        claimedAtMs = nowMs,
        leaseExpiresAtMs = leaseExpiresAtMs,
        enqueuedAtMs = item.enqueuedAtMs
      })
      redis.call("HSET", inflightKey, deliveryIdHex, inflightJson)
      redis.call("ZADD", deadlinesKey, leaseExpiresAtMs, destInbox .. ":" .. deliveryIdHex)
      table.insert(claimed, itemJson)
    end
  end
end

return claimed
`;

const LUA_ACK = `
local globalKey = KEYS[1]
local metaKey = KEYS[2]
local itemsKey = KEYS[3]
local inflightKey = KEYS[4]
local deadlinesKey = KEYS[5]

local destInbox = ARGV[1]
local deliveryIdHex = ARGV[2]
local ownerSessionId = ARGV[3]
if #KEYS == 6 and redis.call("GET", KEYS[6]) ~= ownerSessionId then return 0 end

local inflightJson = redis.call("HGET", inflightKey, deliveryIdHex)
if inflightJson == false then
  return 0
end
local inflight = cjson.decode(inflightJson)
if inflight.ownerSessionId ~= ownerSessionId then
  return 0
end

redis.call("HDEL", inflightKey, deliveryIdHex)
redis.call("ZREM", deadlinesKey, destInbox .. ":" .. deliveryIdHex)

local itemJson = redis.call("HGET", itemsKey, deliveryIdHex)
if itemJson ~= false then
  local item = cjson.decode(itemJson)
  redis.call("HDEL", itemsKey, deliveryIdHex)
  redis.call("HINCRBY", metaKey, "totalMsgs", -1)
  redis.call("HINCRBY", metaKey, "totalBytes", -tonumber(item.payloadLen))
  redis.call("DECRBY", globalKey, tonumber(item.payloadLen))
  if tonumber(item.authMode) == 2 then
    redis.call("HINCRBY", metaKey, "requestMsgs", -1)
    redis.call("HINCRBY", metaKey, "requestBytes", -tonumber(item.payloadLen))
  end
end

return 1
`;

const LUA_RECLAIM_SESSION = `
local pendingKey = KEYS[1]
local inflightKey = KEYS[2]
local deadlinesKey = KEYS[3]

local destInbox = ARGV[1]
local ownerSessionId = ARGV[2]

local entries = redis.call("HGETALL", inflightKey)
local matched = {}
for i = 1, #entries, 2 do
  local deliveryIdHex = entries[i]
  local inflight = cjson.decode(entries[i + 1])
  if inflight.ownerSessionId == ownerSessionId then
    table.insert(matched, { id = deliveryIdHex, enq = tonumber(inflight.enqueuedAtMs or 0) })
  end
end

if #matched == 0 then
  return 0
end

table.sort(matched, function(a, b) return a.enq < b.enq end)

for i = #matched, 1, -1 do
  local deliveryIdHex = matched[i].id
  redis.call("HDEL", inflightKey, deliveryIdHex)
  redis.call("ZREM", deadlinesKey, destInbox .. ":" .. deliveryIdHex)
  redis.call("LPUSH", pendingKey, deliveryIdHex)
end

return #matched
`;

const LUA_RECLAIM_EXPIRED = `
local deadlinesKey = KEYS[1]
local prefix = ARGV[1]
local nowMs = tonumber(ARGV[2])

local expired = redis.call("ZRANGEBYSCORE", deadlinesKey, "-inf", nowMs, "LIMIT", 0, 256)
if #expired == 0 then
  return 0
end

local byInbox = {}
for _, member in ipairs(expired) do
  local sep = string.find(member, ":", 1, true)
  if sep ~= nil then
    local inbox = string.sub(member, 1, sep - 1)
    local deliveryIdHex = string.sub(member, sep + 1)
    local inflightKey = prefix .. ":inbox:" .. inbox .. ":inflight"
    local inflightJson = redis.call("HGET", inflightKey, deliveryIdHex)
    redis.call("ZREM", deadlinesKey, member)
    if inflightJson ~= false then
      local inflight = cjson.decode(inflightJson)
      redis.call("HDEL", inflightKey, deliveryIdHex)
      if byInbox[inbox] == nil then
        byInbox[inbox] = {}
      end
      table.insert(byInbox[inbox], { id = deliveryIdHex, enq = tonumber(inflight.enqueuedAtMs or 0) })
    end
  else
    redis.call("ZREM", deadlinesKey, member)
  end
end

local reclaimed = 0
for inbox, list in pairs(byInbox) do
  table.sort(list, function(a, b) return a.enq < b.enq end)
  local pendingKey = prefix .. ":inbox:" .. inbox .. ":pending"
  for i = #list, 1, -1 do
    redis.call("LPUSH", pendingKey, list[i].id)
    reclaimed = reclaimed + 1
  end
end

return reclaimed
`;

function parseConfigPairs(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(raw)) return out;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const k = String(raw.at(i));
    const v = String(raw.at(i + 1));
    out.set(k, v);
  }
  return out;
}

/**
 * Fail-closed startup check per RELAY_PROTOCOL.md §4 #1:
 * Verifies RAM-only Redis (`save == ""`, `appendonly == "no"`, `maxmemory > 0`, `maxmemory-policy == "noeviction"`).
 */
export async function verifyRedisNoEviction(
  redis: Pick<RedisClientLike, "config">
): Promise<void> {
  const saveCfg = parseConfigPairs(await redis.config("GET", "save"));
  const aofCfg = parseConfigPairs(await redis.config("GET", "appendonly"));
  const maxMemCfg = parseConfigPairs(await redis.config("GET", "maxmemory"));
  const policyCfg = parseConfigPairs(await redis.config("GET", "maxmemory-policy"));

  if (saveCfg.get("save") !== "") {
    throw new Error(`Redis CONFIG save must be empty for RAM-only blind relay (got "${saveCfg.get("save") ?? ""}")`);
  }
  if ((aofCfg.get("appendonly") ?? "") !== "no") {
    throw new Error(`Redis CONFIG appendonly must be "no" (got "${aofCfg.get("appendonly") ?? ""}")`);
  }
  const maxMem = Number(maxMemCfg.get("maxmemory") ?? "0");
  if (!Number.isFinite(maxMem) || maxMem <= 0) {
    throw new Error(`Redis CONFIG maxmemory must be > 0 (got "${maxMemCfg.get("maxmemory") ?? ""}")`);
  }
  if ((policyCfg.get("maxmemory-policy") ?? "") !== "noeviction") {
    throw new Error(`Redis CONFIG maxmemory-policy must be "noeviction" (got "${policyCfg.get("maxmemory-policy") ?? ""}")`);
  }
}

export class RedisRelayQueue implements RelayQueue {
  private readonly fenceOwners: boolean;
  private readonly redis: RedisClientLike;
  private readonly keyPrefix: string;
  private readonly maxInboxMsgs: number;
  private readonly maxInboxBytes: number;
  private readonly requestSubQuotaMsgs: number;
  private readonly requestSubQuotaBytes: number;
  private readonly maxGlobalBytes: number;
  private readonly maxDedupePerInbox: number;
  private readonly maxInFlightPerInbox: number;
  private readonly envelopeTtlMs: number;
  private readonly claimLeaseMs: number;

  public constructor(redis: RedisClientLike, options: RedisRelayQueueOptions = {}) {
    this.redis = redis;
    this.fenceOwners = options.fenceOwners ?? false;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.maxInboxMsgs = options.maxInboxMsgs ?? DEFAULT_MAX_INBOX_MSGS;
    this.maxInboxBytes = options.maxInboxBytes ?? DEFAULT_MAX_INBOX_BYTES;
    this.requestSubQuotaMsgs = options.requestSubQuotaMsgs ?? DEFAULT_REQUEST_SUB_QUOTA_MSGS;
    this.requestSubQuotaBytes = options.requestSubQuotaBytes ?? DEFAULT_REQUEST_SUB_QUOTA_BYTES;
    this.maxGlobalBytes = options.maxGlobalBytes ?? DEFAULT_MAX_GLOBAL_BYTES;
    this.maxDedupePerInbox = options.maxDedupePerInbox ?? DEFAULT_MAX_DEDUPE_PER_INBOX;
    this.maxInFlightPerInbox = options.maxInFlightPerInbox ?? DEFAULT_MAX_IN_FLIGHT_PER_INBOX;
    this.envelopeTtlMs = options.envelopeTtlMs ?? DEFAULT_ENVELOPE_TTL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? DEFAULT_CLAIM_LEASE_MS;
  }

  private globalKey(): string {
    return `${this.keyPrefix}:global:bytes`;
  }

  private deadlinesKey(): string {
    return `${this.keyPrefix}:inflight:deadlines`;
  }

  private inboxKey(destInboxHex: string, suffix: string): string {
    return `${this.keyPrefix}:inbox:${destInboxHex}:${suffix}`;
  }

  public async registerHeartbeat(instanceId: string, nowMs: number = Date.now(), ttlSeconds = 10): Promise<void> {
    await this.redis.set(`${this.keyPrefix}:instance:${instanceId}:hb`, String(nowMs), "EX", ttlSeconds);
  }

  public async enqueue(req: EnqueueRequest): Promise<EnqueueResult> {
    const payloadB64 = Buffer.from(req.sealedPayload).toString("base64");
    const expiresAtMs = req.nowMs + this.envelopeTtlMs;
    const raw = (await this.redis.eval(
      LUA_ENQUEUE,
      5,
      this.globalKey(),
      this.inboxKey(req.destInboxHex, "meta"),
      this.inboxKey(req.destInboxHex, "pending"),
      this.inboxKey(req.destInboxHex, "items"),
      this.inboxKey(req.destInboxHex, "dedupe"),
      req.envelopeIdHex,
      req.destInboxHex,
      req.authMode,
      req.cryptoVersion,
      payloadB64,
      req.sealedPayload.length,
      req.nowMs,
      expiresAtMs,
      this.maxGlobalBytes,
      this.maxInboxMsgs,
      this.maxInboxBytes,
      this.requestSubQuotaMsgs,
      this.requestSubQuotaBytes,
      this.maxDedupePerInbox
    )) as string[];

    const tag = raw.at(0);
    if (tag === "duplicate") {
      return { ok: true, status: "duplicate" };
    }
    if (tag === "queued") {
      return { ok: true, status: "queued", deliveryIdHex: raw.at(1) ?? "" };
    }
    const errName = raw.at(1);
    const errorCode: RelayErrorCode =
      errName === "RETRY_LATER" ? RELAY_ERROR_CODE.RETRY_LATER : RELAY_ERROR_CODE.QUEUE_FULL;
    return { ok: false, errorCode, retryAfterMs: 5000 };
  }

  public async replaceOwner(inboxHex: string, sessionId: string): Promise<string | null> {
    const previous = await this.redis.eval(`
      local previous = redis.call("GET", KEYS[1])
      redis.call("SET", KEYS[1], ARGV[1], "EX", 120)
      if previous then
        redis.call("PUBLISH", ARGV[2], ARGV[3] .. ":" .. previous)
      end
      return previous
    `, 1, this.inboxKey(inboxHex, "owner"), sessionId, OWNER_SUPERSEDE_CHANNEL, inboxHex);
    return typeof previous === "string" ? previous : null;
  }

  public async refreshOwner(inboxHex: string, sessionId: string): Promise<boolean> {
    const refreshed = await this.redis.eval(`
      if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
      return redis.call("EXPIRE", KEYS[1], 120)
    `, 1, this.inboxKey(inboxHex, "owner"), sessionId);
    return refreshed === 1;
  }

  public async releaseOwner(inboxHex: string, sessionId: string): Promise<void> {
    await this.redis.eval(`
      if redis.call("GET", KEYS[1]) == ARGV[1] then redis.call("DEL", KEYS[1]) end
    `, 1, this.inboxKey(inboxHex, "owner"), sessionId);
  }

  public async claimBatch(
    destInboxHex: string,
    ownerSessionId: string,
    maxItems: number,
    nowMs: number
  ): Promise<readonly QueuedEnvelope[]> {
    const leaseExpiresAtMs = nowMs + this.claimLeaseMs;
    const raw = (await this.redis.eval(
      LUA_CLAIM_BATCH,
      this.fenceOwners ? 7 : 6,
      this.globalKey(),
      this.inboxKey(destInboxHex, "meta"),
      this.inboxKey(destInboxHex, "pending"),
      this.inboxKey(destInboxHex, "items"),
      this.inboxKey(destInboxHex, "inflight"),
      this.deadlinesKey(),
      ...(this.fenceOwners ? [this.inboxKey(destInboxHex, "owner")] : []),
      destInboxHex,
      ownerSessionId,
      maxItems,
      this.maxInFlightPerInbox,
      nowMs,
      leaseExpiresAtMs
    )) as string[];

    return raw.map((jsonStr) => {
      const parsed = JSON.parse(jsonStr) as {
        deliveryIdHex: string;
        envelopeIdHex: string;
        destInboxHex: string;
        authMode: number;
        cryptoVersion: number;
        payloadB64: string;
        enqueuedAtMs: number;
        expiresAtMs: number;
      };
      return {
        deliveryIdHex: parsed.deliveryIdHex,
        envelopeIdHex: parsed.envelopeIdHex,
        destInboxHex: parsed.destInboxHex,
        authMode: parsed.authMode,
        cryptoVersion: parsed.cryptoVersion,
        sealedPayload: new Uint8Array(Buffer.from(parsed.payloadB64, "base64")),
        enqueuedAtMs: parsed.enqueuedAtMs,
        expiresAtMs: parsed.expiresAtMs,
      };
    });
  }

  public async ack(destInboxHex: string, deliveryIdHex: string, ownerSessionId: string): Promise<boolean> {
    const res = await this.redis.eval(
      LUA_ACK,
      this.fenceOwners ? 6 : 5,
      this.globalKey(),
      this.inboxKey(destInboxHex, "meta"),
      this.inboxKey(destInboxHex, "items"),
      this.inboxKey(destInboxHex, "inflight"),
      this.deadlinesKey(),
      ...(this.fenceOwners ? [this.inboxKey(destInboxHex, "owner")] : []),
      destInboxHex,
      deliveryIdHex,
      ownerSessionId
    );
    return Number(res) === 1;
  }

  public async reclaimSession(destInboxHex: string, ownerSessionId: string): Promise<number> {
    const res = await this.redis.eval(
      LUA_RECLAIM_SESSION,
      3,
      this.inboxKey(destInboxHex, "pending"),
      this.inboxKey(destInboxHex, "inflight"),
      this.deadlinesKey(),
      destInboxHex,
      ownerSessionId
    );
    return Number(res);
  }

  public async reclaimExpiredInFlight(nowMs: number): Promise<number> {
    const res = await this.redis.eval(
      LUA_RECLAIM_EXPIRED,
      1,
      this.deadlinesKey(),
      this.keyPrefix,
      nowMs
    );
    return Number(res);
  }

  public async getInboxStats(destInboxHex: string): Promise<InboxQueueStats> {
    const res = (await this.redis.eval(
      `return { tonumber(redis.call("HGET", KEYS[1], "totalMsgs") or "0"), tonumber(redis.call("HGET", KEYS[1], "totalBytes") or "0") }`,
      1,
      this.inboxKey(destInboxHex, "meta")
    )) as number[];
    return { count: res.at(0) ?? 0, bytes: res.at(1) ?? 0 };
  }

  public async getGlobalBytes(): Promise<number> {
    const raw = await this.redis.get(this.globalKey());
    return Number(raw ?? "0");
  }
}

export function startOrphanReaper(
  queue: RelayQueue,
  options: { readonly intervalMs?: number; readonly nowFn?: () => number; readonly onError?: (err: unknown) => void } = {}
): { stop: () => void } {
  const intervalMs = options.intervalMs ?? 5_000;
  const nowFn = options.nowFn ?? (() => Date.now());
  const timer = setInterval(() => {
    void queue.reclaimExpiredInFlight(nowFn()).catch((err: unknown) => {
      options.onError?.(err);
    });
  }, intervalMs);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
    },
  };
}
