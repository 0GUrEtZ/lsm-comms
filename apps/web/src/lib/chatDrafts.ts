import type { MessageType, ReplyPreviewDTO } from "@lsm/shared";

const DRAFT_STORAGE_PREFIX = "lsm_chat_draft_v2:";
export const CHAT_DRAFT_CHANGED_EVENT = "lsm:chat-draft-changed";

export interface ChatDraftData {
  text: string;
  replyTo: ReplyPreviewDTO | null;
}

const draftMemoryCache = new Map<string, ChatDraftData>();

function isValidReplyPreview(raw: unknown): raw is ReplyPreviewDTO {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    typeof obj.senderName === "string" &&
    typeof obj.content === "string" &&
    typeof obj.type === "string"
  );
}

export function loadChatDraft(conversationId: string): ChatDraftData {
  if (!conversationId) {
    return { text: "", replyTo: null };
  }
  const cached = draftMemoryCache.get(conversationId);
  if (cached) {
    return cached;
  }
  try {
    const raw = window.localStorage.getItem(`${DRAFT_STORAGE_PREFIX}${conversationId}`);
    if (!raw) {
      return { text: "", replyTo: null };
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string") {
      const value: ChatDraftData = { text: parsed, replyTo: null };
      draftMemoryCache.set(conversationId, value);
      return value;
    }
    if (parsed && typeof parsed === "object") {
      const obj = parsed as { text?: unknown; replyTo?: unknown };
      const value: ChatDraftData = {
        text: typeof obj.text === "string" ? obj.text : "",
        replyTo: isValidReplyPreview(obj.replyTo) ? obj.replyTo : null,
      };
      draftMemoryCache.set(conversationId, value);
      return value;
    }
  } catch {
    // ignore invalid storage payload
  }
  return { text: "", replyTo: null };
}

export function saveChatDraft(
  conversationId: string,
  draft: { text: string; replyTo?: ReplyPreviewDTO | null },
): void {
  if (!conversationId) return;
  const cleanText = draft.text;
  const cleanReply = draft.replyTo
    ? {
        id: draft.replyTo.id,
        senderName: draft.replyTo.senderName,
        content: draft.replyTo.content,
        type: draft.replyTo.type as MessageType,
      }
    : null;

  const hasContent = cleanText.trim().length > 0 || cleanReply !== null;
  const normalized: ChatDraftData = hasContent
    ? { text: cleanText, replyTo: cleanReply }
    : { text: "", replyTo: null };

  const prev = draftMemoryCache.get(conversationId);
  const unchanged =
    prev &&
    prev.text === normalized.text &&
    (prev.replyTo?.id ?? null) === (normalized.replyTo?.id ?? null);

  if (hasContent) {
    draftMemoryCache.set(conversationId, normalized);
    try {
      window.localStorage.setItem(
        `${DRAFT_STORAGE_PREFIX}${conversationId}`,
        JSON.stringify(normalized),
      );
    } catch {
      // ignore quota errors
    }
  } else {
    draftMemoryCache.delete(conversationId);
    try {
      window.localStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${conversationId}`);
    } catch {
      // ignore
    }
  }

  if (!unchanged && typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(CHAT_DRAFT_CHANGED_EVENT, {
        detail: {
          conversationId,
          text: normalized.text,
          hasReply: normalized.replyTo !== null,
        },
      }),
    );
  }
}

export function loadAllChatDraftSummaries(): Record<string, string> {
  const summaries: Record<string, string> = {};
  if (typeof window === "undefined") return summaries;
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(DRAFT_STORAGE_PREFIX)) continue;
      const convId = key.slice(DRAFT_STORAGE_PREFIX.length);
      if (!convId) continue;
      const draft = loadChatDraft(convId);
      const trimmed = draft.text.trim();
      if (trimmed) {
        summaries[convId] = trimmed;
      }
    }
  } catch {
    // ignore storage access errors
  }
  return summaries;
}
