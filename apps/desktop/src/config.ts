import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

export const DEFAULT_SERVER_URL = "https://comms.countryclub.dev";

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
}

export interface DesktopConfig {
  serverUrl: string;
  minimizeToTray: boolean;
  windowBounds: WindowBounds;
}

const DEFAULT_CONFIG: DesktopConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  minimizeToTray: true,
  windowBounds: {
    width: 1280,
    height: 820,
  },
};

export function normalizeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("URL сервера не может быть пустым");
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Некорректный формат URL (ожидается https://...)");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Поддерживаются только протоколы http:// и https://");
  }
  return parsed.origin;
}

export function getConfigPath(): string {
  return path.join(app.getPath("userData"), "config.json");
}

export function loadConfig(): DesktopConfig {
  const envOverride = process.env.LSM_DESKTOP_SERVER_URL;
  const configPath = getConfigPath();
  let stored: Partial<DesktopConfig> = {};

  try {
    if (fs.existsSync(configPath)) {
      stored = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<DesktopConfig>;
    }
  } catch {
    stored = {};
  }

  let serverUrl = DEFAULT_SERVER_URL;
  if (envOverride) {
    try {
      serverUrl = normalizeServerUrl(envOverride);
    } catch {
      serverUrl = DEFAULT_SERVER_URL;
    }
  } else if (typeof stored.serverUrl === "string") {
    try {
      serverUrl = normalizeServerUrl(stored.serverUrl);
    } catch {
      serverUrl = DEFAULT_SERVER_URL;
    }
  }

  const bounds = stored.windowBounds;
  const windowBounds: WindowBounds = {
    width: typeof bounds?.width === "number" && bounds.width >= 640 ? bounds.width : 1280,
    height: typeof bounds?.height === "number" && bounds.height >= 480 ? bounds.height : 820,
    ...(typeof bounds?.x === "number" ? { x: bounds.x } : {}),
    ...(typeof bounds?.y === "number" ? { y: bounds.y } : {}),
  };

  return {
    serverUrl,
    minimizeToTray:
      typeof stored.minimizeToTray === "boolean"
        ? stored.minimizeToTray
        : DEFAULT_CONFIG.minimizeToTray,
    windowBounds,
  };
}

export function saveConfig(next: DesktopConfig): void {
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(next, null, 2), "utf8");
}
