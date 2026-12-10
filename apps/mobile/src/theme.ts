export const COLORS = {
  bg: "#0e1621",
  surface: "#17212b",
  surfaceAlt: "#242f3d",
  surfaceBorder: "rgba(255, 255, 255, 0.08)",
  primary: "#3390ec",
  primaryDark: "#2474c8",
  outgoingBubble: "#2b5278",
  incomingBubble: "#182533",
  text: "#f1f5f9",
  textMuted: "#94a3b8",
  textDim: "#64748b",
  success: "#10b981",
  danger: "#f43f5e",
  warning: "#f59e0b",
  violet: "#8b5cf6",
} as const;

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
