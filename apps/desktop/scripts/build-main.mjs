import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const appVersion = String(pkg.version || "0.1.0");
const outDir = path.join(ROOT, "dist-electron");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "ui"), { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  sourcemap: false,
  minify: false,
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
};

await Promise.all([
  build({
    ...common,
    entryPoints: [path.join(ROOT, "src/main.ts")],
    outfile: path.join(outDir, "main.cjs"),
  }),
  build({
    ...common,
    entryPoints: [path.join(ROOT, "src/preload.ts")],
    outfile: path.join(outDir, "preload.cjs"),
  }),
  build({
    ...common,
    entryPoints: [path.join(ROOT, "src/picker-preload.ts")],
    outfile: path.join(outDir, "picker-preload.cjs"),
  }),
  build({
    ...common,
    entryPoints: [path.join(ROOT, "src/connect-preload.ts")],
    outfile: path.join(outDir, "connect-preload.cjs"),
  }),
  build({
    ...common,
    entryPoints: [path.join(ROOT, "src/updater-preload.ts")],
    outfile: path.join(outDir, "updater-preload.cjs"),
  }),
]);

for (const htmlFile of ["connect.html", "screen-picker.html", "updater.html"]) {
  fs.copyFileSync(path.join(ROOT, "src/ui", htmlFile), path.join(outDir, "ui", htmlFile));
}

console.log(`Built desktop main/preload bundles (v${appVersion}) -> ${outDir}`);
