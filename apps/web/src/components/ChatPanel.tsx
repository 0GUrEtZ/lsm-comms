import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Bot,
  CalendarClock,
  Check,
  ChevronDown,
  Clock,
  Download,
  FileText,
  List,
  Loader2,
  Lock,
  Mic,
  Paperclip,
  Phone,
  Pin,
  PinOff,
  Reply,
  Search,
  Send,
  Smile,
  Sticker,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import type {
  AttachmentDTO,
  ChatMessageDTO,
  ClientToServerEvents,
  ConversationMemberDTO,
  MediaLibraryItemDTO,
  MessageType,
  PinScope,
  ScheduledMessageDTO,
  ServerToClientEvents,
} from "@lsm/shared";
import { api } from "../api";
import { acquireSharedSocket, retainSharedRoom } from "../lib/sharedSocket";
import { prepareFileForUpload, type PhotoUploadQuality } from "../lib/imageUpload";
import {
  formatDateSeparator,
  getAvatarGradient,
  getInitials,
  getSenderNameColor,
  isSameCalendarDay,
} from "../lib/uiHelpers";
import { AttachmentComposerModal } from "./AttachmentComposerModal";
import { EmojiStickerGifPicker } from "./EmojiStickerGifPicker";
import { ScheduleMessageModal } from "./ScheduleMessageModal";
import { VoiceMessagePlayer } from "./VoiceMessagePlayer";

const QUICK_EMOJIS = ["👍", "❤️", "🔥", "😂", "👏", "👀"] as const;

function withAuthToken(url: string, token: string, download = false): string {
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}${
    download ? "&download=1" : ""
  }`;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseMediaContent(content: string): { url: string; title?: string } {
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

function resolveMediaSrc(url: string, token: string): string {
  return url.startsWith("/api/") ? withAuthToken(url, token) : url;
}

function formatMessagePreview(type: MessageType, content: string): string {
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
  return content;
}

function formatScheduledDateTime(iso: string): string {
  return new Date(iso).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatRecordingTimer(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function downsampleWaveform(samples: number[], targetBars = 28): number[] {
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

function formatTimeHHMM(iso: string): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isSameMessageGroup(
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMentionRegex(members?: ConversationMemberDTO[]): RegExp {
  const memberPatterns = Array.from(
    new Set(
      (members ?? [])
        .map((m) => m.displayName.trim())
        .filter((name) => name.length > 0),
    ),
  )
    .sort((a, b) => b.length - a.length)
    .map((name) => `${escapeRegExp(name)}(?![\\p{L}0-9_])`);

  const branches = ["all(?![\\p{L}0-9_])", ...memberPatterns, "[\\p{L}0-9_.-]+"];
  return new RegExp(`(^|[^\\p{L}0-9_.-])(@(?:${branches.join("|")}))`, "giu");
}

function renderTextWithMentions(content: string, mentionRegex: RegExp): ReactNode {
  mentionRegex.lastIndex = 0;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = mentionRegex.exec(content)) !== null) {
    const prefix = match[1] ?? "";
    const mention = match[2] ?? "";
    const mentionStart = match.index + prefix.length;

    if (mentionStart > lastIndex) {
      nodes.push(content.slice(lastIndex, mentionStart));
    }
    nodes.push(
      <span
        key={`mention-${keyIdx++}`}
        className="rounded bg-sky-500/15 px-1 font-medium text-sky-300"
      >
        {mention}
      </span>,
    );
    lastIndex = mentionStart + mention.length;
  }

  if (lastIndex === 0) return content;
  if (lastIndex < content.length) {
    nodes.push(content.slice(lastIndex));
  }
  return nodes;
}

function mergeFetchedMessages(
  fetched: ChatMessageDTO[],
  prev: ChatMessageDTO[],
): ChatMessageDTO[] {
  if (prev.length === 0) return fetched;
  const fetchedIds = new Set(fetched.map((m) => m.id));
  const oldestFetchedTs =
    fetched.length > 0 ? new Date(fetched[0]!.createdAt).getTime() : 0;
  const extra = prev.filter(
    (m) => !fetchedIds.has(m.id) && new Date(m.createdAt).getTime() >= oldestFetchedTs,
  );
  if (extra.length === 0) return fetched;
  return [...fetched, ...extra].sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
  );
}

interface ChatPanelProps {
  conversationId: string;
  token: string;
  title?: string;
  subtitle?: string;
  isEmployee?: boolean;
  currentUserId?: string;
  currentUserName?: string;
  canPost?: boolean;
  readOnlyReason?: string;
  members?: ConversationMemberDTO[];
  headerActions?: ReactNode;
  onMobileBack?: () => void;
  onRecordingEvent?: (payload: {
    meetingId: string;
    recordingId: string | null;
    mode?: "audio_video" | "audio_only" | null;
    status: string;
  }) => void;
  onAgentStatusEvent?: (payload: {
    meetingId: string;
    sessionId: string;
    agentId: string;
    displayName: string;
    mode: "passive_notetaker" | "active_voice";
    status: string;
    detail?: string | null;
  }) => void;
}

const DRAFT_STORAGE_PREFIX = "lsm_chat_draft_v1:";
const draftMemoryMap = new Map<string, string>();

function loadChatDraft(conversationId: string): string {
  const mem = draftMemoryMap.get(conversationId);
  if (mem !== undefined) return mem;
  try {
    return window.sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${conversationId}`) ?? "";
  } catch {
    return "";
  }
}

function saveChatDraft(conversationId: string, value: string): void {
  if (value) {
    draftMemoryMap.set(conversationId, value);
    try {
      window.sessionStorage.setItem(`${DRAFT_STORAGE_PREFIX}${conversationId}`, value);
    } catch {
      // ignore storage quota errors
    }
  } else {
    draftMemoryMap.delete(conversationId);
    try {
      window.sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${conversationId}`);
    } catch {
      // ignore
    }
  }
}

export function ChatPanel({
  conversationId,
  token,
  title = "Чат встречи",
  subtitle = "История сохраняется после завершения звонка",
  isEmployee = true,
  currentUserId,
  currentUserName,
  canPost = true,
  readOnlyReason,
  members,
  headerActions,
  onMobileBack,
  onRecordingEvent,
  onAgentStatusEvent,
}: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [loadedConversationId, setLoadedConversationId] = useState<string | null>(null);
  const [text, setText] = useState(() => loadChatDraft(conversationId));
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatMessageDTO | null>(null);
  const [openPickerMessageId, setOpenPickerMessageId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightboxAtt, setLightboxAtt] = useState<AttachmentDTO | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [pinDialogMessage, setPinDialogMessage] = useState<ChatMessageDTO | null>(null);
  const [pinnedListOpen, setPinnedListOpen] = useState(false);
  const [pinnedFilter, setPinnedFilter] = useState<"all" | "global" | "self">("all");
  const [activePinnedIndex, setActivePinnedIndex] = useState(0);
  const [showScrollDownBtn, setShowScrollDownBtn] = useState(false);
  const [scheduledMessages, setScheduledMessages] = useState<ScheduledMessageDTO[]>([]);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [scheduledDrawerOpen, setScheduledDrawerOpen] = useState(false);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [liveWaveform, setLiveWaveform] = useState<number[]>([]);

  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textInputRef = useRef<HTMLTextAreaElement>(null);
  const mediaPickerWrapRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const currentUserNameRef = useRef(currentUserName);
  const lastFetchedQueryRef = useRef("");
  const activeSearchQueryRef = useRef("");
  const initialScrollDoneRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordingStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const recordingChunksRef = useRef<Blob[]>([]);
  const recordingSamplesRef = useRef<number[]>([]);
  const recordingStartedAtRef = useRef<number>(0);
  const recordingTimerRef = useRef<number | null>(null);
  const recordingSampleTimerRef = useRef<number | null>(null);
  const shouldSendRecordingRef = useRef(false);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = listRef.current;
    if (!el) return;
    if (behavior === "smooth") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
    isNearBottomRef.current = true;
    setShowScrollDownBtn(false);
  }, []);

  const handleListScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 140;
    isNearBottomRef.current = nearBottom;
    setShowScrollDownBtn(distanceFromBottom > 240);
    if (nearBottom) {
      setUnreadBelowCount(0);
    }
  }, []);

  const handleLoadOlderMessages = useCallback(async () => {
    if (!hasMoreOlder || !olderCursor || loadingOlder || activeSearchQueryRef.current) return;
    const el = listRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;
    setLoadingOlder(true);
    try {
      const res = await api.listMessages(token, conversationId, {
        before: olderCursor,
        limit: 100,
      });
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      if (res.messages.length > 0) {
        setMessages((prev) => {
          const existing = new Set(prev.map((m) => m.id));
          const older = res.messages.filter((m) => !existing.has(m.id));
          return [...older, ...prev];
        });
        requestAnimationFrame(() => {
          const container = listRef.current;
          if (container) {
            const diff = container.scrollHeight - prevScrollHeight;
            container.scrollTop = prevScrollTop + diff;
          }
        });
      }
    } catch {
      // non-fatal
    } finally {
      setLoadingOlder(false);
    }
  }, [conversationId, hasMoreOlder, loadingOlder, olderCursor, token]);

  const handleMediaLoadScroll = useCallback(() => {
    if (activeSearchQueryRef.current) return;
    if (isNearBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [scrollToBottom]);

  useEffect(() => {
    currentUserNameRef.current = currentUserName;
  }, [currentUserName]);

  useEffect(() => {
    activeSearchQueryRef.current = searchQuery.trim();
  }, [searchQuery]);

  useEffect(() => {
    if (!canPost) {
      setMediaPickerOpen(false);
      setIsDragging(false);
      setPendingFiles([]);
      dragDepthRef.current = 0;
    }
  }, [canPost]);

  const onRecordingEventRef = useRef(onRecordingEvent);
  onRecordingEventRef.current = onRecordingEvent;
  const onAgentStatusEventRef = useRef(onAgentStatusEvent);
  onAgentStatusEventRef.current = onAgentStatusEvent;
  const isEmployeeRef = useRef(isEmployee);
  isEmployeeRef.current = isEmployee;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;

  useEffect(() => {
    let active = true;
    setMessages([]);
    setHasMoreOlder(false);
    setOlderCursor(null);
    setLoadingOlder(false);
    setUnreadBelowCount(0);
    setLoadedConversationId(null);
    initialScrollDoneRef.current = false;
    isNearBottomRef.current = true;
    setShowScrollDownBtn(false);
    setError(null);
    setText(loadChatDraft(conversationId));
    setLightboxAtt(null);
    setReplyTo(null);
    setOpenPickerMessageId(null);
    setMediaPickerOpen(false);
    setPendingFiles([]);
    setPinDialogMessage(null);
    setPinnedListOpen(false);
    setPinnedFilter("all");
    setActivePinnedIndex(0);
    setScheduledMessages([]);
    setScheduleModalOpen(false);
    setScheduledDrawerOpen(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearching(false);
    lastFetchedQueryRef.current = "";
    activeSearchQueryRef.current = "";

    const loadScheduled = () => {
      if (!isEmployeeRef.current) return;
      api
        .listScheduledMessages(token, conversationId)
        .then((res) => {
          if (active) setScheduledMessages(res.scheduledMessages);
        })
        .catch(() => {
          // Non-fatal
        });
    };

    api
      .listMessages(token, conversationId, { limit: 100 })
      .then((res) => {
        if (active) {
          setMessages((prev) => mergeFetchedMessages(res.messages, prev));
          setHasMoreOlder(Boolean(res.hasMore));
          setOlderCursor(res.nextCursor ?? null);
          setLoadedConversationId(conversationId);
        }
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Ошибка загрузки чата");
      });

    loadScheduled();

    const { socket, release } = acquireSharedSocket(token);
    const releaseRoom = retainSharedRoom(
      socket,
      "conversation:join",
      "conversation:leave",
      conversationId,
    );

    const refreshOnReconnect = () => {
      if (!active || activeSearchQueryRef.current) return;
      api
        .listMessages(token, conversationId)
        .then((res) => {
          if (active) {
            setMessages((prev) => mergeFetchedMessages(res.messages, prev));
          }
        })
        .catch(() => {});
    };

    let hasConnectedOnce = socket.connected;
    const onConnect = () => {
      if (hasConnectedOnce) {
        refreshOnReconnect();
      }
      hasConnectedOnce = true;
    };

    const onMessageNew: ServerToClientEvents["message:new"] = (msg) => {
      if (msg.conversationId !== conversationId) return;
      if (activeSearchQueryRef.current) return;
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        if (!isNearBottomRef.current && msg.senderId !== currentUserIdRef.current) {
          setUnreadBelowCount((c) => c + 1);
        }
        return [...prev, msg];
      });
    };

    const onMessageReaction: ServerToClientEvents["message:reaction"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      const myId = currentUserIdRef.current;
      const myName = currentUserNameRef.current;
      const normalized = payload.reactions.map((r) => ({
        ...r,
        reactedByMe:
          myId && Array.isArray(r.userIds)
            ? r.userIds.includes(myId)
            : myName
              ? r.users.includes(myName)
              : r.reactedByMe,
      }));
      setMessages((prev) =>
        prev.map((m) => (m.id === payload.messageId ? { ...m, reactions: normalized } : m)),
      );
    };

    const onMessagePinned: ServerToClientEvents["message:pinned"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      const scope = payload.scope ?? "all";
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== payload.messageId) return m;
          return scope === "self"
            ? { ...m, personalPinnedAt: payload.pinnedAt }
            : { ...m, pinnedAt: payload.pinnedAt };
        }),
      );
    };

    const onScheduledUpdated: ServerToClientEvents["scheduled:updated"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      loadScheduled();
    };

    const onMeetingRecording: ServerToClientEvents["meeting:recording"] = (payload) => {
      onRecordingEventRef.current?.(payload);
    };

    const onMeetingAgentStatus: ServerToClientEvents["meeting:agent_status"] = (payload) => {
      onAgentStatusEventRef.current?.(payload);
    };

    socket.on("connect", onConnect);
    socket.on("message:new", onMessageNew);
    socket.on("message:reaction", onMessageReaction);
    socket.on("message:pinned", onMessagePinned);
    socket.on("scheduled:updated", onScheduledUpdated);
    socket.on("meeting:recording", onMeetingRecording);
    socket.on("meeting:agent_status", onMeetingAgentStatus);

    return () => {
      active = false;
      socket.off("connect", onConnect);
      socket.off("message:new", onMessageNew);
      socket.off("message:reaction", onMessageReaction);
      socket.off("message:pinned", onMessagePinned);
      socket.off("scheduled:updated", onScheduledUpdated);
      socket.off("meeting:recording", onMeetingRecording);
      socket.off("meeting:agent_status", onMeetingAgentStatus);
      releaseRoom();
      release();
    };
  }, [conversationId, token]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed === lastFetchedQueryRef.current) {
      setSearching(false);
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      setSearching(true);
      api
        .listMessages(token, conversationId, trimmed ? { q: trimmed } : undefined)
        .then((res) => {
          if (!active) return;
          lastFetchedQueryRef.current = trimmed;
          if (!trimmed) {
            initialScrollDoneRef.current = false;
            setHasMoreOlder(Boolean(res.hasMore));
            setOlderCursor(res.nextCursor ?? null);
          } else {
            setHasMoreOlder(false);
            setOlderCursor(null);
          }
          setMessages(res.messages);
        })
        .catch((err) => {
          if (active) setError(err instanceof Error ? err.message : "Ошибка поиска сообщений");
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timer);
      setSearching(false);
    };
  }, [searchQuery, conversationId, token]);

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  // Scroll instantly to the very bottom when opening/switching a chat,
  // and smoothly on new messages if the user is already near the bottom.
  useLayoutEffect(() => {
    if (searchQuery.trim()) return;
    if (loadedConversationId !== conversationId) return;

    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      scrollToBottom("auto");
      const raf1 = requestAnimationFrame(() => scrollToBottom("auto"));
      const timer = window.setTimeout(() => {
        if (isNearBottomRef.current) scrollToBottom("auto");
      }, 150);
      return () => {
        cancelAnimationFrame(raf1);
        window.clearTimeout(timer);
      };
    }

    if (isNearBottomRef.current) {
      scrollToBottom("smooth");
    }
  }, [messages.length, loadedConversationId, conversationId, searchQuery, scrollToBottom]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const draftConvIdRef = useRef(conversationId);

  // Persist draft per conversation + auto-resize textarea
  useEffect(() => {
    if (draftConvIdRef.current !== conversationId) {
      draftConvIdRef.current = conversationId;
      return;
    }
    saveChatDraft(conversationId, text);
    const ta = textInputRef.current;
    if (ta) {
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
    }
  }, [conversationId, text]);

  // Close open reaction popover or media picker on outside click
  useEffect(() => {
    if (!openPickerMessageId && !mediaPickerOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        openPickerMessageId &&
        target &&
        !target.closest('[data-testid="reaction-picker-popover"]') &&
        !target.closest('[data-testid="react-picker-btn"]')
      ) {
        setOpenPickerMessageId(null);
      }
      if (
        mediaPickerOpen &&
        mediaPickerWrapRef.current &&
        target &&
        !mediaPickerWrapRef.current.contains(target) &&
        !target.closest('[data-testid="chat-media-picker-btn"]')
      ) {
        setMediaPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [openPickerMessageId, mediaPickerOpen]);

  useEffect(() => {
    if (
      !lightboxAtt &&
      !openPickerMessageId &&
      !pinDialogMessage &&
      !pinnedListOpen &&
      !scheduledDrawerOpen
    ) {
      return;
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (lightboxAtt) setLightboxAtt(null);
        else if (pinDialogMessage) setPinDialogMessage(null);
        else if (pinnedListOpen) setPinnedListOpen(false);
        else if (scheduledDrawerOpen) setScheduledDrawerOpen(false);
        else if (openPickerMessageId) setOpenPickerMessageId(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [lightboxAtt, openPickerMessageId, pinDialogMessage, pinnedListOpen, scheduledDrawerOpen]);

  const mentionRegex = useMemo(() => buildMentionRegex(members), [members]);

  const mentionSuggestions = useMemo(() => {
    if (!members || !canPost) return [];
    const match = text.match(/(?:^|\s)@([^\s]*)$/);
    if (!match) return [];
    const query = (match[1] ?? "").toLowerCase();

    const items: Array<{ id: string; insertName: string; label: string; sublabel?: string }> = [];
    if (!query || "all".startsWith(query) || "все участники".includes(query)) {
      items.push({
        id: "__all__",
        insertName: "all",
        label: "@all",
        sublabel: "Все участники",
      });
    }

    for (const member of members) {
      if (!query || member.displayName.toLowerCase().includes(query)) {
        items.push({
          id: member.userId,
          insertName: member.displayName,
          label: `@${member.displayName}`,
          sublabel: member.isExternal ? "Внешний" : member.email ?? undefined,
        });
      }
    }

    return items.slice(0, 8);
  }, [members, canPost, text]);

  const pinnedMessages = useMemo(
    () =>
      messages
        .filter((m) => Boolean(m.pinnedAt || m.personalPinnedAt))
        .sort((a, b) => {
          const timeA = Math.max(
            a.pinnedAt ? new Date(a.pinnedAt).getTime() : 0,
            a.personalPinnedAt ? new Date(a.personalPinnedAt).getTime() : 0,
          );
          const timeB = Math.max(
            b.pinnedAt ? new Date(b.pinnedAt).getTime() : 0,
            b.personalPinnedAt ? new Date(b.personalPinnedAt).getTime() : 0,
          );
          return timeB - timeA;
        }),
    [messages],
  );

  useEffect(() => {
    if (pinnedMessages.length === 0) {
      setActivePinnedIndex(0);
    } else if (activePinnedIndex >= pinnedMessages.length) {
      setActivePinnedIndex(0);
    }
  }, [pinnedMessages.length, activePinnedIndex]);

  const activePinned =
    pinnedMessages.length > 0 ? pinnedMessages[activePinnedIndex % pinnedMessages.length]! : null;

  const filteredPinnedMessages = useMemo(() => {
    if (pinnedFilter === "global") return pinnedMessages.filter((m) => Boolean(m.pinnedAt));
    if (pinnedFilter === "self") return pinnedMessages.filter((m) => Boolean(m.personalPinnedAt));
    return pinnedMessages;
  }, [pinnedMessages, pinnedFilter]);

  const loadMediaLibrary = useCallback(() => api.listMediaLibrary(token), [token]);

  const handleUploadMediaLibraryItem = useCallback(
    async (kind: "sticker" | "gif", mediaTitle: string, file: File) => {
      const res = await api.uploadMediaLibraryItem(token, kind, mediaTitle, file);
      return res.item;
    },
    [token],
  );

  const handleCloseMediaPicker = useCallback(() => {
    setMediaPickerOpen(false);
  }, []);

  function scrollToMessage(messageId: string) {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(messageId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId((prev) => (prev === messageId ? null : prev));
      highlightTimerRef.current = null;
    }, 2000);
  }

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (!canPost) return;
    const trimmed = text.trim();
    if (!trimmed || sending || uploading) return;

    setSending(true);
    setError(null);
    try {
      const res = await api.sendMessage(token, conversationId, trimmed, {
        replyToId: replyTo?.id,
      });
      isNearBottomRef.current = true;
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      setText("");
      setReplyTo(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отправить сообщение");
    } finally {
      setSending(false);
    }
  }

  function handleSelectEmoji(emoji: string) {
    if (!canPost) return;
    setText((prev) => `${prev}${emoji}`);
    textInputRef.current?.focus();
  }

  async function handleSelectMediaItem(kind: "sticker" | "gif", item: MediaLibraryItemDTO) {
    if (!canPost || sending || uploading) return;
    setSending(true);
    setError(null);
    try {
      const res = await api.sendMessage(
        token,
        conversationId,
        JSON.stringify({ url: item.url, title: item.title }),
        {
          type: kind,
          replyToId: replyTo?.id,
        },
      );
      isNearBottomRef.current = true;
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      setReplyTo(null);
      setMediaPickerOpen(false);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : kind === "sticker"
            ? "Не удалось отправить стикер"
            : "Не удалось отправить GIF",
      );
    } finally {
      setSending(false);
    }
  }

  function handleSelectMention(insertName: string) {
    setText((prev) => prev.replace(/(^|\s)@([^\s]*)$/, `$1@${insertName} `));
    textInputRef.current?.focus();
  }

  function handleToggleSearch() {
    setSearchOpen((prev) => {
      if (prev) {
        setSearchQuery("");
      }
      return !prev;
    });
  }

  function handleClearOrCloseSearch() {
    if (searchQuery) {
      setSearchQuery("");
      searchInputRef.current?.focus();
    } else {
      setSearchOpen(false);
    }
  }

  function queueFilesForComposer(files: File[]) {
    if (!canPost || files.length === 0) return;
    setPendingFiles((prev) => [...prev, ...files].slice(0, 10));
  }

  async function handleSendPendingAttachments(options: {
    caption: string;
    photoQuality: PhotoUploadQuality;
  }) {
    if (!canPost || pendingFiles.length === 0 || uploading) return;
    setUploading(true);
    setError(null);
    const captionText = options.caption.trim() || undefined;
    const replyId = replyTo?.id;

    try {
      const preparedFiles = await Promise.all(
        pendingFiles.map((file) => prepareFileForUpload(file, options.photoQuality)),
      );
      const res = await api.uploadAttachment(token, conversationId, preparedFiles, {
        caption: captionText,
        replyToId: replyId,
      });
      isNearBottomRef.current = true;
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
      setPendingFiles([]);
      setText("");
      setReplyTo(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить файл");
    } finally {
      setUploading(false);
    }
  }

  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (selected.length > 0) {
      queueFilesForComposer(selected);
    }
  }

  function handleDragEnter(e: React.DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer.types.includes("Files")) {
      setIsDragging(true);
    }
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function handleDragLeave(e: React.DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      queueFilesForComposer(dropped);
    }
  }

  function handleComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (!canPost) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      queueFilesForComposer(files);
    }
  }

  async function handleToggleReaction(messageId: string, emoji: string) {
    if (!isEmployee) return;
    setOpenPickerMessageId(null);
    setError(null);
    try {
      const res = await api.toggleReaction(token, conversationId, messageId, emoji);
      setMessages((prev) =>
        prev.map((m) => (m.id === res.messageId ? { ...m, reactions: res.reactions } : m)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить реакцию");
    }
  }

  async function handlePinWithScope(msg: ChatMessageDTO, scope: PinScope, pinned: boolean) {
    if (!isEmployee) return;
    if (scope === "all" && !canPost) return;
    setError(null);
    setPinDialogMessage(null);
    try {
      const res = await api.pinMessage(token, conversationId, msg.id, pinned, scope);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === res.messageId
            ? { ...m, pinnedAt: res.pinnedAt, personalPinnedAt: res.personalPinnedAt }
            : m,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось изменить закрепление");
    }
  }

  function handlePinnedBarClick() {
    if (!activePinned) return;
    scrollToMessage(activePinned.id);
    if (pinnedMessages.length > 1) {
      setActivePinnedIndex((prev) => (prev + 1) % pinnedMessages.length);
    }
  }

  function cleanupVoiceRecorderResources() {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    if (recordingSampleTimerRef.current !== null) {
      window.clearInterval(recordingSampleTimerRef.current);
      recordingSampleTimerRef.current = null;
    }
    if (audioContextRef.current) {
      void audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    if (recordingStreamRef.current) {
      for (const track of recordingStreamRef.current.getTracks()) {
        track.stop();
      }
      recordingStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }

  const recordingStartingRef = useRef(false);
  const recordingSessionIdRef = useRef(0);

  useEffect(() => {
    return () => {
      recordingSessionIdRef.current += 1;
      recordingStartingRef.current = false;
      shouldSendRecordingRef.current = false;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      cleanupVoiceRecorderResources();
    };
  }, [conversationId]);

  async function handleStartVoiceRecording() {
    if (!canPost || isRecordingVoice || recordingStartingRef.current || uploading || sending) return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Ваш браузер не поддерживает запись голосовых сообщений");
      return;
    }

    recordingStartingRef.current = true;
    const mySessionId = ++recordingSessionIdRef.current;
    setError(null);
    setMediaPickerOpen(false);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (mySessionId !== recordingSessionIdRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      recordingStreamRef.current = stream;

      const preferredTypes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ];
      const supportedMime =
        preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";

      const recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream);

      recordingChunksRef.current = [];
      recordingSamplesRef.current = [];
      recordingStartedAtRef.current = Date.now();
      shouldSendRecordingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          recordingChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const shouldSend = shouldSendRecordingRef.current;
        const chunks = [...recordingChunksRef.current];
        const samples = [...recordingSamplesRef.current];
        const elapsedSec = Math.max(
          1,
          Math.round((Date.now() - recordingStartedAtRef.current) / 1000),
        );
        const finalMime = recorder.mimeType || supportedMime || "audio/webm";

        cleanupVoiceRecorderResources();
        setIsRecordingVoice(false);
        setRecordingSeconds(0);
        setLiveWaveform([]);

        if (!shouldSend || chunks.length === 0) return;

        const blob = new Blob(chunks, { type: finalMime });
        const ext = finalMime.includes("mp4")
          ? "m4a"
          : finalMime.includes("ogg")
            ? "ogg"
            : "webm";
        const voiceFile = new File([blob], `voice-${Date.now()}.${ext}`, {
          type: finalMime.split(";")[0] || "audio/webm",
        });
        const waveform = downsampleWaveform(samples, 28);

        setUploading(true);
        setError(null);
        void api
          .uploadAttachment(token, conversationId, voiceFile, {
            isVoice: true,
            durationSec: elapsedSec,
            waveform,
            replyToId: replyToRef.current?.id,
          })
          .then((res) => {
            isNearBottomRef.current = true;
            setMessages((prev) =>
              prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
            );
            setReplyTo(null);
          })
          .catch((err) => {
            setError(err instanceof Error ? err.message : "Не удалось отправить голосовое");
          })
          .finally(() => {
            setUploading(false);
          });
      };

      // Live audio amplitude sampling for Telegram-style waveform
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          const audioCtx = new AudioCtx();
          audioContextRef.current = audioCtx;
          const source = audioCtx.createMediaStreamSource(stream);
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 256;
          source.connect(analyser);
          const dataArr = new Uint8Array(analyser.frequencyBinCount);

          recordingSampleTimerRef.current = window.setInterval(() => {
            analyser.getByteTimeDomainData(dataArr);
            let sumSq = 0;
            for (let i = 0; i < dataArr.length; i += 1) {
              const norm = (dataArr[i]! - 128) / 128;
              sumSq += norm * norm;
            }
            const rms = Math.sqrt(sumSq / dataArr.length);
            const level = Math.max(12, Math.min(100, Math.round(rms * 360)));
            recordingSamplesRef.current.push(level);
            setLiveWaveform((prev) => [...prev.slice(-27), level]);
          }, 120);
        }
      } catch {
        // Fallback if Web Audio API is unavailable
      }

      mediaRecorderRef.current = recorder;
      recorder.start(250);
      recordingStartingRef.current = false;
      setIsRecordingVoice(true);
      setRecordingSeconds(0);
      setLiveWaveform([]);

      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSeconds(Math.floor((Date.now() - recordingStartedAtRef.current) / 1000));
      }, 250);
    } catch (err) {
      recordingStartingRef.current = false;
      cleanupVoiceRecorderResources();
      setIsRecordingVoice(false);
      setError(
        err instanceof Error
          ? `Нет доступа к микрофону: ${err.message}`
          : "Нет доступа к микрофону",
      );
    }
  }

  function handleStopVoiceRecording(send: boolean) {
    shouldSendRecordingRef.current = send;
    const recorder = mediaRecorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      recorder.stop();
    } else {
      cleanupVoiceRecorderResources();
      setIsRecordingVoice(false);
      setRecordingSeconds(0);
      setLiveWaveform([]);
    }
  }

  async function handleConfirmSchedule(scheduledForIso: string) {
    const trimmed = text.trim();
    if (!trimmed || !canPost || !isEmployee || scheduling) return;
    setScheduling(true);
    setError(null);
    try {
      const res = await api.createScheduledMessage(token, conversationId, {
        content: trimmed,
        scheduledFor: scheduledForIso,
        replyToId: replyTo?.id,
      });
      setScheduledMessages((prev) =>
        [...prev, res.scheduledMessage].sort(
          (a, b) => new Date(a.scheduledFor).getTime() - new Date(b.scheduledFor).getTime(),
        ),
      );
      setText("");
      setReplyTo(null);
      setScheduleModalOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отложить сообщение");
    } finally {
      setScheduling(false);
    }
  }

  async function handleSendScheduledNow(scheduledId: string) {
    setError(null);
    try {
      const res = await api.sendScheduledMessageNow(token, conversationId, scheduledId);
      setScheduledMessages((prev) => prev.filter((item) => item.id !== scheduledId));
      isNearBottomRef.current = true;
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отправить отложенное сообщение");
    }
  }

  async function handleDeleteScheduled(scheduledId: string) {
    setError(null);
    try {
      await api.deleteScheduledMessage(token, conversationId, scheduledId);
      setScheduledMessages((prev) => prev.filter((item) => item.id !== scheduledId));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить отложенное сообщение");
    }
  }

  function handleStartReply(msg: ChatMessageDTO) {
    if (!canPost) return;
    setReplyTo(msg);
    textInputRef.current?.focus();
  }

  const hasQuickActions = canPost || isEmployee;

  return (
    <div
      className={`relative flex h-full flex-col border-l border-white/[0.06] bg-[#0e1621] transition-colors ${
        canPost && isDragging ? "ring-2 ring-inset ring-sky-500/80" : ""
      }`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {canPost && isDragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[#0e1621]/80 backdrop-blur-xs">
          <div className="rounded-2xl border border-dashed border-sky-400/70 bg-[#17212b]/95 px-6 py-4 text-sm font-medium text-sky-200 shadow-2xl">
            Отпустите файл для отправки в чат
          </div>
        </div>
      )}

      {/* Telegram Header */}
      <div className="flex items-center justify-between gap-2 sm:gap-3 border-b border-white/[0.06] bg-[#17212b] px-2.5 sm:px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          {onMobileBack && (
            <button
              type="button"
              data-testid="mobile-chat-back-btn"
              onClick={onMobileBack}
              aria-label="Назад к списку чатов"
              className="md:hidden inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div
            className={`flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(title)}`}
          >
            {getInitials(title)}
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold leading-tight text-slate-100">{title}</h3>
            <p className="mt-0.5 truncate text-xs leading-tight text-slate-400">{subtitle}</p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {headerActions}
          <button
            type="button"
            data-testid="chat-search-toggle"
            onClick={handleToggleSearch}
            title={searchOpen ? "Скрыть поиск" : "Поиск по сообщениям"}
            className={`inline-flex items-center justify-center rounded-full p-2 transition-colors ${
              searchOpen
                ? "bg-sky-500/20 text-sky-300"
                : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
            }`}
          >
            <Search className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Collapsible Search Bar */}
      {searchOpen && (
        <div className="flex items-center gap-2 border-b border-white/[0.06] bg-[#17212b] px-4 py-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="chat-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Поиск по сообщениям..."
              className="w-full rounded-full border border-white/[0.06] bg-[#242f3d] py-1.5 pl-8.5 pr-8 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500/60 focus:outline-none"
            />
            {searching && (
              <Loader2 className="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-sky-400" />
            )}
          </div>
          <button
            type="button"
            onClick={handleClearOrCloseSearch}
            title={searchQuery ? "Очистить поиск" : "Закрыть поиск"}
            className="inline-flex items-center justify-center rounded-full p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Telegram Pinned Bar */}
      {activePinned && (
        <div
          data-testid="pinned-bar"
          className="sticky top-0 z-10 flex w-full items-center gap-2 border-b border-white/[0.06] bg-[#17212b]/95 px-3 py-2 backdrop-blur-xs"
        >
          <button
            type="button"
            data-testid="pinned-bar-jump"
            onClick={handlePinnedBarClick}
            className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-white/[0.04]"
          >
            {/* Segmented vertical indicator like Telegram */}
            <div className="flex h-7 w-1 shrink-0 flex-col gap-0.5">
              {Array.from({ length: Math.min(pinnedMessages.length, 6) }).map((_, segIdx) => {
                const normalizedActive =
                  pinnedMessages.length <= 6
                    ? activePinnedIndex % pinnedMessages.length
                    : Math.floor(
                        ((activePinnedIndex % pinnedMessages.length) / pinnedMessages.length) * 6,
                      );
                const isActiveSeg = segIdx === normalizedActive;
                const isPersonalOnly =
                  Boolean(activePinned.personalPinnedAt) && !activePinned.pinnedAt;
                return (
                  <span
                    key={segIdx}
                    className={`w-full flex-1 rounded-full transition-colors ${
                      isActiveSeg
                        ? isPersonalOnly
                          ? "bg-amber-400"
                          : "bg-sky-400"
                        : "bg-white/20"
                    }`}
                  />
                );
              })}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] font-medium leading-tight text-sky-400">
                <span>
                  Закреплённое сообщение
                  {pinnedMessages.length > 1
                    ? ` #${(activePinnedIndex % pinnedMessages.length) + 1} из ${pinnedMessages.length}`
                    : ""}
                </span>
                {activePinned.pinnedAt && activePinned.personalPinnedAt ? (
                  <span className="rounded-full bg-sky-500/20 px-1.5 py-0.25 text-[10px] font-medium text-sky-300">
                    Для всех · Для меня
                  </span>
                ) : activePinned.pinnedAt ? (
                  <span className="rounded-full bg-sky-500/20 px-1.5 py-0.25 text-[10px] font-medium text-sky-300">
                    Для всех
                  </span>
                ) : (
                  <span className="rounded-full bg-amber-500/20 px-1.5 py-0.25 text-[10px] font-medium text-amber-300">
                    Для меня
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate text-xs text-slate-300">
                <span className="font-medium text-slate-200">{activePinned.senderName}: </span>
                <span>{formatMessagePreview(activePinned.type, activePinned.content)}</span>
              </div>
            </div>
          </button>

          <button
            type="button"
            data-testid="pinned-list-btn"
            onClick={() => setPinnedListOpen(true)}
            title="Все закреплённые сообщения"
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:bg-white/[0.1] hover:text-white"
          >
            <List className="h-3.5 w-3.5 text-sky-400" />
            <span>{pinnedMessages.length}</span>
          </button>
        </div>
      )}

      {/* Message Feed Canvas */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={listRef}
          data-testid="chat-message-list"
          onScroll={handleListScroll}
          className="tg-chat-bg lsm-scroll flex-1 overflow-y-auto px-3 py-3 sm:px-4"
        >
        {hasMoreOlder && !searchQuery.trim() && (
          <div className="mb-3 flex justify-center">
            <button
              type="button"
              data-testid="load-older-messages-btn"
              disabled={loadingOlder}
              onClick={() => void handleLoadOlderMessages()}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#17212b]/90 px-3.5 py-1 text-xs font-medium text-sky-300 shadow-sm transition-colors hover:bg-[#1e2d3b] disabled:opacity-50"
            >
              {loadingOlder ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Загрузка...</span>
                </>
              ) : (
                <span>Загрузить более ранние сообщения</span>
              )}
            </button>
          </div>
        )}
        {error && (
          <div className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-red-500/30 bg-red-950/75 px-3 py-2 text-xs text-red-200 shadow-sm">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="shrink-0 text-red-300 hover:text-red-100"
              aria-label="Скрыть ошибку"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {messages.length === 0 && !error && (
          <div className="flex h-full items-center justify-center py-10">
            <div className="rounded-full bg-[#182533]/85 px-4 py-1.5 text-xs text-slate-300 shadow-sm backdrop-blur-xs">
              {searchQuery.trim()
                ? "Ничего не найдено по вашему запросу."
                : "Сообщений пока нет. Напишите первым!"}
            </div>
          </div>
        )}

        {messages.map((msg, index) => {
          const prevMsg = index > 0 ? messages[index - 1] : undefined;
          const nextMsg = index < messages.length - 1 ? messages[index + 1] : undefined;
          const showDateSeparator =
            !prevMsg || !isSameCalendarDay(prevMsg.createdAt, msg.createdAt);
          const dateLabel = showDateSeparator ? formatDateSeparator(msg.createdAt) : "";

          const datePill =
            showDateSeparator && dateLabel ? (
              <div className="my-2 flex justify-center">
                <span className="rounded-full bg-[#182533]/85 px-3 py-0.5 text-[11px] font-medium text-slate-300 shadow-sm backdrop-blur-xs">
                  {dateLabel}
                </span>
              </div>
            ) : null;

          if (msg.type === "system") {
            return (
              <Fragment key={msg.id}>
                {datePill}
                <div
                  data-message-id={msg.id}
                  className="my-2 flex justify-center"
                >
                  <div className="rounded-full bg-[#182533]/80 px-3.5 py-1 text-center text-xs text-slate-300 shadow-xs backdrop-blur-xs">
                    {msg.content}
                  </div>
                </div>
              </Fragment>
            );
          }

          if (msg.type === "call_log") {
            return (
              <Fragment key={msg.id}>
                {datePill}
                <div data-message-id={msg.id} className="my-2 flex justify-center">
                  <div
                    data-testid="chat-call-log"
                    className="inline-flex items-center gap-2 rounded-full bg-[#182533]/80 px-3.5 py-1 text-xs text-slate-300 shadow-xs backdrop-blur-xs"
                  >
                    <Phone className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span>{msg.content}</span>
                    <span className="text-[11px] text-slate-400">
                      {formatTimeHHMM(msg.createdAt)}
                    </span>
                  </div>
                </div>
              </Fragment>
            );
          }

          const isAi = msg.senderRole === "ai_agent" || msg.type === "ai_summary";
          const isGuest = msg.senderRole === "guest";
          const isOutgoing =
            !isAi &&
            (currentUserId && msg.senderId
              ? msg.senderId === currentUserId
              : Boolean(currentUserName && msg.senderName === currentUserName));

          const isSamePrev = isSameMessageGroup(prevMsg, msg);
          const isSameNext = isSameMessageGroup(msg, nextMsg);

          const isHighlighted = highlightedId === msg.id;
          const attachments = msg.attachments ?? [];
          const reactions = msg.reactions ?? [];
          const isSticker = msg.type === "sticker";
          const isGif = msg.type === "gif";
          const mediaPayload = isSticker || isGif ? parseMediaContent(msg.content) : null;
          const isFramelessSticker = isSticker && Boolean(mediaPayload);
          const isRedundantAttachmentName =
            ((msg.type === "media" || msg.type === "file") &&
              attachments.length > 0 &&
              (attachments.some((a) => a.fileName === msg.content.trim()) ||
                msg.content.trim() === `Файлы (${attachments.length})`)) ||
            (msg.type === "voice" &&
              attachments.some((a) => a.kind === "audio") &&
              msg.content.trim() === "Голосовое сообщение");
          const isPinnedAnywhere = Boolean(msg.pinnedAt || msg.personalPinnedAt);

          const timeLabel = formatTimeHHMM(msg.createdAt);

          const bubbleSurfaceClass = isAi
            ? `bg-[#1f2347] border border-indigo-400/30 text-slate-100 rounded-2xl ${!isSameNext ? "rounded-bl-xs" : ""}`
            : isOutgoing
              ? `bg-[#2b5278] text-white rounded-2xl ${!isSameNext ? "rounded-br-xs" : ""}`
              : `bg-[#182533] border border-white/[0.05] text-slate-100 rounded-2xl ${!isSameNext ? "rounded-bl-xs" : ""}`;

          const quickActionsPill = hasQuickActions ? (
            <div
              className={`absolute -top-3 ${
                isOutgoing ? "left-2" : "right-2"
              } z-10 inline-flex items-center gap-0.5 rounded-full border border-white/10 bg-[#1c2a3a]/95 px-1 py-0.5 shadow-lg backdrop-blur-sm opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity duration-150`}
            >
              {canPost && (
                <button
                  type="button"
                  data-testid="reply-message-btn"
                  onClick={() => handleStartReply(msg)}
                  title="Ответить"
                  className="rounded-full p-1 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                >
                  <Reply className="h-3.5 w-3.5" />
                </button>
              )}

              {isEmployee && (
                <button
                  type="button"
                  data-testid="react-picker-btn"
                  onClick={() =>
                    setOpenPickerMessageId((prev) => (prev === msg.id ? null : msg.id))
                  }
                  title="Добавить реакцию"
                  className="rounded-full p-1 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
                >
                  <Smile className="h-3.5 w-3.5" />
                </button>
              )}

              {isEmployee && (
                <button
                  type="button"
                  data-testid="pin-message-btn"
                  onClick={() => setPinDialogMessage(msg)}
                  title={isPinnedAnywhere ? "Управление закреплением" : "Закрепить сообщение"}
                  className={`rounded-full p-1 transition-colors hover:bg-white/10 ${
                    msg.pinnedAt
                      ? "text-sky-400 hover:text-sky-300"
                      : msg.personalPinnedAt
                        ? "text-amber-400 hover:text-amber-300"
                        : "text-slate-300 hover:text-white"
                  }`}
                >
                  {isPinnedAnywhere ? (
                    <PinOff className="h-3.5 w-3.5" />
                  ) : (
                    <Pin className="h-3.5 w-3.5" />
                  )}
                </button>
              )}
            </div>
          ) : null;

          const reactionPickerPopover =
            openPickerMessageId === msg.id && isEmployee ? (
              <div
                data-testid="reaction-picker-popover"
                className={`animate-lsm-pop absolute -top-11 z-20 inline-flex items-center gap-1 rounded-full border border-white/10 bg-[#1c2a3a]/95 px-1.5 py-1 shadow-xl backdrop-blur-md ${
                  isOutgoing ? "right-0" : "left-0"
                }`}
              >
                {QUICK_EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    data-testid={`react-emoji-${emoji}`}
                    onClick={() => void handleToggleReaction(msg.id, emoji)}
                    className="rounded-full p-1 text-base leading-none transition-transform hover:scale-115 hover:bg-white/10"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            ) : null;

          const reactionPills =
            reactions.length > 0 ? (
              <div
                className={`mt-1.5 flex flex-wrap gap-1 ${
                  isFramelessSticker && isOutgoing ? "justify-end" : ""
                }`}
              >
                {reactions.map((r) => (
                  <button
                    key={r.emoji}
                    type="button"
                    data-testid="reaction-pill"
                    title={r.users.join(", ")}
                    disabled={!isEmployee}
                    onClick={() => void handleToggleReaction(msg.id, r.emoji)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors disabled:cursor-default ${
                      r.reactedByMe
                        ? "border-sky-400/60 bg-sky-500/20 text-sky-100"
                        : "border-white/10 bg-black/25 text-slate-200 hover:border-white/25"
                    }`}
                  >
                    <span>{r.emoji}</span>
                    <span className="text-[11px] font-medium">{r.count}</span>
                  </button>
                ))}
              </div>
            ) : null;

          const bubbleContent = isFramelessSticker && mediaPayload ? (
            <div
              className={`relative flex flex-col ${isOutgoing ? "items-end" : "items-start"} ${
                isHighlighted ? "rounded-2xl ring-2 ring-sky-400/80 p-1" : ""
              }`}
            >
              {quickActionsPill}

              {!isOutgoing && !isSamePrev && (
                <div className="mb-1 flex items-center gap-1.5 px-1 text-xs font-medium">
                  {isAi && <Bot className="h-3.5 w-3.5 text-indigo-400" />}
                  <span className={isAi ? "text-indigo-300" : getSenderNameColor(msg.senderName)}>
                    {msg.senderName}
                  </span>
                  {isAi && (
                    <span className="rounded bg-indigo-500/20 px-1.5 py-0.25 text-[10px] text-indigo-200">
                      AI
                    </span>
                  )}
                  {isGuest && (
                    <span className="rounded bg-amber-500/20 px-1.5 py-0.25 text-[10px] text-amber-300">
                      Внешний
                    </span>
                  )}
                </div>
              )}

              {msg.replyTo && (
                <button
                  type="button"
                  data-testid="reply-quote"
                  onClick={() => scrollToMessage(msg.replyTo!.id)}
                  className="mb-1.5 block max-w-[240px] rounded-lg border-l-2 border-sky-400 bg-[#182533]/90 px-2.5 py-1.5 text-left text-xs shadow-sm transition-colors hover:bg-[#1f3042]"
                >
                  <div className="truncate font-medium text-sky-300">{msg.replyTo.senderName}</div>
                  <div className="truncate text-slate-300">
                    {formatMessagePreview(msg.replyTo.type, msg.replyTo.content)}
                  </div>
                </button>
              )}

              <div className="relative inline-flex flex-col items-end">
                <img
                  src={resolveMediaSrc(mediaPayload.url, token)}
                  alt={mediaPayload.title || "Стикер"}
                  onLoad={handleMediaLoadScroll}
                  className="h-36 w-36 object-contain drop-shadow-md"
                  data-testid="chat-sticker-img"
                />
                <div className="mt-1 inline-flex items-center gap-1 rounded-full bg-black/45 px-2 py-0.5 text-[10px] text-slate-200 backdrop-blur-xs">
                  {msg.pinnedAt && (
                    <span title="Закреплено для всех">
                      <Pin className="h-2.5 w-2.5 text-sky-300" />
                    </span>
                  )}
                  {msg.personalPinnedAt && (
                    <span title="Закреплено для меня">
                      <Pin className="h-2.5 w-2.5 text-amber-300" />
                    </span>
                  )}
                  <span>{timeLabel}</span>
                  {isOutgoing && <Check className="h-3.5 w-3.5 text-sky-200/90" />}
                </div>
              </div>

              {reactionPills}
            </div>
          ) : (
            <div
              className={`relative min-w-[88px] max-w-full px-3 py-2 text-sm shadow-xs transition-shadow ${bubbleSurfaceClass} ${
                isHighlighted ? "ring-2 ring-sky-400" : ""
              }`}
            >
              {quickActionsPill}

              {!isOutgoing && !isSamePrev && (
                <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs font-medium">
                  {isAi && <Bot className="h-3.5 w-3.5 text-indigo-300" />}
                  <span className={isAi ? "text-indigo-300" : getSenderNameColor(msg.senderName)}>
                    {msg.senderName}
                  </span>
                  {isAi && (
                    <span className="rounded bg-indigo-500/25 px-1.5 py-0.25 text-[10px] text-indigo-200">
                      AI
                    </span>
                  )}
                  {isGuest && (
                    <span className="rounded bg-amber-500/20 px-1.5 py-0.25 text-[10px] text-amber-300">
                      Внешний
                    </span>
                  )}
                </div>
              )}

              {msg.replyTo && (
                <button
                  type="button"
                  data-testid="reply-quote"
                  onClick={() => scrollToMessage(msg.replyTo!.id)}
                  className="mb-1.5 block w-full rounded-lg border-l-2 border-sky-400 bg-black/20 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-black/30"
                >
                  <div className="truncate font-medium text-sky-300">{msg.replyTo.senderName}</div>
                  <div className="truncate text-slate-300/90">
                    {formatMessagePreview(msg.replyTo.type, msg.replyTo.content)}
                  </div>
                </button>
              )}

              {isGif && mediaPayload && (
                <div className="mt-0.5">
                  <div className="relative inline-block overflow-hidden rounded-xl">
                    <img
                      src={resolveMediaSrc(mediaPayload.url, token)}
                      alt={mediaPayload.title || "GIF"}
                      onLoad={handleMediaLoadScroll}
                      className="max-h-52 rounded-xl object-cover"
                      data-testid="chat-gif-img"
                    />
                    <span className="absolute left-2 top-2 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-bold text-slate-100 backdrop-blur-xs">
                      GIF
                    </span>
                  </div>
                </div>
              )}

              {/* Telegram-style: render attachments first, then caption below */}
              {attachments.length > 0 && (() => {
                const imageAtts = attachments.filter((a) => a.kind === "image");
                const otherAtts = attachments.filter((a) => a.kind !== "image");
                return (
                  <div className="mt-1 space-y-2">
                    {imageAtts.length > 0 && (
                      <div
                        className={
                          imageAtts.length > 1 ? "grid grid-cols-2 gap-1.5" : "space-y-1.5"
                        }
                      >
                        {imageAtts.map((att) => (
                          <div key={att.id} className="overflow-hidden rounded-xl">
                            <img
                              src={withAuthToken(att.url, token)}
                              alt={att.fileName}
                              data-testid="chat-image-thumb"
                              onLoad={handleMediaLoadScroll}
                              onClick={() => setLightboxAtt(att)}
                              className={`cursor-pointer rounded-xl border border-white/10 object-cover transition-opacity hover:opacity-90 ${
                                imageAtts.length > 1 ? "h-40 w-full" : "max-h-72 w-full"
                              }`}
                            />
                          </div>
                        ))}
                      </div>
                    )}

                    {otherAtts.map((att) => {
                      if (att.kind === "audio") {
                        return (
                          <VoiceMessagePlayer
                            key={att.id}
                            src={withAuthToken(att.url, token)}
                            durationSec={att.durationSec}
                            waveform={att.waveform}
                            isOutgoing={isOutgoing}
                          />
                        );
                      }

                      if (att.kind === "video") {
                        return (
                          <div key={att.id} className="space-y-1">
                            <video
                              src={withAuthToken(att.url, token)}
                              controls
                              preload="metadata"
                              data-testid="chat-video-player"
                              className="max-h-64 w-full rounded-xl bg-black"
                            />
                            <div className="flex items-center justify-between gap-2 text-xs text-slate-300">
                              <span className="truncate">{att.fileName}</span>
                              <a
                                href={withAuthToken(att.url, token, true)}
                                download={att.fileName}
                                className="inline-flex shrink-0 items-center gap-1 text-sky-300 hover:text-sky-200"
                              >
                                <Download className="h-3.5 w-3.5" />
                                Скачать
                              </a>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={att.id}
                          className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/20 px-3 py-2"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <FileText className="h-5 w-5 shrink-0 text-sky-300" />
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-slate-100">
                                {att.fileName}
                              </div>
                              <div className="text-[11px] text-slate-400">
                                {formatFileSize(att.sizeBytes)}
                              </div>
                            </div>
                          </div>
                          <a
                            href={withAuthToken(att.url, token, true)}
                            download={att.fileName}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-white/10 px-2.5 py-1 text-xs font-medium text-slate-100 transition-colors hover:bg-white/15"
                          >
                            <Download className="h-3.5 w-3.5" />
                            Скачать
                          </a>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}

              {!isSticker && !isGif && !isRedundantAttachmentName && msg.content && (
                <div
                  className={`whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed ${
                    attachments.length > 0 ? "mt-2" : ""
                  }`}
                >
                  {renderTextWithMentions(msg.content, mentionRegex)}
                </div>
              )}

              {reactionPills}

              <div
                className={`mt-1 flex items-center justify-end gap-1 text-[10px] leading-none ${
                  isOutgoing ? "text-sky-200/80" : "text-slate-400"
                }`}
              >
                {msg.pinnedAt && (
                  <span title="Закреплено для всех">
                    <Pin className="h-2.5 w-2.5 text-sky-300/90" aria-label="Закреплено для всех" />
                  </span>
                )}
                {msg.personalPinnedAt && (
                  <span title="Закреплено для меня">
                    <Pin
                      className="h-2.5 w-2.5 text-amber-300/90"
                      aria-label="Закреплено для меня"
                    />
                  </span>
                )}
                <span>{timeLabel}</span>
                {isOutgoing && <Check className="h-3.5 w-3.5 text-sky-200/90" />}
              </div>
            </div>
          );

          const spacingClass = isSamePrev ? "mt-0.5" : "mt-2.5";

          if (isOutgoing) {
            return (
              <Fragment key={msg.id}>
                {datePill}
                <div
                  data-message-id={msg.id}
                  data-bubble-side="outgoing"
                  className={`group relative flex justify-end ${spacingClass}`}
                >
                  <div className="relative flex min-w-0 max-w-[85%] flex-col items-end sm:max-w-[78%]">
                    {reactionPickerPopover}
                    {bubbleContent}
                  </div>
                </div>
              </Fragment>
            );
          }

          return (
            <Fragment key={msg.id}>
              {datePill}
              <div
                data-message-id={msg.id}
                data-bubble-side="incoming"
                className={`group relative flex justify-start ${spacingClass}`}
              >
                <div className="flex max-w-[85%] items-end gap-2 sm:max-w-[78%]">
                  {!isSameNext ? (
                    <div
                      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[11px] font-semibold text-white shadow-sm ${
                        isAi ? "from-indigo-500 to-violet-600" : getAvatarGradient(msg.senderName)
                      }`}
                    >
                      {isAi ? <Bot className="h-4 w-4" /> : getInitials(msg.senderName)}
                    </div>
                  ) : (
                    <div className="w-8 shrink-0" />
                  )}

                  <div className="relative flex min-w-0 flex-1 flex-col items-start">
                    {reactionPickerPopover}
                    {bubbleContent}
                  </div>
                </div>
              </div>
            </Fragment>
          );
        })}
        <div ref={endRef} />
        </div>

        {showScrollDownBtn && (
          <button
            type="button"
            data-testid="chat-scroll-to-bottom-btn"
            onClick={() => {
              setUnreadBelowCount(0);
              scrollToBottom("smooth");
            }}
            title="Прокрутить вниз"
            aria-label="Прокрутить вниз"
            className="absolute bottom-4 right-4 z-10 inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/10 bg-[#17212b]/95 text-slate-200 shadow-lg backdrop-blur-sm transition-all hover:bg-[#223243] hover:text-white"
          >
            {unreadBelowCount > 0 && (
              <span className="absolute -top-2 -right-1 inline-flex min-w-[20px] items-center justify-center rounded-full bg-[#3390ec] px-1.5 py-0.5 text-[10px] font-bold leading-none text-white shadow">
                {unreadBelowCount > 99 ? "99+" : unreadBelowCount}
              </span>
            )}
            <ChevronDown className="h-5 w-5" />
          </button>
        )}
      </div>

      {/* Telegram Pill Composer */}
      {canPost ? (
        <div className="relative border-t border-white/[0.06] bg-[#17212b]">
          {mediaPickerOpen && (
            <div ref={mediaPickerWrapRef} className="absolute bottom-full left-3 z-30 mb-2 max-w-[calc(100%-1.5rem)]">
              <EmojiStickerGifPicker
                open={mediaPickerOpen}
                onClose={handleCloseMediaPicker}
                token={token}
                isEmployee={isEmployee}
                onSelectEmoji={handleSelectEmoji}
                onSelectSticker={(item) => void handleSelectMediaItem("sticker", item)}
                onSelectGif={(item) => void handleSelectMediaItem("gif", item)}
                loadMediaLibrary={loadMediaLibrary}
                onUploadMedia={isEmployee ? handleUploadMediaLibraryItem : undefined}
              />
            </div>
          )}

          {mentionSuggestions.length > 0 && (
            <div
              data-testid="mention-dropdown"
              className="lsm-scroll absolute bottom-full left-3 right-3 z-20 mb-2 max-h-56 overflow-y-auto rounded-2xl border border-white/10 bg-[#17212b]/95 p-1.5 shadow-2xl backdrop-blur-md"
            >
              {mentionSuggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`mention-option-${item.insertName}`}
                  onClick={() => handleSelectMention(item.insertName)}
                  className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-xs transition-colors hover:bg-white/[0.07]"
                >
                  <span className="truncate font-medium text-sky-300">{item.label}</span>
                  {item.sublabel && (
                    <span className="shrink-0 truncate text-[11px] text-slate-400">
                      {item.sublabel}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          {replyTo && (
            <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-[#17212b] px-4 py-2 text-xs">
              <div className="min-w-0 flex-1 border-l-2 border-sky-400 pl-2.5">
                <div className="font-medium text-sky-400">Ответ {replyTo.senderName}</div>
                <div className="truncate text-slate-300">
                  {formatMessagePreview(replyTo.type, replyTo.content)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReplyTo(null)}
                title="Отменить ответ"
                className="shrink-0 rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {uploading && (
            <div className="flex items-center gap-2 border-b border-white/[0.06] bg-[#17212b] px-4 py-1.5 text-xs text-sky-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>Загрузка файла...</span>
            </div>
          )}

          {isRecordingVoice ? (
            <div
              data-testid="voice-recording-bar"
              className="flex items-center gap-2.5 px-3 py-2.5"
            >
              <button
                type="button"
                data-testid="voice-cancel-btn"
                onClick={() => handleStopVoiceRecording(false)}
                title="Отменить запись"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-red-500/30 bg-red-500/15 text-red-300 transition-colors hover:bg-red-500/25 hover:text-red-100"
              >
                <Trash2 className="h-4 w-4" />
              </button>

              <div className="flex min-w-0 flex-1 items-center gap-3 rounded-full border border-red-500/30 bg-[#0e1621] px-3.5 py-2">
                <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-red-500" />
                <span
                  data-testid="voice-recording-timer"
                  className="shrink-0 font-mono text-xs font-semibold text-red-300"
                >
                  {formatRecordingTimer(recordingSeconds)}
                </span>
                <div className="flex h-5 min-w-0 flex-1 items-end gap-[2px] overflow-hidden">
                  {(liveWaveform.length > 0
                    ? liveWaveform
                    : [18, 28, 42, 24, 36, 52, 30, 22, 44, 34, 26, 40]
                  ).map((amp, idx) => (
                    <span
                      key={idx}
                      style={{ height: `${Math.max(18, Math.min(100, amp))}%` }}
                      className="w-1 flex-1 rounded-full bg-sky-400/80 transition-all duration-100"
                    />
                  ))}
                </div>
              </div>

              <button
                type="button"
                data-testid="voice-send-btn"
                onClick={() => handleStopVoiceRecording(true)}
                title="Отправить голосовое"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#3390ec] text-white shadow-md shadow-sky-500/25 transition hover:bg-[#2b7fd4] active:scale-95"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <form onSubmit={handleSend} className="flex items-center gap-2 px-3 py-2.5">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="*/*"
                data-testid="chat-file-input"
                onChange={handleFileInputChange}
                className="hidden"
              />

              <div className="flex flex-1 items-end gap-1 rounded-3xl border border-white/[0.08] bg-[#0e1621] px-2 py-1 transition focus-within:border-sky-500/60">
                <button
                  type="button"
                  data-testid="chat-media-picker-btn"
                  disabled={uploading || sending}
                  onClick={() => setMediaPickerOpen((prev) => !prev)}
                  title="Эмодзи, стикеры и GIF"
                  aria-label="Эмодзи, стикеры и GIF"
                  className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40 ${
                    mediaPickerOpen
                      ? "bg-sky-500/20 text-sky-300"
                      : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  }`}
                >
                  <Sticker className="h-4 w-4" />
                </button>

                <textarea
                  ref={textInputRef}
                  rows={1}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSend(e as unknown as React.FormEvent);
                    }
                  }}
                  onPaste={handleComposerPaste}
                  placeholder="Написать в чат..."
                  className="max-h-32 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-sm leading-5 text-slate-100 placeholder-slate-400 focus:outline-none"
                />

                {isEmployee && scheduledMessages.length > 0 && (
                  <button
                    type="button"
                    data-testid="scheduled-messages-btn"
                    onClick={() => setScheduledDrawerOpen(true)}
                    title={`Отложенные сообщения (${scheduledMessages.length})`}
                    className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-sky-500/15 px-2 text-[11px] font-semibold text-sky-300 transition-colors hover:bg-sky-500/25"
                  >
                    <CalendarClock className="h-3.5 w-3.5" />
                    <span>{scheduledMessages.length}</span>
                  </button>
                )}

                {isEmployee && text.trim().length > 0 && (
                  <button
                    type="button"
                    data-testid="schedule-open-btn"
                    disabled={uploading || sending || scheduling}
                    onClick={() => setScheduleModalOpen(true)}
                    title="Отложить отправку"
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sky-400 transition-colors hover:bg-sky-500/15 hover:text-sky-300 disabled:opacity-40"
                  >
                    <Clock className="h-4 w-4" />
                  </button>
                )}

                <button
                  type="button"
                  data-testid="chat-upload-btn"
                  disabled={uploading || sending}
                  onClick={() => fileInputRef.current?.click()}
                  title="Прикрепить файл"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100 disabled:opacity-40"
                >
                  {uploading ? (
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                  ) : (
                    <Paperclip className="h-4 w-4" />
                  )}
                </button>
              </div>

              {text.trim().length > 0 ? (
                <button
                  type="submit"
                  disabled={sending || uploading}
                  onContextMenu={(e) => {
                    if (!isEmployee) return;
                    e.preventDefault();
                    setScheduleModalOpen(true);
                  }}
                  title="Отправить (правый клик — отложить)"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#3390ec] text-white shadow-md shadow-sky-500/20 transition hover:bg-[#2b7fd4] active:scale-95 disabled:opacity-35 disabled:shadow-none"
                >
                  <Send className="h-4 w-4" />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="voice-record-btn"
                  disabled={sending || uploading}
                  onClick={() => void handleStartVoiceRecording()}
                  title="Записать голосовое сообщение"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#242f3d] text-slate-200 transition hover:bg-[#3390ec] hover:text-white active:scale-95 disabled:opacity-35"
                >
                  <Mic className="h-4 w-4" />
                </button>
              )}
            </form>
          )}
        </div>
      ) : (
        <div
          data-testid="chat-readonly-notice"
          className="flex items-center justify-center gap-2 border-t border-white/[0.06] bg-[#17212b] px-4 py-3 text-center text-xs text-slate-400"
        >
          <Lock className="h-3.5 w-3.5 shrink-0 text-slate-500" />
          <span>
            {readOnlyReason ||
              "В этом канале публиковать сообщения могут только администраторы (реакции и поиск доступны)"}
          </span>
        </div>
      )}

      {/* Telegram Attachment Composer Modal */}
      {pendingFiles.length > 0 && (
        <AttachmentComposerModal
          files={pendingFiles}
          initialCaption={text}
          submitting={uploading}
          onAddFiles={(extra) => setPendingFiles((prev) => [...prev, ...extra].slice(0, 10))}
          onRemoveFile={(idx) =>
            setPendingFiles((prev) => prev.filter((_, fileIdx) => fileIdx !== idx))
          }
          onClose={() => {
            if (!uploading) setPendingFiles([]);
          }}
          onSend={(opts) => void handleSendPendingAttachments(opts)}
        />
      )}

      {/* Pin Scope Dialog (For Everyone vs For Myself) */}
      {pinDialogMessage && (
        <div
          data-testid="pin-scope-dialog"
          onClick={() => setPinDialogMessage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Pin className="h-4 w-4 text-sky-400" />
                <span>Закрепление сообщения</span>
              </div>
              <button
                type="button"
                onClick={() => setPinDialogMessage(null)}
                aria-label="Закрыть"
                className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 p-4">
              <div className="rounded-xl border border-white/[0.06] bg-[#0e1621] px-3 py-2 text-xs">
                <div className="font-medium text-sky-300">{pinDialogMessage.senderName}</div>
                <div className="mt-0.5 line-clamp-2 text-slate-300">
                  {formatMessagePreview(pinDialogMessage.type, pinDialogMessage.content)}
                </div>
              </div>

              <div className="space-y-2">
                {canPost && (
                  <button
                    type="button"
                    data-testid={pinDialogMessage.pinnedAt ? "unpin-for-all-btn" : "pin-for-all-btn"}
                    onClick={() =>
                      void handlePinWithScope(
                        pinDialogMessage,
                        "all",
                        !pinDialogMessage.pinnedAt,
                      )
                    }
                    className={`flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                      pinDialogMessage.pinnedAt
                        ? "border-red-500/30 bg-red-500/10 text-red-200 hover:bg-red-500/20"
                        : "border-sky-500/30 bg-sky-500/10 text-sky-100 hover:bg-sky-500/20"
                    }`}
                  >
                    {pinDialogMessage.pinnedAt ? (
                      <PinOff className="h-4 w-4 shrink-0 text-red-300" />
                    ) : (
                      <Users className="h-4 w-4 shrink-0 text-sky-400" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold">
                        {pinDialogMessage.pinnedAt ? "Открепить для всех" : "Закрепить для всех"}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {pinDialogMessage.pinnedAt
                          ? "Уберёт закрепление у всех участников чата"
                          : "Будет видно всем участникам этого чата"}
                      </div>
                    </div>
                  </button>
                )}

                <button
                  type="button"
                  data-testid={
                    pinDialogMessage.personalPinnedAt ? "unpin-for-self-btn" : "pin-for-self-btn"
                  }
                  onClick={() =>
                    void handlePinWithScope(
                      pinDialogMessage,
                      "self",
                      !pinDialogMessage.personalPinnedAt,
                    )
                  }
                  className={`flex w-full items-center gap-3 rounded-xl border px-3.5 py-2.5 text-left transition-colors ${
                    pinDialogMessage.personalPinnedAt
                      ? "border-amber-500/35 bg-amber-500/10 text-amber-100 hover:bg-amber-500/20"
                      : "border-white/10 bg-white/[0.04] text-slate-100 hover:bg-white/[0.08]"
                  }`}
                >
                  {pinDialogMessage.personalPinnedAt ? (
                    <PinOff className="h-4 w-4 shrink-0 text-amber-300" />
                  ) : (
                    <User className="h-4 w-4 shrink-0 text-amber-400" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold">
                      {pinDialogMessage.personalPinnedAt
                        ? "Открепить только у себя"
                        : "Закрепить только для себя"}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {pinDialogMessage.personalPinnedAt
                        ? "Уберёт сообщение из ваших личных закреплений"
                        : "Личная закладка — видна только вам"}
                    </div>
                  </div>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pinned Messages List Modal */}
      {pinnedListOpen && (
        <div
          data-testid="pinned-messages-drawer"
          onClick={() => setPinnedListOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <Pin className="h-4 w-4 text-sky-400" />
                <span>Закреплённые сообщения ({pinnedMessages.length})</span>
              </div>
              <button
                type="button"
                onClick={() => setPinnedListOpen(false)}
                aria-label="Закрыть"
                className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 border-b border-white/[0.06] px-4 py-2">
              {(
                [
                  { id: "all", label: `Все (${pinnedMessages.length})` },
                  {
                    id: "global",
                    label: `Для всех (${pinnedMessages.filter((m) => Boolean(m.pinnedAt)).length})`,
                  },
                  {
                    id: "self",
                    label: `Для меня (${pinnedMessages.filter((m) => Boolean(m.personalPinnedAt)).length})`,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`pinned-filter-${tab.id}`}
                  onClick={() => setPinnedFilter(tab.id)}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    pinnedFilter === tab.id
                      ? "bg-sky-500/20 text-sky-300"
                      : "bg-white/[0.04] text-slate-400 hover:bg-white/[0.08] hover:text-slate-200"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="lsm-scroll flex-1 space-y-2 overflow-y-auto p-3">
              {filteredPinnedMessages.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  В этой категории нет закреплённых сообщений.
                </div>
              ) : (
                filteredPinnedMessages.map((pm) => (
                  <div
                    key={pm.id}
                    data-testid="pinned-drawer-item"
                    className="rounded-xl border border-white/[0.07] bg-[#0e1621] p-3 transition-colors hover:border-white/15"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setPinnedListOpen(false);
                          scrollToMessage(pm.id);
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="font-semibold text-sky-300">{pm.senderName}</span>
                          <span className="text-[10px] text-slate-500">
                            {formatTimeHHMM(pm.createdAt)}
                          </span>
                          {pm.pinnedAt && (
                            <span className="rounded-full bg-sky-500/20 px-1.5 py-0.25 text-[10px] font-medium text-sky-300">
                              Для всех
                            </span>
                          )}
                          {pm.personalPinnedAt && (
                            <span className="rounded-full bg-amber-500/20 px-1.5 py-0.25 text-[10px] font-medium text-amber-300">
                              Для меня
                            </span>
                          )}
                        </div>
                        <div className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-xs text-slate-200">
                          {formatMessagePreview(pm.type, pm.content)}
                        </div>
                      </button>

                      {isEmployee && (
                        <div className="flex shrink-0 flex-col gap-1">
                          {pm.pinnedAt && canPost && (
                            <button
                              type="button"
                              onClick={() => void handlePinWithScope(pm, "all", false)}
                              title="Открепить для всех"
                              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.04] px-2 py-1 text-[10px] text-slate-300 transition-colors hover:bg-red-500/20 hover:text-red-200"
                            >
                              <PinOff className="h-3 w-3" />
                              Все
                            </button>
                          )}
                          {pm.personalPinnedAt && (
                            <button
                              type="button"
                              onClick={() => void handlePinWithScope(pm, "self", false)}
                              title="Открепить у себя"
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200 transition-colors hover:bg-amber-500/20"
                            >
                              <PinOff className="h-3 w-3" />
                              Себя
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Schedule Message Modal */}
      {scheduleModalOpen && text.trim().length > 0 && (
        <ScheduleMessageModal
          messagePreview={text.trim()}
          submitting={scheduling}
          onClose={() => {
            if (!scheduling) setScheduleModalOpen(false);
          }}
          onConfirm={(iso) => void handleConfirmSchedule(iso)}
        />
      )}

      {/* Scheduled Messages Drawer */}
      {scheduledDrawerOpen && (
        <div
          data-testid="scheduled-messages-drawer"
          onClick={() => setScheduledDrawerOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold">
                <CalendarClock className="h-4 w-4 text-sky-400" />
                <span>Отложенные сообщения ({scheduledMessages.length})</span>
              </div>
              <button
                type="button"
                onClick={() => setScheduledDrawerOpen(false)}
                aria-label="Закрыть"
                className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="lsm-scroll flex-1 space-y-2 overflow-y-auto p-3">
              {scheduledMessages.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">
                  Нет запланированных сообщений в этом чате.
                </div>
              ) : (
                scheduledMessages.map((sm) => (
                  <div
                    key={sm.id}
                    data-testid="scheduled-drawer-item"
                    className="rounded-xl border border-white/[0.07] bg-[#0e1621] p-3"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2 py-0.5 font-medium text-sky-300">
                        <Clock className="h-3 w-3" />
                        {formatScheduledDateTime(sm.scheduledFor)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          data-testid="scheduled-send-now-btn"
                          onClick={() => void handleSendScheduledNow(sm.id)}
                          title="Отправить прямо сейчас"
                          className="inline-flex items-center gap-1 rounded-lg bg-[#3390ec]/20 px-2 py-1 text-[10px] font-medium text-sky-200 transition-colors hover:bg-[#3390ec]/35"
                        >
                          <Send className="h-3 w-3" />
                          Сейчас
                        </button>
                        <button
                          type="button"
                          data-testid="scheduled-delete-btn"
                          onClick={() => void handleDeleteScheduled(sm.id)}
                          title="Удалить отложенное сообщение"
                          className="inline-flex items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] p-1 text-slate-400 transition-colors hover:bg-red-500/20 hover:text-red-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2 whitespace-pre-wrap break-words text-xs text-slate-200">
                      {sm.content}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Lightbox */}
      {lightboxAtt && (
        <div
          data-testid="chat-lightbox"
          onClick={() => setLightboxAtt(null)}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/85 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-full max-w-5xl flex-col items-center gap-3"
          >
            <div className="flex w-full items-center justify-between gap-4 text-sm text-slate-200">
              <span className="truncate font-medium">{lightboxAtt.fileName}</span>
              <div className="flex items-center gap-2">
                <a
                  href={withAuthToken(lightboxAtt.url, token, true)}
                  download={lightboxAtt.fileName}
                  className="inline-flex items-center gap-1.5 rounded-full bg-[#3390ec] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#2b7fd4]"
                >
                  <Download className="h-3.5 w-3.5" />
                  Скачать
                </a>
                <button
                  type="button"
                  onClick={() => setLightboxAtt(null)}
                  className="inline-flex items-center justify-center rounded-full border border-white/10 bg-[#17212b] p-1.5 text-slate-300 hover:bg-[#242f3d] hover:text-white"
                  aria-label="Закрыть"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <img
              src={withAuthToken(lightboxAtt.url, token)}
              alt={lightboxAtt.fileName}
              className="max-h-[82vh] max-w-full rounded-xl border border-white/10 object-contain shadow-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
}
