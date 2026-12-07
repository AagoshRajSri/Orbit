/**
 * P3a Real-Redis Lists (LMOVE + processing + Lua) vs Streams (XADD/XREADGROUP/XACK/XAUTOCLAIM) Benchmark.
 * Runs against real WSL2 `redis-server` started with:
 *   --save "" --appendonly no --maxmemory 64mb --maxmemory-policy noeviction
 *
 * Usage (inside WSL2 Linux): node docs/benchmarks/p3a-redis-queue-bench.mjs <port>
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import Redis from "ioredis";

const port = Number(process.argv[2] ?? "6399");
const COUNT = 1000;
const PAYLOAD_BYTES = 2048;

const LUA_ENQUEUE_LIST = `
local qKey = KEYS[1]
local bytesKey = KEYS[2]
local maxMsgs = tonumber(ARGV[1])
local maxBytes = tonumber(ARGV[2])
local ttlSec = tonumber(ARGV[3])
local payload = ARGV[4]
local plen = #payload
local curMsgs = redis.call('LLEN', qKey)
local curBytes = tonumber(redis.call('GET', bytesKey) or '0')
if curMsgs >= maxMsgs or (curBytes + plen) > maxBytes then
  return -1
end
redis.call('RPUSH', qKey, payload)
redis.call('INCRBY', bytesKey, plen)
redis.call('EXPIRE', qKey, ttlSec)
redis.call('EXPIRE', bytesKey, ttlSec)
return curMsgs + 1
`;

const LUA_ACK_LIST = `
local procKey = KEYS[1]
local bytesKey = KEYS[2]
local payload = ARGV[1]
local removed = redis.call('LREM', procKey, 1, payload)
if removed > 0 then
  redis.call('DECRBY', bytesKey, #payload)
end
return removed
`;

async function main() {
  const redis = new Redis({ host: "127.0.0.1", port, lazyConnect: false });
  await redis.flushall();

  // 1. Startup config verification
  const saveCfg = await redis.config("GET", "save");
  const aofCfg = await redis.config("GET", "appendonly");
  const maxMemCfg = await redis.config("GET", "maxmemory");
  const policyCfg = await redis.config("GET", "maxmemory-policy");

  const payloads = Array.from({ length: COUNT }, (_, i) => {
    const b = Buffer.allocUnsafe(PAYLOAD_BYTES);
    b.writeUInt32BE(i, 0);
    randomBytes(PAYLOAD_BYTES - 4).copy(b, 4);
    return b;
  });

  // 2. Benchmark Lists (LMOVE + processing list + Lua caps)
  await redis.flushall();
  const memBeforeList = (await redis.info("memory")).match(/used_memory:(\d+)/)?.[1];
  const tListEnq0 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    const res = await redis.eval(LUA_ENQUEUE_LIST, 2, "q:list:1", "qb:list:1", 1000, 16 * 1024 * 1024, 259200, payloads[i]);
    if (res === -1) throw new Error("Unexpected QUEUE_FULL");
  }
  const listEnqueueMs = performance.now() - tListEnq0;
  const memAfterList = (await redis.info("memory")).match(/used_memory:(\d+)/)?.[1];
  const listMemPerMsgBytes = (Number(memAfterList) - Number(memBeforeList)) / COUNT;

  // Test cap rejection at 1001st message
  const capResList = await redis.eval(LUA_ENQUEUE_LIST, 2, "q:list:1", "qb:list:1", 1000, 16 * 1024 * 1024, 259200, payloads[0]);

  // Test claim -> simulated consumer crash -> reclaim -> ordering -> ACK
  const claimed1 = await redis.lmoveBuffer("q:list:1", "proc:list:1", "LEFT", "RIGHT");
  // Consumer crashes before ACK -> reclaim back to head (LEFT) to preserve FIFO order!
  await redis.lmoveBuffer("proc:list:1", "q:list:1", "RIGHT", "LEFT");
  const reclaimed1 = await redis.lmoveBuffer("q:list:1", "proc:list:1", "LEFT", "RIGHT");
  const listCrashOrderPreserved = Buffer.compare(claimed1, reclaimed1) === 0 && reclaimed1.readUInt32BE(0) === 0;
  await redis.eval(LUA_ACK_LIST, 2, "proc:list:1", "qb:list:1", reclaimed1);

  const tListDrain0 = performance.now();
  for (let i = 1; i < COUNT; i++) {
    const item = await redis.lmoveBuffer("q:list:1", "proc:list:1", "LEFT", "RIGHT");
    await redis.eval(LUA_ACK_LIST, 2, "proc:list:1", "qb:list:1", item);
  }
  const listDrainMs = performance.now() - tListDrain0;

  // 3. Benchmark Streams (XADD / XREADGROUP / XACK + XDEL / XAUTOCLAIM)
  await redis.flushall();
  await redis.xgroup("CREATE", "q:stream:1", "g1", "$", "MKSTREAM");
  const memBeforeStream = (await redis.info("memory")).match(/used_memory:(\d+)/)?.[1];
  const tStreamEnq0 = performance.now();
  for (let i = 0; i < COUNT; i++) {
    await redis.xadd("q:stream:1", "MAXLEN", 1000, "*", "p", payloads[i]);
  }
  const streamEnqueueMs = performance.now() - tStreamEnq0;
  const memAfterStream = (await redis.info("memory")).match(/used_memory:(\d+)/)?.[1];
  const streamMemPerMsgBytes = (Number(memAfterStream) - Number(memBeforeStream)) / COUNT;

  // Crash + XAUTOCLAIM test
  const read1 = await redis.xreadgroup("GROUP", "g1", "c1", "COUNT", 1, "STREAMS", "q:stream:1", ">");
  const firstId = read1[0][1][0][0];
  await new Promise((r) => setTimeout(r, 20));
  const autoclaimed = await redis.xautoclaim("q:stream:1", "g1", "c2", 10, "0-0", "COUNT", 1);
  const streamCrashRedelivered = autoclaimed[1].length === 1 && autoclaimed[1][0][0] === firstId;
  await redis.xack("q:stream:1", "g1", firstId);
  await redis.xdel("q:stream:1", firstId);

  const tStreamDrain0 = performance.now();
  while (true) {
    const batch = await redis.xreadgroup("GROUP", "g1", "c2", "COUNT", 10, "STREAMS", "q:stream:1", ">");
    if (!batch || batch[0][1].length === 0) break;
    const ids = batch[0][1].map((e) => e[0]);
    await redis.xack("q:stream:1", "g1", ...ids);
    await redis.xdel("q:stream:1", ...ids);
  }
  const streamDrainMs = performance.now() - tStreamDrain0;

  // 4. Verify `noeviction` rejects on maxmemory instead of evicting
  await redis.flushall();
  let oomRejected = false;
  try {
    for (let i = 0; i < 40000; i++) {
      await redis.rpush("oom:test", Buffer.alloc(4096, 1));
    }
  } catch (err) {
    oomRejected = String(err.message).includes("OOM");
  }

  await redis.quit();
  console.log(
    JSON.stringify(
      {
        redisConfig: { saveCfg, aofCfg, maxMemCfg, policyCfg },
        lists: {
          enqueue1000Ms: listEnqueueMs,
          drain999Ms: listDrainMs,
          memPerMsgBytes: listMemPerMsgBytes,
          capRejectedAt1001: capResList === -1,
          crashRedeliveryOrderPreserved: listCrashOrderPreserved,
        },
        streams: {
          enqueue1000Ms: streamEnqueueMs,
          drainRemainingMs: streamDrainMs,
          memPerMsgBytes: streamMemPerMsgBytes,
          crashAutoclaimRedelivered: streamCrashRedelivered,
        },
        noevictionOomRejected: oomRejected,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
