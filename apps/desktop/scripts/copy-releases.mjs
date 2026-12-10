import fs from "node:fs";
import path from "node:path";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const RELEASE_DIR = path.join(DESKTOP_ROOT, "release");
const DIST_RELEASES = path.join(REPO_ROOT, "dist/releases");

fs.mkdirSync(DIST_RELEASES, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, "package.json"), "utf8"));
const version = String(pkg.version || "0.1.0");

const candidates = [
  `LSM.Comms-${version}-arm64.dmg`,
  `LSM.Comms-${version}-arm64-mac.zip`,
  `LSM.Comms-Setup-${version}.exe`,
  `LSM.Comms-Portable-${version}.exe`,
];

let copied = 0;
for (const file of candidates) {
  const src = path.join(RELEASE_DIR, file);
  if (fs.existsSync(src)) {
    const dest = path.join(DIST_RELEASES, file);
    fs.copyFileSync(src, dest);
    console.log(`Copied ${file} -> ${dest}`);
    copied++;
  }
}

if (copied === 0) {
  console.warn(`No desktop release binaries found in ${RELEASE_DIR} for v${version}`);
}
