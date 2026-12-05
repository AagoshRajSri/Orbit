import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  generateRandomMlKem768KeyPair,
  mlKem768Decapsulate,
  mlKem768Encapsulate,
} from "../src/primitives.js";

describe("OpenSSL >= 3.5 CLI ML-KEM-768 Interop (via Docker)", () => {
  it("interoperates OpenSSL >= 3.5 ML-KEM-768 encap/decap in both directions with @noble/post-quantum", () => {
    const workDir = mkdtempSync(join(tmpdir(), "orbit-ossl-mlkem-"));
    try {
      // Ensure local cached image exists or use alpine:edge with openssl >= 3.5
      // Verify exact OpenSSL version >= 3.5.0 inside container
      const versionOut = execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${workDir}:/work`,
          "alpine:edge",
          "sh",
          "-c",
          [
            "apk add --no-cache openssl >/dev/null 2>&1",
            "openssl version",
            // 1. OpenSSL generates ML-KEM-768 keypair (PEM + DER raw pub/priv)
            "openssl genpkey -algorithm ML-KEM-768 -out /work/ossl_priv.pem",
            "openssl pkey -in /work/ossl_priv.pem -pubout -out /work/ossl_pub.pem",
            "openssl pkey -in /work/ossl_priv.pem -pubout -outform DER -out /work/ossl_pub.der",
            // 2. OpenSSL encapsulates to its own public key -> produces ct_ossl.bin + ss_ossl.bin
            "openssl pkeyutl -encap -inkey /work/ossl_pub.pem -pubin -out /work/ct_ossl.bin -secret /work/ss_ossl.bin",
          ].join(" && "),
        ],
        { encoding: "utf8" }
      );

      const match = /OpenSSL\s+(\d+)\.(\d+)\.(\d+)/.exec(versionOut);
      expect(match).not.toBeNull();
      const major = Number(match?.[1] ?? 0);
      const minor = Number(match?.[2] ?? 0);
      expect(major * 100 + minor).toBeGreaterThanOrEqual(305);

      // SPKI DER for ML-KEM-768 has a fixed 22-byte ASN.1 header before the 1184-byte ek!
      const osslPubDer = new Uint8Array(readFileSync(join(workDir, "ossl_pub.der")));
      expect(osslPubDer.length).toBeGreaterThanOrEqual(1184);
      const osslEk = osslPubDer.slice(osslPubDer.length - 1184);

      const ctOssl = new Uint8Array(readFileSync(join(workDir, "ct_ossl.bin")));
      const ssOssl = new Uint8Array(readFileSync(join(workDir, "ss_ossl.bin")));
      expect(ctOssl.length).toBe(1088);
      expect(ssOssl.length).toBe(32);

      // Direction A: @noble/post-quantum encapsulates to OpenSSL's public key -> OpenSSL decapsulates
      const nobleEnc = mlKem768Encapsulate(osslEk);
      writeFileSync(join(workDir, "ct_noble.bin"), nobleEnc.cipherText);

      execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${workDir}:/work`,
          "alpine:edge",
          "sh",
          "-c",
          "apk add --no-cache openssl >/dev/null 2>&1 && openssl pkeyutl -decap -inkey /work/ossl_priv.pem -in /work/ct_noble.bin -secret /work/ss_decap_ossl.bin",
        ],
        { encoding: "utf8" }
      );
      const ssDecapOssl = new Uint8Array(readFileSync(join(workDir, "ss_decap_ossl.bin")));
      expect(ssDecapOssl).toEqual(nobleEnc.sharedSecret);

      // Direction B: OpenSSL encapsulates to @noble/post-quantum public key -> @noble/post-quantum decapsulates
      const nobleKp = generateRandomMlKem768KeyPair();
      // Wrap nobleKp.pub (1184 B) in the exact SPKI DER prefix from OpenSSL's ossl_pub.der
      const spkiPrefix = osslPubDer.slice(0, osslPubDer.length - 1184);
      const nobleSpkiDer = new Uint8Array(spkiPrefix.length + 1184);
      nobleSpkiDer.set(spkiPrefix, 0);
      nobleSpkiDer.set(nobleKp.pub, spkiPrefix.length);
      writeFileSync(join(workDir, "noble_pub.der"), nobleSpkiDer);

      execFileSync(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${workDir}:/work`,
          "alpine:edge",
          "sh",
          "-c",
          "apk add --no-cache openssl >/dev/null 2>&1 && openssl pkeyutl -encap -inkey /work/noble_pub.der -keyform DER -pubin -out /work/ct_to_noble.bin -secret /work/ss_to_noble.bin",
        ],
        { encoding: "utf8" }
      );
      const ctToNoble = new Uint8Array(readFileSync(join(workDir, "ct_to_noble.bin")));
      const ssToNoble = new Uint8Array(readFileSync(join(workDir, "ss_to_noble.bin")));
      const nobleDecap = mlKem768Decapsulate(ctToNoble, nobleKp.priv);
      expect(nobleDecap).toEqual(ssToNoble);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 60000);
});
