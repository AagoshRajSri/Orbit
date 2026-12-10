import { randomBytes } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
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
  readonly directoryHandler?: DirectoryHttpHandler;
  readonly directTls?: boolean;
  readonly tlsOptions?: { readonly key: string | Buffer; readonly cert: string | Buffer };
  readonly defaultPowDifficulty?: number;
  readonly sessionTtlMs?: number;
  readonly maxClockSkewMs?: number;
  readonly idleTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly maxConnections?: number;
  readonly nowFn?: () => number;
  readonly onOwnerSupersedePublish?: (inboxHex: string, newSessionId: string) => void;
  readonly verifyTlsExporter?: (socket: unknown, claimedExporter: Uint8Array) => boolean;
}

interface OwnerSessionState {
  readonly sessionId: string;
  readonly inboxHex: string;
  readonly ws: WebSocket;
  authenticated: boolean;
  readonly challengeNonce: Uint8Array;
  readonly serverPowNonce: Uint8Array;
}

interface SendSessionState {
  readonly sessionId: string;
  readonly ws: WebSocket;
  readonly serverPowNonce: Uint8Array;
}

const ZERO_REF_ID = new Uint8Array(16);

export class OrbitRelayServer {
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
  private readonly onOwnerSupersedePublish: ((inboxHex: string, newSessionId: string) => void) | undefined;
  private readonly verifyTlsExporter: ((socket: unknown, claimedExporter: Uint8Array) => boolean) | undefined;
  private readonly httpServer: HttpServer | HttpsServer;
  private readonly wss: WebSocketServer;
  private readonly activeOwners = new Map<string, OwnerSessionState>();
  private readonly liveSockets = new Set<WebSocket>();
  private readonly lastActivityBySocket = new Map<WebSocket, number>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private draining = false;
  private seq = 0;

  public constructor(options: RelayServerOptions) {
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
    this.onOwnerSupersedePublish = options.onOwnerSupersedePublish;
    this.verifyTlsExporter = options.verifyTlsExporter;

    const onHttpRequest = (req: IncomingMessage, res: ServerResponse) => {
      if (options.directoryHandler) {
        void options.directoryHandler.handle(req, res).then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404);
            res.end();
          }
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    };

    this.httpServer = options.tlsOptions
      ? createHttpsServer(options.tlsOptions, onHttpRequest)
      : createHttpServer(onHttpRequest);

    this.wss = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_WS_BINARY_FRAME_BYTES,
    });

    this.wss.on("connection", (ws, req) => {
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
    await new Promise<void>((resolve) => {
      this.httpServer.listen(port, host, () => {
        resolve();
      });
    });
    const addr = this.httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected server address");
    }
    return { port: addr.port, host: addr.address };
  }

  public async close(): Promise<void> {
    this.draining = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    for (const ws of this.liveSockets) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // ignore close error
      }
    }
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.httpServer.close(() => {
          resolve();
        });
      });
    });
  }

  public async handleExternalSupersede(inboxHex: string, newSessionId: string): Promise<void> {
    const existing = this.activeOwners.get(inboxHex);
    if (existing && existing.sessionId !== newSessionId) {
      this.activeOwners.delete(inboxHex);
      await this.queue.reclaimSession(inboxHex, existing.sessionId);
      existing.ws.close(RELAY_WS_CLOSE.SUPERSEDED, "SUPERSEDED");
    }
  }

  public getRelayQueue(): RelayQueue {
    return this.queue;
  }

  private nextSessionId(): string {
    this.seq += 1;
    return `sess-${String(this.seq)}`;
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
      sessionId: this.nextSessionId(),
      inboxHex: "",
      ws,
      authenticated: false,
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
        serverTsMs: this.nowFn(),
        defaultPowDifficulty: this.defaultPowDifficulty,
      })
    );

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      void this.onOwnerMessage(session, rawSocket, data, isBinary);
    });

    ws.on("close", () => {
      this.liveSockets.delete(ws);
      if (session.authenticated && session.inboxHex) {
        const current = this.activeOwners.get(session.inboxHex);
        if (current?.sessionId === session.sessionId) {
          this.activeOwners.delete(session.inboxHex);
        }
        void this.queue.reclaimSession(session.inboxHex, session.sessionId);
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
      if (frame.opcode !== RELAY_OPCODE.AUTH_RESPONSE) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      if (frame.hasTlsExporter && !this.directTls) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      if (frame.hasTlsExporter && this.verifyTlsExporter && !this.verifyTlsExporter(rawSocket, frame.tlsExporter)) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      const nowMs = this.nowFn();
      if (Math.abs(nowMs - frame.clientTsMs) > this.maxClockSkewMs) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }
      const transcript = buildOwnerAuthTranscript({
        dialedOrigin: this.relayOrigin,
        nonce: session.challengeNonce,
        inboxId: frame.inboxId,
        deviceId: frame.deviceId,
        clientTsMs: frame.clientTsMs,
        hasTlsExporter: frame.hasTlsExporter,
        tlsExporter: frame.tlsExporter,
      });
      if (!verifyEd25519Raw(frame.authPub, transcript, frame.authSig)) {
        this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.UNAUTHORIZED);
        return;
      }

      const inboxHex = Buffer.from(frame.inboxId).toString("hex");
      const prior = this.activeOwners.get(inboxHex);
      if (prior && prior.sessionId !== session.sessionId) {
        this.activeOwners.delete(inboxHex);
        await this.queue.reclaimSession(inboxHex, prior.sessionId);
        prior.ws.close(RELAY_WS_CLOSE.SUPERSEDED, "SUPERSEDED");
      }

      const mutableSession = session as { inboxHex: string; authenticated: boolean };
      mutableSession.inboxHex = inboxHex;
      mutableSession.authenticated = true;
      this.activeOwners.set(inboxHex, session);
      this.onOwnerSupersedePublish?.(inboxHex, session.sessionId);

      const stats = await this.queue.getInboxStats(inboxHex);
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

    if (frame.opcode === RELAY_OPCODE.DELIVER_ACK) {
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
    if (!owner.authenticated || owner.ws.readyState !== owner.ws.OPEN) return;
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
      sessionId: this.nextSessionId(),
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
      void this.onSendMessage(session, data, isBinary);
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

    if (this.draining) {
      this.sendError(session.ws, frame.requestId, RELAY_ERROR_CODE.RETRY_LATER, frame.envelopeId, 5000);
      return;
    }

    const nowMs = this.nowFn();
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

    const activeOwner = this.activeOwners.get(destInboxHex);
    if (activeOwner) {
      await this.flushInboxToOwner(destInboxHex, activeOwner);
    }
  }
}

