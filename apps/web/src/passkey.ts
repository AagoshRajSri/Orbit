import { bytesToHex } from "@orbit/core";

const random = () => crypto.getRandomValues(new Uint8Array(32));
const input = new TextEncoder().encode("Orbit browser vault unlock v1");
const extensions = { prf: { eval: { first: input } } };

function secretFrom(credential: PublicKeyCredential): string | undefined {
  const result = credential.getClientExtensionResults().prf?.results?.first;
  if (!(result instanceof ArrayBuffer) || result.byteLength !== 32) return undefined;
  const bytes = new Uint8Array(result);
  try { return bytesToHex(bytes); } finally { bytes.fill(0); }
}

export async function unlockWithPasskey(id: ArrayBuffer): Promise<string> {
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: random(), allowCredentials: [{ type: "public-key", id }],
    userVerification: "required", extensions, timeout: 60000,
  } });
  if (!(credential instanceof PublicKeyCredential)) throw new Error("Unlock cancelled.");
  const secret = secretFrom(credential);
  if (!secret) throw new Error("This passkey cannot unlock this vault. Use your recovery file.");
  return secret;
}

export async function createPasskey(name: string) {
  const credential = await navigator.credentials.create({ publicKey: {
    rp: { name: "Orbit" }, challenge: random(),
    user: { id: random(), name, displayName: name },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    attestation: "none", extensions, timeout: 60000,
  } });
  if (!(credential instanceof PublicKeyCredential)) throw new Error("Passkey setup cancelled.");
  if (!credential.getClientExtensionResults().prf?.enabled) {
    throw new Error("This device cannot protect an Orbit vault with this passkey. Choose a vault passphrase below.");
  }
  const secret = secretFrom(credential) ?? await unlockWithPasskey(credential.rawId);
  return { id: credential.rawId, secret };
}
