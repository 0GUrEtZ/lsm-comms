#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const args = process.argv.slice(2);
const versionArg = args.find((a) => !a.startsWith("-"));
const buildFlagIdx = args.indexOf("--build");
const explicitBuild =
  buildFlagIdx >= 0 && args[buildFlagIdx + 1] ? Number(args[buildFlagIdx + 1]) : null;

if (!versionArg || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(versionArg)) {
  console.error("Использование: pnpm release:bump <semver> [--build <number>]");
  console.error("Пример:        pnpm release:bump 0.2.0");
  process.exit(1);
}

function updateJson(relPath, mutator) {
  const fullPath = path.resolve(ROOT, relPath);
  const data = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  mutator(data);
  fs.writeFileSync(fullPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return data;
}

updateJson("package.json", (pkg) => {
  pkg.version = versionArg;
});

updateJson("apps/desktop/package.json", (pkg) => {
  pkg.version = versionArg;
});

updateJson("apps/mobile/package.json", (pkg) => {
  pkg.version = versionArg;
});

let nextVersionCode = 1;
updateJson("apps/mobile/app.json", (cfg) => {
  cfg.expo = cfg.expo || {};
  cfg.expo.version = versionArg;
  cfg.expo.android = cfg.expo.android || {};
  const prevCode = Number(cfg.expo.android.versionCode) || 1;
  nextVersionCode =
    explicitBuild && Number.isInteger(explicitBuild) && explicitBuild > 0
      ? explicitBuild
      : prevCode + 1;
  cfg.expo.android.versionCode = nextVersionCode;
});

console.log(
  `Версия обновлена до ${versionArg} (Android versionCode=${nextVersionCode}) в package.json, apps/desktop/package.json, apps/mobile/package.json и apps/mobile/app.json.`,
);