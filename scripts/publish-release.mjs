#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

function getArg(flag, fallback = undefined) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

function detectPlatform(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".dmg")) {
    return lower.includes("x64") ? "desktop_mac_x64" : "desktop_mac_arm64";
  }
  if (lower.endsWith(".exe")) {
    if (lower.includes("portable")) return "desktop_win_portable";
    if (lower.includes("setup") || lower.includes("x64")) return "desktop_win_x64";
    return "desktop_win_x64";
  }
  if (lower.endsWith(".apk")) {
    return lower.includes("universal") ? "android_universal" : "android_arm64";
  }
  return null;
}

function extractVersion(fileName, fallbackVersion) {
  const withoutExt = fileName.replace(/\.(dmg|zip|exe|apk)$/i, "");
  const withoutArch = withoutExt.replace(
    /(?:-android-arm64|-android-universal|-arm64|-x64|-mac)$/i,
    "",
  );
  const match = withoutArch.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match?.[1] || fallbackVersion;
}

async function main() {
  const server = (
    getArg("--server") ||
    process.env.LSM_RELEASE_SERVER ||
    "https://comms.countryclub.dev"
  ).replace(/\/+$/, "");
  const dir = path.resolve(ROOT, getArg("--dir") || "dist/releases");
  const channel = getArg("--channel") || "stable";
  const notes = getArg("--notes") || "";
  const mandatory = hasFlag("--mandatory");
  const minVersion = getArg("--min-version");

  let token = getArg("--token") || process.env.LSM_RELEASE_TOKEN || "";
  const email = getArg("--email") || process.env.LSM_RELEASE_EMAIL || "";
  const password = getArg("--password") || process.env.LSM_RELEASE_PASSWORD || "";

  if (!token) {
    if (!email || !password) {
      console.error(
        "Укажите --token <admin_jwt> или --email <admin> --password <pass> (либо env LSM_RELEASE_TOKEN / LSM_RELEASE_EMAIL + LSM_RELEASE_PASSWORD).",
      );
      process.exit(1);
    }
    const loginRes = await fetch(`${server}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const loginData = await loginRes.json().catch(() => ({}));
    if (!loginRes.ok || !loginData.token) {
      console.error(`Ошибка входа на ${server}: ${loginData.error || `HTTP ${loginRes.status}`}`);
      process.exit(1);
    }
    token = loginData.token;
  }

  if (!fs.existsSync(dir)) {
    console.error(`Директория не найдена: ${dir}`);
    process.exit(1);
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const mobileApp = JSON.parse(fs.readFileSync(path.join(ROOT, "apps/mobile/app.json"), "utf8"));
  const defaultVersion = String(rootPkg.version || "0.1.0");
  const defaultBuild = Number(mobileApp?.expo?.android?.versionCode) || 1;
  const explicitBuild = getArg("--build") ? Number(getArg("--build")) : null;

  const entries = fs.readdirSync(dir).sort();
  const candidates = entries
    .map((fileName) => {
      const platform = detectPlatform(fileName);
      if (!platform) return null;
      return {
        fileName,
        fullPath: path.join(dir, fileName),
        platform,
        version: extractVersion(fileName, defaultVersion),
        versionCode: explicitBuild || defaultBuild,
      };
    })
    .filter(Boolean);

  if (candidates.length === 0) {
    console.error(`В ${dir} не найдено подходящих сборок (.dmg, .exe, .apk).`);
    process.exit(1);
  }

  console.log(`Публикация ${candidates.length} сборок на ${server} (канал: ${channel})...`);

  const results = [];
  for (const item of candidates) {
    const stat = fs.statSync(item.fullPath);
    const blob = await fs.openAsBlob(item.fullPath);
    const form = new FormData();
    form.append("platform", item.platform);
    form.append("channel", channel);
    form.append("version", item.version);
    form.append("versionCode", String(item.versionCode));
    form.append("mandatory", mandatory ? "true" : "false");
    if (minVersion) form.append("minSupportedVersion", minVersion);
    form.append("releaseNotes", notes);
    form.append("file", blob, item.fileName);

    console.log(
      `-> Загрузка ${item.fileName} (${item.platform} v${item.version}, ${(stat.size / (1024 * 1024)).toFixed(1)} MiB)...`,
    );

    const res = await fetch(`${server}/api/v1/admin/releases`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
      },
      body: form,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.release) {
      console.error(`Ошибка загрузки ${item.fileName}: ${data.error || `HTTP ${res.status}`}`);
      process.exit(1);
    }

    results.push({
      platform: data.release.platform,
      version: data.release.version,
      build: data.release.versionCode,
      sizeMiB: (data.release.sizeBytes / (1024 * 1024)).toFixed(1),
      sha256: data.release.sha256,
      downloadUrl: `${server}${data.release.downloadUrl}`,
    });
  }

  console.table(results);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});