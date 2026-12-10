import { NativeEventEmitter, NativeModules, Platform } from "react-native";
import Constants from "expo-constants";
import type { AppVersionInfo, ClientReleaseDTO, UpdateCheckResponseDTO } from "./types";

interface LsmUpdaterNative {
  getAppVersionInfo(): Promise<AppVersionInfo>;
  canInstallPackages(): Promise<boolean>;
  openInstallPermissionSettings(): Promise<boolean>;
  downloadAndVerifyApk(
    url: string,
    fileName: string,
    expectedSha256: string,
  ): Promise<{ filePath: string; sha256: string; sizeBytes: number }>;
  installApk(filePath: string): Promise<boolean>;
}

const nativeUpdater = NativeModules.LsmUpdater as LsmUpdaterNative | undefined;
const emitter = nativeUpdater ? new NativeEventEmitter(NativeModules.LsmUpdater) : null;

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
}

export async function getAppVersionInfo(): Promise<AppVersionInfo> {
  if (nativeUpdater && Platform.OS === "android") {
    try {
      return await nativeUpdater.getAppVersionInfo();
    } catch {
      // Fallback below
    }
  }
  const versionName = Constants.expoConfig?.version ?? "0.1.0";
  const versionCode = Number(Constants.expoConfig?.android?.versionCode) || 1;
  return {
    versionName,
    versionCode,
    packageName: "dev.countryclub.lsmcomms",
    abi: "arm64-v8a",
  };
}

export interface MobileUpdateCheckResult {
  supported: boolean;
  updateAvailable: boolean;
  mandatory: boolean;
  currentVersion: string;
  currentBuild: number;
  latest: ClientReleaseDTO | null;
}

export async function checkForMobileUpdate(serverUrl: string): Promise<MobileUpdateCheckResult> {
  const info = await getAppVersionInfo();
  const baseUrl = serverUrl.replace(/\/+$/, "");
  const platformKey =
    info.abi === "armeabi-v7a"
      ? "android_armv7"
      : info.abi === "x86_64"
        ? "android_x64"
        : "android_arm64";
  const checkUrl =
    `${baseUrl}/api/v1/updates/check?platform=${platformKey}` +
    `&version=${encodeURIComponent(info.versionName)}` +
    `&build=${info.versionCode}&channel=stable`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(checkUrl, { signal: controller.signal });
    if (res.status === 404) {
      return {
        supported: false,
        updateAvailable: false,
        mandatory: false,
        currentVersion: info.versionName,
        currentBuild: info.versionCode,
        latest: null,
      };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as UpdateCheckResponseDTO;
    return {
      supported: true,
      updateAvailable: Boolean(data.updateAvailable),
      mandatory: Boolean(data.mandatory),
      currentVersion: info.versionName,
      currentBuild: info.versionCode,
      latest: data.latest ?? null,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadMobileUpdate(
  serverUrl: string,
  release: ClientReleaseDTO,
  onProgress?: (progress: DownloadProgress) => void,
): Promise<{ filePath: string; sha256: string; sizeBytes: number }> {
  if (!nativeUpdater || Platform.OS !== "android") {
    throw new Error("Автоустановка APK поддерживается только в нативном Android-клиенте");
  }

  const origin = new URL(serverUrl).origin;
  const resolved = new URL(release.downloadUrl, origin);
  if (resolved.origin !== origin) {
    throw new Error(`Недопустимый источник скачивания: ${resolved.origin}`);
  }

  const sub =
    emitter && onProgress
      ? emitter.addListener("lsmUpdaterProgress", (evt: DownloadProgress) => {
          onProgress(evt);
        })
      : null;

  try {
    return await nativeUpdater.downloadAndVerifyApk(
      resolved.toString(),
      release.fileName,
      release.sha256,
    );
  } finally {
    sub?.remove();
  }
}

export async function canInstallPackages(): Promise<boolean> {
  if (!nativeUpdater || Platform.OS !== "android") return false;
  return nativeUpdater.canInstallPackages();
}

export async function openInstallPermissionSettings(): Promise<void> {
  if (!nativeUpdater || Platform.OS !== "android") return;
  await nativeUpdater.openInstallPermissionSettings();
}

export async function installMobileApk(filePath: string): Promise<void> {
  if (!nativeUpdater || Platform.OS !== "android") {
    throw new Error("Установка APK поддерживается только на Android");
  }
  await nativeUpdater.installApk(filePath);
}