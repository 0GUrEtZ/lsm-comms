#!/usr/bin/env node
/**
 * E2E verification for LSM.Comms Electron Desktop client:
 * - Verifies packaged macOS .app (.dmg) & Windows .exe artifacts
 * - Launches Electron against live https://comms.countryclub.dev (without creating users)
 * - Verifies window.lsmDesktop bridge, Server Settings modal, and Screen Picker UI
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";

const ROOT = process.cwd();
const RELEASE_DIR = path.resolve(ROOT, "apps/desktop/release");
const SCREENSHOT_DIR =
  process.env.SCREENSHOT_DIR || path.resolve(ROOT, "tmp-e2e-artifacts/desktop");
const MAC_ONLY = process.env.MAC_ONLY === "1" || process.argv.includes("--mac-only");

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

async function main() {
  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  // 1. Verify packaged macOS (& optional Windows) artifacts on disk
  const dmgPath = path.join(RELEASE_DIR, "LSM.Comms-0.1.0-arm64.dmg");
  const zipPath = path.join(RELEASE_DIR, "LSM.Comms-0.1.0-arm64-mac.zip");
  const appPath = path.join(RELEASE_DIR, "mac-arm64/LSM.Comms.app/Contents/MacOS/LSM.Comms");
  const winSetupPath = path.join(RELEASE_DIR, "LSM.Comms-Setup-0.1.0.exe");
  const winPortablePath = path.join(RELEASE_DIR, "LSM.Comms-Portable-0.1.0.exe");

  assert(fs.existsSync(dmgPath), `Missing DMG: ${dmgPath}`);
  assert(fs.existsSync(zipPath), `Missing mac ZIP: ${zipPath}`);
  assert(fs.existsSync(appPath), `Missing mac .app binary: ${appPath}`);

  execFileSync("hdiutil", ["verify", dmgPath], { stdio: "pipe" });

  let winArtifacts = { windowsSkippedMacOnly: true };
  if (!MAC_ONLY) {
    assert(fs.existsSync(winSetupPath), `Missing Windows NSIS installer: ${winSetupPath}`);
    assert(fs.existsSync(winPortablePath), `Missing Windows Portable EXE: ${winPortablePath}`);

    const winSetupType = execFileSync("file", [winSetupPath], { encoding: "utf8" }).trim();
    const winPortableType = execFileSync("file", [winPortablePath], { encoding: "utf8" }).trim();

    assert(winSetupType.includes("PE32"), `Unexpected Windows Setup file type: ${winSetupType}`);
    assert(
      winPortableType.includes("PE32"),
      `Unexpected Windows Portable file type: ${winPortableType}`,
    );
    assert(fs.statSync(winSetupPath).size > 50 * 1024 * 1024, "Windows Setup EXE too small");
    assert(fs.statSync(winPortablePath).size > 50 * 1024 * 1024, "Windows Portable EXE too small");

    winArtifacts = {
      winSetupBytes: fs.statSync(winSetupPath).size,
      winSetupType,
      winPortableBytes: fs.statSync(winPortablePath).size,
      winPortableType,
    };
  }

  report.checks.artifacts = {
    macOnly: MAC_ONLY,
    dmgBytes: fs.statSync(dmgPath).size,
    zipBytes: fs.statSync(zipPath).size,
    dmgVerified: true,
    ...winArtifacts,
  };

  // 2. Launch packaged Electron .app with isolated userData
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-desktop-e2e-"));
  const childEnv = {
    ...process.env,
    LSM_TEST_USER_DATA_DIR: tmpUserData,
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  const electronApp = await electron.launch({
    executablePath: appPath,
    env: childEnv,
  });

  try {
    const mainWin = await electronApp.firstWindow();
    mainWin.on("console", (msg) => {
      if (msg.type() === "error") report.consoleErrors.push(msg.text());
    });
    mainWin.on("pageerror", (err) => {
      report.consoleErrors.push(err.message);
    });

    await mainWin.waitForLoadState("networkidle", { timeout: 25000 });
    const title = await mainWin.title();
    const url = mainWin.url();
    assert(url.startsWith("https://comms.countryclub.dev"), `Unexpected URL: ${url}`);

    const hasRegister = await mainWin.locator("text=Регистрация").count();
    assert(hasRegister > 0, "Expected LSM.Comms auth screen on https://comms.countryclub.dev");

    // Verify preload bridge window.lsmDesktop
    const bridgeInfo = await mainWin.evaluate(async () => {
      const b = window.lsmDesktop;
      if (!b) return null;
      const info = await b.getInfo();
      b.setUnreadCount(4);
      const hasSetTheme = typeof b.setTheme === "function";
      if (hasSetTheme) {
        b.setTheme("light");
        b.setTheme("dark");
      }
      return {
        isDesktop: b.isDesktop,
        platform: b.platform,
        version: b.version,
        hasSetTheme,
        info,
      };
    });
    assert(bridgeInfo && bridgeInfo.isDesktop === true, "window.lsmDesktop bridge missing");
    assert(bridgeInfo.hasSetTheme === true, "window.lsmDesktop.setTheme missing");
    assert(
      bridgeInfo.info.serverUrl === "https://comms.countryclub.dev",
      `Unexpected serverUrl: ${JSON.stringify(bridgeInfo)}`,
    );

    const shotMain = path.join(SCREENSHOT_DIR, "desktop-01-live-comms.png");
    await mainWin.screenshot({ path: shotMain });
    report.screenshots.push(shotMain);

    report.checks.liveLoad = {
      url,
      title,
      bridgeInfo,
    };

    // 3. Open Server Settings window via window.lsmDesktop.openServerSettings()
    const settingsWinPromise = electronApp.waitForEvent("window", { timeout: 10000 });
    await mainWin.evaluate(() => {
      window.lsmDesktop.openServerSettings();
    });
    const settingsWin = await settingsWinPromise;
    await settingsWin.waitForLoadState("domcontentloaded");
    await settingsWin.waitForSelector("#serverUrlInput", { timeout: 10000 });

    const connectTest = await settingsWin.evaluate(async () => {
      const state = await window.lsmConnect.getState();
      const probe = await window.lsmConnect.testServer("https://comms.countryclub.dev");
      return { state, probe };
    });
    assert(connectTest.state.mode === "settings", "Settings mode expected");
    assert(connectTest.probe.ok === true, `Server probe failed: ${JSON.stringify(connectTest)}`);

    const shotSettings = path.join(SCREENSHOT_DIR, "desktop-02-server-settings.png");
    await settingsWin.screenshot({ path: shotSettings });
    report.screenshots.push(shotSettings);

    await settingsWin.click("#closeBtn");
    report.checks.serverSettings = connectTest;

    // 4. Verify Screen Picker modal via navigator.mediaDevices.getDisplayMedia()
    const pickerWinPromise = electronApp.waitForEvent("window", { timeout: 10000 });
    const displayMediaPromise = mainWin.evaluate(() =>
      navigator.mediaDevices
        .getDisplayMedia({ video: true, audio: true })
        .then(() => ({ resolved: true }))
        .catch((err) => ({ resolved: false, name: err?.name, message: err?.message })),
    );

    const pickerWin = await pickerWinPromise;
    await pickerWin.waitForLoadState("domcontentloaded");
    await pickerWin.waitForSelector("#grid", { timeout: 10000 });
    await pickerWin.waitForTimeout(500);

    const sourceCount = await pickerWin.locator("#grid .item").count();
    const pickerHtml = await pickerWin.locator("#grid").innerText();
    assert(
      sourceCount >= 1 || pickerHtml.includes("Нет доступных источников экрана"),
      `Unexpected screen picker state: sourceCount=${sourceCount}`,
    );

    const shotPicker = path.join(SCREENSHOT_DIR, "desktop-03-screen-picker.png");
    await pickerWin.screenshot({ path: shotPicker });
    report.screenshots.push(shotPicker);

    // Cancel picker cleanly so getDisplayMedia rejects cleanly
    await pickerWin.click("#cancelBtn");
    const mediaResult = await displayMediaPromise;

    report.checks.screenPicker = {
      sourceCount,
      pickerUiRendered: true,
      cancelledCleanly: mediaResult.resolved === false,
    };
  } finally {
    await electronApp.close();
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  }

  report.finishedAt = new Date().toISOString();
  report.ok = report.consoleErrors.length === 0;
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
