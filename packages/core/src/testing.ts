import {
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  ENVELOPE_ID_BYTES,
  INBOX_ID_BYTES,
  POW_NONCE_BYTES,
  PROTOCOL_VERSION,
  SUITE_ID,
  SYMMETRIC_KEY_BYTES,
  TOKEN_BYTES,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
  ZERO_SALT_32,
} from "./constants.js";
import { BinaryWriter, assertExactLength, lengthPrefixLabel, zeroize } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";
import { encodePQXDHHeader } from "./pqxdh.js";
import { aeadSeal, ed25519Sign, generateRandomX25519KeyPair, hkdfSha256, x25519SharedSecret } from "./primitives.js";
import {
  type RatchetHeader,
  type RatchetPacket,
  type RatchetState,
  buildRatchetAAD,
  encodeRatchetPacket,
  kdfCK,
} from "./ratchet.js";
import {
  type RelayTokenType,
  type SealEnvelopeOptions,
  type SealedEnvelope,
  padSealedPlaintext,
} from "./sealedSender.js";

const SS_KDF_PREFIX = lengthPrefixLabel("Orbit-SealedSender-v1");
const SS_SIG_PREFIX = lengthPrefixLabel("Orbit-SS-Sig-v1");

/**
 * Test-only deterministic Double Ratchet encryption with caller-supplied nonce24.
 * NEVER exported from @orbit/core's main package index.
 */
export function ratchetEncryptWithNonce(
  state: RatchetState,
  plaintext: Uint8Array,
  nonce24: Uint8Array
): { readonly packet: RatchetPacket; readonly packetBytes: Uint8Array; readonly state: RatchetState } {
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "nonce24");
  if (!state.CKs) {
    throw new OrbitCryptoError("NO_SENDING_CHAIN", "Ratchet has no active sending chain");
  }
  const skippedCopy = new Map(
    [...state.skippedKeys.entries()].map(([k, v]) => [k, { mk: v.mk.slice(), createdAtMs: v.createdAtMs }])
  );
  const { newCK, mk } = kdfCK(state.CKs);
  const header: RatchetHeader = {
    dhPub: state.DHsPub.slice(),
    pn: state.PN,
    n: state.Ns,
  };
  const nonce = nonce24.slice();
  const aad = buildRatchetAAD(state.ad, header);
  const ciphertext = aeadSeal(mk, nonce, plaintext, aad);
  zeroize(mk);

  const packet: RatchetPacket = { header, nonce, ciphertext };
  return {
    packet,
    packetBytes: encodeRatchetPacket(packet),
    state: {
      protocolVersion: state.protocolVersion,
      suiteId: state.suiteId,
      ad: state.ad.slice(),
      DHsPriv: state.DHsPriv.slice(),
      DHsPub: state.DHsPub.slice(),
      DHr: state.DHr ? state.DHr.slice() : null,
      RK: state.RK.slice(),
      CKs: newCK,
      CKr: state.CKr ? state.CKr.slice() : null,
      Ns: state.Ns + 1,
      Nr: state.Nr,
      PN: state.PN,
      skippedKeys: skippedCopy,
      needsResync: state.needsResync,
    },
  };
}

/**
 * Test-only deterministic Sealed Sender sealing with caller-supplied nonce24.
 * NEVER exported from @orbit/core's main package index.
 */
export function sealEnvelopeWithNonce(options: SealEnvelopeOptions, nonce24: Uint8Array): SealedEnvelope {
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "nonce24");
  assertExactLength(options.recipientInboxId, INBOX_ID_BYTES, "recipientInboxId");
  assertExactLength(options.envelopeId, ENVELOPE_ID_BYTES, "envelopeId");
  assertExactLength(options.recipientEpkPub, X25519_KEY_BYTES, "recipientEpkPub");
  assertExactLength(options.token, TOKEN_BYTES, "token");
  assertExactLength(options.powNonce, POW_NONCE_BYTES, "powNonce");

  const tokenType: RelayTokenType = options.tokenType;
  if (options.isInit && !options.pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "isInit requires pqxdhHeader");
  }

  const ekSs = generateRandomX25519KeyPair();
  const dh = x25519SharedSecret(ekSs.priv, options.recipientEpkPub);
  const info = new BinaryWriter()
    .writeFixed(SS_KDF_PREFIX)
    .writeU16(SUITE_ID)
    .writeFixed(options.recipientInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(options.recipientEpkId)
    .writeFixed(ekSs.pub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
  const kSs = hkdfSha256(dh, ZERO_SALT_32, info, SYMMETRIC_KEY_BYTES);
  zeroize(ekSs.priv, dh);

  const pqxdhHeaderBytes = options.isInit && options.pqxdhHeader ? encodePQXDHHeader(options.pqxdhHeader) : undefined;
  const sigWriter = new BinaryWriter()
    .writeFixed(SS_SIG_PREFIX)
    .writeFixed(options.recipientInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeFixed(options.envelopeId, ENVELOPE_ID_BYTES, "envelopeId")
    .writeU32(options.recipientEpkId)
    .writeFixed(ekSs.pub, X25519_KEY_BYTES, "ekSsPub")
    .writeFixed(options.senderIdentity.inboxId, INBOX_ID_BYTES, "senderInboxId")
    .writeFixed(options.senderIdentity.ikSigPub, ED25519_KEY_BYTES, "senderIkSigPub")
    .writeFixed(options.senderIdentity.ikDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(options.senderIdentity.deviceId)
    .writeFixed(options.senderIdentity.idBindingSig, ED25519_SIG_BYTES, "senderIdBindingSig")
    .writeU8(options.isInit ? 1 : 0);
  if (pqxdhHeaderBytes) sigWriter.writeVarU16(pqxdhHeaderBytes);
  sigWriter.writeVarU32(options.ratchetBytes);

  const ssSig = ed25519Sign(sigWriter.toBytes(), options.senderIdentity.ikSigPriv);

  const pw = new BinaryWriter()
    .writeFixed(options.senderIdentity.inboxId, INBOX_ID_BYTES, "senderInboxId")
    .writeFixed(options.senderIdentity.ikSigPub, ED25519_KEY_BYTES, "senderIkSigPub")
    .writeFixed(options.senderIdentity.ikDhPub, X25519_KEY_BYTES, "senderIkDhPub")
    .writeU32(options.senderIdentity.deviceId)
    .writeFixed(options.senderIdentity.idBindingSig, ED25519_SIG_BYTES, "senderIdBindingSig")
    .writeFixed(ssSig, ED25519_SIG_BYTES, "ssSig")
    .writeU8(options.isInit ? 1 : 0);
  if (pqxdhHeaderBytes) pw.writeVarU16(pqxdhHeaderBytes);
  pw.writeVarU32(options.ratchetBytes);

  const paddedPlain = padSealedPlaintext(pw.toBytes());
  const aad = new BinaryWriter()
    .writeU8(PROTOCOL_VERSION)
    .writeFixed(options.recipientInboxId, INBOX_ID_BYTES, "destInboxId")
    .writeU32(options.recipientEpkId)
    .writeFixed(ekSs.pub, X25519_KEY_BYTES, "ekSsPub")
    .toBytes();
  const nonce = nonce24.slice();
  const sealedCiphertext = aeadSeal(kSs, nonce, paddedPlain, aad);
  zeroize(kSs, paddedPlain);

  return {
    protocolVersion: PROTOCOL_VERSION,
    envelopeId: options.envelopeId.slice(),
    destInboxId: options.recipientInboxId.slice(),
    tokenType,
    token: options.token.slice(),
    powNonce: options.powNonce.slice(),
    epkId: options.recipientEpkId,
    ekSsPub: ekSs.pub,
    nonce,
    sealedCiphertext,
  };
}

