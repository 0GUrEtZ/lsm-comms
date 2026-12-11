import { File, Paths } from "expo-file-system";
import type { ConversationSummaryDTO, MessageType, PresenceStatus } from "./types";

export function parseMediaContent(content: string): { url: string; title?: string } | null {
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
    // ignore invalid JSON
  }
  return null;
}

export function formatMobilePreview(
  type: MessageType,
  content: string,
  deletedAt?: string | null,
): string {
  if (deletedAt) return "Сообщение удалено";
  if (type === "sticker") {
    const media = parseMediaContent(content);
    return media?.title ? `Стикер: ${media.title}` : "Стикер";
  }
  if (type === "gif") {
    const media = parseMediaContent(content);
    return media?.title ? `GIF: ${media.title}` : "GIF";
  }
  if (type === "voice") return "Голосовое сообщение";
  if (type === "poll") {
    const q = content?.trim();
    return q ? `Опрос: ${q}` : "Опрос";
  }
  if (type === "media" || type === "file") return content?.trim() || "Файл";
  return content;
}

export function isConversationMuted(conv: Pick<ConversationSummaryDTO, "mutedUntil">): boolean {
  if (!conv.mutedUntil) return false;
  const ts = Date.parse(conv.mutedUntil);
  return Number.isFinite(ts) && ts > Date.now();
}

export function formatDurationClock(sec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 Б";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function formatLastSeenLabel(
  status: PresenceStatus | undefined,
  lastSeenAt: string | null | undefined,
): string | null {
  if (status === "in_call") return "в звонке";
  if (status === "online") return "в сети";
  if (!lastSeenAt) return null;
  const dt = new Date(lastSeenAt);
  if (Number.isNaN(dt.getTime())) return null;
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) {
    return `был(а) в ${dt.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
  }
  return `был(а) ${dt.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" })}`;
}

export function downsampleWaveform(samples: number[], targetBars = 28): number[] {
  if (samples.length === 0) {
    return Array.from({ length: targetBars }, (_, i) => 20 + ((i * 19) % 55));
  }
  const result: number[] = [];
  for (let i = 0; i < targetBars; i += 1) {
    const start = Math.floor((i * samples.length) / targetBars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * samples.length) / targetBars));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end && j < samples.length; j += 1) {
      sum += samples[j]!;
      count += 1;
    }
    const avg = count > 0 ? sum / count : 18;
    result.push(Math.max(12, Math.min(100, Math.round(avg))));
  }
  return result;
}

// --- Persistent Drafts Store (expo-file-system JSON, no 2KB SecureStore limit) ---

const DRAFTS_FILE_NAME = "lsm_comms_chat_drafts_v1.json";
const draftMap = new Map<string, string>();
const draftListeners = new Set<() => void>();
let draftsHydrated = false;
let draftFlushTimer: ReturnType<typeof setTimeout> | null = null;

function getDraftsFile(): File | null {
  try {
    return new File(Paths.document, DRAFTS_FILE_NAME);
  } catch {
    return null;
  }
}

function hydrateDraftsSync(): void {
  if (draftsHydrated) return;
  draftsHydrated = true;
  try {
    const file = getDraftsFile();
    if (!file || !file.exists) return;
    const raw = file.textSync();
    if (!raw.trim()) return;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, val] of Object.entries(parsed)) {
        if (typeof val === "string" && val.length > 0) {
          draftMap.set(key, val);
        }
      }
    }
  } catch {
    // Fallback to in-memory drafts if filesystem is unavailable
  }
}

function notifyDraftListeners(): void {
  for (const listener of draftListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export function flushChatDrafts(): void {
  if (draftFlushTimer) {
    clearTimeout(draftFlushTimer);
    draftFlushTimer = null;
  }
  try {
    const file = getDraftsFile();
    if (!file) return;
    if (draftMap.size === 0) {
      if (file.exists) {
        file.delete();
      }
      return;
    }
    const obj: Record<string, string> = {};
    for (const [k, v] of draftMap.entries()) {
      obj[k] = v;
    }
    file.create({ intermediates: true, overwrite: true });
    file.write(JSON.stringify(obj));
  } catch {
    // non-fatal
  }
}

function scheduleDraftFlush(): void {
  if (draftFlushTimer) clearTimeout(draftFlushTimer);
  draftFlushTimer = setTimeout(() => {
    draftFlushTimer = null;
    flushChatDrafts();
  }, 250);
}

export function getChatDraft(conversationId: string): string {
  hydrateDraftsSync();
  return draftMap.get(conversationId) ?? "";
}

export function setChatDraft(conversationId: string, value: string): void {
  hydrateDraftsSync();
  const prev = draftMap.get(conversationId) ?? "";
  if (value) {
    if (prev === value) return;
    draftMap.set(conversationId, value);
  } else {
    if (!draftMap.has(conversationId)) return;
    draftMap.delete(conversationId);
  }
  scheduleDraftFlush();
  notifyDraftListeners();
}

export function getChatDraftsSnapshot(): Record<string, string> {
  hydrateDraftsSync();
  const snapshot: Record<string, string> = {};
  for (const [k, v] of draftMap.entries()) {
    snapshot[k] = v;
  }
  return snapshot;
}

export function subscribeChatDrafts(listener: () => void): () => void {
  hydrateDraftsSync();
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}
