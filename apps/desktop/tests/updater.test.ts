import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import type * as ConfigMod from "../src/config.js";
import type * as UpdaterMod from "../src/updater.js";

const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-desktop-test-"));

type ModuleLoader = (request: string, parent: unknown, isMain: boolean) => unknown;
const modInternal = Module as unknown as { _load: ModuleLoader };
const origLoad = modInternal._load;

modInternal._load = function mockedElectronLoad(
  request: string,
  parent: unknown,
  isMain: boolean,
) {
  if (request === "electron") {
    return {
      app: {
        getPath: (name: string) => (name === "userData" ? tmpUserData : os.tmpdir()),
        isPackaged: false,
        quit: () => {},
      },
      shell: {
        openPath: async () => "",
        showItemInFolder: () => {},
      },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

// Load desktop CJS modules synchronously after mocking `electron`
// eslint-disable-next-line @typescript-eslint/no-require-imports
const configMod = require("../src/config.ts") as typeof ConfigMod;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const updaterMod = require("../src/updater.ts") as typeof UpdaterMod;

let compareSemver!: (a: string, b: string) => number;
let apiPool: { end: () => Promise<void> } | null = null;

before(async () => {
  const updatesRoute = await import("../../api/src/routes/updates.js");
  compareSemver = updatesRoute.compareSemver;
  const dbMod = await import("../../api/src/db/index.js");
  apiPool = dbMod.pool;
});

after(async () => {
  modInternal._load = origLoad;
  fs.rmSync(tmpUserData, { recursive: true, force: true });
  await apiPool?.end().catch(() => {});
});

test("desktop/config: validateBoundsForDisplays handles disconnected external monitors & clamping", () => {
  const {
    validateBoundsForDisplays,
    normalizeServerUrl,
    normalizeDesktopTheme,
    loadConfig,
    saveConfig,
  } = configMod;

  const primary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 25, width: 1920, height: 1055 },
  };
  const externalMonitor = {
    id: 2,
    bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
    workArea: { x: 1920, y: 0, width: 2560, height: 1440 },
  };

  // No displays connected -> returns sanitized dimensions
  assert.deepEqual(validateBoundsForDisplays({ width: 1100, height: 700, x: 500, y: 200 }, []), {
    width: 1100,
    height: 700,
  });

  // Missing coordinates -> centered on primary workArea
  const centered = validateBoundsForDisplays({ width: 1000, height: 600 }, [primary], primary);
  assert.deepEqual(centered, { width: 1000, height: 600, x: 460, y: 253 });

  // Window saved on connected external monitor is preserved
  const onExternal = validateBoundsForDisplays(
    { width: 1200, height: 800, x: 2200, y: 120 },
    [primary, externalMonitor],
    primary,
  );
  assert.deepEqual(onExternal, { width: 1200, height: 800, x: 2200, y: 120 });

  // External monitor disconnected -> off-screen window falls back to centered defaults on primary
  const fallbackAfterDisconnect = validateBoundsForDisplays(
    { width: 1200, height: 800, x: 2200, y: 120 },
    [primary],
    primary,
  );
  assert.deepEqual(fallbackAfterDisconnect, {
    width: 1280,
    height: 820,
    x: 320,
    y: 143,
  });

  // Unreachable titlebar above top of display falls back; small Windows -8 frame offset allowed
  const offTop = validateBoundsForDisplays(
    { width: 1000, height: 700, x: 100, y: -150 },
    [primary],
    primary,
  );
  assert.equal(offTop.x, 320);
  assert.equal(offTop.y, 143);

  const winFrameOffset = validateBoundsForDisplays(
    { width: 1000, height: 700, x: 100, y: -6 },
    [primary],
    primary,
  );
  assert.deepEqual(winFrameOffset, { width: 1000, height: 700, x: 100, y: -6 });

  // URL & theme normalization + atomic config save/load roundtrip
  assert.equal(normalizeServerUrl("comms.example.com/chat"), "https://comms.example.com");
  assert.equal(normalizeServerUrl("http://localhost:5173/"), "http://localhost:5173");
  assert.throws(() => normalizeServerUrl("   "));
  assert.throws(() => normalizeServerUrl("https://invalid host"));
  assert.equal(normalizeDesktopTheme("light"), "light");
  assert.equal(normalizeDesktopTheme("unexpected"), "dark");

  const prevEnvUrl = process.env.LSM_DESKTOP_SERVER_URL;
  delete process.env.LSM_DESKTOP_SERVER_URL;
  try {
    saveConfig({
      serverUrl: "https://meet.corp.local",
      minimizeToTray: false,
      windowBounds: { width: 1400, height: 900, x: 50, y: 60 },
      theme: "light",
    });
    const loaded = loadConfig();
    assert.equal(loaded.serverUrl, "https://meet.corp.local");
    assert.equal(loaded.minimizeToTray, false);
    assert.equal(loaded.theme, "light");
    assert.deepEqual(loaded.windowBounds, { width: 1400, height: 900, x: 50, y: 60 });
  } finally {
    if (prevEnvUrl !== undefined) process.env.LSM_DESKTOP_SERVER_URL = prevEnvUrl;
  }
});

test("desktop/updater: SHA-256 verification, update check/download state machine & SemVer comparison", async () => {
  const { verifyFileSha256, detectDesktopPlatform, createDesktopUpdater } = updaterMod;

  const platform = detectDesktopPlatform();
  assert.ok(
    [
      "desktop_mac_arm64",
      "desktop_mac_x64",
      "desktop_win_x64",
      "desktop_win_portable",
      "unsupported",
    ].includes(platform),
  );

  // Direct verifyFileSha256 helper checks
  const samplePath = path.join(tmpUserData, "sample-installer.bin");
  const payloadBytes = Buffer.from("LSM.Comms desktop installer test binary payload v1.2.3");
  fs.writeFileSync(samplePath, payloadBytes);
  const expectedSha = createHash("sha256").update(payloadBytes).digest("hex");

  const validSha = await verifyFileSha256(samplePath, expectedSha.toUpperCase());
  assert.equal(validSha.ok, true);
  assert.equal(validSha.actualSha256, expectedSha);

  const badSha = await verifyFileSha256(samplePath, "0".repeat(64));
  assert.equal(badSha.ok, false);
  assert.equal(badSha.actualSha256, expectedSha);

  // SemVer comparison (numeric vs lexical, prereleases, v-prefix)
  assert.equal(compareSemver("1.2.0", "1.1.9"), 1);
  assert.ok(compareSemver("0.1.10", "0.1.2") > 0, "0.1.10 must be newer than 0.1.2");
  assert.equal(compareSemver("v1.0.0", "1.0.0"), 0);
  assert.ok(compareSemver("1.0.0", "1.0.0-beta.1") > 0);
  assert.ok(compareSemver("1.0.0-beta.2", "1.0.0-beta.1") > 0);
  assert.ok(compareSemver("1.0.0-beta.10", "1.0.0-beta.2") > 0);
  assert.ok(compareSemver("1.0.0-1", "1.0.0-alpha") < 0);

  if (platform === "unsupported") {
    return;
  }

  // Mock fetch to verify checkForUpdates + downloadUpdate SHA-256 pass/fail & cross-origin guard
  const origFetch = globalThis.fetch;
  let serveCorruptPayload = false;
  let serveCrossOriginUrl = false;
  let checkStatus = 200;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/v1/updates/check")) {
      if (checkStatus === 404) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          updateAvailable: true,
          mandatory: false,
          latest: {
            id: "rel-123",
            platform,
            channel: "stable",
            version: "0.9.9",
            versionCode: 99,
            minSupportedVersion: null,
            mandatory: false,
            releaseNotes: "Bugfixes",
            fileName: "LSM.Comms-0.9.9.dmg",
            sizeBytes: payloadBytes.length,
            sha256: expectedSha,
            downloadUrl: serveCrossOriginUrl
              ? "https://evil.example.com/malware.dmg"
              : "/api/v1/updates/download/rel-123/LSM.Comms-0.9.9.dmg",
            createdAt: new Date().toISOString(),
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const bodyBytes = serveCorruptPayload ? Buffer.from("tampered-payload") : payloadBytes;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(bodyBytes));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(bodyBytes.length) },
    });
  }) as typeof fetch;

  try {
    const states: string[] = [];
    let openedWindow = 0;
    const updater = createDesktopUpdater({
      appVersion: "0.1.0",
      getServerUrl: () => "https://comms.example.com",
      onStateChange: (s) => states.push(s.status),
      onOpenUpdaterWindow: () => {
        openedWindow++;
      },
      onNotifyAvailable: () => {},
      onBeforeQuitForInstall: () => {},
    });

    // Silent 404 stays idle without error
    checkStatus = 404;
    const s404 = await updater.checkForUpdates({ silent: true });
    assert.equal(s404.status, "idle");
    assert.equal(s404.errorMessage, null);

    // Valid check -> available -> download with valid SHA-256 -> downloaded
    checkStatus = 200;
    const available = await updater.checkForUpdates({ silent: false });
    assert.equal(available.status, "available");
    assert.equal(openedWindow, 1);

    const downloaded = await updater.downloadUpdate();
    assert.equal(downloaded.status, "downloaded");
    assert.equal(downloaded.sha256Verified, true);
    assert.ok(downloaded.downloadedFilePath && fs.existsSync(downloaded.downloadedFilePath));
    assert.ok(states.includes("verifying"));

    // Tampered download payload fails SHA-256 check and cleans up .part file
    serveCorruptPayload = true;
    const corrupt = await updater.downloadUpdate();
    assert.equal(corrupt.status, "error");
    assert.equal(corrupt.sha256Verified, false);
    assert.equal(corrupt.downloadedFilePath, null);
    assert.ok(corrupt.errorMessage?.includes("SHA-256"));

    // Cross-origin downloadUrl rejected
    serveCorruptPayload = false;
    serveCrossOriginUrl = true;
    await updater.checkForUpdates({ silent: true });
    const crossOriginErr = await updater.downloadUpdate();
    assert.equal(crossOriginErr.status, "error");
    assert.ok(crossOriginErr.errorMessage?.includes("источник"));
  } finally {
    globalThis.fetch = origFetch;
  }
});
