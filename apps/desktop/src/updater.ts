import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app, shell } from "electron";

export type DesktopPlatformKey =
  | "desktop_mac_arm64"
  | "desktop_mac_x64"
  | "desktop_win_x64"
  | "desktop_win_portable";

export type DetectedDesktopPlatform = DesktopPlatformKey | "unsupported";

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "verifying"
  | "downloaded"
  | "installing"
  | "error";

export interface UpdaterReleaseInfo {
  id: string;
  platform: DesktopPlatformKey | string;
  channel: string;
  version: string;
  versionCode: number;
  minSupportedVersion: string | null;
  mandatory: boolean;
  releaseNotes: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
  createdAt: string;
}

export interface UpdaterState {
  status: UpdaterStatus;
  platform: DetectedDesktopPlatform;
  unsupportedPlatform: boolean;
  currentVersion: string;
  serverUrl: string;
  release: UpdaterReleaseInfo | null;
  mandatory: boolean;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  downloadedFilePath: string | null;
  sha256Verified: boolean;
  errorMessage: string | null;
  lastCheckedAt: string | null;
}

/**
 * Detect the desktop release platform key for auto-updates.
 * Returns "unsupported" on non-macOS/non-Windows platforms (e.g. Linux) instead of spoofing.
 */
export function detectDesktopPlatform(): DetectedDesktopPlatform {
  if (process.platform === "darwin") {
    if (process.arch === "arm64") return "desktop_mac_arm64";
    if (process.arch === "x64") return "desktop_mac_x64";
    return "unsupported";
  }
  if (process.platform === "win32") {
    return process.env.PORTABLE_EXECUTABLE_FILE ? "desktop_win_portable" : "desktop_win_x64";
  }
  return "unsupported";
}

export async function verifyFileSha256(
  filePath: string,
  expectedSha256: string,
): Promise<{ ok: boolean; actualSha256: string }> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  const actualSha256 = hash.digest("hex").toLowerCase();
  return {
    ok: actualSha256 === expectedSha256.trim().toLowerCase(),
    actualSha256,
  };
}

function resolveMacAppBundlePath(): string | null {
  if (process.platform !== "darwin") return null;
  let cur = path.dirname(process.execPath);
  for (let i = 0; i < 6; i++) {
    if (path.basename(cur).endsWith(".app")) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function sanitizeLocalFileName(rawName: string): string {
  const base = path.basename(rawName || "update.bin").replace(/[^a-zA-Z0-9._-]+/g, "_");
  return base || "update.bin";
}

export interface DesktopUpdaterDeps {
  appVersion: string;
  getServerUrl: () => string;
  onStateChange: (state: UpdaterState) => void;
  onOpenUpdaterWindow: () => void;
  onNotifyAvailable: (release: UpdaterReleaseInfo, mandatory: boolean) => void;
  onBeforeQuitForInstall: () => void;
}

export function createDesktopUpdater(deps: DesktopUpdaterDeps) {
  const platform = detectDesktopPlatform();
  let state: UpdaterState = {
    status: "idle",
    platform,
    unsupportedPlatform: platform === "unsupported",
    currentVersion: deps.appVersion,
    serverUrl: deps.getServerUrl(),
    release: null,
    mandatory: false,
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    downloadedFilePath: null,
    sha256Verified: false,
    errorMessage: null,
    lastCheckedAt: null,
  };

  let activeCheckPromise: Promise<UpdaterState> | null = null;
  let activeCheckSilent = true;
  let activeCheckController: AbortController | null = null;

  let activeDownloadPromise: Promise<UpdaterState> | null = null;
  let activeDownloadController: AbortController | null = null;
  let activeDownloadStream: fs.WriteStream | null = null;
  let activeDownloadPartPath: string | null = null;
  let abortingForQuit = false;

  function emit(patch: Partial<UpdaterState>): UpdaterState {
    state = {
      ...state,
      ...patch,
      serverUrl: deps.getServerUrl(),
    };
    deps.onStateChange(state);
    return state;
  }

  function getState(): UpdaterState {
    return {
      ...state,
      serverUrl: deps.getServerUrl(),
    };
  }

  function getUpdatesDir(): string {
    return path.join(app.getPath("userData"), "updates");
  }

  /**
   * Remove stale installers and orphaned .part files from userData/updates,
   * preserving only keepFilePath (or the single newest installer file when omitted).
   */
  async function pruneStaleInstallers(keepFilePath?: string | null): Promise<void> {
    const updatesDir = getUpdatesDir();
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(updatesDir, { withFileTypes: true });
    } catch {
      return;
    }

    const resolvedKeep = keepFilePath ? path.resolve(keepFilePath) : null;
    if (resolvedKeep) {
      await Promise.all(
        entries.map(async (entry) => {
          const fullPath = path.resolve(updatesDir, entry.name);
          if (fullPath === resolvedKeep) return;
          await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
        }),
      );
      return;
    }

    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      const fullPath = path.resolve(updatesDir, entry.name);
      if (!entry.isFile() || entry.name.endsWith(".part")) {
        await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      try {
        const st = await fsp.stat(fullPath);
        candidates.push({ path: fullPath, mtimeMs: st.mtimeMs });
      } catch {
        await fsp.rm(fullPath, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (candidates.length <= 1) return;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = 1; i < candidates.length; i++) {
      await fsp.rm(candidates[i].path, { force: true }).catch(() => {});
    }
  }

  async function checkForUpdates(opts?: { silent?: boolean }): Promise<UpdaterState> {
    const requestedSilent = Boolean(opts?.silent);

    if (
      state.status === "downloading" ||
      state.status === "verifying" ||
      state.status === "installing"
    ) {
      return getState();
    }

    if (platform === "unsupported") {
      return emit({
        status: requestedSilent ? "idle" : "error",
        release: null,
        mandatory: false,
        lastCheckedAt: new Date().toISOString(),
        errorMessage: requestedSilent
          ? null
          : `Автообновления не поддерживаются для платформы ${process.platform} (${process.arch}).`,
      });
    }

    if (activeCheckPromise) {
      if (!requestedSilent) {
        activeCheckSilent = false;
      }
      return activeCheckPromise;
    }

    activeCheckSilent = requestedSilent;
    const runPromise = (async (): Promise<UpdaterState> => {
      const serverUrl = deps.getServerUrl().replace(/\/+$/, "");

      emit({
        status: "checking",
        errorMessage: null,
      });

      if (!activeDownloadPromise) {
        await pruneStaleInstallers(state.downloadedFilePath);
      }

      const controller = new AbortController();
      activeCheckController = controller;
      const timeoutId = setTimeout(() => {
        controller.abort(new Error("Таймаут проверки обновлений"));
      }, 10_000);

      try {
        const checkUrl = new URL("/api/v1/updates/check", serverUrl);
        checkUrl.searchParams.set("platform", platform);
        checkUrl.searchParams.set("version", deps.appVersion);
        checkUrl.searchParams.set("channel", "stable");

        const res = await fetch(checkUrl.toString(), {
          signal: controller.signal,
        });

        const isSilent = activeCheckSilent;

        if (res.status === 404) {
          return emit({
            status: isSilent ? "idle" : "error",
            release: null,
            mandatory: false,
            lastCheckedAt: new Date().toISOString(),
            errorMessage: isSilent
              ? null
              : "Сервер пока не поддерживает автообновления (/api/v1/updates/check вернул 404).",
          });
        }

        if (!res.ok) {
          throw new Error(`Сервер вернул HTTP ${res.status}`);
        }

        const data = (await res.json()) as {
          updateAvailable?: boolean;
          mandatory?: boolean;
          latest?: UpdaterReleaseInfo | null;
        };

        const checkedAt = new Date().toISOString();

        if (!data.updateAvailable || !data.latest) {
          return emit({
            status: "up-to-date",
            release: data.latest ?? null,
            mandatory: false,
            downloadedBytes: 0,
            totalBytes: 0,
            percent: 0,
            downloadedFilePath: null,
            sha256Verified: false,
            errorMessage: null,
            lastCheckedAt: checkedAt,
          });
        }

        const alreadyDownloaded =
          state.downloadedFilePath &&
          state.release?.id === data.latest.id &&
          state.sha256Verified &&
          fs.existsSync(state.downloadedFilePath);

        const nextState = emit({
          status: alreadyDownloaded ? "downloaded" : "available",
          release: data.latest,
          mandatory: Boolean(data.mandatory),
          totalBytes: data.latest.sizeBytes,
          downloadedBytes: alreadyDownloaded ? data.latest.sizeBytes : 0,
          percent: alreadyDownloaded ? 100 : 0,
          downloadedFilePath: alreadyDownloaded ? state.downloadedFilePath : null,
          sha256Verified: Boolean(alreadyDownloaded),
          errorMessage: null,
          lastCheckedAt: checkedAt,
        });

        if (Boolean(data.mandatory) || !isSilent) {
          deps.onOpenUpdaterWindow();
        } else {
          deps.onNotifyAvailable(data.latest, Boolean(data.mandatory));
        }

        return nextState;
      } catch (err) {
        const isSilent = activeCheckSilent || abortingForQuit;
        const msg = err instanceof Error ? err.message : "Ошибка проверки обновлений";
        return emit({
          status: isSilent ? "idle" : "error",
          lastCheckedAt: new Date().toISOString(),
          errorMessage: isSilent ? null : msg,
        });
      } finally {
        clearTimeout(timeoutId);
        if (activeCheckController === controller) {
          activeCheckController = null;
        }
      }
    })().finally(() => {
      if (activeCheckPromise === runPromise) {
        activeCheckPromise = null;
      }
    });

    activeCheckPromise = runPromise;
    return runPromise;
  }

  async function downloadUpdate(): Promise<UpdaterState> {
    if (activeDownloadPromise) return activeDownloadPromise;
    if (platform === "unsupported") {
      return emit({
        status: "error",
        errorMessage: `Автообновления не поддерживаются для платформы ${process.platform} (${process.arch}).`,
      });
    }
    const release = state.release;
    if (!release) {
      return emit({ status: "error", errorMessage: "Нет информации о доступном обновлении" });
    }

    const runPromise = (async (): Promise<UpdaterState> => {
      const serverOrigin = new URL(deps.getServerUrl()).origin;
      const resolvedUrl = new URL(release.downloadUrl, serverOrigin);
      if (resolvedUrl.origin !== serverOrigin) {
        return emit({
          status: "error",
          errorMessage: `Недопустимый источник скачивания: ${resolvedUrl.origin}`,
        });
      }

      const updatesDir = getUpdatesDir();
      await fsp.mkdir(updatesDir, { recursive: true });
      const safeName = sanitizeLocalFileName(release.fileName);
      const finalPath = path.join(updatesDir, safeName);
      const partPath = `${finalPath}.part`;

      emit({
        status: "downloading",
        downloadedBytes: 0,
        totalBytes: release.sizeBytes,
        percent: 0,
        downloadedFilePath: null,
        sha256Verified: false,
        errorMessage: null,
      });

      const controller = new AbortController();
      activeDownloadController = controller;
      activeDownloadPartPath = partPath;
      abortingForQuit = false;

      let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
      const resetInactivityTimer = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          controller.abort(new Error("Таймаут загрузки обновления (нет данных более 45с)"));
        }, 45_000);
      };

      try {
        resetInactivityTimer();
        const res = await fetch(resolvedUrl.toString(), { signal: controller.signal });
        if (!res.ok || !res.body) {
          throw new Error(`Ошибка загрузки обновления: HTTP ${res.status}`);
        }
        if (res.url) {
          const finalOrigin = new URL(res.url).origin;
          if (finalOrigin !== serverOrigin) {
            throw new Error(`Недопустимый редирект загрузки: ${finalOrigin}`);
          }
        }

        const hdrLen = Number(res.headers.get("content-length") || 0);
        const totalBytes = hdrLen > 0 ? hdrLen : release.sizeBytes;
        let downloadedBytes = 0;
        let lastEmitMs = 0;

        const hash = createHash("sha256");
        const outStream = fs.createWriteStream(partPath);
        activeDownloadStream = outStream;
        let streamFatalError: Error | null = null;
        outStream.on("error", (err) => {
          streamFatalError = err instanceof Error ? err : new Error(String(err));
        });
        const reader = res.body.getReader();

        try {
          while (true) {
            resetInactivityTimer();
            const { done, value } = await reader.read();
            if (done) break;
            if (streamFatalError) throw streamFatalError;
            if (!value || value.byteLength === 0) continue;

            const buf = Buffer.from(value);
            hash.update(buf);
            downloadedBytes += buf.length;

            if (!outStream.write(buf)) {
              await new Promise<void>((resolve, reject) => {
                if (streamFatalError) {
                  reject(streamFatalError);
                  return;
                }
                if (controller.signal.aborted) {
                  reject(
                    controller.signal.reason instanceof Error
                      ? controller.signal.reason
                      : new Error("Загрузка прервана"),
                  );
                  return;
                }
                const cleanupListeners = () => {
                  outStream.off("drain", onDrain);
                  outStream.off("error", onErr);
                  controller.signal.removeEventListener("abort", onAbort);
                };
                const onDrain = () => {
                  cleanupListeners();
                  resolve();
                };
                const onErr = (err: Error) => {
                  cleanupListeners();
                  reject(err);
                };
                const onAbort = () => {
                  cleanupListeners();
                  reject(
                    controller.signal.reason instanceof Error
                      ? controller.signal.reason
                      : new Error("Загрузка прервана"),
                  );
                };
                outStream.once("drain", onDrain);
                outStream.once("error", onErr);
                controller.signal.addEventListener("abort", onAbort, { once: true });
              });
            }

            const now = Date.now();
            if (now - lastEmitMs >= 120) {
              lastEmitMs = now;
              const percent =
                totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
              emit({ downloadedBytes, totalBytes, percent });
            }
          }

          if (streamFatalError) throw streamFatalError;

          await new Promise<void>((resolve, reject) => {
            const onFinish = () => {
              outStream.off("error", onErr);
              resolve();
            };
            const onErr = (err: Error) => {
              outStream.off("finish", onFinish);
              reject(err);
            };
            outStream.once("finish", onFinish);
            outStream.once("error", onErr);
            outStream.end();
          });
        } catch (streamErr) {
          outStream.destroy();
          void reader.cancel().catch(() => {});
          throw streamErr;
        } finally {
          if (activeDownloadStream === outStream) {
            activeDownloadStream = null;
          }
        }

        emit({
          status: "verifying",
          downloadedBytes,
          totalBytes,
          percent: 100,
        });

        const actualSha256 = hash.digest("hex").toLowerCase();
        if (actualSha256 !== release.sha256.trim().toLowerCase()) {
          await fsp.rm(partPath, { force: true }).catch(() => {});
          return emit({
            status: "error",
            downloadedFilePath: null,
            sha256Verified: false,
            errorMessage: "Ошибка проверки контрольной суммы SHA-256 — файл повреждён или подменён",
          });
        }

        await fsp.rm(finalPath, { force: true }).catch(() => {});
        await fsp.rename(partPath, finalPath);
        await pruneStaleInstallers(finalPath);

        return emit({
          status: "downloaded",
          downloadedBytes,
          totalBytes: downloadedBytes,
          percent: 100,
          downloadedFilePath: finalPath,
          sha256Verified: true,
          errorMessage: null,
        });
      } catch (err) {
        await fsp.rm(partPath, { force: true }).catch(() => {});
        if (abortingForQuit) {
          return emit({
            status: state.release ? "available" : "idle",
            downloadedBytes: 0,
            percent: 0,
            downloadedFilePath: null,
            sha256Verified: false,
            errorMessage: null,
          });
        }
        return emit({
          status: "error",
          downloadedFilePath: null,
          sha256Verified: false,
          errorMessage: err instanceof Error ? err.message : "Не удалось скачать обновление",
        });
      } finally {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
        if (activeDownloadController === controller) {
          activeDownloadController = null;
        }
        if (activeDownloadPartPath === partPath) {
          activeDownloadPartPath = null;
        }
        abortingForQuit = false;
      }
    })().finally(() => {
      if (activeDownloadPromise === runPromise) {
        activeDownloadPromise = null;
      }
    });

    activeDownloadPromise = runPromise;
    return runPromise;
  }

  /**
   * Abort any active update check or installer download and remove partial files on quit.
   */
  function abortDownload(): void {
    abortingForQuit = true;
    if (activeCheckController) {
      activeCheckController.abort(new Error("Проверка обновлений прервана при выходе"));
    }
    if (activeDownloadController) {
      activeDownloadController.abort(new Error("Загрузка обновления прервана при выходе"));
    }
    if (activeDownloadStream) {
      try {
        activeDownloadStream.destroy();
      } catch {
        // Ignore stream destroy errors during shutdown
      }
      activeDownloadStream = null;
    }
    if (activeDownloadPartPath) {
      try {
        fs.rmSync(activeDownloadPartPath, { force: true });
      } catch {
        // Ignore cleanup failure if OS still holds file handle briefly
      }
    }
  }

  async function installDownloadedUpdate(): Promise<{ ok: boolean; error?: string }> {
    if (platform === "unsupported") {
      return { ok: false, error: "Установка автообновлений для этой ОС не поддерживается" };
    }
    const filePath = state.downloadedFilePath;
    if (!filePath || !state.sha256Verified || !fs.existsSync(filePath)) {
      return { ok: false, error: "Проверенный файл обновления не найден" };
    }

    emit({ status: "installing", errorMessage: null });

    try {
      if (process.platform === "darwin" && filePath.toLowerCase().endsWith(".dmg")) {
        const appBundle = resolveMacAppBundlePath();
        let canAtomicSwap = false;
        if (app.isPackaged && appBundle && !appBundle.startsWith("/Volumes/")) {
          try {
            fs.accessSync(path.dirname(appBundle), fs.constants.W_OK);
            canAtomicSwap = true;
          } catch {
            canAtomicSwap = false;
          }
        }

        if (canAtomicSwap && appBundle) {
          const scriptPath = path.join(os.tmpdir(), `lsm-apply-update-${Date.now()}.sh`);
          const scriptBody = [
            "#!/bin/sh",
            "set -eu",
            'while kill -0 "$LSM_PID" 2>/dev/null; do sleep 0.2; done',
            'MNT_DIR=$(mktemp -d /tmp/lsm-update-mnt.XXXXXX)',
            'cleanup() { hdiutil detach "$MNT_DIR" -quiet 2>/dev/null || true; rm -rf "$MNT_DIR"; rm -f "$LSM_SCRIPT"; }',
            "trap cleanup EXIT",
            'hdiutil attach -nobrowse -readonly -mountpoint "$MNT_DIR" "$LSM_DMG" >/dev/null',
            'SRC_APP=$(find "$MNT_DIR" -maxdepth 2 -name "*.app" | head -n 1)',
            'if [ -z "$SRC_APP" ]; then exit 1; fi',
            'APP_NEW="${LSM_APP}.new"',
            'APP_BAK="${LSM_APP}.bak"',
            'rm -rf "$APP_NEW" "$APP_BAK"',
            'ditto "$SRC_APP" "$APP_NEW"',
            'mv "$LSM_APP" "$APP_BAK"',
            'if mv "$APP_NEW" "$LSM_APP"; then rm -rf "$APP_BAK"; else mv "$APP_BAK" "$LSM_APP" || true; exit 1; fi',
            'xattr -cr "$LSM_APP" 2>/dev/null || true',
            'open -n "$LSM_APP"',
          ].join("\n");

          await fsp.writeFile(scriptPath, scriptBody, { mode: 0o700 });
          const child = spawn("/bin/sh", [scriptPath], {
            detached: true,
            stdio: "ignore",
            env: {
              ...process.env,
              LSM_PID: String(process.pid),
              LSM_DMG: filePath,
              LSM_APP: appBundle,
              LSM_SCRIPT: scriptPath,
            },
          });
          child.unref();

          deps.onBeforeQuitForInstall();
          app.quit();
          return { ok: true };
        }

        const openErr = await shell.openPath(filePath);
        if (openErr) {
          throw new Error(openErr);
        }
        return { ok: true };
      }

      if (process.platform === "win32") {
        if (platform === "desktop_win_portable") {
          shell.showItemInFolder(filePath);
          return { ok: true };
        }
        const installer = spawn(filePath, [], {
          detached: true,
          stdio: "ignore",
        });
        installer.unref();
        deps.onBeforeQuitForInstall();
        app.quit();
        return { ok: true };
      }

      shell.showItemInFolder(filePath);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Ошибка запуска установки обновления";
      emit({ status: "error", errorMessage: msg });
      return { ok: false, error: msg };
    }
  }

  return {
    getState,
    checkForUpdates,
    downloadUpdate,
    installDownloadedUpdate,
    abortDownload,
  };
}