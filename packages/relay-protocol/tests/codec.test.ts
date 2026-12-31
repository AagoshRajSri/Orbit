import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_SEALED_PAYLOAD_BYTES,
  RELAY_AUTH_MODE,
  RELAY_ERROR_CODE,
  RELAY_FLAG_OPTIONAL_SEND_JITTER_HINT,
  RELAY_OPCODE,
  canonicalizeRelayOrigin,
  decodeRelayFrame,
  encodeRelayFrame,
} from "../src/index.js";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

describe("@orbit/relay-protocol framing codec & vectors (P3b)", () => {
  it("matches committed relay framing KAT vectors", () => {
    const vectors = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "vectors/relay_v1_vectors.json"), "utf8")
    ) as { pingFrameHex: string; deliverAckFrameHex: string; errorSupersededHex: string };

    const pingBytes = encodeRelayFrame({
      opcode: RELAY_OPCODE.PING,
      requestId: 7,
      tsMs: 1_700_000_000_000,
    });
    expect(bytesToHex(pingBytes)).toBe(vectors.pingFrameHex);
    expect(decodeRelayFrame(pingBytes)).toMatchObject({ opcode: RELAY_OPCODE.PING, requestId: 7, tsMs: 1_700_000_000_000 });

    const ackBytes = encodeRelayFrame({
      opcode: RELAY_OPCODE.DELIVER_ACK,
      requestId: 9,
      deliveryId: new Uint8Array(16).fill(0xaa),
    });
    expect(bytesToHex(ackBytes)).toBe(vectors.deliverAckFrameHex);

    const errBytes = encodeRelayFrame({
      opcode: RELAY_OPCODE.ERROR,
      requestId: 1,
      errorCode: RELAY_ERROR_CODE.SUPERSEDED,
      refId: new Uint8Array(16).fill(0xbb),
      retryAfterMs: 0,
    });
    expect(bytesToHex(errBytes)).toBe(vectors.errorSupersededHex);
  });

  it("canonicalizes relay origins and rejects non-zero reserved byte, unknown flags, and oversized payloads", () => {
    expect(canonicalizeRelayOrigin("WSS://Relay.Example.COM/")).toBe("wss://relay.example.com:443");
    expect(canonicalizeRelayOrigin("wss://relay.example.com:443/ws")).toBe("wss://relay.example.com:443");
    expect(canonicalizeRelayOrigin("ws://xn--bcher-kva.example:8080/")).toBe("ws://xn--bcher-kva.example:8080");

    const sendFrame = encodeRelayFrame({
      opcode: RELAY_OPCODE.SEND,
      flags: RELAY_FLAG_OPTIONAL_SEND_JITTER_HINT,
      requestId: 42,
      envelopeId: new Uint8Array(16).fill(1),
      destInboxId: new Uint8Array(16).fill(2),
      cryptoVersion: 1,
      authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
      token: new Uint8Array(32).fill(3),
      sealedPayload: new Uint8Array(69_745).fill(0x55),
    });
    const decoded = decodeRelayFrame(sendFrame);
    expect(decoded.opcode).toBe(RELAY_OPCODE.SEND);
    if (decoded.opcode === RELAY_OPCODE.SEND) {
      expect(decoded.sealedPayload.length).toBe(69_745);
    }

    // Non-zero reserved byte rejected
    const badReserved = sendFrame.slice();
    badReserved[3] = 0x01;
    expect(() => decodeRelayFrame(badReserved)).toThrow(/BAD_FRAME/);

    // Unknown flag bits rejected
    const badFlags = sendFrame.slice();
    badFlags[2] = 0x02;
    expect(() => decodeRelayFrame(badFlags)).toThrow(/BAD_FRAME/);

    // Oversized payload > MAX_SEALED_PAYLOAD_BYTES rejected
    expect(() =>
      encodeRelayFrame({
        opcode: RELAY_OPCODE.SEND,
        requestId: 1,
        envelopeId: new Uint8Array(16),
        destInboxId: new Uint8Array(16),
        cryptoVersion: 1,
        authMode: RELAY_AUTH_MODE.DELIVERY_TOKEN,
        token: new Uint8Array(32),
        sealedPayload: new Uint8Array(MAX_SEALED_PAYLOAD_BYTES + 1),
      })
    ).toThrow(/PAYLOAD_TOO_LARGE/);
  });
});
