import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist/browser", { recursive: true });
await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2023",
  outfile: "dist/browser/app.js",
});
const assets = ["index.html", "app.css", "manifest.webmanifest", "orbit.png", "orbit-dark.png", "theme.js"];
await Promise.all(assets.map((asset) => copyFile(asset, `dist/browser/${asset}`)));
