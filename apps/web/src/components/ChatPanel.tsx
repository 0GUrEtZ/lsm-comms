import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  CalendarClock,
  ChevronDown,
  Clock,
  Download,
  List,
  Loader2,
  MessageCircle,
  PanelRight,
  Pin,
  PinOff,
  Search,
  Send,
  Trash2,
  User,
  Users,
  X,
} from "lucide-react";
import type {
  AttachmentDTO,
  ChatMessageDTO,
  ConversationMemberDTO,
  ConversationSummaryDTO,
  MediaLibraryItemDTO,
  PinScope,
  PollDTO,
  ReplyPreviewDTO,
  ScheduledMessageDTO,
  ServerToClientEvents,
  UserPresenceDTO,
} from "@lsm/shared";
import { api } from "../api";
import { loadChatDraft } from "../lib/chatDrafts";
import { prepareFileForUpload, type PhotoUploadQuality } from "../lib/imageUpload";
import { acquireSharedSocket, retainSharedRoom } from "../lib/sharedSocket";
import {
  getAvatarGradient,
  getInitials,
  isSameCalendarDay,
} from "../lib/uiHelpers";
import { getOpenModalCount, useModalA11y } from "../lib/useModalA11y";
import { AttachmentComposerModal } from "./AttachmentComposerModal";
import { EmptyState } from "./EmptyState";
import { ScheduleMessageModal } from "./ScheduleMessageModal";
import { ChatMessagesSkeleton } from "./Skeletons";
import { CreatePollModal } from "./chat/CreatePollModal";
import { ForwardModal } from "./chat/ForwardModal";
import {
  MessageComposer,
  type MessageComposerHandle,
} from "./chat/MessageComposer";
import { MessageRow } from "./chat/MessageRow";
import { SharedMediaDrawer } from "./chat/SharedMediaDrawer";
import {
  formatMessagePreview,
  formatScheduledDateTime,
  formatTimeHHMM,
  isSameMessageGroup,
  mergeMessagesChronological,
  withAuthToken,
} from "./chat/chatUtils";

interface ChatPanelProps {
  conversationId: string;
  token: string;
  title?: string;
  subtitle?: string;
  isEmployee?: boolean;
  currentUserId?: string;
  currentUserName?: string;
  currentUserRole?: string;
  canPost?: boolean;
  canModerate?: boolean;
  readOnlyReason?: string;
  members?: ConversationMemberDTO[];
  conversations?: ConversationSummaryDTO[];
  peerPresence?: UserPresenceDTO | null;
  peerLastReadAt?: string | null;
  initialJumpMessageId?: string | null;
  onJumpHandled?: () => void;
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

type PendingScrollAdjustment =
  | { type: "prepend"; prevScrollHeight: number; prevScrollTop: number }
  | null;

interface TypingUserEntry {
  displayName: string;
  expiresAt: number;
}

function formatTypingLabel(entries: TypingUserEntry[]): string | null {
  if (entries.length === 0) return null;
  if (entries.length === 1) return `${entries[0]!.displayName} печатает...`;
  if (entries.length === 2) {
    return `${entries[0]!.displayName}, ${entries[1]!.displayName} печатают...`;
  }
  return `${entries[0]!.displayName} и ещё ${entries.length - 1} печатают...`;
}

function formatPresenceSubtitle(
  presence: UserPresenceDTO | null | undefined,
  fallback?: string,
): string {
  if (!presence) return fallback ?? "";
  if (presence.status === "in_call") return "В звонке";
  if (presence.status === "online") return "В сети";
  if (presence.lastSeenAt) {
    const dt = new Date(presence.lastSeenAt);
    if (!Number.isNaN(dt.getTime())) {
      return `Был(а) в ${dt.toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
      })}`;
    }
  }
  return fallback ?? "Не в сети";
}

function mergePollUpdate(
  existingPoll: PollDTO | null | undefined,
  incomingPoll: PollDTO,
  myId?: string,
): PollDTO {
  if (!incomingPoll.isAnonymous) {
    return {
      ...incomingPoll,
      options: incomingPoll.options.map((opt) => ({
        ...opt,
        votedByMe: myId ? Boolean(opt.voterIds?.includes(myId)) : opt.votedByMe,
      })),
    };
  }
  const prevVotedMap = new Map(
    (existingPoll?.options ?? []).map((o) => [o.id, o.votedByMe]),
  );
  return {
    ...incomingPoll,
    options: incomingPoll.options.map((opt) => ({
      ...opt,
      votedByMe: prevVotedMap.get(opt.id) ?? opt.votedByMe,
    })),
  };
}

function sortPinnedMessages(list: ChatMessageDTO[]): ChatMessageDTO[] {
  return [...list].sort((a, b) => {
    const timeA = Math.max(
      a.pinnedAt ? new Date(a.pinnedAt).getTime() : 0,
      a.personalPinnedAt ? new Date(a.personalPinnedAt).getTime() : 0,
    );
    const timeB = Math.max(
      b.pinnedAt ? new Date(b.pinnedAt).getTime() : 0,
      b.personalPinnedAt ? new Date(b.personalPinnedAt).getTime() : 0,
    );
    return timeB - timeA;
  });
}

export function ChatPanel({
  conversationId,
  token,
  title = "Чат встречи",
  subtitle = "История сохраняется после завершения звонка",
  isEmployee = true,
  currentUserId,
  currentUserName,
  currentUserRole,
  canPost = true,
  canModerate: canModerateProp,
  readOnlyReason,
  members,
  conversations,
  peerPresence,
  peerLastReadAt: propPeerLastReadAt,
  initialJumpMessageId,
  onJumpHandled,
  headerActions,
  onMobileBack,
  onRecordingEvent,
  onAgentStatusEvent,
}: ChatPanelProps) {
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [pinnedMessagesState, setPinnedMessagesState] = useState<ChatMessageDTO[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreNewer, setHasMoreNewer] = useState(false);
  const [newerCursor, setNewerCursor] = useState<string | null>(null);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [loadedConversationId, setLoadedConversationId] = useState<string | null>(null);

  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const [replyToState, setReplyToState] = useState<{
    conversationId: string;
    item: ReplyPreviewDTO | null;
  }>(() => ({
    conversationId,
    item: loadChatDraft(conversationId).replyTo,
  }));
  const replyTo =
    replyToState.conversationId === conversationId
      ? replyToState.item
      : loadChatDraft(conversationId).replyTo;
  const setReplyTo = useCallback((next: ReplyPreviewDTO | null) => {
    setReplyToState({ conversationId: conversationIdRef.current, item: next });
  }, []);
  const [editingMessage, setEditingMessage] = useState<ChatMessageDTO | null>(null);
  const activeEditingMessage =
    editingMessage?.conversationId === conversationId ? editingMessage : null;
  const [deleteConfirmMessage, setDeleteConfirmMessage] = useState<ChatMessageDTO | null>(null);
  const [deletingMessage, setDeletingMessage] = useState(false);
  const [forwardMessagesTarget, setForwardMessagesTarget] = useState<ChatMessageDTO[]>([]);

  const [openPickerMessageId, setOpenPickerMessageId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [lightboxAtt, setLightboxAtt] = useState<AttachmentDTO | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);

  const [pendingFiles, setPendingFiles] = useState<File[]>([]);
  const [attachmentCaptionSeed, setAttachmentCaptionSeed] = useState("");

  const [pinDialogMessage, setPinDialogMessage] = useState<ChatMessageDTO | null>(null);
  const [pinnedListOpen, setPinnedListOpen] = useState(false);
  const [pinnedFilter, setPinnedFilter] = useState<"all" | "global" | "self">("all");
  const [activePinnedIndex, setActivePinnedIndex] = useState(0);

  const [showScrollDownBtn, setShowScrollDownBtn] = useState(false);

  const [scheduledMessages, setScheduledMessages] = useState<ScheduledMessageDTO[]>([]);
  const [scheduleModalPreview, setScheduleModalPreview] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [scheduledDrawerOpen, setScheduledDrawerOpen] = useState(false);

  const [pollModalOpen, setPollModalOpen] = useState(false);
  const [sharedMediaOpen, setSharedMediaOpen] = useState(false);

  const [typingUsers, setTypingUsers] = useState<Record<string, TypingUserEntry>>({});
  const [livePeerLastReadAt, setLivePeerLastReadAt] = useState<string | null>(
    propPeerLastReadAt ?? null,
  );

  const listRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<MessageComposerHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const deleteDialogRef = useRef<HTMLDivElement>(null);
  const pinDialogRef = useRef<HTMLDivElement>(null);
  const pinnedDrawerRef = useRef<HTMLDivElement>(null);
  const scheduledDrawerRef = useRef<HTMLDivElement>(null);
  const lightboxRef = useRef<HTMLDivElement>(null);
  const animatedMessageIdsRef = useRef<Set<string>>(new Set());
  const dragDepthRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const currentUserNameRef = useRef(currentUserName);
  currentUserNameRef.current = currentUserName;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const isEmployeeRef = useRef(isEmployee);
  isEmployeeRef.current = isEmployee;
  const replyToRef = useRef(replyTo);
  replyToRef.current = replyTo;

  const lastFetchedQueryRef = useRef("");
  const activeSearchQueryRef = useRef("");
  const initialScrollDoneRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const pendingScrollAdjustRef = useRef<PendingScrollAdjustment>(null);
  const pendingJumpMessageIdRef = useRef<string | null>(null);

  const hasMoreOlderRef = useRef(hasMoreOlder);
  hasMoreOlderRef.current = hasMoreOlder;
  const olderCursorRef = useRef(olderCursor);
  olderCursorRef.current = olderCursor;
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;

  const hasMoreNewerRef = useRef(hasMoreNewer);
  hasMoreNewerRef.current = hasMoreNewer;
  const newerCursorRef = useRef(newerCursor);
  newerCursorRef.current = newerCursor;
  const loadingNewerRef = useRef(loadingNewer);
  loadingNewerRef.current = loadingNewer;

  const onRecordingEventRef = useRef(onRecordingEvent);
  onRecordingEventRef.current = onRecordingEvent;
  const onAgentStatusEventRef = useRef(onAgentStatusEvent);
  onAgentStatusEventRef.current = onAgentStatusEvent;

  const canModerate = useMemo(() => {
    if (canModerateProp) return true;
    if (!currentUserId || !members) return false;
    return members.some(
      (m) => m.userId === currentUserId && (m.role === "owner" || m.role === "admin"),
    );
  }, [canModerateProp, currentUserId, members]);

  useEffect(() => {
    if (!propPeerLastReadAt) return;
    setLivePeerLastReadAt((prev) => {
      if (!prev) return propPeerLastReadAt;
      return Date.parse(propPeerLastReadAt) > Date.parse(prev) ? propPeerLastReadAt : prev;
    });
  }, [propPeerLastReadAt]);

  const effectivePeerLastReadAt = useMemo(() => {
    if (!propPeerLastReadAt) return livePeerLastReadAt;
    if (!livePeerLastReadAt) return propPeerLastReadAt;
    return Date.parse(propPeerLastReadAt) >= Date.parse(livePeerLastReadAt)
      ? propPeerLastReadAt
      : livePeerLastReadAt;
  }, [propPeerLastReadAt, livePeerLastReadAt]);

  const triggerHighlight = useCallback((messageId: string) => {
    setHighlightedId(messageId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedId((prev) => (prev === messageId ? null : prev));
      highlightTimerRef.current = null;
    }, 2000);
  }, []);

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

  const handleLoadOlderMessages = useCallback(async () => {
    if (
      !hasMoreOlderRef.current ||
      !olderCursorRef.current ||
      loadingOlderRef.current ||
      activeSearchQueryRef.current
    ) {
      return;
    }
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const res = await api.listMessages(token, conversationId, {
        before: olderCursorRef.current,
        limit: 100,
      });
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      if (res.messages.length > 0) {
        const el = listRef.current;
        if (el) {
          pendingScrollAdjustRef.current = {
            type: "prepend",
            prevScrollHeight: el.scrollHeight,
            prevScrollTop: el.scrollTop,
          };
        }
        setMessages((prev) => mergeMessagesChronological(prev, res.messages));
      }
    } catch {
      // non-fatal
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    }
  }, [conversationId, token]);

  const handleLoadNewerMessages = useCallback(async () => {
    if (
      !hasMoreNewerRef.current ||
      !newerCursorRef.current ||
      loadingNewerRef.current ||
      activeSearchQueryRef.current
    ) {
      return;
    }
    loadingNewerRef.current = true;
    setLoadingNewer(true);
    try {
      const res = await api.listMessages(token, conversationId, {
        after: newerCursorRef.current,
        limit: 100,
      });
      const stillHasNewer = Boolean(res.hasMore);
      setHasMoreNewer(stillHasNewer);
      setNewerCursor(res.nextCursor ?? null);
      if (!stillHasNewer) {
        setShowScrollDownBtn(false);
      }
      if (res.messages.length > 0) {
        setMessages((prev) => mergeMessagesChronological(prev, res.messages));
      }
    } catch {
      // non-fatal
    } finally {
      loadingNewerRef.current = false;
      setLoadingNewer(false);
    }
  }, [conversationId, token]);

  const reloadLatestMessages = useCallback(async () => {
    try {
      const res = await api.listMessages(token, conversationId, { limit: 100 });
      setMessages(res.messages);
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      setHasMoreNewer(false);
      setNewerCursor(null);
      setUnreadBelowCount(0);
      initialScrollDoneRef.current = false;
    } catch {
      // non-fatal
    }
  }, [conversationId, token]);

  const handleListScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 140 && !hasMoreNewerRef.current;
    isNearBottomRef.current = nearBottom;
    setShowScrollDownBtn(distanceFromBottom > 240 || hasMoreNewerRef.current);
    if (nearBottom) {
      setUnreadBelowCount(0);
    }

    if (
      el.scrollTop < 120 &&
      hasMoreOlderRef.current &&
      !loadingOlderRef.current &&
      !activeSearchQueryRef.current
    ) {
      void handleLoadOlderMessages();
    }

    if (
      distanceFromBottom < 120 &&
      hasMoreNewerRef.current &&
      !loadingNewerRef.current &&
      !activeSearchQueryRef.current
    ) {
      void handleLoadNewerMessages();
    }
  }, [handleLoadOlderMessages, handleLoadNewerMessages]);

  const handleMediaLoadScroll = useCallback(() => {
    if (activeSearchQueryRef.current || hasMoreNewerRef.current) return;
    if (isNearBottomRef.current) {
      scrollToBottom("auto");
    }
  }, [scrollToBottom]);

  useEffect(() => {
    activeSearchQueryRef.current = searchQuery.trim();
  }, [searchQuery]);

  useEffect(() => {
    if (!canPost) {
      setIsDragging(false);
      setPendingFiles([]);
      setEditingMessage(null);
      dragDepthRef.current = 0;
    }
  }, [canPost]);

  // Typing expiry cleanup
  useEffect(() => {
    const hasTypers = Object.keys(typingUsers).length > 0;
    if (!hasTypers) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setTypingUsers((prev) => {
        let changed = false;
        const next: Record<string, TypingUserEntry> = {};
        for (const [uid, entry] of Object.entries(prev)) {
          if (entry.expiresAt > now) {
            next[uid] = entry;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [typingUsers]);

  // Initial load & Socket.IO room subscriptions
  useEffect(() => {
    let active = true;
    const initialDraft = loadChatDraft(conversationId);

    setMessages([]);
    setPinnedMessagesState([]);
    setHasMoreOlder(false);
    setOlderCursor(null);
    setLoadingOlder(false);
    setHasMoreNewer(false);
    setNewerCursor(null);
    setLoadingNewer(false);
    setUnreadBelowCount(0);
    setLoadedConversationId(null);
    animatedMessageIdsRef.current.clear();
    initialScrollDoneRef.current = false;
    isNearBottomRef.current = true;
    pendingScrollAdjustRef.current = null;
    pendingJumpMessageIdRef.current = null;
    setShowScrollDownBtn(false);
    setError(null);
    setLightboxAtt(null);
    setReplyTo(initialDraft.replyTo);
    setEditingMessage(null);
    setDeleteConfirmMessage(null);
    setForwardMessagesTarget([]);
    setOpenPickerMessageId(null);
    setPendingFiles([]);
    setPinDialogMessage(null);
    setPinnedListOpen(false);
    setPinnedFilter("all");
    setActivePinnedIndex(0);
    setScheduledMessages([]);
    setScheduleModalPreview(null);
    setScheduledDrawerOpen(false);
    setPollModalOpen(false);
    setSearchOpen(false);
    setSearchQuery("");
    setSearching(false);
    setTypingUsers({});
    setLivePeerLastReadAt(propPeerLastReadAt ?? null);
    lastFetchedQueryRef.current = "";
    activeSearchQueryRef.current = "";

    const loadScheduled = () => {
      if (!isEmployeeRef.current) return;
      api
        .listScheduledMessages(token, conversationId)
        .then((res) => {
          if (active) setScheduledMessages(res.scheduledMessages);
        })
        .catch(() => {});
    };

    const loadAllPinned = () => {
      api
        .listMessages(token, conversationId, { pinnedOnly: true, limit: 200 })
        .then((res) => {
          if (active) {
            setPinnedMessagesState(sortPinnedMessages(res.messages));
          }
        })
        .catch(() => {});
    };

    api
      .listMessages(token, conversationId, { limit: 100 })
      .then((res) => {
        if (!active) return;
        setMessages((prev) => mergeMessagesChronological(prev, res.messages));
        setHasMoreOlder(Boolean(res.hasMore));
        setOlderCursor(res.nextCursor ?? null);
        setHasMoreNewer(false);
        setNewerCursor(null);
        setLoadedConversationId(conversationId);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Ошибка загрузки чата");
      });

    loadAllPinned();
    loadScheduled();

    const { socket, release } = acquireSharedSocket(token);
    const releaseRoom = retainSharedRoom(
      socket,
      "conversation:join",
      "conversation:leave",
      conversationId,
    );

    let lastRefreshAt = 0;
    const refreshLatestOnResume = () => {
      if (!active || activeSearchQueryRef.current) return;
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;

      loadAllPinned();
      if (hasMoreNewerRef.current) return;

      api
        .listMessages(token, conversationId, { limit: 50 })
        .then((res) => {
          if (active && !hasMoreNewerRef.current) {
            setMessages((prev) => mergeMessagesChronological(prev, res.messages));
          }
        })
        .catch(() => {});
    };

    let hasConnectedOnce = socket.connected;
    const onConnect = () => {
      if (hasConnectedOnce) {
        refreshLatestOnResume();
      }
      hasConnectedOnce = true;
    };

    const onVisibilityChange = () => {
      if (!document.hidden) {
        refreshLatestOnResume();
      }
    };

    const onMessageNew: ServerToClientEvents["message:new"] = (msg) => {
      if (msg.conversationId !== conversationId) return;
      if (activeSearchQueryRef.current) return;

      const alreadyLoaded = messagesRef.current.some((m) => m.id === msg.id);
      if (alreadyLoaded) return;

      if (hasMoreNewerRef.current) {
        if (msg.senderId !== currentUserIdRef.current) {
          setUnreadBelowCount((c) => c + 1);
        }
        return;
      }

      if (!isNearBottomRef.current && msg.senderId !== currentUserIdRef.current) {
        setUnreadBelowCount((c) => c + 1);
      }
      animatedMessageIdsRef.current.add(msg.id);
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    };

    const onMessageUpdated: ServerToClientEvents["message:updated"] = (updated) => {
      if (updated.conversationId !== conversationId) return;
      const myId = currentUserIdRef.current;
      const myName = currentUserNameRef.current;
      const normalized: ChatMessageDTO = {
        ...updated,
        reactions: (updated.reactions ?? []).map((r) => ({
          ...r,
          reactedByMe:
            myId && Array.isArray(r.userIds)
              ? r.userIds.includes(myId)
              : myName
                ? r.users.includes(myName)
                : r.reactedByMe,
        })),
      };

      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== normalized.id) return m;
          return {
            ...normalized,
            personalPinnedAt: m.personalPinnedAt ?? normalized.personalPinnedAt,
            poll:
              normalized.poll && m.poll
                ? mergePollUpdate(m.poll, normalized.poll, myId)
                : normalized.poll,
          };
        }),
      );
      setPinnedMessagesState((prev) =>
        prev.map((m) =>
          m.id === normalized.id
            ? {
                ...normalized,
                personalPinnedAt: m.personalPinnedAt ?? normalized.personalPinnedAt,
                poll:
                  normalized.poll && m.poll
                    ? mergePollUpdate(m.poll, normalized.poll, myId)
                    : normalized.poll,
              }
            : m,
        ),
      );
    };

    const onMessageDeleted: ServerToClientEvents["message:deleted"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === payload.messageId
            ? {
                ...m,
                content: "",
                deletedAt: payload.deletedAt,
                attachments: [],
                linkPreviews: [],
                poll: null,
                forwardedFrom: null,
                pinnedAt: null,
                personalPinnedAt: null,
              }
            : m,
        ),
      );
      setPinnedMessagesState((prev) => prev.filter((m) => m.id !== payload.messageId));
      setEditingMessage((prev) => (prev?.id === payload.messageId ? null : prev));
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
      setPinnedMessagesState((prev) =>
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

      let needsPinnedRefetch = false;
      setPinnedMessagesState((prev) => {
        const existingIdx = prev.findIndex((m) => m.id === payload.messageId);
        if (existingIdx !== -1) {
          const updated = prev.map((m) => {
            if (m.id !== payload.messageId) return m;
            return scope === "self"
              ? { ...m, personalPinnedAt: payload.pinnedAt }
              : { ...m, pinnedAt: payload.pinnedAt };
          });
          return sortPinnedMessages(
            updated.filter((m) => Boolean(m.pinnedAt || m.personalPinnedAt)),
          );
        }
        if (payload.pinnedAt !== null) {
          const fromFeed = messagesRef.current.find((m) => m.id === payload.messageId);
          if (fromFeed) {
            const patched: ChatMessageDTO =
              scope === "self"
                ? { ...fromFeed, personalPinnedAt: payload.pinnedAt }
                : { ...fromFeed, pinnedAt: payload.pinnedAt };
            return sortPinnedMessages([...prev, patched]);
          }
          needsPinnedRefetch = true;
        }
        return prev;
      });
      if (needsPinnedRefetch) {
        loadAllPinned();
      }
    };

    const onPollUpdated: ServerToClientEvents["poll:updated"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      const myId = currentUserIdRef.current;
      setMessages((prev) =>
        prev.map((m) => {
          if (!m.poll || m.poll.id !== payload.poll.id) return m;
          return {
            ...m,
            poll: mergePollUpdate(m.poll, payload.poll, myId),
          };
        }),
      );
      setPinnedMessagesState((prev) =>
        prev.map((m) => {
          if (!m.poll || m.poll.id !== payload.poll.id) return m;
          return {
            ...m,
            poll: mergePollUpdate(m.poll, payload.poll, myId),
          };
        }),
      );
    };

    const onConversationTyping: ServerToClientEvents["conversation:typing"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      if (payload.userId === currentUserIdRef.current) return;
      setTypingUsers((prev) => {
        if (!payload.isTyping) {
          if (!(payload.userId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.userId];
          return next;
        }
        return {
          ...prev,
          [payload.userId]: {
            displayName: payload.displayName,
            expiresAt: Date.now() + 4500,
          },
        };
      });
    };

    const onConversationRead: ServerToClientEvents["conversation:read"] = (payload) => {
      if (payload.conversationId !== conversationId) return;
      if (payload.userId === currentUserIdRef.current) return;
      setLivePeerLastReadAt((prev) => {
        if (!prev) return payload.lastReadAt;
        return Date.parse(payload.lastReadAt) > Date.parse(prev)
          ? payload.lastReadAt
          : prev;
      });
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
    socket.on("message:updated", onMessageUpdated);
    socket.on("message:deleted", onMessageDeleted);
    socket.on("message:reaction", onMessageReaction);
    socket.on("message:pinned", onMessagePinned);
    socket.on("poll:updated", onPollUpdated);
    socket.on("conversation:typing", onConversationTyping);
    socket.on("conversation:read", onConversationRead);
    socket.on("scheduled:updated", onScheduledUpdated);
    socket.on("meeting:recording", onMeetingRecording);
    socket.on("meeting:agent_status", onMeetingAgentStatus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      active = false;
      socket.off("connect", onConnect);
      socket.off("message:new", onMessageNew);
      socket.off("message:updated", onMessageUpdated);
      socket.off("message:deleted", onMessageDeleted);
      socket.off("message:reaction", onMessageReaction);
      socket.off("message:pinned", onMessagePinned);
      socket.off("poll:updated", onPollUpdated);
      socket.off("conversation:typing", onConversationTyping);
      socket.off("conversation:read", onConversationRead);
      socket.off("scheduled:updated", onScheduledUpdated);
      socket.off("meeting:recording", onMeetingRecording);
      socket.off("meeting:agent_status", onMeetingAgentStatus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      releaseRoom();
      release();
    };
  }, [conversationId, token]);

  // In-chat search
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
        .listMessages(token, conversationId, trimmed ? { q: trimmed } : { limit: 100 })
        .then((res) => {
          if (!active) return;
          lastFetchedQueryRef.current = trimmed;
          if (!trimmed) {
            initialScrollDoneRef.current = false;
            setHasMoreOlder(Boolean(res.hasMore));
            setOlderCursor(res.nextCursor ?? null);
            setHasMoreNewer(false);
            setNewerCursor(null);
          } else {
            setHasMoreOlder(false);
            setOlderCursor(null);
            setHasMoreNewer(false);
            setNewerCursor(null);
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

  // Scroll management: prepend preservation, jump-to-context, initial scroll, smooth tail follow
  useLayoutEffect(() => {
    const el = listRef.current;

    if (pendingScrollAdjustRef.current && el) {
      const adj = pendingScrollAdjustRef.current;
      pendingScrollAdjustRef.current = null;
      if (adj.type === "prepend") {
        const diff = el.scrollHeight - adj.prevScrollHeight;
        el.scrollTop = adj.prevScrollTop + diff;
      }
      return;
    }

    if (pendingJumpMessageIdRef.current && el) {
      const targetId = pendingJumpMessageIdRef.current;
      const targetEl = el.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
      if (targetEl) {
        pendingJumpMessageIdRef.current = null;
        initialScrollDoneRef.current = true;
        isNearBottomRef.current = false;
        targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
        triggerHighlight(targetId);
        return;
      }
    }

    if (searchQuery.trim()) return;
    if (loadedConversationId !== conversationId) return;

    if (!initialScrollDoneRef.current) {
      initialScrollDoneRef.current = true;
      scrollToBottom("auto");
      const raf1 = requestAnimationFrame(() => scrollToBottom("auto"));
      const timer = window.setTimeout(() => {
        if (isNearBottomRef.current && !pendingJumpMessageIdRef.current) {
          scrollToBottom("auto");
        }
      }, 150);
      return () => {
        cancelAnimationFrame(raf1);
        window.clearTimeout(timer);
      };
    }

    if (!hasMoreNewerRef.current && isNearBottomRef.current) {
      scrollToBottom("smooth");
    }
  }, [
    messages,
    loadedConversationId,
    conversationId,
    searchQuery,
    scrollToBottom,
    triggerHighlight,
  ]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  // Outside click close for reaction popover
  useEffect(() => {
    if (!openPickerMessageId) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        !target.closest('[data-testid="reaction-picker-popover"]') &&
        !target.closest('[data-testid="react-picker-btn"]')
      ) {
        setOpenPickerMessageId(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [openPickerMessageId]);

  useModalA11y({
    open: Boolean(deleteConfirmMessage),
    onClose: () => {
      if (!deletingMessage) setDeleteConfirmMessage(null);
    },
    containerRef: deleteDialogRef,
  });
  useModalA11y({
    open: Boolean(pinDialogMessage),
    onClose: () => setPinDialogMessage(null),
    containerRef: pinDialogRef,
  });
  useModalA11y({
    open: pinnedListOpen,
    onClose: () => setPinnedListOpen(false),
    containerRef: pinnedDrawerRef,
  });
  useModalA11y({
    open: scheduledDrawerOpen,
    onClose: () => setScheduledDrawerOpen(false),
    containerRef: scheduledDrawerRef,
  });
  useModalA11y({
    open: Boolean(lightboxAtt),
    onClose: () => setLightboxAtt(null),
    containerRef: lightboxRef,
  });

  useEffect(() => {
    const onFocusSearch = () => {
      setSearchOpen(true);
      window.setTimeout(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }, 0);
    };
    window.addEventListener("lsm:focus-chat-search", onFocusSearch);
    return () => window.removeEventListener("lsm:focus-chat-search", onFocusSearch);
  }, []);

  useEffect(() => {
    if (
      !openPickerMessageId &&
      !sharedMediaOpen &&
      !searchOpen &&
      !activeEditingMessage &&
      !replyTo
    ) {
      return;
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented || getOpenModalCount() > 0) return;
      if (openPickerMessageId) {
        setOpenPickerMessageId(null);
      } else if (sharedMediaOpen) {
        setSharedMediaOpen(false);
      } else if (searchOpen) {
        setSearchOpen(false);
        setSearchQuery("");
      } else if (activeEditingMessage) {
        setEditingMessage(null);
      } else if (replyTo) {
        setReplyTo(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    openPickerMessageId,
    sharedMediaOpen,
    searchOpen,
    activeEditingMessage,
    replyTo,
    setReplyTo,
  ]);

  const jumpToMessage = useCallback(
    async (messageId: string) => {
      if (!messageId) return;
      const canUseDomDirectly = !activeSearchQueryRef.current;
      if (canUseDomDirectly) {
        const el = listRef.current?.querySelector<HTMLElement>(
          `[data-message-id="${messageId}"]`,
        );
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          triggerHighlight(messageId);
          return;
        }
      }

      // Load context window via /messages/around/:messageId
      try {
        lastFetchedQueryRef.current = "";
        activeSearchQueryRef.current = "";
        setSearchOpen(false);
        setSearchQuery("");
        pendingJumpMessageIdRef.current = messageId;

        const res = await api.listMessagesAround(token, conversationId, messageId);
        initialScrollDoneRef.current = true;
        isNearBottomRef.current = !res.hasMoreNewer;
        setMessages(res.messages);
        setHasMoreOlder(res.hasMoreOlder);
        setOlderCursor(res.olderCursor);
        setHasMoreNewer(res.hasMoreNewer);
        setNewerCursor(res.newerCursor);
        setShowScrollDownBtn(res.hasMoreNewer);
        setLoadedConversationId(conversationId);
      } catch (err) {
        pendingJumpMessageIdRef.current = null;
        setError(err instanceof Error ? err.message : "Сообщение не найдено");
      }
    },
    [conversationId, token, triggerHighlight],
  );

  // Handle jump from GlobalSearchModal
  useEffect(() => {
    if (!initialJumpMessageId || loadedConversationId !== conversationId) return;
    const targetId = initialJumpMessageId;
    onJumpHandled?.();
    void jumpToMessage(targetId);
  }, [initialJumpMessageId, loadedConversationId, conversationId, jumpToMessage, onJumpHandled]);

  // Pins derived list & index clamp
  const pinnedMessages = useMemo(
    () => sortPinnedMessages(pinnedMessagesState),
    [pinnedMessagesState],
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

  const handleSendMessage = useCallback(
    async (trimmedText: string): Promise<boolean> => {
      if (!canPost || sending || uploading) return false;
      setSending(true);
      setError(null);
      try {
        const res = await api.sendMessage(token, conversationId, trimmedText, {
          replyToId: replyToRef.current?.id,
        });
        if (hasMoreNewerRef.current) {
          await reloadLatestMessages();
        } else {
          isNearBottomRef.current = true;
          animatedMessageIdsRef.current.add(res.message.id);
          setMessages((prev) =>
            prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
          );
        }
        setReplyTo(null);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось отправить сообщение");
        return false;
      } finally {
        setSending(false);
      }
    },
    [canPost, conversationId, reloadLatestMessages, sending, token, uploading],
  );

  const handleSaveEdit = useCallback(
    async (messageId: string, trimmedText: string): Promise<boolean> => {
      if (!canPost || sending || uploading) return false;
      setSending(true);
      setError(null);
      try {
        const res = await api.editMessage(token, conversationId, messageId, trimmedText);
        setMessages((prev) =>
          prev.map((m) => (m.id === res.message.id ? res.message : m)),
        );
        setPinnedMessagesState((prev) =>
          prev.map((m) => (m.id === res.message.id ? res.message : m)),
        );
        setEditingMessage(null);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось сохранить изменения");
        return false;
      } finally {
        setSending(false);
      }
    },
    [canPost, conversationId, sending, token, uploading],
  );

  const handleSelectMediaItem = useCallback(
    async (kind: "sticker" | "gif", item: MediaLibraryItemDTO): Promise<boolean> => {
      if (!canPost || sending || uploading) return false;
      setSending(true);
      setError(null);
      try {
        const res = await api.sendMessage(
          token,
          conversationId,
          JSON.stringify({ url: item.url, title: item.title }),
          {
            type: kind,
            replyToId: replyToRef.current?.id,
          },
        );
        if (hasMoreNewerRef.current) {
          await reloadLatestMessages();
        } else {
          isNearBottomRef.current = true;
          animatedMessageIdsRef.current.add(res.message.id);
          setMessages((prev) =>
            prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
          );
        }
        setReplyTo(null);
        return true;
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : kind === "sticker"
              ? "Не удалось отправить стикер"
              : "Не удалось отправить GIF",
        );
        return false;
      } finally {
        setSending(false);
      }
    },
    [canPost, conversationId, reloadLatestMessages, sending, token, uploading],
  );

  const handleSendVoice = useCallback(
    async (voiceFile: File, durationSec: number, waveform: number[]) => {
      setUploading(true);
      setUploadProgress(0);
      setError(null);
      try {
        const res = await api.uploadMessageAttachments(token, conversationId, voiceFile, {
          isVoice: true,
          durationSec,
          waveform,
          replyToId: replyToRef.current?.id,
          onProgress: (pct) => setUploadProgress(pct),
        });
        if (hasMoreNewerRef.current) {
          await reloadLatestMessages();
        } else {
          isNearBottomRef.current = true;
          animatedMessageIdsRef.current.add(res.message.id);
          setMessages((prev) =>
            prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
          );
        }
        setReplyTo(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось отправить голосовое");
      } finally {
        setUploading(false);
        setUploadProgress(0);
      }
    },
    [conversationId, reloadLatestMessages, token],
  );

  const handleQueueFiles = useCallback(
    (files: File[], currentText: string) => {
      if (!canPost || files.length === 0) return;
      setAttachmentCaptionSeed(currentText);
      setPendingFiles((prev) => [...prev, ...files].slice(0, 10));
    },
    [canPost],
  );

  async function handleSendPendingAttachments(options: {
    caption: string;
    photoQuality: PhotoUploadQuality;
  }) {
    if (!canPost || pendingFiles.length === 0 || uploading) return;
    setUploading(true);
    setUploadProgress(0);
    setError(null);
    const captionText = options.caption.trim() || undefined;
    const replyId = replyTo?.id;

    try {
      const preparedFiles = await Promise.all(
        pendingFiles.map((file) => prepareFileForUpload(file, options.photoQuality)),
      );
      const res = await api.uploadMessageAttachments(token, conversationId, preparedFiles, {
        caption: captionText,
        replyToId: replyId,
        onProgress: (pct) => setUploadProgress(pct),
      });
      if (hasMoreNewerRef.current) {
        await reloadLatestMessages();
      } else {
        isNearBottomRef.current = true;
        animatedMessageIdsRef.current.add(res.message.id);
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
      }
      setPendingFiles([]);
      setReplyTo(null);
      composerRef.current?.clearAfterSend();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить файл");
    } finally {
      setUploading(false);
      setUploadProgress(0);
    }
  }

  function handleDragEnter(e: DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    if (e.dataTransfer.types.includes("Files")) {
      setIsDragging(true);
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragging(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    if (!canPost) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      handleQueueFiles(dropped, composerRef.current?.getText() ?? "");
    }
  }

  const handleToggleReactionPicker = useCallback((messageId: string) => {
    setOpenPickerMessageId((prev) => (prev === messageId ? null : messageId));
  }, []);

  const handleToggleReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!isEmployee) return;
      setOpenPickerMessageId(null);
      setError(null);
      try {
        const res = await api.toggleReaction(token, conversationId, messageId, emoji);
        setMessages((prev) =>
          prev.map((m) => (m.id === res.messageId ? { ...m, reactions: res.reactions } : m)),
        );
        setPinnedMessagesState((prev) =>
          prev.map((m) => (m.id === res.messageId ? { ...m, reactions: res.reactions } : m)),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось обновить реакцию");
      }
    },
    [conversationId, isEmployee, token],
  );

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
      setPinnedMessagesState((prev) => {
        const updatedMsg: ChatMessageDTO = {
          ...msg,
          pinnedAt: res.pinnedAt,
          personalPinnedAt: res.personalPinnedAt,
        };
        const exists = prev.some((m) => m.id === res.messageId);
        const nextList = exists
          ? prev.map((m) => (m.id === res.messageId ? updatedMsg : m))
          : [...prev, updatedMsg];
        return sortPinnedMessages(
          nextList.filter((m) => Boolean(m.pinnedAt || m.personalPinnedAt)),
        );
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось изменить закрепление");
    }
  }

  function handlePinnedBarClick() {
    if (!activePinned) return;
    void jumpToMessage(activePinned.id);
    if (pinnedMessages.length > 1) {
      setActivePinnedIndex((prev) => (prev + 1) % pinnedMessages.length);
    }
  }

  const handleStartReply = useCallback(
    (msg: ChatMessageDTO) => {
      if (!canPost) return;
      setEditingMessage(null);
      setReplyTo({
        id: msg.id,
        senderName: msg.senderName,
        content: msg.content,
        type: msg.type,
      });
      composerRef.current?.focus();
    },
    [canPost],
  );

  const handleStartEdit = useCallback(
    (msg: ChatMessageDTO) => {
      if (!canPost || msg.type !== "text" || msg.deletedAt) return;
      setReplyTo(null);
      setEditingMessage(msg);
      composerRef.current?.focus();
    },
    [canPost],
  );

  const handleRequestEditLastOwn = useCallback(() => {
    if (!canPost || !currentUserId) return;
    const list = messagesRef.current;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i]!;
      if (!m.deletedAt && m.type === "text" && m.senderId === currentUserId) {
        setReplyTo(null);
        setEditingMessage(m);
        return;
      }
    }
  }, [canPost, currentUserId]);

  const handleRequestDelete = useCallback((msg: ChatMessageDTO) => {
    setDeleteConfirmMessage(msg);
  }, []);

  async function handleConfirmDelete() {
    if (!deleteConfirmMessage || deletingMessage) return;
    const targetId = deleteConfirmMessage.id;
    setDeletingMessage(true);
    setError(null);
    try {
      const res = await api.deleteMessage(token, conversationId, targetId);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === targetId
            ? {
                ...m,
                content: "",
                deletedAt: res.deletedAt,
                attachments: [],
                linkPreviews: [],
                poll: null,
                forwardedFrom: null,
                pinnedAt: null,
                personalPinnedAt: null,
              }
            : m,
        ),
      );
      setPinnedMessagesState((prev) => prev.filter((m) => m.id !== targetId));
      setEditingMessage((prev) => (prev?.id === targetId ? null : prev));
      setDeleteConfirmMessage(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить сообщение");
    } finally {
      setDeletingMessage(false);
    }
  }

  const handleStartForward = useCallback((msg: ChatMessageDTO) => {
    setForwardMessagesTarget([msg]);
  }, []);

  const handleVotePoll = useCallback(
    async (pollId: string, optionIds: string[], mode?: "toggle" | "replace") => {
      if (!isEmployee) return;
      setError(null);
      try {
        const res = await api.votePoll(token, pollId, { optionIds, mode });
        if (res.poll) {
          const freshPoll = res.poll;
          setMessages((prev) =>
            prev.map((m) => (m.poll?.id === pollId ? { ...m, poll: freshPoll } : m)),
          );
          setPinnedMessagesState((prev) =>
            prev.map((m) => (m.poll?.id === pollId ? { ...m, poll: freshPoll } : m)),
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось проголосовать");
      }
    },
    [isEmployee, token],
  );

  async function handleCreatePoll(body: {
    question: string;
    options: string[];
    allowMultiple: boolean;
    isAnonymous: boolean;
  }) {
    setError(null);
    const res = await api.createPoll(token, conversationId, body);
    if (hasMoreNewerRef.current) {
      await reloadLatestMessages();
    } else {
      isNearBottomRef.current = true;
      animatedMessageIdsRef.current.add(res.message.id);
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
      );
    }
  }

  async function handleConfirmSchedule(scheduledForIso: string) {
    const trimmed = scheduleModalPreview?.trim();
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
      setScheduleModalPreview(null);
      setReplyTo(null);
      composerRef.current?.clearAfterSend();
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
      if (hasMoreNewerRef.current) {
        await reloadLatestMessages();
      } else {
        isNearBottomRef.current = true;
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
      }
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

  function handleToggleSearch() {
    setSearchOpen((prev) => {
      if (prev) setSearchQuery("");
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

  const typingText = useMemo(
    () => formatTypingLabel(Object.values(typingUsers)),
    [typingUsers],
  );

  const headerSubtitleText = typingText
    ? typingText
    : peerPresence
      ? formatPresenceSubtitle(peerPresence, subtitle)
      : subtitle;

  const peerReadMs = effectivePeerLastReadAt ? Date.parse(effectivePeerLastReadAt) : NaN;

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
      <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3 border-b border-white/[0.06] bg-[#17212b] px-2.5 sm:px-4 py-2 sm:py-2.5">
        <div className="flex min-w-[160px] flex-1 items-center gap-2 sm:gap-3">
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
          <div className="relative shrink-0">
            <div
              className={`flex h-[38px] w-[38px] items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(title)}`}
            >
              {getInitials(title)}
            </div>
            {peerPresence && peerPresence.status !== "offline" && (
              <span
                data-testid="chat-header-presence-dot"
                title={peerPresence.status === "in_call" ? "В звонке" : "В сети"}
                className={`absolute -right-0.5 -bottom-0.5 h-3 w-3 rounded-full border-2 border-[#17212b] ${
                  peerPresence.status === "in_call" ? "bg-sky-400" : "bg-emerald-400"
                }`}
              />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm font-semibold leading-tight text-slate-100">{title}</h3>
            <p
              data-testid="chat-header-subtitle"
              className={`mt-0.5 truncate text-xs leading-tight ${
                typingText
                  ? "font-medium text-sky-400"
                  : peerPresence?.status === "in_call"
                    ? "text-sky-300"
                    : peerPresence?.status === "online"
                      ? "text-emerald-400"
                      : "text-slate-400"
              }`}
            >
              {headerSubtitleText}
            </p>
          </div>
        </div>
        <div className="flex w-full sm:w-auto flex-wrap sm:flex-nowrap justify-end sm:justify-start shrink-0 items-center gap-1 sm:gap-1.5 border-t border-white/[0.05] pt-1.5 sm:border-t-0 sm:pt-0">
          {headerActions}
          <button
            type="button"
            data-testid="chat-shared-media-btn"
            onClick={() => setSharedMediaOpen((v) => !v)}
            title="Медиа, файлы и ссылки"
            aria-label="Медиа, файлы и ссылки"
            className={`inline-flex items-center justify-center rounded-full p-2 transition-colors ${
              sharedMediaOpen
                ? "bg-sky-500/20 text-sky-300"
                : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
            }`}
          >
            <PanelRight className="h-4 w-4" />
          </button>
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

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Main chat column */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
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
                <div className="flex h-7 w-1 shrink-0 flex-col gap-0.5">
                  {Array.from({ length: Math.min(pinnedMessages.length, 6) }).map((_, segIdx) => {
                    const normalizedActive =
                      pinnedMessages.length <= 6
                        ? activePinnedIndex % pinnedMessages.length
                        : Math.floor(
                            ((activePinnedIndex % pinnedMessages.length) /
                              pinnedMessages.length) *
                              6,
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

              {loadedConversationId !== conversationId && !error ? (
                <ChatMessagesSkeleton />
              ) : messages.length === 0 && !error ? (
                <div className="flex h-full items-center justify-center py-10">
                  <EmptyState
                    compact
                    tone={searchQuery.trim() ? "slate" : "sky"}
                    icon={
                      searchQuery.trim() ? (
                        <Search className="h-5 w-5" />
                      ) : (
                        <MessageCircle className="h-5 w-5" />
                      )
                    }
                    title={
                      searchQuery.trim()
                        ? "Совпадений не найдено"
                        : "Сообщений пока нет"
                    }
                    description={
                      searchQuery.trim()
                        ? "Попробуйте изменить или сбросить поисковый запрос."
                        : canPost
                          ? "Напишите первое сообщение в этом чате."
                          : "История сообщений пока пуста."
                    }
                    primaryAction={
                      searchQuery.trim()
                        ? {
                            label: "Сбросить поиск",
                            onClick: () => setSearchQuery(""),
                          }
                        : undefined
                    }
                  />
                </div>
              ) : null}

              {messages.map((msg, index) => {
                const prevMsg = index > 0 ? messages[index - 1] : undefined;
                const nextMsg = index < messages.length - 1 ? messages[index + 1] : undefined;
                const showDateSeparator =
                  !prevMsg || !isSameCalendarDay(prevMsg.createdAt, msg.createdAt);
                const isSamePrev = isSameMessageGroup(prevMsg, msg);
                const isSameNext = isSameMessageGroup(msg, nextMsg);
                const isReadByPeer =
                  Number.isFinite(peerReadMs) && Date.parse(msg.createdAt) <= peerReadMs;

                return (
                  <MessageRow
                    key={msg.id}
                    msg={msg}
                    token={token}
                    currentUserId={currentUserId}
                    currentUserName={currentUserName}
                    isEmployee={isEmployee}
                    canPost={canPost}
                    canModerate={canModerate}
                    isSamePrev={isSamePrev}
                    isSameNext={isSameNext}
                    showDateSeparator={showDateSeparator}
                    isHighlighted={highlightedId === msg.id}
                    isReactionPickerOpen={openPickerMessageId === msg.id}
                    isReadByPeer={isReadByPeer}
                    animateEntrance={animatedMessageIdsRef.current.has(msg.id)}
                    onReply={handleStartReply}
                    onToggleReactionPicker={handleToggleReactionPicker}
                    onToggleReaction={(id, emoji) => void handleToggleReaction(id, emoji)}
                    onOpenPinDialog={setPinDialogMessage}
                    onEdit={handleStartEdit}
                    onDelete={handleRequestDelete}
                    onForward={handleStartForward}
                    onJumpToMessage={(id) => void jumpToMessage(id)}
                    onOpenLightbox={setLightboxAtt}
                    onVotePoll={handleVotePoll}
                    onMediaLoad={handleMediaLoadScroll}
                  />
                );
              })}

              {hasMoreNewer && !searchQuery.trim() && (
                <div className="mt-3 flex justify-center">
                  <button
                    type="button"
                    disabled={loadingNewer}
                    onClick={() => void handleLoadNewerMessages()}
                    className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#17212b]/90 px-3.5 py-1 text-xs font-medium text-sky-300 shadow-sm transition-colors hover:bg-[#1e2d3b] disabled:opacity-50"
                  >
                    {loadingNewer ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>Загрузка...</span>
                      </>
                    ) : (
                      <span>Загрузить более новые сообщения</span>
                    )}
                  </button>
                </div>
              )}

              <div ref={endRef} />
            </div>

            {showScrollDownBtn && (
              <button
                type="button"
                data-testid="chat-scroll-to-bottom-btn"
                onClick={() => {
                  setUnreadBelowCount(0);
                  if (hasMoreNewerRef.current) {
                    void reloadLatestMessages();
                  } else {
                    scrollToBottom("smooth");
                  }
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

          <MessageComposer
            ref={composerRef}
            conversationId={conversationId}
            token={token}
            isEmployee={isEmployee}
            canPost={canPost}
            readOnlyReason={readOnlyReason}
            members={members}
            replyTo={replyTo}
            editingMessage={activeEditingMessage}
            sending={sending}
            uploading={uploading}
            uploadProgress={uploadProgress}
            scheduling={scheduling}
            scheduledCount={scheduledMessages.length}
            onCancelReply={() => setReplyTo(null)}
            onCancelEdit={() => setEditingMessage(null)}
            onSendMessage={handleSendMessage}
            onSaveEdit={handleSaveEdit}
            onSelectMediaItem={handleSelectMediaItem}
            onSendVoice={handleSendVoice}
            onQueueFiles={handleQueueFiles}
            onOpenScheduleModal={(currentText) => setScheduleModalPreview(currentText)}
            onOpenScheduledDrawer={() => setScheduledDrawerOpen(true)}
            onOpenPollModal={() => setPollModalOpen(true)}
            onRequestEditLastOwn={handleRequestEditLastOwn}
            onComposerError={setError}
            loadMediaLibrary={loadMediaLibrary}
            onUploadMediaLibraryItem={isEmployee ? handleUploadMediaLibraryItem : undefined}
          />
        </div>

        {/* Shared Media / Files / Links Drawer */}
        <SharedMediaDrawer
          open={sharedMediaOpen}
          onClose={() => setSharedMediaOpen(false)}
          conversationId={conversationId}
          token={token}
          onOpenLightbox={setLightboxAtt}
          onJumpToMessage={(id) => void jumpToMessage(id)}
        />
      </div>

      {/* Telegram Attachment Composer Modal */}
      {pendingFiles.length > 0 && (
        <AttachmentComposerModal
          files={pendingFiles}
          initialCaption={attachmentCaptionSeed}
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

      {/* Create Poll Modal */}
      <CreatePollModal
        open={pollModalOpen}
        onClose={() => setPollModalOpen(false)}
        onCreatePoll={handleCreatePoll}
      />

      {/* Forward Message Modal */}
      <ForwardModal
        open={forwardMessagesTarget.length > 0}
        onClose={() => setForwardMessagesTarget([])}
        token={token}
        sourceConversationId={conversationId}
        messagesToForward={forwardMessagesTarget}
        conversations={conversations}
        currentUserRole={currentUserRole}
      />

      {/* Delete Message Confirmation Dialog */}
      {deleteConfirmMessage && (
        <div
          data-testid="delete-confirm-dialog"
          onClick={() => {
            if (!deletingMessage) setDeleteConfirmMessage(null);
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            ref={deleteDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Удалить сообщение?"
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-sm overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-red-300">
                <Trash2 className="h-4 w-4" />
                <span>Удалить сообщение?</span>
              </div>
              <button
                type="button"
                disabled={deletingMessage}
                onClick={() => setDeleteConfirmMessage(null)}
                aria-label="Закрыть"
                className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-4 p-4">
              <p className="text-xs text-slate-300">
                Сообщение будет удалено для всех участников этого чата.
              </p>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={deletingMessage}
                  onClick={() => setDeleteConfirmMessage(null)}
                  className="rounded-xl border border-white/10 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-white/[0.06] disabled:opacity-40"
                >
                  Отмена
                </button>
                <button
                  type="button"
                  data-testid="confirm-delete-message-btn"
                  disabled={deletingMessage}
                  onClick={() => void handleConfirmDelete()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-red-500 disabled:opacity-40"
                >
                  {deletingMessage && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Удалить
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Pin Scope Dialog (For Everyone vs For Myself) */}
      {pinDialogMessage && (
        <div
          data-testid="pin-scope-dialog"
          onClick={() => setPinDialogMessage(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
        >
          <div
            ref={pinDialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Закрепление сообщения"
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-sm overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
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
            ref={pinnedDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Закреплённые сообщения"
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop flex max-h-[82vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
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
                          void jumpToMessage(pm.id);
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
      {scheduleModalPreview && scheduleModalPreview.trim().length > 0 && (
        <ScheduleMessageModal
          messagePreview={scheduleModalPreview.trim()}
          submitting={scheduling}
          onClose={() => {
            if (!scheduling) setScheduleModalPreview(null);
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
            ref={scheduledDrawerRef}
            role="dialog"
            aria-modal="true"
            aria-label="Отложенные сообщения"
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop flex max-h-[82vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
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
            ref={lightboxRef}
            role="dialog"
            aria-modal="true"
            aria-label={lightboxAtt.fileName}
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop flex max-h-full max-w-5xl flex-col items-center gap-3"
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
