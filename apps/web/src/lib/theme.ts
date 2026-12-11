import { useCallback, useEffect, useRef, useState } from "react";
import { getDesktopBridge } from "./desktopBridge";

export type ThemeMode = "dark" | "light";

export const THEME_STORAGE_KEY = "lsm_theme";

const themeListeners = new Set<(theme: ThemeMode) => void>();

function normalizeTheme(value: unknown): ThemeMode | null {
  if (value === "light" || value === "dark") {
    return value;
  }
  return null;
}

/**
 * Read persisted theme preference from localStorage (defaults to "dark").
 */
export function getInitialTheme(): ThemeMode {
  if (typeof window === "undefined") {
    return "dark";
  }
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return normalizeTheme(saved) ?? "dark";
  } catch {
    return "dark";
  }
}

function persistTheme(theme: ThemeMode): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota or private-mode access errors
  }
}

function syncDomTheme(theme: ThemeMode): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }
  try {
    getDesktopBridge()?.setTheme?.(theme);
  } catch {
    // Ignore bridge errors in non-Electron or mock environments
  }
}

function notifyThemeListeners(theme: ThemeMode): void {
  for (const listener of themeListeners) {
    listener(theme);
  }
}

/**
 * Apply theme to <html>, notify Electron desktop bridge, and persist preference.
 */
export function applyTheme(theme: ThemeMode): void {
  const safeTheme = normalizeTheme(theme) ?? "dark";
  syncDomTheme(safeTheme);
  persistTheme(safeTheme);
  notifyThemeListeners(safeTheme);
}

/**
 * React hook for reading, updating, and toggling the active UI theme.
 * Syncs across components in the same tab and across browser tabs.
 */
export function useTheme(): {
  theme: ThemeMode;
  setTheme: (next: ThemeMode | ((prev: ThemeMode) => ThemeMode)) => void;
  toggleTheme: () => void;
} {
  const [theme, setThemeState] = useState<ThemeMode>(() => getInitialTheme());
  const themeRef = useRef<ThemeMode>(theme);
  themeRef.current = theme;

  useEffect(() => {
    syncDomTheme(theme);
  }, [theme]);

  useEffect(() => {
    const handleInternalSync = (next: ThemeMode) => {
      themeRef.current = next;
      setThemeState((prev) => (prev === next ? prev : next));
    };
    themeListeners.add(handleInternalSync);

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const next = normalizeTheme(event.newValue) ?? "dark";
      themeRef.current = next;
      syncDomTheme(next);
      setThemeState(next);
    };

    if (typeof window !== "undefined") {
      window.addEventListener("storage", handleStorage);
    }

    return () => {
      themeListeners.delete(handleInternalSync);
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", handleStorage);
      }
    };
  }, []);

  const setTheme = useCallback(
    (next: ThemeMode | ((prev: ThemeMode) => ThemeMode)) => {
      const resolved = typeof next === "function" ? next(themeRef.current) : next;
      const safeTheme = normalizeTheme(resolved) ?? "dark";
      themeRef.current = safeTheme;
      applyTheme(safeTheme);
    },
    [],
  );

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, [setTheme]);

  return { theme, setTheme, toggleTheme };
}
