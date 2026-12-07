import {
  AEAD_TAG_BYTES,
  MAX_SKIPPED_GLOBAL,
  MAX_SKIP_PER_CALL,
  PROTOCOL_VERSION,
  SKIPPED_KEY_TTL_MS,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  UTF8_ENCODER,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
} from "./constants.js";
import { BinaryReader, BinaryWriter, assertExactLength, bytesToHex, constantTimeEqual, hexToBytes, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import {
  aeadOpen,
  aeadSeal,
  generateRandomX25519KeyPair,
  hkdfSha256,
  hmacSha256,
  randomBytes,
  x25519PublicFromPrivate,
  x25519SharedSecret,
} from "./primitives.js";

const INFO_ROOT = new BinaryWriter()
  .writeFixed(lengthPrefixLabel("Orbit-DR-Root-v1"))
  .writeU8(PROTOCOL_VERSION)
  .writeU16(SUITE_ID)
  .toBytes();
const INPUT_CHAIN = new BinaryWriter()
  .writeU8(0x01)
  .writeFixed(UTF8_ENCODER.encode("Orbit-DR-Chain-v1"))
  .toBytes();
const INPUT_MSG = new BinaryWriter()
  .writeU8(0x02)
  .writeFixed(UTF8_ENCODER.encode("Orbit-DR-Msg-v1"))
  .toBytes();
const AAD_PREFIX = UTF8_ENCODER.encode("Orbit-DR-AAD-v1");
const STATE_MAGIC = UTF8_ENCODER.encode("ORBS");

export interface RatchetHeader {
  readonly dhPub: Uint8Array;
  readonly pn: number;
  readonly n: number;
}

export interface RatchetPacket {
  readonly header: RatchetHeader;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface SkippedKeyEntry {
  readonly mk: Uint8Array;
  readonly createdAtMs: number;
}

export interface RatchetState {
  readonly protocolVersion: number;
  readonly suiteId: number;
  readonly ad: Uint8Array;
  readonly DHsPriv: Uint8Array;
  readonly DHsPub: Uint8Array;
  readonly DHr: Uint8Array | null;
  readonly RK: Uint8Array;
  readonly CKs: Uint8Array | null;
  readonly CKr: Uint8Array | null;
  readonly Ns: number;
  readonly Nr: number;
  readonly PN: number;
  readonly skippedKeys: Map<string, SkippedKeyEntry>;
  readonly needsResync?: boolean | undefined;
}

export function kdfRK(rk: Uint8Array, dhOut: Uint8Array): { readonly newRK: Uint8Array; readonly ck: Uint8Array } {
  const derived = hkdfSha256(dhOut, rk, INFO_ROOT, 64);
  return {
    newRK: derived.slice(0, 32),
    ck: derived.slice(32, 64),
  };
}

export function kdfCK(ck: Uint8Array): { readonly newCK: Uint8Array; readonly mk: Uint8Array } {
  return {
    newCK: hmacSha256(ck, INPUT_CHAIN),
    mk: hmacSha256(ck, INPUT_MSG),
  };
}

export function buildRatchetAAD(ad: Uint8Array, header: RatchetHeader): Uint8Array {
  return new BinaryWriter()
    .writeFixed(AAD_PREFIX)
    .writeFixed(ad)
    .writeFixed(header.dhPub, X25519_KEY_BYTES, "header.dhPub")
    .writeU32(header.pn)
    .writeU32(header.n)
    .toBytes();
}

function makeSkipKey(dhPub: Uint8Array, n: number): string {
  return `${bytesToHex(dhPub)}:${String(n)}`;
}

function cloneState(state: RatchetState): {
  ad: Uint8Array;
  DHsPriv: Uint8Array;
  DHsPub: Uint8Array;
  DHr: Uint8Array | null;
  RK: Uint8Array;
  CKs: Uint8Array | null;
  CKr: Uint8Array | null;
  Ns: number;
  Nr: number;
  PN: number;
  skippedKeys: Map<string, SkippedKeyEntry>;
  needsResync: boolean | undefined;
} {
  const skippedCopy = new Map<string, SkippedKeyEntry>();
  for (const [k, v] of state.skippedKeys.entries()) {
    skippedCopy.set(k, { mk: v.mk.slice(), createdAtMs: v.createdAtMs });
  }
  return {
    ad: state.ad.slice(),
    DHsPriv: state.DHsPriv.slice(),
    DHsPub: state.DHsPub.slice(),
    DHr: state.DHr ? state.DHr.slice() : null,
    RK: state.RK.slice(),
    CKs: state.CKs ? state.CKs.slice() : null,
    CKr: state.CKr ? state.CKr.slice() : null,
    Ns: state.Ns,
    Nr: state.Nr,
    PN: state.PN,
    skippedKeys: skippedCopy,
    needsResync: state.needsResync,
  };
}

function pruneAndCapSkippedKeys(skipped: Map<string, SkippedKeyEntry>, nowMs: number): void {
  for (const [key, entry] of skipped.entries()) {
    if (nowMs - entry.createdAtMs > SKIPPED_KEY_TTL_MS) {
      zeroize(entry.mk);
      skipped.delete(key);
    }
  }
  while (skipped.size > MAX_SKIPPED_GLOBAL) {
    const oldestKey = skipped.keys().next().value;
    if (oldestKey === undefined) break;
    const oldEntry = skipped.get(oldestKey);
    zeroize(oldEntry?.mk);
    skipped.delete(oldestKey);
  }
}

export function initSenderRatchet(
  sessionKey: Uint8Array,
  ad: Uint8Array,
  recipientSpkPub: Uint8Array
): RatchetState {
  assertExactLength(sessionKey, SYMMETRIC_KEY_BYTES, "sessionKey");
  assertExactLength(recipientSpkPub, X25519_KEY_BYTES, "recipientSpkPub");

  const dhs = generateRandomX25519KeyPair();
  const dhOut = x25519SharedSecret(dhs.priv, recipientSpkPub);
  const { newRK, ck } = kdfRK(sessionKey, dhOut);
  zeroize(dhOut);

  return {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    ad: ad.slice(),
    DHsPriv: dhs.priv,
    DHsPub: dhs.pub,
    DHr: recipientSpkPub.slice(),
    RK: newRK,
    CKs: ck,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skippedKeys: new Map(),
    needsResync: false,
  };
}

export function initResponderRatchet(
  sessionKey: Uint8Array,
  ad: Uint8Array,
  ourSpkPriv: Uint8Array,
  ourSpkPub: Uint8Array
): RatchetState {
  assertExactLength(sessionKey, SYMMETRIC_KEY_BYTES, "sessionKey");
  assertExactLength(ourSpkPriv, X25519_KEY_BYTES, "ourSpkPriv");
  assertExactLength(ourSpkPub, X25519_KEY_BYTES, "ourSpkPub");

  return {
    protocolVersion: PROTOCOL_VERSION,
    suiteId: SUITE_ID,
    ad: ad.slice(),
    DHsPriv: ourSpkPriv.slice(),
    DHsPub: ourSpkPub.slice(),
    DHr: null,
    RK: sessionKey.slice(),
    CKs: null,
    CKr: null,
    Ns: 0,
    Nr: 0,
    PN: 0,
    skippedKeys: new Map(),
    needsResync: false,
  };
}

export function ratchetEncrypt(
  state: RatchetState,
  plaintext: Uint8Array
): { readonly packet: RatchetPacket; readonly packetBytes: Uint8Array; readonly state: RatchetState } {
  if (!state.CKs) {
    throw new OrbitCryptoError("NO_SENDING_CHAIN", "Ratchet has no active sending chain");
  }

  const next = cloneState(state);
  const currentCKs = next.CKs;
  if (!currentCKs) {
    throw new OrbitCryptoError("NO_SENDING_CHAIN", "Ratchet has no active sending chain");
  }

  const { newCK, mk } = kdfCK(currentCKs);
  zeroize(currentCKs);
  next.CKs = newCK;

  const header: RatchetHeader = {
    dhPub: next.DHsPub.slice(),
    pn: next.PN,
    n: next.Ns,
  };
  next.Ns += 1;

  const nonce = randomBytes(XCHACHA_NONCE_BYTES);
  const aad = buildRatchetAAD(next.ad, header);
  const ciphertext = aeadSeal(mk, nonce, plaintext, aad);
  zeroize(mk);

  const packet: RatchetPacket = { header, nonce, ciphertext };
  return {
    packet,
    packetBytes: encodeRatchetPacket(packet),
    state: {
      protocolVersion: state.protocolVersion,
      suiteId: state.suiteId,
      ...next,
    },
  };
}

/**
 * Non-destructively marks a session as needing resynchronization (e.g., after SESSION_BREAK)
 * while keeping all existing ratchet keys intact until an authenticated new session replaces it.
 */
export function markSessionNeedsResync(state: RatchetState): RatchetState {
  const cloned = cloneState(state);
  return {
    protocolVersion: state.protocolVersion,
    suiteId: state.suiteId,
    ...cloned,
    needsResync: true,
  };
}

/** Zeroizes all sensitive key material inside a RatchetState. */
export function zeroizeRatchetState(state: RatchetState): void {
  zeroize(state.DHsPriv, state.RK, state.CKs, state.CKr);
  for (const entry of state.skippedKeys.values()) {
    zeroize(entry.mk);
  }
  state.skippedKeys.clear();
}

/**
 * Synchronous transactional state lifecycle (persist -> zeroizeOld):
 * 1. Rejects `AsyncFunction` callbacks before invoking them (zeroizing `newState` and leaving `oldState` intact).
 * 2. Persists `newState` synchronously first.
 * 3. If persistence fails/crashes or returns a Promise-like (e.g. non-async function returning `Promise.resolve`),
 *    zeroizes `newState` (note: a non-async callback returning a Promise may still hold a reference) and leaves `oldState` intact.
 * 4. Zeroizes `oldState` ONLY after synchronous persistence succeeds.
 * Use `commitRatchetTransitionAsync` for async persistence.
 */
export function commitRatchetTransition<T>(
  oldState: RatchetState,
  newState: RatchetState,
  persistFn: (next: RatchetState) => T extends PromiseLike<unknown> ? never : T
): T {
  if (typeof persistFn !== "function" || persistFn.constructor?.name === "AsyncFunction") {
    zeroizeRatchetState(newState);
    throw new OrbitCryptoError(
      "INVALID_STATE",
      "commitRatchetTransition is synchronous; use commitRatchetTransitionAsync for async callbacks"
    );
  }
  let result: T;
  try {
    result = persistFn(newState);
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof (result as unknown as { then?: unknown }).then === "function"
    ) {
      throw new OrbitCryptoError(
        "INVALID_STATE",
        "commitRatchetTransition is synchronous; use commitRatchetTransitionAsync for Promises"
      );
    }
  } catch (err) {
    zeroizeRatchetState(newState);
    throw err;
  }
  zeroizeRatchetState(oldState);
  return result;
}

/**
 * Async transactional state lifecycle (await persist -> zeroizeOld):
 * 1. Await persistence of `newState` first.
 * 2. If persistence rejects/crashes, zeroize `newState` and leave `oldState` intact.
 * 3. Zeroize `oldState` ONLY after `await persistFn(newState)` resolves.
 */
export async function commitRatchetTransitionAsync<T>(
  oldState: RatchetState,
  newState: RatchetState,
  persistFn: (next: RatchetState) => Promise<T>
): Promise<T> {
  let result: T;
  try {
    result = await persistFn(newState);
  } catch (err) {
    zeroizeRatchetState(newState);
    throw err;
  }
  zeroizeRatchetState(oldState);
  return result;
}

/**
 * Copy-on-decrypt: mutates ONLY an isolated clone and returns the updated state
 * only after XChaCha20-Poly1305 tag verification succeeds.
 */
export function ratchetDecrypt(
  state: RatchetState,
  packet: RatchetPacket,
  options: { readonly nowMs?: number | undefined } = {}
): { readonly plaintext: Uint8Array; readonly state: RatchetState } {
  const nowMs = options.nowMs ?? Date.now();
  assertExactLength(packet.header.dhPub, X25519_KEY_BYTES, "packet.header.dhPub");
  assertExactLength(packet.nonce, XCHACHA_NONCE_BYTES, "packet.nonce");

  const working = cloneState(state);
  pruneAndCapSkippedKeys(working.skippedKeys, nowMs);

  const aad = buildRatchetAAD(working.ad, packet.header);
  const skipMapKey = makeSkipKey(packet.header.dhPub, packet.header.n);

  // 1. Check skipped message keys
  const cached = working.skippedKeys.get(skipMapKey);
  if (cached) {
    const plaintext = aeadOpen(cached.mk, packet.nonce, packet.ciphertext, aad);
    zeroize(cached.mk);
    working.skippedKeys.delete(skipMapKey);
    return {
      plaintext,
      state: { protocolVersion: state.protocolVersion, suiteId: state.suiteId, ...working },
    };
  }

  // 2. DH ratchet turn if sender's DH public key changed (or first inbound message when DHr === null)
  const isNewDh = working.DHr === null || !constantTimeEqual(packet.header.dhPub, working.DHr);
  if (isNewDh) {
    if (working.DHr === null || working.CKr === null) {
      // First message ever received: there is NO previous receiving chain
      if (packet.header.pn !== 0) {
        throw new OrbitCryptoError("INVALID_PN", "Initial message must have pn == 0 when no receiving chain exists");
      }
    } else {
      // Skip remaining keys on previous receiving chain
      if (packet.header.pn < working.Nr) {
        throw new OrbitCryptoError("INVALID_PN", "pn cannot be less than Nr on existing chain");
      }
      if (packet.header.pn - working.Nr > MAX_SKIP_PER_CALL) {
        throw new OrbitCryptoError("SESSION_BREAK", "Previous chain gap exceeds MAX_SKIP_PER_CALL");
      }
      while (working.Nr < packet.header.pn) {
        const { newCK, mk } = kdfCK(working.CKr);
        zeroize(working.CKr);
        working.CKr = newCK;
        working.skippedKeys.set(makeSkipKey(working.DHr, working.Nr), { mk, createdAtMs: nowMs });
        working.Nr += 1;
      }
    }

    // Perform DH ratchet step
    working.PN = working.Ns;
    working.Ns = 0;
    working.Nr = 0;
    working.DHr = packet.header.dhPub.slice();

    const dhRecv = x25519SharedSecret(working.DHsPriv, working.DHr);
    const step1 = kdfRK(working.RK, dhRecv);
    zeroize(dhRecv, working.RK, working.CKr);
    working.RK = step1.newRK;
    working.CKr = step1.ck;

    const newDHs = generateRandomX25519KeyPair();
    const dhSend = x25519SharedSecret(newDHs.priv, working.DHr);
    const step2 = kdfRK(working.RK, dhSend);
    zeroize(dhSend, working.DHsPriv, working.RK, working.CKs);
    working.DHsPriv = newDHs.priv;
    working.DHsPub = newDHs.pub;
    working.RK = step2.newRK;
    working.CKs = step2.ck;
  }

  // 3. Reject stale / already-consumed counters explicitly!
  if (packet.header.n < working.Nr) {
    throw new OrbitCryptoError("STALE_OR_REPLAYED_COUNTER", `Message counter ${String(packet.header.n)} < Nr ${String(working.Nr)}`);
  }

  // 4. Signal explicit SESSION_BREAK when gap exceeds skip window
  if (packet.header.n - working.Nr > MAX_SKIP_PER_CALL) {
    throw new OrbitCryptoError(
      "SESSION_BREAK",
      `Counter gap (${String(packet.header.n - working.Nr)}) exceeds MAX_SKIP_PER_CALL (${String(MAX_SKIP_PER_CALL)})`
    );
  }

  if (!working.CKr || !working.DHr) {
    throw new OrbitCryptoError("INVALID_STATE", "Missing receiving chain");
  }

  while (working.Nr < packet.header.n) {
    const { newCK, mk } = kdfCK(working.CKr);
    zeroize(working.CKr);
    working.CKr = newCK;
    working.skippedKeys.set(makeSkipKey(working.DHr, working.Nr), { mk, createdAtMs: nowMs });
    working.Nr += 1;
  }

  const { newCK, mk } = kdfCK(working.CKr);
  zeroize(working.CKr);
  working.CKr = newCK;
  working.Nr += 1;

  pruneAndCapSkippedKeys(working.skippedKeys, nowMs);

  // Decrypt MUST succeed before we return (caller's original `state` is untouched if this throws!)
  const plaintext = aeadOpen(mk, packet.nonce, packet.ciphertext, aad);
  zeroize(mk);

  return {
    plaintext,
    state: {
      protocolVersion: state.protocolVersion,
      suiteId: state.suiteId,
      ...working,
    },
  };
}

export function encodeRatchetPacket(packet: RatchetPacket): Uint8Array {
  return new BinaryWriter()
    .writeFixed(packet.header.dhPub, X25519_KEY_BYTES, "header.dhPub")
    .writeU32(packet.header.pn)
    .writeU32(packet.header.n)
    .writeFixed(packet.nonce, XCHACHA_NONCE_BYTES, "nonce")
    .writeVarU32(packet.ciphertext)
    .toBytes();
}

export function decodeRatchetPacket(bytes: Uint8Array): RatchetPacket {
  const r = new BinaryReader(bytes);
  const dhPub = r.readFixed(X25519_KEY_BYTES);
  const pn = r.readU32();
  const n = r.readU32();
  const nonce = r.readFixed(XCHACHA_NONCE_BYTES);
  const ciphertext = r.readVarU32(128 * 1024);
  if (ciphertext.length < AEAD_TAG_BYTES) {
    throw new OrbitCryptoError("INVALID_LENGTH", "Ratchet ciphertext shorter than tag");
  }
  r.assertEnd();
  return { header: { dhPub, pn, n }, nonce, ciphertext };
}

/** Canonical binary state serialization ("ORBS" || v1 || fields...). */
export function encodeRatchetState(state: RatchetState): Uint8Array {
  const w = new BinaryWriter()
    .writeFixed(STATE_MAGIC)
    .writeU8(state.protocolVersion)
    .writeU16(state.suiteId)
    .writeVarU16(state.ad)
    .writeFixed(state.DHsPriv, X25519_KEY_BYTES, "DHsPriv")
    .writeFixed(state.DHsPub, X25519_KEY_BYTES, "DHsPub")
    .writeFixed(state.RK, SYMMETRIC_KEY_BYTES, "RK")
    .writeU32(state.Ns)
    .writeU32(state.Nr)
    .writeU32(state.PN);

  if (state.DHr) {
    w.writeU8(1).writeFixed(state.DHr, X25519_KEY_BYTES, "DHr");
  } else {
    w.writeU8(0);
  }
  if (state.CKs) {
    w.writeU8(1).writeFixed(state.CKs, SYMMETRIC_KEY_BYTES, "CKs");
  } else {
    w.writeU8(0);
  }
  if (state.CKr) {
    w.writeU8(1).writeFixed(state.CKr, SYMMETRIC_KEY_BYTES, "CKr");
  } else {
    w.writeU8(0);
  }

  w.writeU8(state.needsResync ? 1 : 0);
  w.writeU32(state.skippedKeys.size);
  for (const [k, entry] of state.skippedKeys.entries()) {
    const [dhHex, nStr] = k.split(":");
    if (!dhHex || nStr === undefined) {
      throw new OrbitCryptoError("INVALID_STATE", "Corrupt skipped key map key");
    }
    w.writeFixed(hexToBytes(dhHex), X25519_KEY_BYTES, "skipped.dhPub")
      .writeU32(Number.parseInt(nStr, 10))
      .writeFixed(entry.mk, SYMMETRIC_KEY_BYTES, "skipped.mk")
      .writeU64(entry.createdAtMs);
  }

  return w.toBytes();
}

export function decodeRatchetState(bytes: Uint8Array): RatchetState {
  const r = new BinaryReader(bytes);
  const magic = r.readFixed(4);
  if (!constantTimeEqual(magic, STATE_MAGIC)) {
    throw new OrbitCryptoError("INVALID_STATE", "Invalid ratchet state magic");
  }
  const protocolVersion = r.readU8();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported state version ${String(protocolVersion)}`);
  }
  const suiteId = r.readU16();
  if (suiteId !== SUITE_ID) {
    throw new OrbitCryptoError("UNSUPPORTED_SUITE", `Unsupported state suite ${String(suiteId)}`);
  }
  const ad = r.readVarU16(512);
  const DHsPriv = r.readFixed(X25519_KEY_BYTES);
  const DHsPub = r.readFixed(X25519_KEY_BYTES);
  const RK = r.readFixed(SYMMETRIC_KEY_BYTES);
  const Ns = r.readU32();
  const Nr = r.readU32();
  const PN = r.readU32();

  const hasDHr = r.readU8();
  if (hasDHr !== 0 && hasDHr !== 1) throw new OrbitCryptoError("INVALID_STATE", "Bad DHr flag");
  const DHr = hasDHr === 1 ? r.readFixed(X25519_KEY_BYTES) : null;

  const hasCKs = r.readU8();
  if (hasCKs !== 0 && hasCKs !== 1) throw new OrbitCryptoError("INVALID_STATE", "Bad CKs flag");
  const CKs = hasCKs === 1 ? r.readFixed(SYMMETRIC_KEY_BYTES) : null;

  const hasCKr = r.readU8();
  if (hasCKr !== 0 && hasCKr !== 1) throw new OrbitCryptoError("INVALID_STATE", "Bad CKr flag");
  const CKr = hasCKr === 1 ? r.readFixed(SYMMETRIC_KEY_BYTES) : null;

  const needsResyncByte = r.readU8();
  if (needsResyncByte !== 0 && needsResyncByte !== 1) {
    throw new OrbitCryptoError("INVALID_STATE", "Bad needsResync flag");
  }
  const needsResync = needsResyncByte === 1;

  if (!constantTimeEqual(x25519PublicFromPrivate(DHsPriv), DHsPub)) {
    throw new OrbitCryptoError("INVALID_STATE", "DHsPub does not match derived DHsPriv public key");
  }

  const skipCount = r.readU32();
  if (skipCount > MAX_SKIPPED_GLOBAL) {
    throw new OrbitCryptoError("INVALID_STATE", "Serialized skipped key count exceeds cap");
  }
  const skippedKeys = new Map<string, SkippedKeyEntry>();
  // Stryker disable next-line UpdateOperator,ConditionalExpression: infinite loop mutant
  for (let i = 0; i < skipCount; i++) {
    const dhPub = r.readFixed(X25519_KEY_BYTES);
    const n = r.readU32();
    const mk = r.readFixed(SYMMETRIC_KEY_BYTES);
    const createdAtMs = r.readU64Number();
    const skipKey = makeSkipKey(dhPub, n);
    if (skippedKeys.has(skipKey)) {
      zeroize(mk);
      throw new OrbitCryptoError("INVALID_STATE", "Duplicate skipped key entry");
    }
    skippedKeys.set(skipKey, { mk, createdAtMs });
  }

  r.assertEnd();

  return {
    protocolVersion,
    suiteId,
    ad,
    DHsPriv,
    DHsPub,
    DHr,
    RK,
    CKs,
    CKr,
    Ns,
    Nr,
    PN,
    skippedKeys,
    needsResync,
  };
}

