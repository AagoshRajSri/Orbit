import {
  bytesToHex,
  constantTimeEqual,
  hexToBytes,
  OrbitCryptoError,
  type PublicIdentityTuple,
  type PublicPrekeyBundle,
} from "@orbit/core";

export interface OrbitInvite {
  readonly version: 1;
  readonly inboxId: Uint8Array;
  readonly identity: PublicIdentityTuple;
  readonly deliveryToken?: Uint8Array | undefined;
  readonly label?: string | undefined;
}

export function encodeOrbitInvite(invite: OrbitInvite): string {
  const params = new URLSearchParams();
  params.set("v", "1");
  params.set("inbox", bytesToHex(invite.inboxId));
  params.set("ikSig", bytesToHex(invite.identity.ikSigPub));
  params.set("ikDh", bytesToHex(invite.identity.ikDhPub));
  params.set("dev", String(invite.identity.deviceId));
  if (invite.deliveryToken) {
    params.set("tok", bytesToHex(invite.deliveryToken));
  }
  if (invite.label) {
    params.set("label", invite.label);
  }
  return `orbit://invite?${params.toString()}`;
}

export function decodeOrbitInvite(uri: string): OrbitInvite {
  const parsed = new URL(uri);
  // Older Chromium exposes the custom-scheme authority as an opaque path.
  const legacyAuthority = parsed.hostname === "" && parsed.pathname === "//invite" && uri.startsWith("orbit://invite?");
  if (parsed.protocol !== "orbit:" || (parsed.hostname !== "invite" && !legacyAuthority)) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Invalid Orbit invite URI");
  }
  const v = parsed.searchParams.get("v");
  if (v !== "1") {
    throw new OrbitCryptoError("UNSUPPORTED_VERSION", `Unsupported invite version ${String(v)}`);
  }
  const inboxHex = parsed.searchParams.get("inbox");
  const ikSigHex = parsed.searchParams.get("ikSig");
  const ikDhHex = parsed.searchParams.get("ikDh");
  const devStr = parsed.searchParams.get("dev");
  if (!inboxHex || !ikSigHex || !ikDhHex || !devStr) {
    throw new OrbitCryptoError("INVALID_PAYLOAD", "Missing required invite fields");
  }
  const tokHex = parsed.searchParams.get("tok");
  const label = parsed.searchParams.get("label") ?? undefined;
  return {
    version: 1,
    inboxId: hexToBytes(inboxHex),
    identity: {
      ikSigPub: hexToBytes(ikSigHex),
      ikDhPub: hexToBytes(ikDhHex),
      deviceId: Number.parseInt(devStr, 10),
    },
    deliveryToken: tokHex ? hexToBytes(tokHex) : undefined,
    label,
  };
}

/** Rejects a fetched directory bundle if it does not match the invite's pinned identity/inbox. */
export function assertBundleMatchesInvite(bundle: PublicPrekeyBundle, invite: OrbitInvite): void {
  if (
    bundle.inboxId.length !== invite.inboxId.length ||
    !constantTimeEqual(bundle.inboxId, invite.inboxId) ||
    !constantTimeEqual(bundle.ikSigPub, invite.identity.ikSigPub) ||
    !constantTimeEqual(bundle.ikDhPub, invite.identity.ikDhPub) ||
    bundle.deviceId !== invite.identity.deviceId
  ) {
    throw new OrbitCryptoError("KEY_CHANGED", "Fetched directory bundle does not match invite identity fingerprint");
  }
}

