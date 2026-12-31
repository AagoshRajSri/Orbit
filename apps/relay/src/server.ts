import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import {
  canonicalizeRelayOrigin,
  decodeRelayFrame,
  encodeRelayFrame,
  MAX_WS_BINARY_FRAME_BYTES,
  RELAY_AUTH_MODE,
  RELAY_ERROR_CODE,
  RELAY_OPCODE,
  RELAY_WS_CLOSE,
  RelayFrameError,
} from "@orbit/relay-protocol";
import {
  buildOwnerAuthTranscript,
  InMemoryTokenVerifier,
  type TokenVerifier,
  verifyEd25519Raw,
  verifyPowSolution,
} from "./auth.js";
import { InMemoryRelayQueue, type RelayQueue } from "./queue.js";
import { type DirectoryHttpHandler } from "./directory.js";

export interface RelayServerOptions {
  readonly relayOrigin: string;
  readonly queue?: RelayQueue;
  readonly tokenVerifier?: TokenVerifier;
  readonly lookupOwnerAuthHash?: (inboxHex: string, deviceId: number) => Promise<Uint8Array | null>;
  readonly webAssets?: ReadonlyMap<string, { readonly body: Buffer; readonly contentType: string }>;
  readonly directoryHandler?: DirectoryHttpHandler;
  readonly directTls?: boolean;
  readonly tlsOptions?: { readonly key: string | Buffer; readonly cert: string | Buffer; readonly minVersion?: "TLSv1.3" };
  readonly defaultPowDifficulty?: number;
  readonly sessionTtlMs?: number;
  readonly maxClockSkewMs?: number;
  readonly idleTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly maxConnections?: number;
  readonly nowFn?: () => number;
  readonly ownerRegistry?: {
    replaceOwner(inboxHex: string, sessionId: string): Promise<string | null>;
    refreshOwner(inboxHex: string, sessionId: string): Promise<boolean>;
    releaseOwner(inboxHex: string, sessionId: string): Promise<void>;
  };
  readonly notifyQueueReady?: (inboxHex: string) => Promise<void>;
  readonly connectionsPerMinute?: number;
  readonly sendFramesPerSecond?: number;
  readonly sendBytesPerSecond?: number;
  readonly verifyTlsExporter?: (socket: unknown, claimedExporter: Uint8Array) => boolean;
}

interface OwnerSessionState {
  readonly sessionId: string;
  inboxHex: string;
  readonly ws: WebSocket;
  authenticated: boolean;
  ready: boolean;
  authAttempted: boolean;
  readonly challengeIssuedAtMs: number;
  readonly challengeNonce: Uint8Array;
  readonly serverPowNonce: Uint8Array;
}

interface SendSessionState {
  window: { since: number; frames: number; bytes: number };
  readonly sessionId: string;
  readonly ws: WebSocket;
  readonly serverPowNonce: Uint8Array;
}

const UNKNOWN_OWNER_HASH = randomBytes(32);
const OWNER_FAILURE_FLOOR_MS = 125;

const ZERO_REF_ID = new Uint8Array(16);

export class OrbitRelayServer {
  private readonly lookupOwnerAuthHash: NonNullable<RelayServerOptions["lookupOwnerAuthHash"]>;
  private readonly relayOrigin: string;
  private readonly queue: RelayQueue;
  private readonly tokenVerifier: TokenVerifier;
  private readonly directTls: boolean;
  private readonly defaultPowDifficulty: number;
  private readonly sessionTtlMs: number;
  private readonly maxClockSkewMs: number;
  private readonly idleTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly maxConnections: number;
  private readonly nowFn: () => number;
  private readonly ownerRegistry: RelayServerOptions["ownerRegistry"];
  private readonly notifyQueueReady: RelayServerOptions["notifyQueueReady"];
  private readonly connectionsPerMinute: number;
  private readonly sendFramesPerSecond: number;
  private readonly sendBytesPerSecond: number;
  private readonly peerKey = randomBytes(32);
  private readonly peerWindows = new Map<string, number>();
  private peerWindow = -1;
  private readonly rateLimitCounts = { connection: 0, send: 0 };
  private readonly tcpSockets = new Set<Socket>();
  private readonly ownerCleanup = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;
  private readonly verifyTlsExporter: ((socket: unknown, claimedExporter: Uint8Array) => boolean) | undefined;
  private readonly httpServer: HttpServer | HttpsServer;
  private readonly wss: WebSocketServer;
  private readonly activeOwners = new Map<string, OwnerSessionState>();
  private readonly liveSockets = new Set<WebSocket>();
  private readonly lastActivityBySocket = new Map<WebSocket, number>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private draining = false;


  public constructor(options: RelayServerOptions) {
    this.lookupOwnerAuthHash = options.lookupOwnerAuthHash ?? (() => Promise.resolve(null));
    this.relayOrigin = canonicalizeRelayOrigin(options.relayOrigin);
    this.queue = options.queue ?? new InMemoryRelayQueue();
    this.tokenVerifier = options.tokenVerifier ?? new InMemoryTokenVerifier();
    this.directTls = options.directTls ?? Boolean(options.tlsOptions);
    this.defaultPowDifficulty = options.defaultPowDifficulty ?? 12;
    this.sessionTtlMs = options.sessionTtlMs ?? 3_600_000;
    this.maxClockSkewMs = options.maxClockSkewMs ?? 60_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
    this.pingIntervalMs = options.pingIntervalMs ?? 30_000;
    this.maxConnections = options.maxConnections ?? 10_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.ownerRegistry = options.ownerRegistry;
    this.notifyQueueReady = options.notifyQueueReady;
    this.connectionsPerMinute = options.connectionsPerMinute ?? 300;
    this.sendFramesPerSecond = options.sendFramesPerSecond ?? 120;
    this.sendBytesPerSecond = options.sendBytesPerSecond ?? 8 * 1024 * 1024;
    this.verifyTlsExporter = options.verifyTlsExporter;

    const onHttpRequest = (req: IncomingMessage, res: ServerResponse) => {
      if (this.draining) {
        res.writeHead(503, { Connection: "close" });
        res.end();
        return;
      }
      const asset = req.method === "GET" ? options.webAssets?.get(req.url ?? "/") : undefined;
      if (asset) {
        const wssOrigin = this.relayOrigin.replace(/^https:/, "wss:");
        res.writeHead(200, {
          "Content-Type": asset.contentType,
          "Content-Security-Policy": `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; manifest-src 'self'; media-src blob:; connect-src 'self' ${wssOrigin}; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-store",
        });
        res.end(asset.body);
        return;
      }
      if (options.directoryHandler) {
        void options.directoryHandler.handle(req, res).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end();
          }
        }).catch(() => {
          if (!res.headersSent) res.writeHead(503);
          res.end();
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    this.httpServer = options.tlsOptions
      ? createHttpsServer(options.tlsOptions, onHttpRequest)
      : createHttpServer(onHttpRequest);

    this.httpServer.on("connection", (socket: Socket) => {
      if (this.draining || !this.admitPeer(socket.remoteAddress)) {
        socket.destroy();
        return;
      }
      this.tcpSockets.add(socket);
      socket.once("close", () => { this.tcpSockets.delete(socket); });
    });
    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_WS_BINARY_FRAME_BYTES,
    });

    this.wss.on("connection", (ws, req) => {
      if (this.draining) {
        ws.close(1012, "Restarting");
        return;
      }
      if (this.liveSockets.size >= this.maxConnections) {
        ws.close(1013, "Max connections reached");
        return;
      }
      this.liveSockets.add(ws);
      this.lastActivityBySocket.set(ws, this.nowFn());
      ws.on("message", () => {
        this.lastActivityBySocket.set(ws, this.nowFn());
      });
      ws.on("close", () => {
        this.lastActivityBySocket.delete(ws);
      });
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (urlPath === "/v1/ws/owner") {
        this.handleOwnerConnection(ws, req.socket);
      } else if (urlPath === "/v1/ws/send") {
        this.handleSendConnection(ws);
      } else {
        ws.close(1008, "Unknown relay endpoint");
      }
    });

    if (this.pingIntervalMs > 0) {
      this.idleTimer = setInterval(() => {
        this.sweepIdleAndPing();
        if (this.ownerRegistry) {
          const registry = this.ownerRegistry;
          for (const [inbox, owner] of this.activeOwners) {
            void registry.refreshOwner(inbox, owner.sessionId).then(async (current) => {
              if (current) await this.flushInboxToOwner(inbox, owner);
              else this.handleExternalSupersede(inbox, owner.sessionId);
            }).catch(() => undefined);
          }
        }
      }, Math.min(this.pingIntervalMs, this.idleTimeoutMs));
      this.idleTimer.unref();
    }
  }

  public sweepIdleAndPing(): number {
    const now = this.nowFn();
    let closed = 0;
    for (const ws of this.liveSockets) {
      const last = this.lastActivityBySocket.get(ws) ?? now;
      if (now - last > this.idleTimeoutMs) {
        ws.close(1001, "Idle timeout");
        closed += 1;
      } else if (ws.readyState === ws.OPEN) {
        this.sendFrame(ws, encodeRelayFrame({ opcode: RELAY_OPCODE.PING, requestId: 0, tsMs: now }));
      }
    }
    return closed;
  }

  public async listen(port = 0, host = "127.0.0.1"): Promise<{ readonly port: number; readonly host: string }> {
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(port, host, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });
    const addr = this.httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected server address");
    }
    return { port: addr.port, host: addr.address };
  }

  public close(drainMs = 0): Promise<void> {
    this.draining = true;
    this.closing ??= this.finishClose(drainMs);
    return this.closing;
  }

  private async finishClose(drainMs: number): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    const deadline = performance.now() + drainMs;
    while (this.liveSockets.size && performance.now() < deadline - 1000) {
      await delay(Math.min(25, deadline - 1000 - performance.now()));
    }
    for (const ws of this.liveSockets) ws.close(1001, "Server shutting down");
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        for (const socket of this.tcpSockets) socket.destroy();
      }, Math.max(0, Math.min(1000, deadline - performance.now())));
      this.wss.close(() => {
        this.httpServer.close(() => {
          clearTimeout(timeout);
          resolve();
        });
      });
    });
    await Promise.allSettled(this.ownerCleanup);
  }

  public handleExternalSupersede(inboxHex: string, displacedSessionId: string): void {
    const existing = this.activeOwners.get(inboxHex);
    if (existing?.sessionId !== displacedSessionId) return;
    this.activeOwners.delete(inboxHex);
    existing.ws.close(RELAY_WS_CLOSE.SUPERSEDED, "SUPERSEDED");
  }

  public async handleQueueReady(inboxHex: string): Promise<void> {
    const owner = this.activeOwners.get(inboxHex);
    if (owner) await this.flushInboxToOwner(inboxHex, owner);
  }

  public getRateLimitCounts(): Readonly<{ connection: number; send: number }> {
    return { ...this.rateLimitCounts };
  }

  private admitPeer(address: string | undefined): boolean {
    const window = Math.floor(this.nowFn() / 60_000);
    if (this.peerWindow !== window) {
      this.peerWindow = window;
      this.peerWindows.clear();
    }
    const tag = createHmac("sha256", this.peerKey).update(address ?? "").digest("hex");
    const count = this.peerWindows.get(tag);
    if ((count === undefined && this.peerWindows.size >= 8192) ||
        (count ?? 0) >= this.connectionsPerMinute) {
      this.rateLimitCounts.connection += 1;
      return false;
    }
    this.peerWindows.set(tag, (count ?? 0) + 1);
    return true;
  }

  public getRelayQueue(): RelayQueue {
    return this.queue;
  }

  private accepting(ws: WebSocket): boolean {
    return !this.draining && ws.readyState === ws.OPEN;
  }

  private sendFrame(ws: WebSocket, bytes: Uint8Array): void {
    if (ws.readyState === ws.OPEN) {
      ws.send(bytes);
    }
  }

  private sendError(ws: WebSocket, requestId: number, errorCode: number, refId: Uint8Array = ZERO_REF_ID, retryAfterMs = 0): void {
    this.sendFrame(
      ws,
      encodeRelayFrame({
        opcode: RELAY_OPCODE.ERROR,
        requestId,
        errorCode,
        refId,
        retryAfterMs,
      })
    );
  }

  private handleOwnerConnection(ws: WebSocket, rawSocket: unknown): void {
    const session: OwnerSessionState = {
      sessionId: randomUUID(),
      inboxHex: "",
      ws,
      authenticated: false,
      ready: false,
      authAttempted: false,
      challengeIssuedAtMs: this.nowFn(),
      challengeNonce: new Uint8Array(randomBytes(32)),
      serverPowNonce: new Uint8Array(randomBytes(16)),
    };

    this.sendFrame(
      ws,
      encodeRelayFrame({
        opcode: RELAY_OPCODE.AUTH_CHALLENGE,
        requestId: 0,
        relayOrigin: this.relayOrigin,
        nonce: session.challengeNonce,
        serverPowNonce: session.serverPowNonce,
        serverTsMs: session.challengeIssuedAtMs,
        defaultPowDifficulty: this.defaultPowDifficulty,
      })
    );

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      void this.onOwnerMessage(session, rawSocket, data, isBinary).catch(() => { ws.close(1011); });
    });

    ws.on("close", () => {
      this.liveSockets.delete(ws);
      if (session.authenticated && session.inboxHex) {
        const current = this.activeOwners.get(session.inboxHex);
        if (current?.sessionId === session.sessionId) {
          this.activeOwners.delete(session.inboxHex);
        }
        const cleanup = (async () => {
          await this.queue.reclaimSession(session.inboxHex, session.sessionId);
          await this.ownerRegistry?.releaseOwner(session.inboxHex, session.sessionId);
          await this.notifyQueueReady?.(session.inboxHex);
        })().catch(() => undefined);
        this.ownerCleanup.add(cleanup);
        void cleanup.finally(() => { this.ownerCleanup.delete(cleanup); });
      }
    });
  }

  private async onOwnerMessage(
    session: OwnerSessionState,
    rawSocket: unknown,
    data: Buffer | ArrayBuffer | Buffer[],
    isBinary: boolean
  ): Promise<void> {
    if (!isBinary) {
      this.sendError(session.ws, 0, RELAY_ERROR_CODE.BAD_FRAME);
      return;
    }
    const rawBytes = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data);

    let frame;
    try {
      frame = decodeRelayFrame(rawBytes);
    } catch (err) {
      if (err instanceof RelayFrameError && err.code === "UNSUPPORTED_VERSION") {
        this.sendError(session.ws, 0, RELAY_ERROR_CODE.UNSUPPORTED_VERSION);
        session.ws.close(RELAY_WS_CLOSE.UNSUPPORTED_VERSION, "UNSUPPORTED_VERSION");
        return;
      }
      this.sendError(session.ws, 0, RELAY_ERROR_CODE.BAD_FRAME);
      return;
    }

    if (frame.opcode === RELAY_OPCODE.PING) {
      this.sendFrame(
        session.ws,
        encodeRelayFrame({ opcode: RELAY_OPCODE.PONG, requestId: frame.requestId, tsMs: this.nowFn() })
      );
      return;
    }

    if (!session.authenticated) {
      if (frame.opcode !== RELAY_OPCODE.AUTH_RESPONSE || session.authAttempted) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      session.authAttempted = true;
      const startedAt = performance.now();
      const nowMs = this.nowFn();
      const transcript = buildOwnerAuthTranscript({
        dialedOrigin: this.relayOrigin,
        nonce: session.challengeNonce,
        serverTsMs: session.challengeIssuedAtMs,
        inboxId: frame.inboxId,
        deviceId: frame.deviceId,
        clientTsMs: frame.clientTsMs,
        hasTlsExporter: frame.hasTlsExporter,
        tlsExporter: frame.tlsExporter,
      });
      const inboxHex = Buffer.from(frame.inboxId).toString("hex");
      const registered = await this.lookupOwnerAuthHash(inboxHex, frame.deviceId).catch(() => null);
      const pinned = registered?.length === 32 ? registered : null;
      const pubHash = createHash("sha256").update(frame.authPub).digest();
      const pinMatches = timingSafeEqual(pubHash, pinned ?? UNKNOWN_OWNER_HASH);
      const signatureValid = verifyEd25519Raw(frame.authPub, transcript, frame.authSig);
      const exporterValid = !frame.hasTlsExporter ||
        (this.directTls && this.verifyTlsExporter?.(rawSocket, frame.tlsExporter) === true);
      const challengeAge = nowMs - session.challengeIssuedAtMs;
      if (!pinned || !pinMatches || !signatureValid || !exporterValid ||
          challengeAge < 0 || challengeAge > this.maxClockSkewMs ||
          Math.abs(nowMs - frame.clientTsMs) > this.maxClockSkewMs) {
        await delay(Math.max(0, OWNER_FAILURE_FLOOR_MS - (performance.now() - startedAt)));
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      if (!this.accepting(session.ws)) return;

      const previous = await this.ownerRegistry?.replaceOwner(inboxHex, session.sessionId);
      if (previous) await this.queue.reclaimSession(inboxHex, previous);
      if (!this.accepting(session.ws)) {
        await this.ownerRegistry?.releaseOwner(inboxHex, session.sessionId);
        return;
      }
      if (this.ownerRegistry && !await this.ownerRegistry.refreshOwner(inboxHex, session.sessionId)) {
        session.ws.close(RELAY_WS_CLOSE.SUPERSEDED, "SUPERSEDED");
        return;
      }
      const prior = this.activeOwners.get(inboxHex);
      session.inboxHex = inboxHex;
      session.authenticated = true;
      this.activeOwners.set(inboxHex, session);
      if (prior && prior.sessionId !== session.sessionId) {
        prior.ws.close(RELAY_WS_CLOSE.SUPERSEDED, "SUPERSEDED");
        await this.queue.reclaimSession(inboxHex, prior.sessionId);
      }
      if (this.activeOwners.get(inboxHex) !== session) return;

      const stats = await this.queue.getInboxStats(inboxHex);
      if (this.activeOwners.get(inboxHex) !== session) return;
      if (this.ownerRegistry && !await this.ownerRegistry.refreshOwner(inboxHex, session.sessionId)) {
        this.handleExternalSupersede(inboxHex, session.sessionId);
        return;
      }
      if (this.activeOwners.get(inboxHex) !== session) return;
      session.ready = true;
      this.sendFrame(
        session.ws,
        encodeRelayFrame({
          opcode: RELAY_OPCODE.AUTH_OK,
          requestId: frame.requestId,
          sessionTtlMs: this.sessionTtlMs,
          activeQueueCount: stats.count,
          activeQueueBytes: stats.bytes,
        })
      );
      await this.flushInboxToOwner(inboxHex, session);
      return;
    }

    if (frame.opcode === RELAY_OPCODE.PONG) return;

    if (frame.opcode === RELAY_OPCODE.DELIVER_ACK && this.activeOwners.get(session.inboxHex) === session) {
      const deliveryIdHex = Buffer.from(frame.deliveryId).toString("hex");
      const acked = await this.queue.ack(session.inboxHex, deliveryIdHex, session.sessionId);
      if (acked) {
        await this.flushInboxToOwner(session.inboxHex, session);
      }
      return;
    }

    this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.BAD_FRAME);
  }

  private async flushInboxToOwner(inboxHex: string, owner: OwnerSessionState): Promise<void> {
    if (!owner.ready || this.activeOwners.get(inboxHex) !== owner || owner.ws.readyState !== owner.ws.OPEN) return;
    const batch = await this.queue.claimBatch(inboxHex, owner.sessionId, 64, this.nowFn());
    for (const item of batch) {
      this.sendFrame(
        owner.ws,
        encodeRelayFrame({
          opcode: RELAY_OPCODE.DELIVER,
          requestId: 0,
          deliveryId: Buffer.from(item.deliveryIdHex, "hex"),
          relayTsBucket: Math.floor(item.enqueuedAtMs / 3_600_000) * 3_600_000,
          cryptoVersion: item.cryptoVersion,
          sealedPayload: item.sealedPayload,
        })
      );
    }
  }

  private handleSendConnection(ws: WebSocket): void {
    const session: SendSessionState = {
      window: { since: this.nowFn(), frames: 0, bytes: 0 },
      sessionId: randomUUID(),
      ws,
      serverPowNonce: new Uint8Array(randomBytes(16)),
    };

    this.sendFrame(
      ws,
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND_CHALLENGE,
        requestId: 0,
        relayOrigin: this.relayOrigin,
        serverPowNonce: session.serverPowNonce,
        serverTsMs: this.nowFn(),
        defaultPowDifficulty: this.defaultPowDifficulty,
      })
    );

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      void this.onSendMessage(session, data, isBinary).catch(() => { ws.close(1011); });
    });

    ws.on("close", () => {
      this.liveSockets.delete(ws);
    });
  }

  private async onSendMessage(
    session: SendSessionState,
    data: Buffer | ArrayBuffer | Buffer[],
    isBinary: boolean
  ): Promise<void> {
    if (!isBinary) {
      this.sendError(session.ws, 0, RELAY_ERROR_CODE.BAD_FRAME);
      return;
    }
    const rawBytes = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data);

    let frame;
    try {
      frame = decodeRelayFrame(rawBytes);
    } catch (err) {
      if (err instanceof RelayFrameError && err.code === "UNSUPPORTED_VERSION") {
        this.sendError(session.ws, 0, RELAY_ERROR_CODE.UNSUPPORTED_VERSION);
        session.ws.close(RELAY_WS_CLOSE.UNSUPPORTED_VERSION, "UNSUPPORTED_VERSION");
        return;
      }
      if (err instanceof RelayFrameError && err.code === "PAYLOAD_TOO_LARGE") {
        this.sendError(session.ws, 0, RELAY_ERROR_CODE.PAYLOAD_TOO_LARGE);
        return;
      }
      this.sendError(session.ws, 0, RELAY_ERROR_CODE.BAD_FRAME);
      return;
    }

    if (frame.opcode === RELAY_OPCODE.PING) {
      this.sendFrame(
        session.ws,
        encodeRelayFrame({ opcode: RELAY_OPCODE.PONG, requestId: frame.requestId, tsMs: this.nowFn() })
      );
      return;
    }

    // Anonymous SEND sessions can NEVER read or ack any queue or authenticate as OWNER
    if (frame.opcode !== RELAY_OPCODE.SEND) {
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
      return;
    }

    if (!this.accepting(session.ws)) {
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.RETRY_LATER, frame.envelopeId, 5000);
      return;
    }

    const nowMs = this.nowFn();
    if (nowMs - session.window.since >= 1000) session.window = { since: nowMs, frames: 0, bytes: 0 };
    session.window.frames += 1;
    session.window.bytes += frame.sealedPayload.byteLength;
    if (session.window.frames > this.sendFramesPerSecond || session.window.bytes > this.sendBytesPerSecond) {
      this.rateLimitCounts.send += 1;
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.RATE_LIMITED, frame.envelopeId, 1000);
      return;
    }
    const destInboxHex = Buffer.from(frame.destInboxId).toString("hex");
    const tokenOk = await this.tokenVerifier.verifyToken(destInboxHex, frame.authMode, frame.token, nowMs);
    if (!tokenOk) {
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.INVALID_TOKEN, frame.envelopeId);
      return;
    }

    if (frame.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
      if (
        frame.powEpochBucket === undefined ||
        frame.powNonce === undefined ||
        !verifyPowSolution({
          serverPowNonce: session.serverPowNonce,
          destInboxId: frame.destInboxId,
          powEpochBucket: frame.powEpochBucket,
          powNonce: frame.powNonce,
          difficulty: this.defaultPowDifficulty,
          nowMs,
        })
      ) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.POW_REQUIRED, frame.envelopeId);
        return;
      }
    }

    if (!this.accepting(session.ws)) {
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.RETRY_LATER, frame.envelopeId, 5000);
      return;
    }
    const enq = await this.queue.enqueue({
      envelopeIdHex: Buffer.from(frame.envelopeId).toString("hex"),
      destInboxHex,
      authMode: frame.authMode,
      cryptoVersion: frame.cryptoVersion,
      sealedPayload: frame.sealedPayload,
      nowMs,
    });

    if (!enq.ok) {
      this.sendError(session.ws, frame.requestId, enq.errorCode, frame.envelopeId, enq.retryAfterMs);
      return;
    }

    this.sendFrame(
      session.ws,
      encodeRelayFrame({
        opcode: RELAY_OPCODE.RELAY_ACCEPT_ACK,
        requestId: frame.requestId,
        envelopeId: frame.envelopeId,
        status: enq.status === "duplicate" ? 2 : 1,
      })
    );

    await this.handleQueueReady(destInboxHex);
    await this.notifyQueueReady?.(destInboxHex);
  }
}

