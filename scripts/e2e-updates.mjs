#!/usr/bin/env node
/**
 * E2E verification for LSM.Comms Self-Hosted Client Auto-Update Mechanism:
 * - Admin Release Hub API (RBAC, streaming multipart upload, SHA-256/512, Range, YAML feeds, rollback, audit)
 * - Web Admin Panel UI ("Обновления клиентов" tab upload + list)
 * - Packaged Electron Desktop Auto-Updater (real check -> streaming download -> SHA-256 verify + tamper rejection)
 */
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { _electron as electron, chromium } from "playwright-core";

const ROOT = process.cwd();
const API_URL = process.env.API_URL || "http://localhost:4000";
const WEB_URL = process.env.WEB_URL || "http://localhost:5173";
const CHROME_PATH =
  process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const DESKTOP_APP_BIN = path.resolve(
  ROOT,
  "apps/desktop/release/mac-arm64/LSM.Comms.app/Contents/MacOS/LSM.Comms",
);
const SCREENSHOT_DIR =
  process.env.SCREENSHOT_DIR || path.resolve(ROOT, "tmp-e2e-artifacts/updates");

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
}

function psql(sql) {
  return (
    execFileSync(
      "docker",
      ["exec", "lsm-postgres", "psql", "-q", "-U", "lsm", "-d", "lsm_comms", "-t", "-A", "-c", sql],
      { encoding: "utf8" },
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)[0] ?? ""
  );
}

async function apiJson(urlPath, { method = "GET", token, body } = {}) {
  const res = await fetch(`${API_URL}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha512Base64(buf) {
  return createHash("sha512").update(buf).digest("base64");
}

async function uploadSyntheticRelease(token, opts) {
  const form = new FormData();
  form.append("platform", opts.platform);
  form.append("channel", opts.channel || "stable");
  form.append("version", opts.version);
  form.append("versionCode", String(opts.versionCode ?? 1));
  form.append("mandatory", opts.mandatory ? "true" : "false");
  if (opts.minSupportedVersion) {
    form.append("minSupportedVersion", opts.minSupportedVersion);
  }
  form.append("releaseNotes", opts.releaseNotes ?? "");
  const blob = new Blob([opts.buffer], { type: "application/octet-stream" });
  form.append("file", blob, opts.fileName);

  const res = await fetch(`${API_URL}/api/v1/admin/releases`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

async function main() {
  assert(fs.existsSync(DESKTOP_APP_BIN), `Missing packaged Electron app: ${DESKTOP_APP_BIN}`);

  const report = {
    startedAt: new Date().toISOString(),
    checks: {},
    screenshots: [],
    consoleErrors: [],
  };

  const createdReleaseIds = [];
  const tmpFiles = [];
  let adminToken = "";

  try {
    // 1. Setup local admin + employee users
    const tag = `${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const password = "UpdateE2ePassword123!";
    const adminEmail = `upd-admin-${tag}@lsm.local`;
    const empEmail = `upd-emp-${tag}@lsm.local`;

    const regAdmin = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: adminEmail, password, displayName: `Админ Релизов ${tag}` },
    });
    assert(regAdmin.ok, `Register admin failed: ${regAdmin.status}`);
    const adminId = regAdmin.data.user.id;
    psql(`UPDATE users SET role = 'admin' WHERE id = '${adminId}';`);

    const loginAdmin = await apiJson("/api/v1/auth/login", {
      method: "POST",
      body: { email: adminEmail, password },
    });
    assert(loginAdmin.ok && loginAdmin.data.user.role === "admin", "Admin login failed");
    adminToken = loginAdmin.data.token;

    const regEmp = await apiJson("/api/v1/auth/register", {
      method: "POST",
      body: { email: empEmail, password, displayName: `Сотрудник Релизов ${tag}` },
    });
    assert(regEmp.ok, "Register employee failed");
    const empToken = regEmp.data.token;

    // 2. RBAC enforcement (403 for employee)
    const rbacGet = await apiJson("/api/v1/admin/releases", { token: empToken });
    assert(rbacGet.status === 403, `Expected 403 GET /admin/releases, got ${rbacGet.status}`);
    const rbacPost = await uploadSyntheticRelease(empToken, {
      platform: "desktop_mac_arm64",
      version: "0.2.0",
      fileName: "LSM.Comms-0.2.0-arm64.dmg",
      buffer: Buffer.from("forbidden"),
    });
    assert(rbacPost.status === 403, `Expected 403 POST /admin/releases, got ${rbacPost.status}`);
    report.checks.rbac = { employeeDenied403: true };

    // 3. Upload synthetic releases for Mac, Win, Android
    const macBuf = randomBytes(512 * 1024);
    const winBuf = randomBytes(256 * 1024);
    const apkBuf = randomBytes(256 * 1024);

    const macUp = await uploadSyntheticRelease(adminToken, {
      platform: "desktop_mac_arm64",
      version: "0.2.0",
      versionCode: 2,
      minSupportedVersion: "0.1.5",
      mandatory: false,
      releaseNotes: "E2E macOS release 0.2.0\n- Улучшен экранный захват\n- Автообновление SHA-256",
      fileName: "LSM.Comms-0.2.0-arm64.dmg",
      buffer: macBuf,
    });
    assert(macUp.status === 201 && macUp.data.release, `Mac upload failed: ${JSON.stringify(macUp)}`);
    const macRelease = macUp.data.release;
    createdReleaseIds.push(macRelease.id);
    assert(macRelease.sha256 === sha256Hex(macBuf), "Mac SHA-256 mismatch");
    assert(macRelease.sha512Base64 === sha512Base64(macBuf), "Mac SHA-512 mismatch");

    const winUp = await uploadSyntheticRelease(adminToken, {
      platform: "desktop_win_x64",
      version: "0.2.0",
      versionCode: 2,
      releaseNotes: "Windows Setup 0.2.0",
      fileName: "LSM.Comms-Setup-0.2.0.exe",
      buffer: winBuf,
    });
    assert(winUp.status === 201 && winUp.data.release, `Win upload failed: ${JSON.stringify(winUp)}`);
    const winRelease = winUp.data.release;
    createdReleaseIds.push(winRelease.id);

    const apkUp = await uploadSyntheticRelease(adminToken, {
      platform: "android_arm64",
      version: "0.2.0",
      versionCode: 2,
      minSupportedVersion: "0.1.0",
      releaseNotes: "Android 0.2.0",
      fileName: "LSM.Comms-0.2.0-android-arm64.apk",
      buffer: apkBuf,
    });
    assert(apkUp.status === 201 && apkUp.data.release, `APK upload failed: ${JSON.stringify(apkUp)}`);
    const apkRelease = apkUp.data.release;
    createdReleaseIds.push(apkRelease.id);

    report.checks.uploadAndHashes = {
      macId: macRelease.id,
      winId: winRelease.id,
      apkId: apkRelease.id,
      sha256Verified: true,
      sha512Verified: true,
    };

    // 4. SemVer & Mandatory policy checks
    const checkOld = await apiJson(
      "/api/v1/updates/check?platform=desktop_mac_arm64&version=0.1.0",
    );
    assert(
      checkOld.ok && checkOld.data.updateAvailable === true && checkOld.data.mandatory === true,
      `Expected mandatory update for 0.1.0 (< 0.1.5), got ${JSON.stringify(checkOld.data)}`,
    );

    const checkOptional = await apiJson(
      "/api/v1/updates/check?platform=desktop_mac_arm64&version=0.1.5",
    );
    assert(
      checkOptional.ok &&
        checkOptional.data.updateAvailable === true &&
        checkOptional.data.mandatory === false,
      `Expected optional update for 0.1.5, got ${JSON.stringify(checkOptional.data)}`,
    );

    const checkCurrent = await apiJson(
      "/api/v1/updates/check?platform=desktop_mac_arm64&version=0.2.0&build=2",
    );
    assert(
      checkCurrent.ok && checkCurrent.data.updateAvailable === false,
      `Expected no update for 0.2.0 build 2, got ${JSON.stringify(checkCurrent.data)}`,
    );

    const checkSameVerLowerBuild = await apiJson(
      "/api/v1/updates/check?platform=android_arm64&version=0.2.0&build=1",
    );
    assert(
      checkSameVerLowerBuild.ok && checkSameVerLowerBuild.data.updateAvailable === true,
      `Expected update for lower build=1 vs 2, got ${JSON.stringify(checkSameVerLowerBuild.data)}`,
    );

    report.checks.semverAndMandatory = {
      mandatoryBelowMinSupported: true,
      optionalAtMinSupported: true,
      upToDateMatch: true,
      buildCodeTiebreaker: true,
    };

    // 5. Full download + Range 206 + X-Checksum-SHA256 header
    const dlFull = await fetch(`${API_URL}${macRelease.downloadUrl}`);
    assert(dlFull.status === 200, `Expected 200 full download, got ${dlFull.status}`);
    assert(
      dlFull.headers.get("x-checksum-sha256") === macRelease.sha256,
      "Missing or mismatched X-Checksum-SHA256 header",
    );
    const fullBytes = Buffer.from(await dlFull.arrayBuffer());
    assert(fullBytes.equals(macBuf), "Full download bytes mismatch");

    const dlRange = await fetch(`${API_URL}${macRelease.downloadUrl}`, {
      headers: { Range: "bytes=0-63" },
    });
    assert(dlRange.status === 206, `Expected 206 Partial Content, got ${dlRange.status}`);
    const rangeBytes = Buffer.from(await dlRange.arrayBuffer());
    assert(rangeBytes.length === 64 && rangeBytes.equals(macBuf.subarray(0, 64)), "Range bytes mismatch");

    report.checks.downloadStreaming = {
      fullBytes: fullBytes.length,
      range206Bytes: rangeBytes.length,
      checksumHeaderMatched: true,
    };

    // 6. electron-updater YAML compatibility
    const ymlWin = await fetch(`${API_URL}/api/v1/updates/electron/stable/latest.yml`);
    assert(ymlWin.status === 200, `latest.yml failed: ${ymlWin.status}`);
    const ymlWinText = await ymlWin.text();
    assert(
      ymlWinText.includes("version: 0.2.0") && ymlWinText.includes(winRelease.sha512Base64),
      `Invalid latest.yml: ${ymlWinText}`,
    );

    const ymlMac = await fetch(`${API_URL}/api/v1/updates/electron/stable/latest-mac.yml`);
    assert(ymlMac.status === 200, `latest-mac.yml failed: ${ymlMac.status}`);
    const ymlMacText = await ymlMac.text();
    assert(
      ymlMacText.includes("version: 0.2.0") && ymlMacText.includes(macRelease.sha512Base64),
      `Invalid latest-mac.yml: ${ymlMacText}`,
    );

    const ymlBin = await fetch(
      `${API_URL}/api/v1/updates/electron/stable/${encodeURIComponent(winRelease.fileName)}`,
    );
    assert(ymlBin.status === 200, "Electron feed binary download failed");
    const ymlBinBuf = Buffer.from(await ymlBin.arrayBuffer());
    assert(ymlBinBuf.equals(winBuf), "Electron feed binary mismatch");

    report.checks.electronYamlFeeds = {
      latestYmlValid: true,
      latestMacYmlValid: true,
      feedDownloadMatched: true,
    };

    // 7. Rollback (isActive = false) & re-activate
    const disableRes = await apiJson(`/api/v1/admin/releases/${apkRelease.id}`, {
      method: "PATCH",
      token: adminToken,
      body: { isActive: false },
    });
    assert(disableRes.ok && disableRes.data.release.isActive === false, "Rollback disable failed");

    const checkDisabled = await apiJson(
      "/api/v1/updates/check?platform=android_arm64&version=0.1.0",
    );
    assert(
      checkDisabled.ok && checkDisabled.data.updateAvailable === false,
      "Disabled release must not be offered for update",
    );

    const dlDisabled = await fetch(`${API_URL}${apkRelease.downloadUrl}`);
    assert(dlDisabled.status === 404, `Disabled release download must be 404, got ${dlDisabled.status}`);

    const enableRes = await apiJson(`/api/v1/admin/releases/${apkRelease.id}`, {
      method: "PATCH",
      token: adminToken,
      body: { isActive: true },
    });
    assert(enableRes.ok && enableRes.data.release.isActive === true, "Re-activate failed");

    // 8. Audit logs verification
    const auditRes = await apiJson("/api/v1/admin/audit-logs?limit=50", { token: adminToken });
    assert(auditRes.ok, "Audit logs query failed");
    const actions = new Set(auditRes.data.logs.map((l) => l.action));
    assert(actions.has("admin.release_published"), "Missing admin.release_published audit log");
    assert(actions.has("admin.release_updated"), "Missing admin.release_updated audit log");

    report.checks.rollbackAndAudit = {
      rollbackHidesFromCheckAndDownload: true,
      reactivateWorks: true,
      auditEventsLogged: true,
    };

    // 9. Playwright Web Admin Panel UI check ("Обновления клиентов" tab)
    const browser = await chromium.launch({
      executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
      headless: true,
    });
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      page.on("console", (msg) => {
        if (msg.type() === "error") report.consoleErrors.push(`web: ${msg.text()}`);
      });
      page.on("pageerror", (err) => {
        report.consoleErrors.push(`web-pageerror: ${err.message}`);
      });

      await page.goto(WEB_URL, { waitUntil: "networkidle" });
      await page.evaluate((tok) => {
        localStorage.setItem("lsm_comms_token", tok);
      }, adminToken);
      await page.reload({ waitUntil: "networkidle" });

      await page.getByTestId("nav-tab-admin").click();
      await page.getByTestId("admin-panel").waitFor({ state: "visible", timeout: 10000 });
      await page.getByTestId("admin-tab-releases").click();
      await page.getByTestId(`admin-release-row-${macRelease.id}`).waitFor({ state: "visible" });

      // Upload 4th release via Admin UI form using realistic release filename
      const uiPortableBuf = randomBytes(128 * 1024);
      const tmpUiDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-ui-rel-"));
      const tmpExePath = path.join(tmpUiDir, "LSM.Comms-Portable-0.2.0.exe");
      tmpFiles.push(tmpUiDir);
      fs.writeFileSync(tmpExePath, uiPortableBuf);

      await page.getByTestId("admin-release-file-input").setInputFiles(tmpExePath);
      await page
        .getByTestId("admin-release-notes")
        .fill("Опубликовано через UI Админ-панели в E2E-тесте.");
      await page.getByTestId("admin-release-submit-btn").click();
      await page
        .locator('[data-testid="admin-notice-banner"]', {
          hasText: "desktop_win_portable v0.2.0",
        })
        .waitFor({ state: "visible", timeout: 15000 });
      await page
        .locator("tbody tr", { hasText: "LSM.Comms-Portable-0.2.0.exe" })
        .waitFor({ state: "visible", timeout: 10000 });

      const shotAdmin = path.join(SCREENSHOT_DIR, "updates-01-admin-releases.png");
      await page.screenshot({ path: shotAdmin });
      report.screenshots.push(shotAdmin);

      // Record UI-created release id for cleanup
      const allReleasesRes = await apiJson("/api/v1/admin/releases", { token: adminToken });
      for (const r of allReleasesRes.data.releases || []) {
        if (
          !createdReleaseIds.includes(r.id) &&
          r.platform === "desktop_win_portable" &&
          r.version === "0.2.0"
        ) {
          createdReleaseIds.push(r.id);
        }
      }
      report.checks.adminUiReleasesTab = { rendered: true, uiUploadSucceeded: true };
    } finally {
      await browser.close();
    }

    // 10. Packaged Electron Desktop Auto-Updater Real E2E
    const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-updater-e2e-"));
    const desktopEnv = {
      ...process.env,
      LSM_TEST_USER_DATA_DIR: tmpUserData,
      LSM_DESKTOP_SERVER_URL: WEB_URL,
      LSM_DISABLE_AUTO_UPDATE_CHECK: "1",
    };
    delete desktopEnv.ELECTRON_RUN_AS_NODE;

    const electronApp = await electron.launch({
      executablePath: DESKTOP_APP_BIN,
      env: desktopEnv,
    });

    try {
      const mainWin = await electronApp.firstWindow();
      mainWin.on("console", (msg) => {
        if (msg.type() === "error") report.consoleErrors.push(`desktop: ${msg.text()}`);
      });
      await mainWin.waitForLoadState("networkidle", { timeout: 20000 });

      const updaterWinPromise = electronApp.waitForEvent("window", { timeout: 10000 });
      const checkResult = await mainWin.evaluate(() => window.lsmDesktop.checkForUpdates());
      assert(checkResult && checkResult.status === "available", `Unexpected checkResult: ${JSON.stringify(checkResult)}`);

      const updaterWin = await updaterWinPromise;
      await updaterWin.waitForLoadState("domcontentloaded");
      await updaterWin.waitForSelector("#downloadBtn", { state: "visible", timeout: 10000 });
      const badgeText = await updaterWin.locator("#badgesRow").innerText();
      assert(badgeText.includes("0.2.0"), `Updater badges missing 0.2.0: ${badgeText}`);

      const shotAvail = path.join(SCREENSHOT_DIR, "updates-02-desktop-updater-available.png");
      await updaterWin.screenshot({ path: shotAvail });
      report.screenshots.push(shotAvail);

      await updaterWin.click("#downloadBtn");
      await updaterWin.waitForSelector("#installBtn", { state: "visible", timeout: 20000 });
      await updaterWin.waitForSelector("text=SHA-256 подтверждён", { timeout: 10000 });

      const shotReady = path.join(SCREENSHOT_DIR, "updates-03-desktop-updater-ready.png");
      await updaterWin.screenshot({ path: shotReady });
      report.screenshots.push(shotReady);

      const downloadedPath = path.join(tmpUserData, "updates", macRelease.fileName);
      assert(fs.existsSync(downloadedPath), `Downloaded DMG missing at ${downloadedPath}`);
      const downloadedSha = sha256Hex(fs.readFileSync(downloadedPath));
      assert(downloadedSha === macRelease.sha256, "Desktop downloaded file SHA-256 mismatch");

      report.checks.desktopUpdater = {
        updateDetected: true,
        downloadedBytes: fs.statSync(downloadedPath).size,
        sha256Verified: true,
      };
    } finally {
      await electronApp.close();
      fs.rmSync(tmpUserData, { recursive: true, force: true });
    }

    // 11. Negative Tamper Check: corrupted SHA-256 must be rejected by packaged Electron
    const badPayload = randomBytes(32 * 1024);
    const wrongSha256 = "f".repeat(64);
    const mockServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body>Mock LSM.Comms</body></html>");
        return;
      }
      if (reqUrl.pathname === "/api/v1/updates/check") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            updateAvailable: true,
            mandatory: false,
            currentVersion: "0.1.0",
            latest: {
              id: "11111111-1111-4111-8111-111111111111",
              platform: "desktop_mac_arm64",
              channel: "stable",
              version: "0.9.9",
              versionCode: 99,
              minSupportedVersion: null,
              mandatory: false,
              releaseNotes: "Tampered binary test",
              fileName: "LSM.Comms-0.9.9-arm64.dmg",
              sizeBytes: badPayload.length,
              sha256: wrongSha256,
              downloadUrl: "/api/v1/updates/download/11111111-1111-4111-8111-111111111111/LSM.Comms-0.9.9-arm64.dmg",
              createdAt: new Date().toISOString(),
            },
          }),
        );
        return;
      }
      if (reqUrl.pathname.startsWith("/api/v1/updates/download/")) {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(badPayload.length),
        });
        res.end(badPayload);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const mockPort = mockServer.address().port;
    const tmpTamperDir = fs.mkdtempSync(path.join(os.tmpdir(), "lsm-updater-tamper-"));

    try {
      const tamperEnv = {
        ...process.env,
        LSM_TEST_USER_DATA_DIR: tmpTamperDir,
        LSM_DESKTOP_SERVER_URL: `http://127.0.0.1:${mockPort}`,
        LSM_DISABLE_AUTO_UPDATE_CHECK: "1",
      };
      delete tamperEnv.ELECTRON_RUN_AS_NODE;

      const tamperApp = await electron.launch({
        executablePath: DESKTOP_APP_BIN,
        env: tamperEnv,
      });

      try {
        const mainWin = await tamperApp.firstWindow();
        await mainWin.waitForLoadState("domcontentloaded");
        const updaterWinPromise = tamperApp.waitForEvent("window", { timeout: 10000 });
        await mainWin.evaluate(() => window.lsmDesktop.checkForUpdates());
        const updaterWin = await updaterWinPromise;
        await updaterWin.waitForSelector("#downloadBtn", { state: "visible", timeout: 10000 });
        await updaterWin.click("#downloadBtn");
        await updaterWin.waitForSelector("#statusBox", { state: "visible", timeout: 10000 });
        const errText = await updaterWin.locator("#statusBox").innerText();
        assert(errText.includes("SHA-256"), `Expected SHA-256 error, got: ${errText}`);
        assert(
          !fs.existsSync(path.join(tmpTamperDir, "updates", "LSM.Comms-0.9.9-arm64.dmg")),
          "Tampered file should have been deleted",
        );
        report.checks.desktopTamperRejection = { rejectedSha256Mismatch: true, deletedCorruptFile: true };
      } finally {
        await tamperApp.close();
      }
    } finally {
      mockServer.close();
      fs.rmSync(tmpTamperDir, { recursive: true, force: true });
    }
  } finally {
    // Cleanup temporary files and synthetic releases
    for (const f of tmpFiles) {
      fs.rmSync(f, { recursive: true, force: true });
    }
    if (adminToken && createdReleaseIds.length > 0) {
      for (const relId of createdReleaseIds) {
        const delRes = await apiJson(`/api/v1/admin/releases/${relId}`, {
          method: "DELETE",
          token: adminToken,
        }).catch(() => ({ ok: false }));
        if (delRes.ok) {
          report.checks.deletedReleases = (report.checks.deletedReleases || 0) + 1;
        }
      }
      const postAudit = await apiJson("/api/v1/admin/audit-logs?action=admin.release_deleted&limit=10", {
        token: adminToken,
      }).catch(() => ({ ok: false, data: { logs: [] } }));
      report.checks.releaseDeletedAuditLogged =
        postAudit.ok && Array.isArray(postAudit.data.logs) && postAudit.data.logs.length > 0;
    }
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