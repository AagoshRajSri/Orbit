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
await Promise.all(["index.html", "app.css", "orbit.png", "orbit-dark.png", "theme.js"].map((asset) => copyFile(asset, `dist/browser/${asset}`)));
