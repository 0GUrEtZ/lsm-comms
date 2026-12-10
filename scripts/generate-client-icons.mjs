#!/usr/bin/env node
/**
 * Generates macOS (.icns), Windows (.ico), Linux/Tray (.png), and Mobile (.png)
 * application icons from the source 512x512 web icon without external image deps.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SRC_PNG = path.resolve(ROOT, "apps/web/public/icon-512.png");
const DESKTOP_BUILD_DIR = path.resolve(ROOT, "apps/desktop/build");
const MOBILE_ASSETS_DIR = path.resolve(ROOT, "apps/mobile/assets");

if (!fs.existsSync(SRC_PNG)) {
  throw new Error(`Source icon not found: ${SRC_PNG}`);
}

fs.mkdirSync(DESKTOP_BUILD_DIR, { recursive: true });
fs.mkdirSync(MOBILE_ASSETS_DIR, { recursive: true });

function resizePng(src, dest, size) {
  execFileSync("sips", ["-z", String(size), String(size), src, "--out", dest], {
    stdio: "pipe",
  });
}

function createIcoFromPngBuffers(entries) {
  // ICO header: reserved(2)=0, type(2)=1, count(2)
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  let offset = 6 + entries.length * 16;

  for (const { size, buffer } of entries) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0); // width (0 means 256)
    entry.writeUInt8(size >= 256 ? 0 : size, 1); // height (0 means 256)
    entry.writeUInt8(0, 2); // color count
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(buffer.length, 8); // size in bytes
    entry.writeUInt32LE(offset, 12); // offset
    dirEntries.push(entry);
    offset += buffer.length;
  }

  return Buffer.concat([header, ...dirEntries, ...entries.map((e) => e.buffer)]);
}

// 1. Desktop PNGs & Tray icons
const desktopIconPng = path.join(DESKTOP_BUILD_DIR, "icon.png");
fs.copyFileSync(SRC_PNG, desktopIconPng);
resizePng(SRC_PNG, path.join(DESKTOP_BUILD_DIR, "tray.png"), 32);
resizePng(SRC_PNG, path.join(DESKTOP_BUILD_DIR, "trayTemplate.png"), 22);
resizePng(SRC_PNG, path.join(DESKTOP_BUILD_DIR, "trayTemplate@2x.png"), 44);
resizePng(SRC_PNG, path.join(DESKTOP_BUILD_DIR, "tray-mac.png"), 20);
resizePng(SRC_PNG, path.join(DESKTOP_BUILD_DIR, "tray-mac@2x.png"), 40);

// 2. macOS .icns via iconset + iconutil
const iconsetDir = path.join(DESKTOP_BUILD_DIR, "icon.iconset");
fs.rmSync(iconsetDir, { recursive: true, force: true });
fs.mkdirSync(iconsetDir, { recursive: true });

const icnsSizes = [
  [16, "icon_16x16.png"],
  [32, "icon_16x16@2x.png"],
  [32, "icon_32x32.png"],
  [64, "icon_32x32@2x.png"],
  [128, "icon_128x128.png"],
  [256, "icon_128x128@2x.png"],
  [256, "icon_256x256.png"],
  [512, "icon_256x256@2x.png"],
  [512, "icon_512x512.png"],
  [1024, "icon_512x512@2x.png"],
];

for (const [size, filename] of icnsSizes) {
  resizePng(SRC_PNG, path.join(iconsetDir, filename), size);
}

const icnsPath = path.join(DESKTOP_BUILD_DIR, "icon.icns");
execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath], { stdio: "pipe" });
fs.rmSync(iconsetDir, { recursive: true, force: true });

// 3. Windows .ico (256, 64, 48, 32, 16)
const icoTmpDir = path.join(DESKTOP_BUILD_DIR, ".ico-tmp");
fs.rmSync(icoTmpDir, { recursive: true, force: true });
fs.mkdirSync(icoTmpDir, { recursive: true });

const icoEntries = [];
for (const size of [256, 64, 48, 32, 16]) {
  const outPng = path.join(icoTmpDir, `icon-${size}.png`);
  resizePng(SRC_PNG, outPng, size);
  icoEntries.push({ size, buffer: fs.readFileSync(outPng) });
}

const icoPath = path.join(DESKTOP_BUILD_DIR, "icon.ico");
fs.writeFileSync(icoPath, createIcoFromPngBuffers(icoEntries));
fs.rmSync(icoTmpDir, { recursive: true, force: true });

// 4. Mobile assets (1024x1024 icon & adaptive-icon, 512x512 splash-icon)
resizePng(SRC_PNG, path.join(MOBILE_ASSETS_DIR, "icon.png"), 1024);
resizePng(SRC_PNG, path.join(MOBILE_ASSETS_DIR, "adaptive-icon.png"), 1024);
fs.copyFileSync(SRC_PNG, path.join(MOBILE_ASSETS_DIR, "splash-icon.png"));

console.log("Generated icons successfully:");
console.log(" -", desktopIconPng);
console.log(" -", icnsPath);
console.log(" -", icoPath);
console.log(" -", path.join(MOBILE_ASSETS_DIR, "icon.png"));
console.log(" -", path.join(MOBILE_ASSETS_DIR, "adaptive-icon.png"));
console.log(" -", path.join(MOBILE_ASSETS_DIR, "splash-icon.png"));
