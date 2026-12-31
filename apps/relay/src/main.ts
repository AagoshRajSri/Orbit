import { readFile } from "node:fs/promises";
import { createSecureContext, TLSSocket } from "node:tls";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Redis } from "ioredis";
import { Pool } from "pg";
import { DirectoryHttpHandler, DirectoryTokenVerifier, PostgresDirectoryStore } from "./directory.js";
import { OWNER_SUPERSEDE_CHANNEL, QUEUE_READY_CHANNEL, RedisRelayQueue, startOrphanReaper, verifyRedisNoEviction } from "./redisQueue.js";
import { OrbitRelayServer } from "./server.js";

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export async function startRelay(env: NodeJS.ProcessEnv = process.env) {
  const relayOrigin = required(env, "ORBIT_RELAY_ORIGIN");
  if (new URL(relayOrigin).protocol !== "https:") throw new Error("HTTPS relay origin required");
  const port = Number(env["PORT"] ?? "8443");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid port");
  const [key, cert] = await Promise.all([
    readFile(required(env, "ORBIT_TLS_KEY_FILE")),
    readFile(required(env, "ORBIT_TLS_CERT_FILE")),
  ]);
  const tlsOptions = { key, cert, minVersion: "TLSv1.3" as const };
  createSecureContext(tlsOptions);
  const webRoot = env["ORBIT_WEB_ROOT"];
  const assets = [
    ["/", "index.html", "text/html; charset=utf-8"],
    ["/app.js", "app.js", "text/javascript; charset=utf-8"],
    ["/app.css", "app.css", "text/css; charset=utf-8"],
    ["/theme.js", "theme.js", "text/javascript; charset=utf-8"],
    ["/manifest.webmanifest", "manifest.webmanifest", "application/manifest+json"],
    ["/orbit-dark.png", "orbit-dark.png", "image/png"],
    ["/orbit.png", "orbit.png", "image/png"],
  ] as const;
  const webAssets = webRoot ? new Map(await Promise.all(assets.map(async ([route, file, contentType]) =>
    [route, { body: await readFile(join(webRoot, file)), contentType }] as const))) : undefined;
  const redisUrl = required(env, "ORBIT_REDIS_URL");
  const pgUrl = required(env, "ORBIT_DATABASE_URL");
  const redis = new Redis(redisUrl, {
    lazyConnect: true, enableOfflineQueue: false, connectTimeout: 3000, commandTimeout: 3000,
  });
  const subscriber = redis.duplicate();
  subscriber.on("error", () => { console.error("Relay Redis subscription error"); });
  const db = new Pool({ connectionString: pgUrl, connectionTimeoutMillis: 3000, statement_timeout: 100 });
  // Avoid emitting raw driver errors, which can contain connection details.
  redis.on("error", () => { console.error("Relay Redis connection error"); });
  db.on("error", () => { console.error("Relay directory connection error"); });
  try {
    await redis.connect();
    await verifyRedisNoEviction(redis);
    await db.query("SELECT auth_pub_hash FROM inboxes LIMIT 0");
    const store = new PostgresDirectoryStore({
      query: (sql, params) => db.query(sql, params ? [...params] : undefined),
    });
    const tokenVerifier = new DirectoryTokenVerifier(store);
    const queue = new RedisRelayQueue(redis, { fenceOwners: true });
    await subscriber.connect();
    const server = new OrbitRelayServer({
      relayOrigin, tlsOptions, queue, tokenVerifier, ownerRegistry: queue,
      ...(webAssets ? { webAssets } : {}),
      notifyQueueReady: async (inboxHex) => { await redis.publish(QUEUE_READY_CHANNEL, inboxHex); },
      directoryHandler: new DirectoryHttpHandler({ store, tokenVerifier }),
      lookupOwnerAuthHash: async (inboxHex, deviceId) => {
        const row = await store.getInboxPin(inboxHex);
        return row?.deviceId === deviceId ? Buffer.from(row.authPubHashHex, "hex") : null;
      },
      verifyTlsExporter: (socket, exporter) => socket instanceof TLSSocket &&
        timingSafeEqual(socket.exportKeyingMaterial(32, "EXPORTER-Channel-Binding", Buffer.alloc(0)), exporter),
    });
    subscriber.on("message", (channel, data) => {
      if (channel === OWNER_SUPERSEDE_CHANNEL) {
        const [inbox, sessionId] = data.split(":");
        if (inbox && sessionId) server.handleExternalSupersede(inbox, sessionId);
      } else if (channel === QUEUE_READY_CHANNEL && /^[0-9a-f]{32}$/.test(data)) {
        void server.handleQueueReady(data).catch(() => undefined);
      }
    });
    await subscriber.subscribe(OWNER_SUPERSEDE_CHANNEL, QUEUE_READY_CHANNEL);
    const address = await server.listen(port, env["ORBIT_BIND_HOST"] ?? "0.0.0.0");
    const reaper = startOrphanReaper(queue);
    let stopping: Promise<void> | undefined;
    return {
      port: address.port,
      stop: (drainMs = 15_000) => stopping ??= (async () => {
        try {
          await server.close(drainMs);
        } finally {
          reaper.stop();
          subscriber.disconnect();
          redis.disconnect();
          await db.end();
        }
      })(),
    };
  } catch (error) {
    subscriber.disconnect();
    redis.disconnect();
    await db.end();
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void startRelay().then((relay) => {
    console.info(`Orbit relay listening on port ${String(relay.port)}`);
    const stop = () => {
      void relay.stop().catch(() => {
        console.error("Relay shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }).catch(() => {
    console.error("Relay startup failed. Check TLS material, RAM-only Redis, and directory migrations.");
    process.exitCode = 1;
  });
}
