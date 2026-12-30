import { expect, it, vi } from "vitest";
import { decodeOrbitInvite, encodeOrbitInvite, type OrbitInvite } from "../src/invites.js";

it("decodes an invite when Chrome 113 treats the custom authority as a path", () => {
  const invite: OrbitInvite = {
    version: 1,
    inboxId: new Uint8Array(16).fill(1),
    identity: {
      ikSigPub: new Uint8Array(32).fill(2),
      ikDhPub: new Uint8Array(32).fill(3),
      deviceId: 1,
    },
    deliveryToken: new Uint8Array(32).fill(4),
    label: "Orbit test",
  };
  const uri = encodeOrbitInvite(invite);
  class Chrome113URL extends URL {
    override get hostname() { return ""; }
    override get pathname() { return `//${super.host}${super.pathname}`; }
  }

  vi.stubGlobal("URL", Chrome113URL);
  try {
    expect(decodeOrbitInvite(uri)).toEqual(invite);
    expect(() => decodeOrbitInvite(uri.replace("://invite?", "://other?"))).toThrow("Invalid Orbit invite URI");
    expect(() => decodeOrbitInvite(uri.replace("://invite?", "://invite/extra?"))).toThrow("Invalid Orbit invite URI");
  } finally {
    vi.unstubAllGlobals();
  }
});
