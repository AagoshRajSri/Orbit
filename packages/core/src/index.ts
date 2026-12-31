export * from "./constants.js";
export * from "./errors.js";
export { concatBytes, constantTimeEqual, bytesToHex, hexToBytes, zeroize } from "./codec.js";
export * from "./primitives.js";
export * from "./identity.js";
export * from "./bundles.js";
export * from "./safetyNumber.js";
export * from "./payload.js";

// High-level PQXDH / Replay / Glare APIs (low-level pqxdhInitiate/pqxdhRespond are marked unsafe / @orbit/core/internal)
export {
  PartitionedReplayCache,
  createSeenInitCache,
  computeIdentityTupleHash,
  computeInitialReplayTag,
  buildAssociatedData,
  buildTranscriptHash,
  derivePQXDHKey,
  encodePQXDHHeader,
  decodePQXDHHeader,
  resolveHandshakeGlare,
  createGlareSessionPair,
  pruneGlarePair,
  receiveOnGlarePair,
  pqxdhInitiate as unsafePqxdhInitiate,
  pqxdhRespond as unsafePqxdhRespond,
  type PQXDHHeader,
  type InitialReplayTagKeyIds,
  type ReplayCacheEntry,
  type GlareResolution,
  type GlareSessionPair,
  type InitiateOptions,
  type InitiateTargetOptions,
  type PQXDHInitResult,
  type PQXDHRespondResult,
  type RespondOptions,
} from "./pqxdh.js";

// High-level Ratchet Persistence & Validation APIs (low-level encrypt/decrypt/init are marked unsafe / @orbit/core/internal)
export {
  commitRatchetTransitionAsync,
  encodeRatchetState,
  decodeRatchetState,
  assertRatchetInvariants,
  encodeRatchetPacket,
  decodeRatchetPacket,
  markSessionNeedsResync,
  zeroizeRatchetState,
  kdfRK,
  kdfCK,
  buildRatchetAAD,
  initSenderRatchet as unsafeInitSenderRatchet,
  initResponderRatchet as unsafeInitResponderRatchet,
  ratchetEncrypt as unsafeRatchetEncrypt,
  ratchetDecrypt as unsafeRatchetDecrypt,
  type RatchetHeader,
  type RatchetPacket,
  type RatchetState,
  type SkippedKeyEntry,
} from "./ratchet.js";

// High-level Sealed Sender Outbound/Inbound Entry Points (low-level seal/open are marked unsafe / @orbit/core/internal)
export {
  prepareOutbound,
  receiveEnvelope,
  receiveEnvelopeOrThrow,
  openSealedEnvelopeOrThrow,
  encodeSealedEnvelope,
  decodeSealedEnvelope,
  PendingNonInitBuffer,
  createPendingNonInitBuffer,
  QuarantineStore,
  createQuarantineStore,
  resolveSealedSenderContact,
  buildSealedMacData,
  padSealedPlaintext,
  unpadSealedPlaintext,
  sealEnvelope as unsafeSealEnvelope,
  openSealedEnvelope as unsafeOpenSealedEnvelope,
  type SealedEnvelope,
  type OpenedSealedEnvelope,
  type ContactRecord,
  type SessionEntry,
  type ReceiveEnvelopeOptions,
  type ReceiveEnvelopeResult,
  type PrepareOutboundOptions,
  type PrepareOutboundResult,
  type PendingNonInitEntry,
  type SealEnvelopeOptions,
} from "./sealedSender.js";
