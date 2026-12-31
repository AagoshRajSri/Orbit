import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256, sha512 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { argon2id } from "@noble/hashes/argon2.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import {
  AEAD_TAG_BYTES,
  ED25519_KEY_BYTES,
  ED25519_SIG_BYTES,
  MLKEM768_CT_BYTES,
  MLKEM768_PK_BYTES,
  MLKEM768_SK_BYTES,
  MLKEM768_SS_BYTES,
  SYMMETRIC_KEY_BYTES,
  X25519_KEY_BYTES,
  XCHACHA_NONCE_BYTES,
} from "./constants.js";
import { assertExactLength, isAllZero } from "./codec.js";
import { OrbitCryptoError } from "./errors.js";

export interface X25519KeyPair {
  readonly priv: Uint8Array;
  readonly pub: Uint8Array;
}

export interface Ed25519KeyPair {
  readonly priv: Uint8Array;
  readonly pub: Uint8Array;
}

export interface MlKemKeyPair {
  readonly priv: Uint8Array;
  readonly pub: Uint8Array;
}

export function randomBytes(len: number): Uint8Array {
  const buf = new Uint8Array(len);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function generateRandomX25519KeyPair(): X25519KeyPair {
  const kp = x25519.keygen();
  return { priv: kp.secretKey, pub: kp.publicKey };
}

export function x25519FromSeed(seed32: Uint8Array): X25519KeyPair {
  assertExactLength(seed32, X25519_KEY_BYTES, "x25519 seed");
  const kp = x25519.keygen(seed32.slice());
  return { priv: kp.secretKey.slice(), pub: kp.publicKey.slice() };
}

/** Derives the canonical X25519 public key from a 32-byte private key. */
export function x25519PublicFromPrivate(priv: Uint8Array): Uint8Array {
  assertExactLength(priv, X25519_KEY_BYTES, "x25519 private key");
  return x25519.getPublicKey(priv).slice();
}

export function ed25519FromSeed(seed32: Uint8Array): Ed25519KeyPair {
  assertExactLength(seed32, ED25519_KEY_BYTES, "ed25519 seed");
  const kp = ed25519.keygen(seed32.slice());
  return { priv: kp.secretKey.slice(), pub: kp.publicKey.slice() };
}

/** Computes X25519 ECDH shared secret and rejects all-zero low-order outputs. */
export function x25519SharedSecret(priv: Uint8Array, pub: Uint8Array): Uint8Array {
  assertExactLength(priv, X25519_KEY_BYTES, "x25519 private key");
  assertExactLength(pub, X25519_KEY_BYTES, "x25519 public key");
  const shared = x25519.getSharedSecret(priv, pub);
  if (isAllZero(shared)) {
    throw new OrbitCryptoError("LOW_ORDER_POINT", "X25519 produced all-zero shared secret");
  }
  return shared;
}

export function ed25519Sign(message: Uint8Array, priv: Uint8Array): Uint8Array {
  assertExactLength(priv, ED25519_KEY_BYTES, "ed25519 private key");
  return ed25519.sign(message, priv);
}

export function ed25519Verify(sig: Uint8Array, message: Uint8Array, pub: Uint8Array): boolean {
  if (sig.length !== ED25519_SIG_BYTES || pub.length !== ED25519_KEY_BYTES) {
    return false;
  }
  try {
    // Reject all small-order public keys (order 1, 2, 4, 8): 8 * A == O
    const point = ed25519.Point.fromBytes(pub);
    if (point.multiply(8n).equals(ed25519.Point.ZERO)) {
      return false;
    }
    // Enforce strict RFC 8032 verification (no ZIP-215 cofactor/non-canonical leniency)
    return ed25519.verify(sig, message, pub, { zip215: false });
  } catch {
    return false;
  }
}

export function sha256Hash(data: Uint8Array): Uint8Array {
  return sha256(data);
}

export function sha512Hash(data: Uint8Array): Uint8Array {
  return sha512(data);
}

export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBytes: number
): Uint8Array {
  return hkdf(sha256, ikm, salt, info, lengthBytes);
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return hmac(sha256, key, data);
}

export function generateRandomMlKem768KeyPair(): MlKemKeyPair {
  try {
    const kp = ml_kem768.keygen();
    return { pub: kp.publicKey, priv: kp.secretKey };
  } catch (err) {
    throw new OrbitCryptoError("MLKEM_FAILURE", (err as Error).message);
  }
}

/** Fail-closed ML-KEM-768 encapsulation. */
export function mlKem768Encapsulate(
  recipientPub: Uint8Array
): { readonly cipherText: Uint8Array; readonly sharedSecret: Uint8Array } {
  if (recipientPub.length !== MLKEM768_PK_BYTES) {
    throw new OrbitCryptoError("MLKEM_FAILURE", "Invalid ML-KEM-768 public key length");
  }
  try {
    const res = ml_kem768.encapsulate(recipientPub);
    if (res.cipherText.length !== MLKEM768_CT_BYTES || res.sharedSecret.length !== MLKEM768_SS_BYTES) {
      throw new OrbitCryptoError("MLKEM_FAILURE", "Unexpected ML-KEM-768 output lengths");
    }
    return { cipherText: res.cipherText, sharedSecret: res.sharedSecret };
  } catch (err) {
    if (err instanceof OrbitCryptoError) throw err;
    throw new OrbitCryptoError("MLKEM_FAILURE", (err as Error).message);
  }
}

/** Fail-closed ML-KEM-768 decapsulation. */
export function mlKem768Decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array {
  if (cipherText.length !== MLKEM768_CT_BYTES || secretKey.length !== MLKEM768_SK_BYTES) {
    throw new OrbitCryptoError("MLKEM_FAILURE", "Invalid ML-KEM-768 ciphertext or secret key length");
  }
  try {
    const ss = ml_kem768.decapsulate(cipherText, secretKey);
    assertExactLength(ss, MLKEM768_SS_BYTES, "ml-kem-768 shared secret");
    return ss;
  } catch (err) {
    if (err instanceof OrbitCryptoError) throw err;
    throw new OrbitCryptoError("MLKEM_FAILURE", (err as Error).message);
  }
}

export function aeadSeal(
  key32: Uint8Array,
  nonce24: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array
): Uint8Array {
  assertExactLength(key32, SYMMETRIC_KEY_BYTES, "AEAD key");
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "AEAD nonce");
  return xchacha20poly1305(key32, nonce24, aad).encrypt(plaintext);
}

export function aeadOpen(
  key32: Uint8Array,
  nonce24: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array
): Uint8Array {
  assertExactLength(key32, SYMMETRIC_KEY_BYTES, "AEAD key");
  assertExactLength(nonce24, XCHACHA_NONCE_BYTES, "AEAD nonce");
  if (ciphertext.length < AEAD_TAG_BYTES) {
    throw new OrbitCryptoError("AEAD_FAILED", "Ciphertext shorter than AEAD tag");
  }
  try {
    return xchacha20poly1305(key32, nonce24, aad).decrypt(ciphertext);
  } catch {
    throw new OrbitCryptoError("AEAD_FAILED", "XChaCha20-Poly1305 authentication failed");
  }
}

export function argon2idDerive(
  password: string | Uint8Array,
  salt: Uint8Array,
  options: { readonly m: number; readonly t: number; readonly p: number; readonly dkLen?: number }
): Uint8Array {
  return argon2id(password, salt, { m: options.m, t: options.t, p: options.p, dkLen: options.dkLen ?? 32 });
}

