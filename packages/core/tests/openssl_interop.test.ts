// @ts-nocheck
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
// 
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

function parseOpenSslVersion(out: string): number {
  const match = /OpenSSL\s+(\d+)\.(\d+)\.(\d+)/.exec(out);
  if (!match) return 0;
  return Number(match[1] ?? 0) * 100 + Number(match[2] ?? 0);
}

function toWslPath(winPath: string): string {
  return winPath.replace(/^([A-Za-z]):/, (_, d: string) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, "/");
}

type Runner =
  | { kind: "native"; bin: string }
  | { kind: "wsl"; bin: string }
  | { kind: "docker" };

function detectOpenSsl35Runner(): Runner | null {
  try {
    const out = execFileSync("openssl", ["version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (parseOpenSslVersion(out) >= 305) return { kind: "native", bin: "openssl" };
  } catch {
    // ignore
  }

  try {
    const out = execFileSync(
      "wsl",
      ["bash", "-lc", "for b in /usr/local/openssl-3.5/bin/openssl openssl; do if command -v $b >/dev/null 2>&1; then $b version; break; fi; done"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
    );
    if (parseOpenSslVersion(out) >= 305) {
      return { kind: "wsl", bin: "/usr/local/openssl-3.5/bin/openssl" };
    }
  } catch {
    // ignore
  }

  try {
    execFileSync("docker", ["info"], { encoding: "utf8", stdio: ["ignore", "ignore", "ignore"], timeout: 5000 });
    return { kind: "docker" };
  } catch {
    // ignore
  }

  return null;
}

function runShell(runner: Runner, workDir: string, script: string): string {
  if (runner.kind === "native") {
    return execFileSync("sh", ["-c", script.replace(/\/work/g, workDir)], { encoding: "utf8" });
  }
  if (runner.kind === "wsl") {
    const wslWork = toWslPath(workDir);
    const cmd = `export PATH=/usr/local/openssl-3.5/bin:$PATH; export LD_LIBRARY_PATH=/usr/local/openssl-3.5/lib64:/usr/local/openssl-3.5/lib:\${LD_LIBRARY_PATH:-}; ${script.replace(/\/work/g, wslWork)}`;
    return execFileSync("wsl", ["bash", "-lc", cmd], { encoding: "utf8" });
  }
  return execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${workDir}:/work`,
      "alpine:edge",
      "sh",
      "-c",
      `apk add --no-cache openssl >/dev/null 2>&1 && ${script}`,
    ],
    { encoding: "utf8" }
  );
}

describe("OpenSSL >= 3.5 CLI ML-KEM-768 Interop", () => {
  it("interoperates OpenSSL >= 3.5 ML-KEM-768 encap/decap in both directions with @noble/post-quantum", (ctx) => {
    const runner = detectOpenSsl35Runner();
    if (!runner) {
      if (process.env.CI === "true") {
        throw new Error("OpenSSL >= 3.5 (native, WSL2, or Docker) is mandatory in CI");
      }
      ctx.skip("SKIPPED (docker/openssl >= 3.5 unavailable locally)");
      return;
    }

    const workDir = mkdtempSync(join(tmpdir(), "orbit-ossl-mlkem-"));
    try {
      const versionOut = runShell(
        runner,
        workDir,
        [
          "openssl version",
          "openssl genpkey -algorithm ML-KEM-768 -out /work/ossl_priv.pem",
          "openssl pkey -in /work/ossl_priv.pem -pubout -out /work/ossl_pub.pem",
          "openssl pkey -in /work/ossl_priv.pem -pubout -outform DER -out /work/ossl_pub.der",
          "openssl pkeyutl -encap -inkey /work/ossl_pub.pem -pubin -out /work/ct_ossl.bin -secret /work/ss_ossl.bin",
        ].join(" && ")
      );

      expect(parseOpenSslVersion(versionOut)).toBeGreaterThanOrEqual(305);

      const osslPubDer = new Uint8Array(readFileSync(join(workDir, "ossl_pub.der")));
      expect(osslPubDer.length).toBeGreaterThanOrEqual(1184);
      const osslEk = osslPubDer.slice(osslPubDer.length - 1184);

      const ctOssl = new Uint8Array(readFileSync(join(workDir, "ct_ossl.bin")));
      const ssOssl = new Uint8Array(readFileSync(join(workDir, "ss_ossl.bin")));
      expect(ctOssl.length).toBe(1088);
      expect(ssOssl.length).toBe(32);

      // Direction A: @noble/post-quantum encapsulates -> OpenSSL decapsulates
      const nobleEnc = mlKem768Encapsulate(osslEk);
      writeFileSync(join(workDir, "ct_noble.bin"), nobleEnc.cipherText);

      runShell(
        runner,
        workDir,
        "openssl pkeyutl -decap -inkey /work/ossl_priv.pem -in /work/ct_noble.bin -secret /work/ss_decap_ossl.bin"
      );
      const ssDecapOssl = new Uint8Array(readFileSync(join(workDir, "ss_decap_ossl.bin")));
      expect(ssDecapOssl).toEqual(nobleEnc.sharedSecret);

      // Direction B: OpenSSL encapsulates to @noble/post-quantum public key -> @noble/post-quantum decapsulates
      const nobleKp = generateRandomMlKem768KeyPair();
      const spkiPrefix = osslPubDer.slice(0, osslPubDer.length - 1184);
      const nobleSpkiDer = new Uint8Array(spkiPrefix.length + 1184);
      nobleSpkiDer.set(spkiPrefix, 0);
      nobleSpkiDer.set(nobleKp.pub, spkiPrefix.length);
      writeFileSync(join(workDir, "noble_pub.der"), nobleSpkiDer);

      runShell(
        runner,
        workDir,
        "openssl pkeyutl -encap -inkey /work/noble_pub.der -keyform DER -pubin -out /work/ct_to_noble.bin -secret /work/ss_to_noble.bin"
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
