import { computeIdentityTupleHash } from "@orbit/core";
import { decodeOrbitInvite, type OrbitInvite } from "@orbit/client-sdk/browser";

export function readInvite(input: string, origin: string): { uri: string; invite: OrbitInvite } {
  const value = input.trim();
  if (value.length > 4096) throw new Error("This invite link is too long");
  let uri = value;
  if (!value.startsWith("orbit://")) {
    const link = new URL(value);
    if (link.origin !== origin || link.protocol !== "https:" || link.pathname !== "/" ||
        link.search || link.username || link.password) {
      throw new Error("Use an invite link from this Orbit relay");
    }
    uri = new URLSearchParams(link.hash.slice(1)).get("invite") ?? "";
  }
  const invite = decodeOrbitInvite(uri);
  if (invite.inboxId.length !== 16 || invite.identity.ikSigPub.length !== 32 ||
      invite.identity.ikDhPub.length !== 32 || invite.deliveryToken?.length !== 32) {
    throw new Error("This invite is missing valid contact or delivery information");
  }
  const device = new URL(uri).searchParams.get("dev");
  if (!Number.isInteger(invite.identity.deviceId) || invite.identity.deviceId < 1 ||
      invite.identity.deviceId > 0xffff_ffff || device !== String(invite.identity.deviceId)) {
    throw new Error("This invite has an invalid device ID");
  }
  return { uri, invite };
}

export function makeInviteLink(uri: string, origin: string): string {
  const link = new URL("/", origin);
  link.hash = new URLSearchParams({ invite: uri }).toString();
  return link.href;
}

export function inviteFingerprint(invite: OrbitInvite): string {
  return computeIdentityTupleHash(invite.identity).toUpperCase();
}

export function formatFingerprint(value: string): string {
  return value.match(/.{4}/g)?.join(" ") ?? value;
}

export function matchesFingerprint(value: string, expected: string): boolean {
  return value.replace(/[\s-]/g, "").toUpperCase() === expected;
}
