import type { ChatMessageDTO, MessageType } from "@lsm/shared";
import { isSameCalendarDay } from "../../lib/uiHelpers";

export function withAuthToken(url: string, token: string, download = false): string {
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}${
    download ? "&download=1" : ""
  }`;
}

export function resolveMediaSrc(url: string, token: string): string {
  return url.startsWith("/api/") ? withAuthToken(url, token) : url;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function parseMediaContent(content: string): { url: string; title?: string } {
  try {
    const parsed: unknown = JSON.parse(content);
    if (
      parsed &&
      typeof parsed === "object" &&
      "url" in parsed &&
      typeof (parsed as { url?: unknown }).url === "string"
    ) {
      const obj = parsed as { url: string; title?: unknown };
      return {
        url: obj.url,
        title: typeof obj.title === "string" ? obj.title : undefined,
      };
    }
  } catch {
    // Fallback to plain URL string
  }
  return { url: content.trim() };
}

export function formatMessagePreview(type: MessageType, content: string): string {
  if (type === "voice") {
    return "🎤 Голосовое сообщение";
  }
  if (type === "sticker") {
    const { title } = parseMediaContent(content);
    return title ? `Стикер: ${title}` : "Стикер";
  }
  if (type === "gif") {
    const { title } = parseMediaContent(content);
    return title ? `GIF: ${title}` : "GIF";
  }
  if (type === "poll") {
    return content.trim() ? `📊 ${content.trim()}` : "📊 Опрос";
  }
  return content;
}

export function formatTimeHHMM(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function formatScheduledDateTime(iso: string): string {
  return new Date(iso).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function isSameMessageGroup(
  a: ChatMessageDTO | undefined,
  b: ChatMessageDTO | undefined,
): boolean {
  if (!a || !b) return false;
  if (a.type === "system" || a.type === "call_log") return false;
  if (b.type === "system" || b.type === "call_log") return false;

  const aIsAi = a.senderRole === "ai_agent" || a.type === "ai_summary";
  const bIsAi = b.senderRole === "ai_agent" || b.type === "ai_summary";
  if (aIsAi !== bIsAi) return false;

  const sameSender =
    a.senderId && b.senderId ? a.senderId === b.senderId : a.senderName === b.senderName;
  if (!sameSender) return false;
  if (!isSameCalendarDay(a.createdAt, b.createdAt)) return false;

  const diffMs = Math.abs(new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  return diffMs <= 180_000;
}

export function mergeMessagesChronological(
  existing: ChatMessageDTO[],
  incoming: ChatMessageDTO[],
): ChatMessageDTO[] {
  if (existing.length === 0) return incoming;
  if (incoming.length === 0) return existing;

  const byId = new Map<string, ChatMessageDTO>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const diff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}
