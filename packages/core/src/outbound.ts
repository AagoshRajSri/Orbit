import { type PublicPrekeyBundle, verifyPrekeyBundle } from "./bundles.js";
import { constantTimeEqual, zeroize } from "./codec.js";
import { DEFAULT_MAX_INIT_MESSAGES, ENVELOPE_ID_BYTES, INIT_HANDSHAKE_TIMEOUT_MS } from "./constants.js";
import { OrbitCryptoError } from "./errors.js";
import { type LongTermIdentity, type PublicIdentityTuple } from "./identity.js";
import { type SignedEpkUpdate, padPlaintext, verifyEpkUpdateRecord } from "./payload.js";
import { type PQXDHHeader, buildAssociatedData, pqxdhInitiate } from "./pqxdh.js";
import { randomBytes } from "./primitives.js";
import { type RatchetState, initSenderRatchet, ratchetEncrypt } from "./ratchet.js";
import { type SealedEnvelope, encodeSealedEnvelope, sealEnvelope } from "./sealedBox.js";

type PrepareOutboundHandshakeOptions =
  | {
      readonly awaitingFirstReply: true;
      readonly handshakeStartedAtMs: number;
    }
  | {
      readonly awaitingFirstReply: false;
      readonly handshakeStartedAtMs?: number | undefined;
    };

export type PrepareOutboundOptions = (
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly recipientBundle: PublicPrekeyBundle;
      readonly expectedIdentity: PublicIdentityTuple;
      readonly expectedInboxId: Uint8Array;
      readonly tofu?: false | undefined;
      readonly latestEpkUpdate?: SignedEpkUpdate | undefined;
      readonly sessionState?: RatchetState | undefined;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly minBundleSeq?: number | undefined;
      readonly allowOtkFallback?: boolean | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly recipientBundle: PublicPrekeyBundle;
      readonly tofu: true;
      readonly expectedIdentity?: undefined;
      readonly expectedInboxId?: undefined;
      readonly latestEpkUpdate?: SignedEpkUpdate | undefined;
      readonly sessionState?: RatchetState | undefined;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly minBundleSeq?: number | undefined;
      readonly allowOtkFallback?: boolean | undefined;
      readonly nowMs?: number | undefined;
    }
  | {
      readonly senderIdentity: LongTermIdentity;
      readonly sessionState: RatchetState;
      readonly recipientIdentity: PublicIdentityTuple;
      readonly recipientInboxId: Uint8Array;
      readonly latestEpkUpdate: SignedEpkUpdate;
      readonly pqxdhHeader?: PQXDHHeader | undefined;
      readonly initCountSent?: number | undefined;
      readonly maxInitMessages?: number | undefined;
      readonly plaintext: Uint8Array;
      readonly envelopeId?: Uint8Array | undefined;
      readonly nowMs?: number | undefined;
    }
) &
  PrepareOutboundHandshakeOptions;

export interface PrepareOutboundResult {
  readonly envelope: SealedEnvelope;
  readonly wireBytes: Uint8Array;
  readonly nextState: RatchetState;
  readonly envelopeId: Uint8Array;
  readonly pqxdhHeader?: PQXDHHeader | undefined;
  readonly needsCommit: true;
}

/**
 * High-level outbound mirror of `receiveEnvelope` (rc2 Items 1 & 4):
 * - Verifies `recipientBundle` on EVERY path (signature, expiry, minBundleSeq, inboxId, expectedIdentity),
 * - Verifies existing `sessionState.ad` matches `buildAssociatedData(senderIdentity, recipientIdentity)`,
 * - Verifies latest `SignedEpkUpdate` (expiry, signature, inboxId),
 * - Enforces handshake state machine (`awaitingFirstReply`, `maxInitMessages`, `INIT_HANDSHAKE_TIMEOUT_MS`, `512 B` cap),
 * - Returns `{ envelope, wireBytes, nextState, envelopeId, needsCommit: true }` for `commitRatchetTransitionAsync`.
 */
export function prepareOutbound(options: PrepareOutboundOptions): PrepareOutboundResult {
  const nowMs = options.nowMs ?? Date.now();
  const envelopeId = options.envelopeId ? options.envelopeId.slice() : randomBytes(ENVELOPE_ID_BYTES);

  let recipientIdentity: PublicIdentityTuple;
  let recipientInboxId: Uint8Array;
  let epkId: number;
  let epkPub: Uint8Array;
  let activeState: RatchetState;
  let pqxdhHeader = options.pqxdhHeader;

  if ("recipientBundle" in options) {
    const verifiedBundle = verifyPrekeyBundle(options.recipientBundle, nowMs, {
      minBundleSeq: options.minBundleSeq,
      allowOtkFallback: options.allowOtkFallback,
    });
    if (!options.tofu) {
      if (
        options.expectedInboxId.length !== verifiedBundle.inboxId.length ||
        !constantTimeEqual(options.expectedInboxId, verifiedBundle.inboxId)
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Recipient inboxId does not match expected contact");
      }
      if (
        !constantTimeEqual(options.expectedIdentity.ikSigPub, verifiedBundle.ikSigPub) ||
        !constantTimeEqual(options.expectedIdentity.ikDhPub, verifiedBundle.ikDhPub) ||
        options.expectedIdentity.deviceId !== verifiedBundle.deviceId
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Recipient identity key does not match expected contact");
      }
    }

    recipientIdentity = {
      ikSigPub: verifiedBundle.ikSigPub,
      ikDhPub: verifiedBundle.ikDhPub,
      deviceId: verifiedBundle.deviceId,
    };
    recipientInboxId = verifiedBundle.inboxId;
    epkId = verifiedBundle.epkId;
    epkPub = verifiedBundle.epkEnvPub;

    if (options.latestEpkUpdate) {
      if (
        !verifyEpkUpdateRecord(options.latestEpkUpdate, recipientIdentity.ikSigPub, nowMs, {
          deviceId: recipientIdentity.deviceId,
        })
      ) {
        throw new OrbitCryptoError("BUNDLE_EXPIRED", "Latest EPK_UPDATE record is invalid or expired");
      }
      if (!constantTimeEqual(options.latestEpkUpdate.inboxId, recipientInboxId)) {
        throw new OrbitCryptoError("KEY_CHANGED", "EPK_UPDATE inboxId does not match recipient");
      }
      epkId = options.latestEpkUpdate.epkId;
      epkPub = options.latestEpkUpdate.epkPub;
    }

    if (!options.sessionState) {
      const initRes = options.tofu
        ? pqxdhInitiate({
            senderIdentity: options.senderIdentity,
            recipientBundle: verifiedBundle,
            tofu: true,
            minBundleSeq: options.minBundleSeq,
            allowOtkFallback: options.allowOtkFallback,
            nowMs,
          })
        : pqxdhInitiate({
            senderIdentity: options.senderIdentity,
            recipientBundle: verifiedBundle,
            expectedIdentity: options.expectedIdentity,
            expectedInboxId: options.expectedInboxId,
            minBundleSeq: options.minBundleSeq,
            allowOtkFallback: options.allowOtkFallback,
            nowMs,
          });
      activeState = initSenderRatchet(initRes.sessionKey, initRes.ad, verifiedBundle.spkPub);
      pqxdhHeader = initRes.header;
      zeroize(initRes.sessionKey);
    } else {
      const expectedAdInit = buildAssociatedData(options.senderIdentity, recipientIdentity);
      const expectedAdResp = buildAssociatedData(recipientIdentity, options.senderIdentity);
      if (
        !constantTimeEqual(options.sessionState.ad, expectedAdInit) &&
        !constantTimeEqual(options.sessionState.ad, expectedAdResp)
      ) {
        throw new OrbitCryptoError("KEY_CHANGED", "Existing session AD does not match recipient identity");
      }
      activeState = options.sessionState;
    }
  } else {
    recipientIdentity = options.recipientIdentity;
    recipientInboxId = options.recipientInboxId;
    const expectedAdInit = buildAssociatedData(options.senderIdentity, recipientIdentity);
    const expectedAdResp = buildAssociatedData(recipientIdentity, options.senderIdentity);
    if (
      !constantTimeEqual(options.sessionState.ad, expectedAdInit) &&
      !constantTimeEqual(options.sessionState.ad, expectedAdResp)
    ) {
      throw new OrbitCryptoError("KEY_CHANGED", "Existing session AD does not match recipient identity");
    }
    if (
      !verifyEpkUpdateRecord(options.latestEpkUpdate, recipientIdentity.ikSigPub, nowMs, {
        deviceId: recipientIdentity.deviceId,
      })
    ) {
      throw new OrbitCryptoError("BUNDLE_EXPIRED", "Latest EPK_UPDATE record is invalid or expired");
    }
    if (!constantTimeEqual(options.latestEpkUpdate.inboxId, recipientInboxId)) {
      throw new OrbitCryptoError("KEY_CHANGED", "EPK_UPDATE inboxId does not match recipient");
    }
    epkId = options.latestEpkUpdate.epkId;
    epkPub = options.latestEpkUpdate.epkPub;
    activeState = options.sessionState;
  }

  if (options.awaitingFirstReply) {
    if (
      typeof options.handshakeStartedAtMs !== "number" ||
      !Number.isFinite(options.handshakeStartedAtMs) ||
      options.handshakeStartedAtMs < 0
    ) {
      throw new OrbitCryptoError(
        "INVALID_PAYLOAD",
        "handshakeStartedAtMs must be a non-negative finite timestamp when awaitingFirstReply is true"
      );
    }
    if (nowMs - options.handshakeStartedAtMs > INIT_HANDSHAKE_TIMEOUT_MS) {
      throw new OrbitCryptoError("INIT_HANDSHAKE_TIMEOUT", "Initial handshake timed out awaiting first reply");
    }
  }
  const maxInit = options.maxInitMessages ?? DEFAULT_MAX_INIT_MESSAGES;
  const isInit = options.awaitingFirstReply && (options.initCountSent ?? 0) < maxInit;
  if (isInit && !pqxdhHeader) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "pqxdhHeader is required while awaitingFirstReply");
  }

  const paddedPlaintext = padPlaintext(options.plaintext, { isInit });
  const enc = ratchetEncrypt(activeState, paddedPlaintext);
  const envelope = sealEnvelope({
    senderIdentity: options.senderIdentity,
    recipientIdentity,
    recipientInboxId,
    recipientEpkId: epkId,
    recipientEpkPub: epkPub,
    envelopeId,
    isInit,
    pqxdhHeader: isInit ? pqxdhHeader : undefined,
    ratchetBytes: enc.packetBytes,
  });
  const wireBytes = encodeSealedEnvelope(envelope);

  return {
    envelope,
    wireBytes,
    nextState: enc.state,
    envelopeId,
    pqxdhHeader: isInit ? pqxdhHeader : undefined,
    needsCommit: true,
  };
}

