// @ts-nocheck
// 
import {
  ED25519_KEY_BYTES,
  INBOX_ID_BYTES,
  PROTOCOL_VERSION,
  SAFETY_NUMBER_ROUNDS,
  SUITE_ID,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
} from "./constants.js";
import { BinaryReader, BinaryWriter } from "./codec.js";
import { type PublicIdentityTuple } from "./identity.js";
import { OrbitCryptoError } from "./errors.js";
import { sha512Hash } from "./primitives.js";

const SAFETY_PREFIX = UTF8_ENCODER.encode("Orbit-SafetyNum-v1");

function encodePartyTuple(party: PublicIdentityTuple): Uint8Array {
  return new BinaryWriter()
    .writeFixed(party.ikSigPub, ED25519_KEY_BYTES, "party.ikSigPub")
    .writeFixed(party.ikDhPub, X25519_KEY_BYTES, "party.ikDhPub")
    .writeU32(party.deviceId)
    .toBytes();
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    const av = a.at(i) ?? 0;
    const bv = b.at(i) ?? 0;
    if (av !== bv) return av - bv;
  }
  return a.length - b.length;
}

/**
 * Derive symmetric 60-digit Safety Number from both parties' identity tuples
 * using 5,200 rounds of SHA-512 (ORBIT_PROTOCOL.md §6).
 */
export function computeSafetyNumber(
  partyA: PublicIdentityTuple,
  partyB: PublicIdentityTuple
): string {
  const bytesA = encodePartyTuple(partyA);
  const bytesB = encodePartyTuple(partyB);
  const [first, second] = compareBytes(bytesA, bytesB) <= 0 ? [bytesA, bytesB] : [bytesB, bytesA];

  let digest = sha512Hash(
    new BinaryWriter()
      .writeFixed(SAFETY_PREFIX)
      .writeU16(SUITE_ID)
      .writeFixed(first)
      .writeFixed(second)
      .toBytes()
  );

  for (let i = 1; i < SAFETY_NUMBER_ROUNDS; i++) {
    digest = sha512Hash(
      new BinaryWriter()
        .writeFixed(digest)
        .writeFixed(first)
        .writeFixed(second)
        .toBytes()
    );
  }

  let out = "";
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  for (let chunk = 0; chunk < 12; chunk++) {
    const offset = chunk * 5;
    // Interpret 5 bytes (40 bits) big-endian mod 100000
    const hi = view.getUint8(offset);
    const lo = view.getUint32(offset + 1, false);
    const val = (BigInt(hi) * 0x1_0000_0000n + BigInt(lo)) % 100_000n;
    out += val.toString(10).padStart(5, "0");
  }
  return out;
}

export interface SafetyQrPayload {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly self: PublicIdentityTuple;
  readonly selfInboxId: Uint8Array;
  readonly peer: PublicIdentityTuple;
  readonly peerInboxId: Uint8Array;
}

export function encodeSafetyQrPayload(payload: SafetyQrPayload): Uint8Array {
  return new BinaryWriter()
    .writeU8(payload.protocolVersion)
    .writeU16(payload.suiteId)
    .writeFixed(encodePartyTuple(payload.self))
    .writeFixed(payload.selfInboxId, INBOX_ID_BYTES, "selfInboxId")
    .writeFixed(encodePartyTuple(payload.peer))
    .writeFixed(payload.peerInboxId, INBOX_ID_BYTES, "peerInboxId")
    .toBytes();
}

export function decodeSafetyQrPayload(bytes: Uint8Array): SafetyQrPayload {
  const r = new BinaryReader(bytes);
  const protocolVersion = r.readU8();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", "Unsupported QR payload version");
  }
  const suiteId = r.readU16();
  if (suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", "Unsupported QR payload suite");
  }
  const self: PublicIdentityTuple = {
    ikSigPub: r.readFixed(ED25519_KEY_BYTES),
    ikDhPub: r.readFixed(X25519_KEY_BYTES),
    deviceId: r.readU32(),
  };
  const selfInboxId = r.readFixed(INBOX_ID_BYTES);
  const peer: PublicIdentityTuple = {
    ikSigPub: r.readFixed(ED25519_KEY_BYTES),
    ikDhPub: r.readFixed(X25519_KEY_BYTES),
    deviceId: r.readU32(),
  };
  const peerInboxId = r.readFixed(INBOX_ID_BYTES);
  r.assertEnd();
  return { protocolVersion, suiteId, self, selfInboxId, peer, peerInboxId };
}
