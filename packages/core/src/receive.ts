import { type BundleSecrets } from "./bundles.js";
import { bytesToHex, zeroize } from "./codec.js";
import { decodeInnerPayload, unpadPlaintext } from "./payload.js";
import { OrbitCryptoError, OrbitEnvelopeError } from "./errors.js";
import { type LongTermIdentity, type PublicIdentityTuple, assertValidDeviceId } from "./identity.js";
import {
  type GlareResolution,
  type GlareSessionPair,
  type PartitionedReplayCache,
  computeIdentityTupleHash,
  computeInitialReplayTag,
  createGlareSessionPair,
  pqxdhRespond,
  receiveOnGlarePair,
  resolveHandshakeGlare,
} from "./pqxdh.js";
import {
  type RatchetState,
  decodeRatchetPacket,
  initResponderRatchet,
  markSessionNeedsResync,
  ratchetDecrypt,
} from "./ratchet.js";
import { type PendingNonInitBuffer, type QuarantineStore, type SessionEntry } from "./buffers.js";
import { type ContactRecord, resolveSealedSenderContact } from "./contacts.js";
import { type OpenedSealedEnvelope, type SealedEnvelope, openSealedEnvelope } from "./sealedBox.js";

export interface ReceiveEnvelopeOptions {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly seenInitCache: PartitionedReplayCache;
  readonly contacts: readonly ContactRecord[];
  readonly existingSessions: ReadonlyMap<string, SessionEntry>;
  readonly sessionId: string;
  readonly seenEnvelopeIds?: Set<string> | undefined;
  readonly pendingNonInitBuffer?: PendingNonInitBuffer | undefined;
  readonly quarantineStore?: QuarantineStore | undefined;
  readonly nowMs?: number | undefined;
}

export type ReceiveEnvelopeResult =
  | {
    readonly kind: "message";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly state: RatchetState;
    readonly plaintext: Uint8Array;
    readonly opened: OpenedSealedEnvelope;
    readonly peerVerificationStatus: "pinned_verified" | "unverified_tofu";
    readonly continuedExistingSession: boolean;
    readonly latestPeerSentAtMs?: number | undefined;
    readonly glarePair?: GlareSessionPair | undefined;
    readonly glareResolution?: GlareResolution | undefined;
  }
  | {
    readonly kind: "quarantined";
    readonly reason: "unverified_claim";
    readonly conflictingContact?: ContactRecord | undefined;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "needs_handshake";
    readonly reason: "no_session";
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "duplicate";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "undecryptable";
    readonly reason: "stale_or_evicted";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly opened: OpenedSealedEnvelope;
  }
  | {
    readonly kind: "session_break";
    readonly sessionId: string;
    readonly identityHash: string;
    readonly state: RatchetState;
    readonly opened: OpenedSealedEnvelope;
  };

function readPeerSentAt(plaintext: Uint8Array): number | undefined {
  try {
    return decodeInnerPayload(unpadPlaintext(plaintext)).sentTsMs;
  } catch {
    // Low-level callers may supply plaintext outside the typed payload format.
    return undefined;
  }
}

function advancePeerSentAt(previous: number | undefined, plaintext: Uint8Array): number | undefined {
  const received = readPeerSentAt(plaintext);
  return previous === undefined ? received : received === undefined ? previous : Math.max(previous, received);
}

/** Internal atomic responder completion used by `receiveEnvelope`. */
function completeInitialHandshake(options: {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly opened: OpenedSealedEnvelope;
  readonly senderTuple: PublicIdentityTuple;
  readonly identityHash: string;
  readonly peerVerificationStatus: "pinned_verified" | "unverified_tofu";
  readonly seenInitCache: PartitionedReplayCache;
  readonly sessionId: string;
  readonly isKnownContact: boolean;
  readonly nowMs: number;
}): ReceiveEnvelopeResult {
  const { opened, senderTuple, identityHash, peerVerificationStatus, sessionId, isKnownContact, nowMs } = options;
  if (!opened.isInit || !opened.pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Expected initial handshake envelope");
  }

  const resp = pqxdhRespond({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    senderIdentityPub: senderTuple,
    header: opened.pqxdhHeader,
    replayCache: options.seenInitCache,
    isKnownContact,
    nowMs,
  });

  let initialState: RatchetState | null = null;
  try {
    initialState = initResponderRatchet(
      resp.sessionKey,
      resp.ad,
      resp.usedSpkPriv,
      resp.usedSpkPub
    );
    const packet = decodeRatchetPacket(opened.ratchetBytes);
    const decrypted = ratchetDecrypt(initialState, packet, { nowMs });

    // AEAD succeeded — NOW commit { sessionId, identityHash, isKnownContact } & consume one-time prekeys atomically
    options.seenInitCache.commit(opened.pqxdhHeader.spkId, resp.initTag, {
      sessionId,
      identityHash,
      isKnownContact,
    });
    if (opened.pqxdhHeader.hasOpk && opened.pqxdhHeader.opkId !== undefined) {
      const consumedOpk = options.bundleSecrets.opks.get(opened.pqxdhHeader.opkId);
      if (consumedOpk) {
        zeroize(consumedOpk.priv);
        options.bundleSecrets.opks.delete(opened.pqxdhHeader.opkId);
      }
    }
    if (opened.pqxdhHeader.pqIsOneTime) {
      const consumedPq = options.bundleSecrets.pqOts.get(opened.pqxdhHeader.pqKeyId);
      if (consumedPq) {
        zeroize(consumedPq.priv);
        options.bundleSecrets.pqOts.delete(opened.pqxdhHeader.pqKeyId);
      }
    }

    return {
      kind: "message",
      sessionId,
      identityHash,
      state: decrypted.state,
      plaintext: decrypted.plaintext,
      latestPeerSentAtMs: readPeerSentAt(decrypted.plaintext),
      opened,
      peerVerificationStatus,
      continuedExistingSession: false,
    };
  } finally {
    zeroize(resp.sessionKey, resp.usedSpkPriv);
    if (initialState) {
      zeroize(initialState.DHsPriv, initialState.RK);
    }
  }
}

/**
 * Single public envelope-reception entry point (P2f N2/N3):
 * - Requires `sessionId` and `existingSessions` (keyed by authenticated identity-tuple hash, NEVER claimed inboxId).
 * - Returns discriminated `{ kind: "message" | "quarantined" | "needs_handshake" | "duplicate" | "session_break" }`.
 */
export function receiveEnvelope(options: ReceiveEnvelopeOptions): ReceiveEnvelopeResult {
  if (
    !options.sessionId ||
    typeof options.sessionId !== "string" ||
    typeof (options.existingSessions as { get?: unknown } | undefined)?.get !== "function"
  ) {
    throw new OrbitCryptoError("INVALID_STATE", "receiveEnvelope requires sessionId and existingSessions");
  }
  const nowMs = options.nowMs ?? Date.now();
  const opened = openSealedEnvelope({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    envelope: options.envelope,
    nowMs,
  });

  const resolution = resolveSealedSenderContact(opened, options.contacts);
  if (resolution.quarantined) {
    if (options.quarantineStore) {
      const senderHash = computeIdentityTupleHash({
        ikSigPub: opened.senderIkSigPub,
        ikDhPub: opened.senderIkDhPub,
        deviceId: opened.senderDeviceId,
      });
      options.quarantineStore.record(bytesToHex(opened.senderInboxId), senderHash, nowMs);
    }
    return {
      kind: "quarantined",
      reason: "unverified_claim",
      conflictingContact: resolution.conflictingContact,
      opened,
    };
  }

  const peerVerificationStatus: "pinned_verified" | "unverified_tofu" =
    resolution.status === "pinned_verified" ? "pinned_verified" : "unverified_tofu";

  const senderTuple: PublicIdentityTuple = {
    ikSigPub: opened.senderIkSigPub,
    ikDhPub: opened.senderIkDhPub,
    deviceId: assertValidDeviceId(opened.senderDeviceId),
  };
  const identityHash = computeIdentityTupleHash(senderTuple);
  const existingSession = options.existingSessions.get(identityHash);
  const envIdHex = bytesToHex(options.envelope.envelopeId);

  if (options.seenEnvelopeIds?.has(envIdHex)) {
    return {
      kind: "duplicate",
      sessionId: existingSession?.sessionId ?? options.sessionId,
      identityHash,
      opened,
    };
  }

  const decryptOnExisting = (sess: SessionEntry): ReceiveEnvelopeResult => {
    const packet = decodeRatchetPacket(opened.ratchetBytes);
    try {
      if (sess.glarePair) {
        const gDec = receiveOnGlarePair(sess.glarePair, packet, { nowMs });
        options.seenEnvelopeIds?.add(envIdHex);
        return {
          kind: "message",
          sessionId: sess.sessionId,
          identityHash,
          state: gDec.pair.canonicalState,
          plaintext: gDec.plaintext,
          opened,
          peerVerificationStatus,
          continuedExistingSession: true,
          glarePair: gDec.pair,
          glareResolution: gDec.from === "losing" && sess.awaitingFirstReply ? "keep_outbound" : undefined,
          latestPeerSentAtMs: gDec.from === "canonical"
            ? advancePeerSentAt(sess.latestPeerSentAtMs, gDec.plaintext) : sess.latestPeerSentAtMs,
        };
      }
      const dec = ratchetDecrypt(sess.state, packet, { nowMs });
      options.seenEnvelopeIds?.add(envIdHex);
      return {
        kind: "message",
        sessionId: sess.sessionId,
        identityHash,
        state: dec.state,
        plaintext: dec.plaintext,
        latestPeerSentAtMs: advancePeerSentAt(sess.latestPeerSentAtMs, dec.plaintext),
        opened,
        peerVerificationStatus,
        continuedExistingSession: true,
      };
    } catch (err) {
      if (err instanceof OrbitCryptoError && err.code === "STALE_OR_REPLAYED_COUNTER") {
        return { kind: "undecryptable", reason: "stale_or_evicted", sessionId: sess.sessionId, identityHash, opened };
      }
      if (err instanceof OrbitCryptoError && err.code === "SESSION_BREAK") {
        return {
          kind: "session_break",
          sessionId: sess.sessionId,
          identityHash,
          state: markSessionNeedsResync(sess.state),
          opened,
        };
      }
      throw err;
    }
  };

  if (!opened.isInit || !opened.pqxdhHeader) {
    if (!existingSession) {
      if (options.pendingNonInitBuffer) {
        options.pendingNonInitBuffer.add(identityHash, options.envelope, nowMs);
      }
      return { kind: "needs_handshake", reason: "no_session", identityHash, opened };
    }
    try {
      return decryptOnExisting(existingSession);
    } catch (err) {
      if (
        existingSession.awaitingFirstReply &&
        err instanceof OrbitCryptoError &&
        (err.code === "AEAD_FAILED" || err.code === "INVALID_PN")
      ) {
        if (options.pendingNonInitBuffer) {
          options.pendingNonInitBuffer.add(identityHash, options.envelope, nowMs);
        }
        return { kind: "needs_handshake", reason: "no_session", identityHash, opened };
      }
      throw err;
    }
  }

  const initTag = computeInitialReplayTag(senderTuple.ikDhPub, opened.pqxdhHeader.ekAPub, opened.pqxdhHeader.ctKem, {
    spkId: opened.pqxdhHeader.spkId,
    hasOpk: opened.pqxdhHeader.hasOpk,
    opkId: opened.pqxdhHeader.opkId,
    pqKeyId: opened.pqxdhHeader.pqKeyId,
  });
  const cachedEntry = options.seenInitCache.getEntry(opened.pqxdhHeader.spkId, initTag);
  if (cachedEntry !== undefined) {
    if (cachedEntry.identityHash !== identityHash) {
      throw new OrbitCryptoError("KEY_CHANGED", "Repeated init_tag does not match cached identityHash");
    }
    const sess = options.existingSessions.get(cachedEntry.identityHash);
    if (!sess) {
      return { kind: "duplicate", sessionId: cachedEntry.sessionId, identityHash, opened };
    }
    if (computeIdentityTupleHash(sess.identity) !== identityHash) {
      throw new OrbitCryptoError("KEY_CHANGED", "Existing session identity does not match authenticated sender");
    }
    return decryptOnExisting(sess);
  }

  const initResult = completeInitialHandshake({
    recipientIdentity: options.recipientIdentity,
    bundleSecrets: options.bundleSecrets,
    opened,
    senderTuple,
    identityHash,
    peerVerificationStatus,
    seenInitCache: options.seenInitCache,
    sessionId: options.sessionId,
    isKnownContact: peerVerificationStatus === "pinned_verified",
    nowMs,
  });
  if (initResult.kind === "message") {
    options.seenEnvelopeIds?.add(envIdHex);
    const incomingSentAt = initResult.latestPeerSentAtMs;
    const previousSentAt = existingSession?.latestPeerSentAtMs;
    const delayed = !!existingSession && !existingSession.state.needsResync &&
      incomingSentAt !== undefined && previousSentAt !== undefined && incomingSentAt < previousSentAt;
    if (existingSession && (existingSession.awaitingFirstReply || delayed)) {
      const glareResolution = delayed
        ? "keep_outbound"
        : resolveHandshakeGlare(options.recipientIdentity.ikSigPub, senderTuple.ikSigPub);
      const glarePair = createGlareSessionPair({
        canonicalState: glareResolution === "keep_outbound" ? existingSession.state : initResult.state,
        losingState: glareResolution === "keep_outbound" ? initResult.state : existingSession.state,
        createdAtMs: nowMs,
      });
      return {
        ...initResult,
        glarePair,
        glareResolution,
        latestPeerSentAtMs: glareResolution === "keep_outbound" ? previousSentAt : incomingSentAt,
      };
    }
  }
  return initResult;
}

/** Outward error wrapper (N7): collapses all envelope-open failure stages into OrbitEnvelopeError. */
export function openSealedEnvelopeOrThrow(options: {
  readonly recipientIdentity: LongTermIdentity;
  readonly bundleSecrets: BundleSecrets;
  readonly envelope: SealedEnvelope;
  readonly nowMs?: number | undefined;
}): OpenedSealedEnvelope {
  try {
    return openSealedEnvelope(options);
  } catch (err) {
    throw new OrbitEnvelopeError(err instanceof OrbitCryptoError ? err.code : undefined, err);
  }
}

/** Outward error wrapper (N7): collapses all envelope-reception failure stages into OrbitEnvelopeError. */
export function receiveEnvelopeOrThrow(options: ReceiveEnvelopeOptions): ReceiveEnvelopeResult {
  try {
    return receiveEnvelope(options);
  } catch (err) {
    throw new OrbitEnvelopeError(err instanceof OrbitCryptoError ? err.code : undefined, err);
  }
}

