import { constantTimeEqual } from "./codec.js";
import { type PublicIdentityTuple } from "./identity.js";
import { type OpenedSealedEnvelope } from "./sealedBox.js";

export interface ContactRecord {
  readonly contactId: string;
  readonly inboxId: Uint8Array;
  readonly identity: PublicIdentityTuple;
  readonly trustState?: string;
}

export interface SealedSenderResolution {
  readonly status: "pinned_verified" | "unverified_tofu" | "unverified_claim";
  readonly quarantined: boolean;
  readonly matchedContact?: ContactRecord | undefined;
  readonly conflictingContact?: ContactRecord | undefined;
}

/**
 * Resolve an authenticated Sealed Sender envelope against local contacts.
 * Contacts are keyed strictly by authenticated identity tuple (ikSigPub, ikDhPub, deviceId),
 * NEVER by the unauthenticated claimed `senderInboxId`. Any envelope claiming a known contact's
 * `inboxId` with a different identity tuple is quarantined as `"unverified_claim"`.
 */
export function resolveSealedSenderContact(
  opened: OpenedSealedEnvelope,
  contacts: readonly ContactRecord[]
): SealedSenderResolution {
  for (const contact of contacts) {
    const matchesSig = constantTimeEqual(contact.identity.ikSigPub, opened.senderIkSigPub);
    const matchesDh = constantTimeEqual(contact.identity.ikDhPub, opened.senderIkDhPub);
    const matchesDev = contact.identity.deviceId === opened.senderDeviceId;
    if (matchesSig && matchesDh && matchesDev) {
      return { status: "pinned_verified", quarantined: false, matchedContact: contact };
    }
  }
  for (const contact of contacts) {
    if (constantTimeEqual(contact.inboxId, opened.senderInboxId)) {
      return { status: "unverified_claim", quarantined: true, conflictingContact: contact };
    }
  }
  return { status: "unverified_tofu", quarantined: false };
}

