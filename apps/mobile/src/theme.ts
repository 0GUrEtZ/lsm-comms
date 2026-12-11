import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import * as SecureStore from "expo-secure-store";

export type ThemeMode = "dark" | "light";

export const THEME_STORAGE_KEY = "lsm_theme";

export const DARK_COLORS = {
  bg: "#0e1621",
  chatBg: "#0e1621",
  surface: "#17212b",
  surfaceElevated: "#1e2c3a",
  surfaceAlt: "#242f3d",
  surfaceBorder: "rgba(255, 255, 255, 0.08)",
  rowSeparator: "rgba(255, 255, 255, 0.05)",
  primary: "#3390ec",
  primaryDark: "#2474c8",
  primarySurface: "rgba(51, 144, 236, 0.16)",
  outgoingBubble: "#2b5278",
  outgoingText: "#ffffff",
  outgoingTextMuted: "rgba(224, 242, 254, 0.8)",
  incomingBubble: "#182533",
  text: "#f1f5f9",
  textMuted: "#94a3b8",
  textDim: "#64748b",
  success: "#10b981",
  successText: "#6ee7b7",
  successSurface: "rgba(16, 185, 129, 0.18)",
  danger: "#f43f5e",
  dangerText: "#fecdd3",
  dangerSurface: "rgba(244, 63, 94, 0.16)",
  dangerBorder: "rgba(244, 63, 94, 0.35)",
  warning: "#f59e0b",
  warningText: "#fcd34d",
  warningSurface: "rgba(245, 158, 11, 0.18)",
  warningBannerBg: "#78350f",
  warningBannerText: "#fef3c7",
  violet: "#8b5cf6",
  violetText: "#ddd6fe",
  violetSurface: "rgba(139, 92, 246, 0.22)",
  violetBorder: "rgba(167, 139, 250, 0.38)",
  infoText: "#7dd3fc",
  infoSurface: "rgba(14, 165, 233, 0.14)",
  infoBorder: "rgba(56, 189, 248, 0.35)",
  backdrop: "rgba(0, 0, 0, 0.65)",
  systemPill: "rgba(255, 255, 255, 0.08)",
  chipBg: "rgba(255, 255, 255, 0.07)",
  skeleton: "rgba(148, 163, 184, 0.14)",
  skeletonHighlight: "rgba(226, 232, 240, 0.22)",
  codeBg: "#0b1119",
  codeText: "#e2e8f0",
  codeHeaderBg: "rgba(255, 255, 255, 0.05)",
  cinemaBg: "#080d14",
  cinemaSurface: "#111926",
  cinemaBorder: "rgba(255, 255, 255, 0.1)",
} as const;

export type ThemePalette = {
  [K in keyof typeof DARK_COLORS]: string;
};

export const LIGHT_COLORS: ThemePalette = {
  bg: "#eef3f8",
  chatBg: "#dfe7ee",
  surface: "#ffffff",
  surfaceElevated: "#f8fafc",
  surfaceAlt: "#e2e8f0",
  surfaceBorder: "rgba(15, 23, 42, 0.1)",
  rowSeparator: "rgba(15, 23, 42, 0.07)",
  primary: "#2280de",
  primaryDark: "#1b6ec2",
  primarySurface: "rgba(34, 128, 222, 0.12)",
  outgoingBubble: "#246fc4",
  outgoingText: "#ffffff",
  outgoingTextMuted: "rgba(224, 242, 254, 0.88)",
  incomingBubble: "#ffffff",
  text: "#0f172a",
  textMuted: "#475569",
  textDim: "#64748b",
  success: "#059669",
  successText: "#047857",
  successSurface: "rgba(5, 150, 105, 0.12)",
  danger: "#e11d48",
  dangerText: "#be123c",
  dangerSurface: "rgba(225, 29, 72, 0.1)",
  dangerBorder: "rgba(225, 29, 72, 0.28)",
  warning: "#d97706",
  warningText: "#b45309",
  warningSurface: "rgba(217, 119, 6, 0.12)",
  warningBannerBg: "#fef3c7",
  warningBannerText: "#92400e",
  violet: "#7c3aed",
  violetText: "#6d28d9",
  violetSurface: "rgba(124, 58, 237, 0.1)",
  violetBorder: "rgba(124, 58, 237, 0.28)",
  infoText: "#0369a1",
  infoSurface: "rgba(2, 132, 199, 0.1)",
  infoBorder: "rgba(2, 132, 199, 0.26)",
  backdrop: "rgba(15, 23, 42, 0.48)",
  systemPill: "rgba(15, 23, 42, 0.08)",
  chipBg: "rgba(15, 23, 42, 0.06)",
  skeleton: "rgba(15, 23, 42, 0.08)",
  skeletonHighlight: "rgba(15, 23, 42, 0.15)",
  codeBg: "#f1f5f9",
  codeText: "#0f172a",
  codeHeaderBg: "rgba(15, 23, 42, 0.05)",
  cinemaBg: "#080d14",
  cinemaSurface: "#111926",
  cinemaBorder: "rgba(255, 255, 255, 0.1)",
};

/** Backwards compatibility alias pointing to DARK_COLORS */
export const COLORS = DARK_COLORS;

export function getPalette(mode: ThemeMode): ThemePalette {
  return mode === "light" ? LIGHT_COLORS : DARK_COLORS;
}

export interface ThemeContextValue {
  mode: ThemeMode;
  colors: ThemePalette;
  isDark: boolean;
  setMode: (next: ThemeMode) => void;
  toggleTheme: () => void;
}

const memoryThemeFallback: { mode: ThemeMode } = { mode: "dark" };

function normalizeThemeMode(raw: unknown): ThemeMode | null {
  return raw === "light" || raw === "dark" ? raw : null;
}

export const ThemeContext = createContext<ThemeContextValue>({
  mode: "dark",
  colors: DARK_COLORS,
  isDark: true,
  setMode: () => {},
  toggleTheme: () => {},
});

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<ThemeMode>(memoryThemeFallback.mode);

  useEffect(() => {
    let active = true;
    void SecureStore.getItemAsync(THEME_STORAGE_KEY)
      .then((stored) => {
        if (!active) return;
        const parsed = normalizeThemeMode(stored);
        if (parsed) {
          memoryThemeFallback.mode = parsed;
          setModeState(parsed);
        }
      })
      .catch(() => {
        // Fallback to in-memory preference
      });
    return () => {
      active = false;
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    const safe = normalizeThemeMode(next) ?? "dark";
    memoryThemeFallback.mode = safe;
    setModeState(safe);
    void SecureStore.setItemAsync(THEME_STORAGE_KEY, safe).catch(() => {
      // Ignore SecureStore failure in restricted environments
    });
  }, []);

  const toggleTheme = useCallback(() => {
    setModeState((prev) => {
      const next: ThemeMode = prev === "dark" ? "light" : "dark";
      memoryThemeFallback.mode = next;
      void SecureStore.setItemAsync(THEME_STORAGE_KEY, next).catch(() => {});
      return next;
    });
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      mode,
      colors: getPalette(mode),
      isDark: mode === "dark",
      setMode,
      toggleTheme,
    }),
    [mode, setMode, toggleTheme],
  );

  return createElement(ThemeContext.Provider, { value }, children);
}

export function useAppTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

const AVATAR_COLORS = [
  "#0284c7",
  "#4f46e5",
  "#059669",
  "#d97706",
  "#dc2626",
  "#7c3aed",
  "#db2777",
];

export function getAvatarColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length]!;
}

export function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

export function formatShortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString("ru-RU", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatShortDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}
