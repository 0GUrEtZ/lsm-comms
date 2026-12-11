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

export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  id?: number;
  bounds: DisplayRect;
  workArea?: DisplayRect;
}

export type DesktopTheme = "dark" | "light";

export interface DesktopConfig {
  serverUrl: string;
  minimizeToTray: boolean;
  windowBounds: WindowBounds;
  theme: DesktopTheme;
}

const DEFAULT_CONFIG: DesktopConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  minimizeToTray: true,
  windowBounds: {
    width: 1280,
    height: 820,
  },
  theme: "dark",
};

export function normalizeDesktopTheme(value: unknown): DesktopTheme {
  return value === "light" ? "light" : "dark";
}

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
    theme: normalizeDesktopTheme(stored.theme),
  };
}

function centerBoundsOnArea(area: DisplayRect, targetW: number, targetH: number): WindowBounds {
  const width = area.width > 0 ? Math.min(targetW, Math.round(area.width)) : targetW;
  const height = area.height > 0 ? Math.min(targetH, Math.round(area.height)) : targetH;
  return {
    width,
    height,
    x: Math.round(area.x + Math.max(0, (area.width - width) / 2)),
    y: Math.round(area.y + Math.max(0, (area.height - height) / 2)),
  };
}

/**
 * Ensure saved window bounds meaningfully intersect at least one connected display.
 * Falls back to centered default dimensions on the primary display when off-screen.
 */
export function validateBoundsForDisplays(
  bounds: WindowBounds,
  displays: readonly DisplayLike[],
  primaryDisplay?: DisplayLike,
): WindowBounds {
  const defaultW = DEFAULT_CONFIG.windowBounds.width;
  const defaultH = DEFAULT_CONFIG.windowBounds.height;

  const width =
    typeof bounds.width === "number" && Number.isFinite(bounds.width) && bounds.width >= 640
      ? Math.round(bounds.width)
      : defaultW;
  const height =
    typeof bounds.height === "number" && Number.isFinite(bounds.height) && bounds.height >= 480
      ? Math.round(bounds.height)
      : defaultH;

  if (displays.length === 0) {
    return { width, height };
  }

  const targetPrimary = primaryDisplay ?? displays[0];
  const primaryArea = targetPrimary.workArea ?? targetPrimary.bounds;

  if (
    typeof bounds.x !== "number" ||
    !Number.isFinite(bounds.x) ||
    typeof bounds.y !== "number" ||
    !Number.isFinite(bounds.y)
  ) {
    return centerBoundsOnArea(primaryArea, width, height);
  }

  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  const minVisibleW = Math.min(80, width);
  const minVisibleH = Math.min(40, height);

  for (const display of displays) {
    const area = display.workArea ?? display.bounds;
    const overlapW = Math.max(0, Math.min(x + width, area.x + area.width) - Math.max(x, area.x));
    const overlapH = Math.max(0, Math.min(y + height, area.y + area.height) - Math.max(y, area.y));
    // Require title-bar reachability (allow small negative frame border offsets like -8 on Windows)
    const topReachable = y >= area.y - 32;
    if (overlapW >= minVisibleW && overlapH >= minVisibleH && topReachable) {
      const clampedW = width > area.width + 32 ? Math.max(640, Math.round(area.width)) : width;
      const clampedH = height > area.height + 32 ? Math.max(480, Math.round(area.height)) : height;
      return {
        width: clampedW,
        height: clampedH,
        x,
        y,
      };
    }
  }

  return centerBoundsOnArea(primaryArea, defaultW, defaultH);
}

/**
 * Persist desktop config atomically using a temporary file and rename.
 */
export function saveConfig(next: DesktopConfig): void {
  const configPath = getConfigPath();
  const tmpPath = `${configPath}.tmp`;
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
  try {
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
