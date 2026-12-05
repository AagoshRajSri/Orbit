// @ts-nocheck
// 
// 
import { execSync } from "node:child_process";

const FORBIDDEN_PATTERN = /\b(A?GPL|LGPL|SSPL|WTFPL|UNLICENSED|UNKNOWN)\b/i;

const raw = execSync("pnpm licenses list --json", { encoding: "utf8" });
const parsed = JSON.parse(raw);

const violations = [];
for (const [licenseExpr, packages] of Object.entries(parsed)) {
  if (FORBIDDEN_PATTERN.test(licenseExpr) || licenseExpr.trim() === "") {
    for (const pkg of packages) {
      violations.push({
        name: pkg.name,
        version: pkg.versions?.join(", ") ?? "unknown",
        license: licenseExpr || "MISSING",
      });
    }
  }
}

if (violations.length > 0) {
  console.error("Disallowed or unknown dependency licenses detected:");
  for (const v of violations) {
    console.error(` - ${v.name}@${v.version}: ${v.license}`);
  }
  process.exit(1);
}

const licenseCount = Object.keys(parsed).length;
const pkgCount = Object.values(parsed).reduce((sum, arr) => sum + arr.length, 0);
console.log(`License check passed: ${pkgCount} packages across ${licenseCount} permissive license groups.`);

