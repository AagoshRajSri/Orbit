export const RELAY_PROTOCOL_SCAFFOLD_STAGE = "p0-scaffold" as const;
export const RELAY_PROTOCOL_VERSION = 0x01;
export const RELAY_FLAG_OPTIONAL_SEND_JITTER_HINT = 0x01;
export const MAX_SEALED_PAYLOAD_BYTES = 70_656;
export const MAX_WS_BINARY_FRAME_BYTES = 73_728;

export const RELAY_OPCODE = {
  AUTH_CHALLENGE: 0x01,
  AUTH_RESPONSE: 0x02,
  AUTH_OK: 0x03,
  SEND_CHALLENGE: 0x04,
  SEND: 0x10,
  RELAY_ACCEPT_ACK: 0x11,
  DELIVER: 0x12,
  DELIVER_ACK: 0x13,
  PING: 0x20,
  PONG: 0x21,
  ERROR: 0x7f,
} as const;

export type RelayOpcode = (typeof RELAY_OPCODE)[keyof typeof RELAY_OPCODE];

export const RELAY_ERROR_CODE = {
  BAD_FRAME: 0x0001,
  UNAUTHORIZED: 0x0002,
  INVALID_TOKEN: 0x0003,
  POW_REQUIRED: 0x0004,
  QUEUE_FULL: 0x0005,
  RETRY_LATER: 0x0006,
  PAYLOAD_TOO_LARGE: 0x0007,
  RATE_LIMITED: 0x0008,
  SUPERSEDED: 0x0009,
  UNSUPPORTED_VERSION: 0x000a,
} as const;

export type RelayErrorCode = (typeof RELAY_ERROR_CODE)[keyof typeof RELAY_ERROR_CODE];

export const RELAY_WS_CLOSE = {
  SUPERSEDED: 4001,
  UNSUPPORTED_VERSION: 4002,
} as const;

export const RELAY_AUTH_MODE = {
  DELIVERY_TOKEN: 0x01,
  REQUEST_TOKEN_AND_POW: 0x02,
} as const;

export class RelayFrameError extends Error {
  public readonly code: "BAD_FRAME" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_VERSION";

  public constructor(code: "BAD_FRAME" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_VERSION", message: string) {
    super(`${code}: ${message}`);
    this.name = "RelayFrameError";
    this.code = code;
  }
}

export type RelayFrame =
  | {
      readonly opcode: typeof RELAY_OPCODE.AUTH_CHALLENGE;
      readonly flags?: number;
      readonly requestId: number;
      readonly relayOrigin: string;
      readonly nonce: Uint8Array;
      readonly serverPowNonce: Uint8Array;
      readonly serverTsMs: number;
      readonly defaultPowDifficulty: number;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.AUTH_RESPONSE;
      readonly flags?: number;
      readonly requestId: number;
      readonly inboxId: Uint8Array;
      readonly deviceId: number;
      readonly clientTsMs: number;
      readonly hasTlsExporter: boolean;
      readonly tlsExporter: Uint8Array;
      readonly authPub: Uint8Array;
      readonly authSig: Uint8Array;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.AUTH_OK;
      readonly flags?: number;
      readonly requestId: number;
      readonly sessionTtlMs: number;
      readonly activeQueueCount: number;
      readonly activeQueueBytes: number;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.SEND_CHALLENGE;
      readonly flags?: number;
      readonly requestId: number;
      readonly relayOrigin: string;
      readonly serverPowNonce: Uint8Array;
      readonly serverTsMs: number;
      readonly defaultPowDifficulty: number;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.SEND;
      readonly flags?: number;
      readonly requestId: number;
      readonly envelopeId: Uint8Array;
      readonly destInboxId: Uint8Array;
      readonly cryptoVersion: number;
      readonly authMode: 0x01 | 0x02;
      readonly token: Uint8Array;
      readonly powEpochBucket?: number | undefined;
      readonly powNonce?: bigint | undefined;
      readonly sealedPayload: Uint8Array;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.RELAY_ACCEPT_ACK;
      readonly flags?: number;
      readonly requestId: number;
      readonly envelopeId: Uint8Array;
      readonly status: number;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.DELIVER;
      readonly flags?: number;
      readonly requestId: number;
      readonly deliveryId: Uint8Array;
      readonly relayTsBucket: number;
      readonly cryptoVersion: number;
      readonly sealedPayload: Uint8Array;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.DELIVER_ACK;
      readonly flags?: number;
      readonly requestId: number;
      readonly deliveryId: Uint8Array;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.PING | typeof RELAY_OPCODE.PONG;
      readonly flags?: number;
      readonly requestId: number;
      readonly tsMs: number;
    }
  | {
      readonly opcode: typeof RELAY_OPCODE.ERROR;
      readonly flags?: number;
      readonly requestId: number;
      readonly errorCode: number;
      readonly refId: Uint8Array;
      readonly retryAfterMs: number;
    };

const UTF8_ENC = new TextEncoder();
const UTF8_DEC = new TextDecoder("utf-8", { fatal: true });

export function canonicalizeRelayOrigin(rawOrigin: string): string {
  let url: URL;
  try {
    url = new URL(rawOrigin.trim());
  } catch {
    throw new RelayFrameError("BAD_FRAME", "Malformed relay origin URL");
  }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "wss" && scheme !== "ws" && scheme !== "https" && scheme !== "http") {
    throw new RelayFrameError("BAD_FRAME", `Unsupported relay origin scheme ${scheme}`);
  }
  const host = url.hostname.toLowerCase();
  const defaultPort = scheme === "wss" || scheme === "https" ? "443" : "80";
  const port = url.port || defaultPort;
  return `${scheme}://${host}:${port}`;
}

class Writer {
  private readonly chunks: Uint8Array[] = [];
  private len = 0;

  public u8(v: number): this {
    const b = new Uint8Array(1);
    b[0] = v & 0xff;
    this.chunks.push(b);
    this.len += 1;
    return this;
  }

  public u16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, false);
    this.chunks.push(b);
    this.len += 2;
    return this;
  }

  public u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, false);
    this.chunks.push(b);
    this.len += 4;
    return this;
  }

  public u64(v: number | bigint): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, typeof v === "bigint" ? v : BigInt(Math.trunc(v)), false);
    this.chunks.push(b);
    this.len += 8;
    return this;
  }

  public fixed(bytes: Uint8Array, expected: number, label: string): this {
    if (bytes.length !== expected) {
      throw new RelayFrameError("BAD_FRAME", `${label} must be ${String(expected)} bytes`);
    }
    this.chunks.push(bytes.slice());
    this.len += bytes.length;
    return this;
  }

  public varU16(bytes: Uint8Array): this {
    this.u16(bytes.length);
    this.chunks.push(bytes.slice());
    this.len += bytes.length;
    return this;
  }

  public varU32(bytes: Uint8Array, maxLen: number): this {
    if (bytes.length > maxLen) {
      throw new RelayFrameError("PAYLOAD_TOO_LARGE", `Payload ${String(bytes.length)} > ${String(maxLen)}`);
    }
    this.u32(bytes.length);
    this.chunks.push(bytes.slice());
    this.len += bytes.length;
    return this;
  }

  public done(): Uint8Array {
    if (this.len > MAX_WS_BINARY_FRAME_BYTES) {
      throw new RelayFrameError("PAYLOAD_TOO_LARGE", `Frame ${String(this.len)} > ${String(MAX_WS_BINARY_FRAME_BYTES)}`);
    }
    const out = new Uint8Array(this.len);
    let off = 0;
    for (const c of this.chunks) {
      out.set(c, off);
      off += c.length;
    }
    return out;
  }
}

export function buildOwnerAuthTranscript(options: {
  readonly dialedOrigin: string;
  readonly nonce: Uint8Array;
  readonly inboxId: Uint8Array;
  readonly deviceId: number;
  readonly serverTsMs: number;
  readonly clientTsMs: number;
  readonly hasTlsExporter: boolean;
  readonly tlsExporter: Uint8Array;
}): Uint8Array {
  const encoder = new TextEncoder();
  return new Writer()
    .varU16(encoder.encode("Orbit-Relay-AuthSig-v1"))
    .varU16(encoder.encode(canonicalizeRelayOrigin(options.dialedOrigin)))
    .u8(options.hasTlsExporter ? 1 : 0)
    .fixed(options.tlsExporter, 32, "TLS exporter")
    .fixed(options.inboxId, 16, "inbox ID")
    .u32(options.deviceId)
    .fixed(options.nonce, 32, "owner challenge nonce")
    .u64(options.serverTsMs)
    .u64(options.clientTsMs)
    .done();
}

class Reader {
  private readonly view: DataView;
  private off = 0;

  public constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  private need(n: number): void {
    if (n < 0 || this.off + n > this.buf.length) {
      throw new RelayFrameError("BAD_FRAME", "Unexpected EOF");
    }
  }

  public u8(): number {
    this.need(1);
    return this.view.getUint8(this.off++);
  }

  public u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.off, false);
    this.off += 2;
    return v;
  }

  public u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.off, false);
    this.off += 4;
    return v;
  }

  public u64Num(): number {
    this.need(8);
    const v = this.view.getBigUint64(this.off, false);
    this.off += 8;
    return Number(v);
  }

  public u64Big(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.off, false);
    this.off += 8;
    return v;
  }

  public fixed(n: number): Uint8Array {
    this.need(n);
    const out = this.buf.slice(this.off, this.off + n);
    this.off += n;
    return out;
  }

  public varU16(maxLen: number): Uint8Array {
    const n = this.u16();
    if (n > maxLen) throw new RelayFrameError("BAD_FRAME", "varU16 exceeds cap");
    return this.fixed(n);
  }

  public varU32(maxLen: number): Uint8Array {
    const n = this.u32();
    if (n > maxLen) throw new RelayFrameError("PAYLOAD_TOO_LARGE", "varU32 exceeds cap");
    return this.fixed(n);
  }

  public assertEnd(): void {
    if (this.off !== this.buf.length) {
      throw new RelayFrameError("BAD_FRAME", "Trailing bytes in frame");
    }
  }
}

export function encodeRelayFrame(frame: RelayFrame): Uint8Array {
  const flags = frame.flags ?? 0;
  if ((flags & ~RELAY_FLAG_OPTIONAL_SEND_JITTER_HINT) !== 0) {
    throw new RelayFrameError("BAD_FRAME", `Unknown frame flags 0x${flags.toString(16)}`);
  }
  const w = new Writer().u8(RELAY_PROTOCOL_VERSION).u8(frame.opcode).u8(flags).u8(0x00).u32(frame.requestId);

  switch (frame.opcode) {
    case RELAY_OPCODE.AUTH_CHALLENGE: {
      const originBytes = UTF8_ENC.encode(canonicalizeRelayOrigin(frame.relayOrigin));
      return w
        .varU16(originBytes)
        .fixed(frame.nonce, 32, "nonce")
        .fixed(frame.serverPowNonce, 16, "serverPowNonce")
        .u64(frame.serverTsMs)
        .u8(frame.defaultPowDifficulty)
        .done();
    }
    case RELAY_OPCODE.AUTH_RESPONSE:
      return w
        .fixed(frame.inboxId, 16, "inboxId")
        .u32(frame.deviceId)
        .u64(frame.clientTsMs)
        .u8(frame.hasTlsExporter ? 1 : 0)
        .fixed(frame.tlsExporter, 32, "tlsExporter")
        .fixed(frame.authPub, 32, "authPub")
        .fixed(frame.authSig, 64, "authSig")
        .done();
    case RELAY_OPCODE.AUTH_OK:
      return w.u32(frame.sessionTtlMs).u32(frame.activeQueueCount).u64(frame.activeQueueBytes).done();
    case RELAY_OPCODE.SEND_CHALLENGE: {
      const originBytes = UTF8_ENC.encode(canonicalizeRelayOrigin(frame.relayOrigin));
      return w
        .varU16(originBytes)
        .fixed(frame.serverPowNonce, 16, "serverPowNonce")
        .u64(frame.serverTsMs)
        .u8(frame.defaultPowDifficulty)
        .done();
    }
    case RELAY_OPCODE.SEND:
      w.fixed(frame.envelopeId, 16, "envelopeId")
        .fixed(frame.destInboxId, 16, "destInboxId")
        .u8(frame.cryptoVersion)
        .u8(frame.authMode)
        .fixed(frame.token, 32, "token");
      if (frame.authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
        w.u64(frame.powEpochBucket ?? 0).u64(frame.powNonce ?? 0n);
      }
      return w.varU32(frame.sealedPayload, MAX_SEALED_PAYLOAD_BYTES).done();
    case RELAY_OPCODE.RELAY_ACCEPT_ACK:
      return w.fixed(frame.envelopeId, 16, "envelopeId").u8(frame.status).done();
    case RELAY_OPCODE.DELIVER:
      return w
        .fixed(frame.deliveryId, 16, "deliveryId")
        .u64(frame.relayTsBucket)
        .u8(frame.cryptoVersion)
        .varU32(frame.sealedPayload, MAX_SEALED_PAYLOAD_BYTES)
        .done();
    case RELAY_OPCODE.DELIVER_ACK:
      return w.fixed(frame.deliveryId, 16, "deliveryId").done();
    case RELAY_OPCODE.PING:
    case RELAY_OPCODE.PONG:
      return w.u64(frame.tsMs).done();
    case RELAY_OPCODE.ERROR:
      return w.u16(frame.errorCode).fixed(frame.refId, 16, "refId").u32(frame.retryAfterMs).done();
  }
}

export function decodeRelayFrame(bytes: Uint8Array): RelayFrame {
  if (bytes.length > MAX_WS_BINARY_FRAME_BYTES) {
    throw new RelayFrameError("PAYLOAD_TOO_LARGE", `Frame ${String(bytes.length)} > ${String(MAX_WS_BINARY_FRAME_BYTES)}`);
  }
  const r = new Reader(bytes);
  const version = r.u8();
  if (version !== RELAY_PROTOCOL_VERSION) {
    throw new RelayFrameError("UNSUPPORTED_VERSION", `Unsupported relay frame version ${String(version)}`);
  }
  const opcode = r.u8();
  const flags = r.u8();
  if ((flags & ~RELAY_FLAG_OPTIONAL_SEND_JITTER_HINT) !== 0) {
    throw new RelayFrameError("BAD_FRAME", `Unknown frame flags 0x${flags.toString(16)}`);
  }
  const reserved = r.u8();
  if (reserved !== 0x00) {
    throw new RelayFrameError("BAD_FRAME", `Non-zero reserved byte 0x${reserved.toString(16)}`);
  }
  const requestId = r.u32();

  let frame: RelayFrame;
  switch (opcode) {
    case RELAY_OPCODE.AUTH_CHALLENGE: {
      const relayOrigin = canonicalizeRelayOrigin(UTF8_DEC.decode(r.varU16(2048)));
      frame = {
        opcode,
        flags,
        requestId,
        relayOrigin,
        nonce: r.fixed(32),
        serverPowNonce: r.fixed(16),
        serverTsMs: r.u64Num(),
        defaultPowDifficulty: r.u8(),
      };
      break;
    }
    case RELAY_OPCODE.AUTH_RESPONSE: {
      const inboxId = r.fixed(16);
      const deviceId = r.u32();
      const clientTsMs = r.u64Num();
      const hasTlsByte = r.u8();
      if (hasTlsByte !== 0 && hasTlsByte !== 1) {
        throw new RelayFrameError("BAD_FRAME", "Bad has_tls_exporter byte");
      }
      frame = {
        opcode,
        flags,
        requestId,
        inboxId,
        deviceId,
        clientTsMs,
        hasTlsExporter: hasTlsByte === 1,
        tlsExporter: r.fixed(32),
        authPub: r.fixed(32),
        authSig: r.fixed(64),
      };
      break;
    }
    case RELAY_OPCODE.AUTH_OK:
      frame = {
        opcode,
        flags,
        requestId,
        sessionTtlMs: r.u32(),
        activeQueueCount: r.u32(),
        activeQueueBytes: r.u64Num(),
      };
      break;
    case RELAY_OPCODE.SEND_CHALLENGE: {
      const relayOrigin = canonicalizeRelayOrigin(UTF8_DEC.decode(r.varU16(2048)));
      frame = {
        opcode,
        flags,
        requestId,
        relayOrigin,
        serverPowNonce: r.fixed(16),
        serverTsMs: r.u64Num(),
        defaultPowDifficulty: r.u8(),
      };
      break;
    }
    case RELAY_OPCODE.SEND: {
      const envelopeId = r.fixed(16);
      const destInboxId = r.fixed(16);
      const cryptoVersion = r.u8();
      const authMode = r.u8();
      if (authMode !== RELAY_AUTH_MODE.DELIVERY_TOKEN && authMode !== RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW) {
        throw new RelayFrameError("BAD_FRAME", `Unsupported auth_mode ${String(authMode)}`);
      }
      const token = r.fixed(32);
      const powEpochBucket = authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW ? r.u64Num() : undefined;
      const powNonce = authMode === RELAY_AUTH_MODE.REQUEST_TOKEN_AND_POW ? r.u64Big() : undefined;
      const sealedPayload = r.varU32(MAX_SEALED_PAYLOAD_BYTES);
      frame = {
        opcode,
        flags,
        requestId,
        envelopeId,
        destInboxId,
        cryptoVersion,
        authMode,
        token,
        powEpochBucket,
        powNonce,
        sealedPayload,
      };
      break;
    }
    case RELAY_OPCODE.RELAY_ACCEPT_ACK:
      frame = { opcode, flags, requestId, envelopeId: r.fixed(16), status: r.u8() };
      break;
    case RELAY_OPCODE.DELIVER:
      frame = {
        opcode,
        flags,
        requestId,
        deliveryId: r.fixed(16),
        relayTsBucket: r.u64Num(),
        cryptoVersion: r.u8(),
        sealedPayload: r.varU32(MAX_SEALED_PAYLOAD_BYTES),
      };
      break;
    case RELAY_OPCODE.DELIVER_ACK:
      frame = { opcode, flags, requestId, deliveryId: r.fixed(16) };
      break;
    case RELAY_OPCODE.PING:
    case RELAY_OPCODE.PONG:
      frame = { opcode, flags, requestId, tsMs: r.u64Num() };
      break;
    case RELAY_OPCODE.ERROR:
      frame = { opcode, flags, requestId, errorCode: r.u16(), refId: r.fixed(16), retryAfterMs: r.u32() };
      break;
    default:
      throw new RelayFrameError("BAD_FRAME", `Unknown opcode 0x${opcode.toString(16)}`);
  }

  r.assertEnd();
  return frame;
}

export { encodeDirectoryMutationTranscript } from "./directory.js";
