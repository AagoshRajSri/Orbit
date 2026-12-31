export type OrbitCryptoErrorCode =
  | "INVALID_LENGTH"
  | "TRAILING_BYTES"
  | "UNSUPPORTED_VERSION"
  | "UNSUPPORTED_SUITE"
  | "INVALID_SEED_PHRASE"
  | "INVALID_SEED_VERSION"
  | "INVALID_SIGNATURE"
  | "LOW_ORDER_POINT"
  | "MLKEM_FAILURE"
  | "KEY_CHANGED"
  | "UNVERIFIED_CLAIM"
  | "BUNDLE_EXPIRED"
  | "INITIAL_REPLAY_DETECTED"
  | "IDENTITY_INIT_QUOTA_EXCEEDED"
  | "INIT_CACHE_FULL"
  | "INIT_HANDSHAKE_TIMEOUT"
  | "INVALID_PREKEY_ID"
  | "SESSION_BREAK"
  | "STALE_OR_REPLAYED_COUNTER"
  | "INVALID_PN"
  | "MAX_SKIP_EXCEEDED"
  | "NO_SENDING_CHAIN"
  | "AEAD_FAILED"
  | "ROTATION_WINDOW_EXPIRED"
  | "INVALID_PADDING"
  | "INVALID_PAYLOAD"
  | "INVALID_STATE";

/** Typed fail-closed cryptographic/protocol error. */
export class OrbitCryptoError extends Error {
  public readonly code: OrbitCryptoErrorCode;

  public constructor(code: OrbitCryptoErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "OrbitCryptoError";
    this.code = code;
  }
}

/**
 * Single outward error class for envelope-processing failures (N7).
 * All failure stages emit identical outward `code` and `message`; detailed
 * codes remain strictly in local-only `diagnosticCode` / `cause`.
 */
export class OrbitEnvelopeError extends Error {
  public readonly code = "ENVELOPE_REJECTED" as const;
  private readonly _diagnosticCode?: string | undefined;

  public constructor(diagnosticCode?: string, cause?: unknown) {
    super("ENVELOPE_REJECTED: Envelope could not be processed");
    this.name = "OrbitEnvelopeError";
    Object.defineProperty(this, "_diagnosticCode", {
      value: diagnosticCode,
      enumerable: false,
      writable: false,
      configurable: false,
    });
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }

  public getDiagnosticCode(): string | undefined {
    return this._diagnosticCode;
  }
}

