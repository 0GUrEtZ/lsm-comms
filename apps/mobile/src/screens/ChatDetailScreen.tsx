import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Clipboard,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from "expo-audio";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import { Ionicons } from "@expo/vector-icons";
import type { Socket } from "socket.io-client";
import { buildAuthAssetUrl, mobileApi } from "../api";
import {
  downsampleWaveform,
  flushChatDrafts,
  formatDurationClock,
  formatFileSize,
  formatLastSeenLabel,
  formatMobilePreview,
  getChatDraft,
  parseMediaContent,
  setChatDraft,
} from "../chatUtils";
import { MobileChatInfoModal } from "../components/MobileChatInfoModal";
import { MobileForwardModal } from "../components/MobileForwardModal";
import { MobileImageLightbox } from "../components/MobileImageLightbox";
import { MobileLinkPreviews, MobileMarkdownText } from "../components/MobileMarkdownText";
import { MobilePollCard } from "../components/MobilePollCard";
import { MobilePollCreatorModal } from "../components/MobilePollCreatorModal";
import {
  MobileVoicePlayer,
  pauseActiveMobileVoicePlayer,
} from "../components/MobileVoicePlayer";
import { joinMobileConversationRoom } from "../socket";
import { COLORS, formatShortTime, getAvatarColor, getInitials } from "../theme";
import type {
  ChatMessageDTO,
  ConversationReadEventDTO,
  ConversationSummaryDTO,
  ConversationTypingEventDTO,
  PinScope,
  PollDTO,
  UserPresenceDTO,
  UserRole,
} from "../types";

interface ChatDetailScreenProps {
  serverUrl: string;
  token: string;
  currentUserId: string;
  currentUserRole?: UserRole;
  conversation: ConversationSummaryDTO;
  conversations?: ConversationSummaryDTO[];
  presenceMap?: Record<string, UserPresenceDTO>;
  socket: Socket | null;
  initialJumpMessageId?: string | null;
  onJumpHandled?: () => void;
  onConversationUpdated?: (conv: ConversationSummaryDTO) => void;
  onLeftConversation?: (conversationId: string) => void;
  onBack: () => void;
  onStartDirectCall?: (conversationId: string, withVideo: boolean) => void;
}

const QUICK_REACTIONS = ["👍", "❤️", "🔥", "😂", "🤡"];
const EXTRA_REACTIONS = ["👏", "👀", "🎉", "😮", "😢", "🙏", "💯", "🚀"];

const VOICE_RECORDING_OPTIONS = {
  ...RecordingPresets.HIGH_QUALITY,
  numberOfChannels: 1,
  bitRate: 64000,
  isMeteringEnabled: true,
};

function mergeFetchedMessages(
  fetched: ChatMessageDTO[],
  prev: ChatMessageDTO[],
): ChatMessageDTO[] {
  if (prev.length === 0) return fetched;
  const byId = new Map(prev.map((m) => [m.id, m]));
  for (const m of fetched) byId.set(m.id, m);
  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
}

function normalizePollForUser(
  incoming: PollDTO,
  currentUserId: string,
  previousPoll?: PollDTO | null,
): PollDTO {
  return {
    ...incoming,
    options: incoming.options.map((opt) => {
      if (Array.isArray(opt.voterIds)) {
        return { ...opt, votedByMe: opt.voterIds.includes(currentUserId) };
      }
      const prevOpt = previousPoll?.options.find((o) => o.id === opt.id);
      return { ...opt, votedByMe: prevOpt?.votedByMe ?? opt.votedByMe };
    }),
  };
}

export function ChatDetailScreen({
  serverUrl,
  token,
  currentUserId,
  currentUserRole,
  conversation,
  conversations = [],
  presenceMap = {},
  socket,
  initialJumpMessageId = null,
  onJumpHandled,
  onConversationUpdated,
  onLeftConversation,
  onBack,
  onStartDirectCall,
}: ChatDetailScreenProps) {
  const insets = useSafeAreaInsets();
  const [messages, setMessages] = useState<ChatMessageDTO[]>([]);
  const [serverPinnedMessages, setServerPinnedMessages] = useState<ChatMessageDTO[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState(false);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [hasMoreNewer, setHasMoreNewer] = useState(false);
  const [newerCursor, setNewerCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);

  const [text, setText] = useState(() => getChatDraft(conversation.id));
  const [replyTo, setReplyTo] = useState<ChatMessageDTO | null>(null);
  const [editingMessage, setEditingMessage] = useState<ChatMessageDTO | null>(null);
  const [menuMessage, setMenuMessage] = useState<ChatMessageDTO | null>(null);
  const [moreReactionsOpen, setMoreReactionsOpen] = useState(false);
  const [pinnedModalOpen, setPinnedModalOpen] = useState(false);
  const [forwardMessage, setForwardMessage] = useState<ChatMessageDTO | null>(null);
  const [forwarding, setForwarding] = useState(false);
  const [pollCreatorOpen, setPollCreatorOpen] = useState(false);
  const [creatingPoll, setCreatingPoll] = useState(false);
  const [votingPollId, setVotingPollId] = useState<string | null>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [chatInfoOpen, setChatInfoOpen] = useState(false);
  const [lightboxState, setLightboxState] = useState<{ url: string; fileName: string } | null>(
    null,
  );

  // Search inside chat
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<ChatMessageDTO[]>([]);
  const [searching, setSearching] = useState(false);

  // Realtime typing & read receipts
  const [typingUsers, setTypingUsers] = useState<Record<string, string>>({});
  const [peerLastReadAt, setPeerLastReadAt] = useState<string | null>(
    conversation.peerLastReadAt ?? null,
  );
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Voice recording state
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [recordingElapsedSec, setRecordingElapsedSec] = useState(0);
  const [liveMeterBars, setLiveMeterBars] = useState<number[]>([]);
  const recorder = useAudioRecorder(VOICE_RECORDING_OPTIONS);
  const recorderState = useAudioRecorderState(recorder, 120);

  const listRef = useRef<FlatList<ChatMessageDTO>>(null);
  const isNearBottomRef = useRef(true);
  const initialScrollDoneRef = useRef(false);
  const suppressAutoScrollRef = useRef(false);
  const hasMoreNewerRef = useRef(false);
  hasMoreNewerRef.current = hasMoreNewer;

  const initialJumpRef = useRef(initialJumpMessageId);
  initialJumpRef.current = initialJumpMessageId;
  const convUnreadRef = useRef({
    unreadCount: conversation.unreadCount,
    markedUnread: Boolean(conversation.markedUnread),
  });
  convUnreadRef.current = {
    unreadCount: conversation.unreadCount,
    markedUnread: Boolean(conversation.markedUnread),
  };

  const appStateRef = useRef(AppState.currentState);
  const activeConvIdRef = useRef(conversation.id);
  const loadSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const typingExpireTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const typingEmitLastRef = useRef(0);
  const typingStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceSamplesRef = useRef<number[]>([]);
  const voiceStartMsRef = useRef(0);
  const voiceCancelOnUnmountRef = useRef(false);

  const canPost =
    conversation.myRole !== "readonly" &&
    !(
      conversation.type === "channel" &&
      conversation.isBroadcast &&
      conversation.myRole !== "owner" &&
      conversation.myRole !== "admin" &&
      currentUserRole !== "admin"
    );
  const canManageMessages =
    conversation.myRole === "owner" ||
    conversation.myRole === "admin" ||
    currentUserRole === "admin";
  const canDirectCall =
    (conversation.type === "dm" || conversation.type === "group") && Boolean(onStartDirectCall);

  const peerUserId = conversation.peerUserId ?? conversation.peerUser?.id ?? null;
  const peerPresence = peerUserId ? presenceMap[peerUserId] : undefined;

  useEffect(() => {
    setPeerLastReadAt((prev) => {
      const incoming = conversation.peerLastReadAt ?? null;
      if (!incoming) return prev;
      if (!prev || Date.parse(incoming) >= Date.parse(prev)) return incoming;
      return prev;
    });
  }, [conversation.id, conversation.peerLastReadAt]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      appStateRef.current = nextState;
      if (
        nextState === "active" &&
        isNearBottomRef.current &&
        !hasMoreNewerRef.current &&
        unreadBelowCount > 0
      ) {
        setUnreadBelowCount(0);
        void mobileApi.markConversationRead(serverUrl, token, activeConvIdRef.current).catch(() => {});
      }
    });
    return () => sub.remove();
  }, [serverUrl, token, unreadBelowCount]);

  // Cancel any in-flight recording cleanly if component unmounts or conversation changes
  const cleanupActiveRecording = useCallback(async () => {
    voiceCancelOnUnmountRef.current = false;
    setRecordingVoice(false);
    setRecordingElapsedSec(0);
    setLiveMeterBars([]);
    voiceSamplesRef.current = [];
    try {
      if (recorder.isRecording) {
        await recorder.stop();
      }
      const uri = recorder.uri;
      if (uri) {
        const f = new File(uri);
        if (f.exists) f.delete();
      }
    } catch {
      // ignore
    }
    try {
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });
    } catch {
      // ignore
    }
  }, [recorder]);

  // Reset per-conversation UI state and cancel in-flight async loads when conversation.id changes
  useEffect(() => {
    activeConvIdRef.current = conversation.id;
    loadSeqRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;

    for (const timer of typingExpireTimersRef.current.values()) {
      clearTimeout(timer);
    }
    typingExpireTimersRef.current.clear();

    if (typingStopTimerRef.current) {
      clearTimeout(typingStopTimerRef.current);
      typingStopTimerRef.current = null;
    }
    typingEmitLastRef.current = 0;

    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }

    if (voiceCancelOnUnmountRef.current) {
      void cleanupActiveRecording();
    }

    setMessages([]);
    setServerPinnedMessages([]);
    setHasMoreOlder(false);
    setOlderCursor(null);
    setHasMoreNewer(false);
    setNewerCursor(null);
    setReplyTo(null);
    setEditingMessage(null);
    setMenuMessage(null);
    setMoreReactionsOpen(false);
    setPinnedModalOpen(false);
    setForwardMessage(null);
    setPollCreatorOpen(false);
    setAttachMenuOpen(false);
    setChatInfoOpen(false);
    setLightboxState(null);
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResults([]);
    setTypingUsers({});
    setPeerLastReadAt(conversation.peerLastReadAt ?? null);
    setUnreadBelowCount(0);
    setHighlightedId(null);
    setError(null);
    setText(getChatDraft(conversation.id));

    initialScrollDoneRef.current = false;
    isNearBottomRef.current = true;
    suppressAutoScrollRef.current = false;
  }, [conversation.id, cleanupActiveRecording]);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (typingStopTimerRef.current) clearTimeout(typingStopTimerRef.current);
      for (const timer of typingExpireTimersRef.current.values()) clearTimeout(timer);
      typingExpireTimersRef.current.clear();
      flushChatDrafts();
      if (voiceCancelOnUnmountRef.current) {
        void cleanupActiveRecording();
      }
    };
  }, [cleanupActiveRecording]);

  // Persist draft unless editing an existing message
  const draftConvIdRef = useRef(conversation.id);
  useEffect(() => {
    if (draftConvIdRef.current !== conversation.id) {
      draftConvIdRef.current = conversation.id;
      return;
    }
    if (!editingMessage) {
      setChatDraft(conversation.id, text);
    }
  }, [conversation.id, text, editingMessage]);

  // Update voice recording timer & metering waveform
  useEffect(() => {
    if (!recordingVoice) return;
    const elapsedMs = Math.max(recorderState.durationMillis || 0, Date.now() - voiceStartMsRef.current);
    setRecordingElapsedSec(Math.floor(elapsedMs / 1000));
    const db = typeof recorderState.metering === "number" ? recorderState.metering : -42;
    const norm = Math.max(10, Math.min(100, Math.round(((db + 55) / 55) * 100)));
    voiceSamplesRef.current.push(norm);
    setLiveMeterBars((prev) => [...prev.slice(-21), norm]);
  }, [recordingVoice, recorderState.durationMillis, recorderState.metering]);

  const triggerHighlight = useCallback((messageId: string) => {
    setHighlightedId(messageId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedId((cur) => (cur === messageId ? null : cur));
    }, 2200);
  }, []);

  const refreshPinnedFromServer = useCallback(
    async (convId: string, signal?: AbortSignal) => {
      try {
        const res = await mobileApi.listMessages(serverUrl, token, convId, {
          pinnedOnly: true,
          limit: 100,
          signal,
        });
        if (signal?.aborted || activeConvIdRef.current !== convId) return;
        setServerPinnedMessages(res.messages);
      } catch {
        // non-fatal
      }
    },
    [serverUrl, token],
  );

  const loadMessages = useCallback(async () => {
    const convId = conversation.id;
    const seq = ++loadSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      const [res] = await Promise.all([
        mobileApi.listMessages(serverUrl, token, convId, {
          limit: 100,
          signal: controller.signal,
        }),
        refreshPinnedFromServer(convId, controller.signal),
      ]);
      if (
        controller.signal.aborted ||
        loadSeqRef.current !== seq ||
        activeConvIdRef.current !== convId
      ) {
        return;
      }
      setMessages(res.messages);
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      setHasMoreNewer(false);
      setNewerCursor(null);
      setUnreadBelowCount(0);

      const latest = res.messages[res.messages.length - 1];
      const hasUnreadToAck =
        convUnreadRef.current.unreadCount > 0 ||
        convUnreadRef.current.markedUnread ||
        Boolean(latest && latest.senderId !== currentUserId);
      if (!initialJumpRef.current && appStateRef.current === "active" && hasUnreadToAck) {
        void mobileApi.markConversationRead(serverUrl, token, convId).catch(() => {});
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        loadSeqRef.current !== seq ||
        activeConvIdRef.current !== convId
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : "Не удалось загрузить сообщения");
    } finally {
      if (
        !controller.signal.aborted &&
        loadSeqRef.current === seq &&
        activeConvIdRef.current === convId
      ) {
        setLoading(false);
      }
    }
  }, [serverUrl, token, conversation.id, currentUserId, refreshPinnedFromServer]);

  useEffect(() => {
    void loadMessages();
  }, [loadMessages]);

  const scrollToMessageIndex = useCallback((index: number, listLength: number) => {
    if (index < 0 || index >= listLength) return;
    suppressAutoScrollRef.current = true;
    setTimeout(() => {
      try {
        listRef.current?.scrollToIndex({
          index,
          animated: true,
          viewPosition: 0.4,
        });
      } catch {
        // handled by onScrollToIndexFailed
      }
      setTimeout(() => {
        suppressAutoScrollRef.current = false;
      }, 450);
    }, 80);
  }, []);

  const jumpToMessage = useCallback(
    async (targetMessageId: string) => {
      const convId = conversation.id;
      const existingIdx = messages.findIndex((m) => m.id === targetMessageId);
      if (existingIdx !== -1) {
        scrollToMessageIndex(existingIdx, messages.length);
        triggerHighlight(targetMessageId);
        return;
      }

      const seq = ++loadSeqRef.current;
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;

      try {
        const res = await mobileApi.listMessagesAround(
          serverUrl,
          token,
          convId,
          targetMessageId,
          { signal: controller.signal },
        );
        if (
          controller.signal.aborted ||
          loadSeqRef.current !== seq ||
          activeConvIdRef.current !== convId
        ) {
          return;
        }
        suppressAutoScrollRef.current = true;
        initialScrollDoneRef.current = true;
        isNearBottomRef.current = !res.hasMoreNewer;
        setMessages(res.messages);
        setHasMoreOlder(res.hasMoreOlder);
        setOlderCursor(res.olderCursor);
        setHasMoreNewer(res.hasMoreNewer);
        setNewerCursor(res.newerCursor);

        const targetIdx = res.messages.findIndex((m) => m.id === res.anchorMessageId);
        if (targetIdx !== -1) {
          scrollToMessageIndex(targetIdx, res.messages.length);
          triggerHighlight(res.anchorMessageId);
        }
      } catch (err) {
        if (!controller.signal.aborted && activeConvIdRef.current === convId) {
          setError(err instanceof Error ? err.message : "Сообщение не найдено в истории");
        }
      }
    },
    [conversation.id, messages, scrollToMessageIndex, serverUrl, token, triggerHighlight],
  );

  // Handle jump-to-message from global search once initial messages finish loading
  useEffect(() => {
    if (!initialJumpMessageId || loading) return;
    const targetId = initialJumpMessageId;
    onJumpHandled?.();
    void jumpToMessage(targetId);
  }, [initialJumpMessageId, loading, jumpToMessage, onJumpHandled]);

  const handleLoadOlder = useCallback(async () => {
    const convId = conversation.id;
    if (!hasMoreOlder || !olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    suppressAutoScrollRef.current = true;
    try {
      const res = await mobileApi.listMessages(serverUrl, token, convId, {
        before: olderCursor,
        limit: 100,
      });
      if (activeConvIdRef.current !== convId) return;
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      if (res.messages.length > 0) {
        setMessages((prev) => {
          const existing = new Set(prev.map((m) => m.id));
          const older = res.messages.filter((m) => !existing.has(m.id));
          return [...older, ...prev];
        });
      }
    } catch {
      // non-fatal
    } finally {
      if (activeConvIdRef.current === convId) {
        setLoadingOlder(false);
        setTimeout(() => {
          suppressAutoScrollRef.current = false;
        }, 250);
      }
    }
  }, [conversation.id, hasMoreOlder, loadingOlder, olderCursor, serverUrl, token]);

  const handleLoadNewer = useCallback(async () => {
    const convId = conversation.id;
    if (!hasMoreNewer || !newerCursor || loadingNewer) return;
    setLoadingNewer(true);
    suppressAutoScrollRef.current = true;
    try {
      const res = await mobileApi.listMessages(serverUrl, token, convId, {
        after: newerCursor,
        limit: 100,
      });
      if (activeConvIdRef.current !== convId) return;
      setHasMoreNewer(Boolean(res.hasMore));
      setNewerCursor(res.nextCursor ?? null);
      if (res.messages.length > 0) {
        setMessages((prev) => mergeFetchedMessages(res.messages, prev));
      }
      if (!res.hasMore && appStateRef.current === "active") {
        setUnreadBelowCount(0);
        void mobileApi.markConversationRead(serverUrl, token, convId).catch(() => {});
      }
    } catch {
      // non-fatal
    } finally {
      if (activeConvIdRef.current === convId) {
        setLoadingNewer(false);
        setTimeout(() => {
          suppressAutoScrollRef.current = false;
        }, 250);
      }
    }
  }, [conversation.id, hasMoreNewer, loadingNewer, newerCursor, serverUrl, token]);

  const handleJumpToLatest = useCallback(async () => {
    const convId = conversation.id;
    setUnreadBelowCount(0);
    if (!hasMoreNewer) {
      isNearBottomRef.current = true;
      listRef.current?.scrollToEnd({ animated: true });
      if (appStateRef.current === "active") {
        void mobileApi.markConversationRead(serverUrl, token, convId).catch(() => {});
      }
      return;
    }
    try {
      const res = await mobileApi.listMessages(serverUrl, token, convId, { limit: 100 });
      if (activeConvIdRef.current !== convId) return;
      setMessages(res.messages);
      setHasMoreOlder(Boolean(res.hasMore));
      setOlderCursor(res.nextCursor ?? null);
      setHasMoreNewer(false);
      setNewerCursor(null);
      isNearBottomRef.current = true;
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      if (appStateRef.current === "active") {
        void mobileApi.markConversationRead(serverUrl, token, convId).catch(() => {});
      }
    } catch {
      // ignore
    }
  }, [conversation.id, hasMoreNewer, serverUrl, token]);

  // Socket subscriptions for current conversation
  useEffect(() => {
    if (!socket) return;
    const convId = conversation.id;
    const leaveRoom = joinMobileConversationRoom(socket, convId);

    const onConnect = () => {
      if (hasMoreNewerRef.current) return;
      void mobileApi
        .listMessages(serverUrl, token, convId, { limit: 100 })
        .then((res) => {
          if (activeConvIdRef.current !== convId) return;
          setMessages((prev) => mergeFetchedMessages(res.messages, prev));
        })
        .catch(() => {});
    };

    const onNew = (msg: ChatMessageDTO) => {
      if (msg.conversationId !== convId) return;

      if (msg.senderId) {
        const timer = typingExpireTimersRef.current.get(msg.senderId);
        if (timer) {
          clearTimeout(timer);
          typingExpireTimersRef.current.delete(msg.senderId);
        }
        setTypingUsers((prev) => {
          if (!(msg.senderId! in prev)) return prev;
          const next = { ...prev };
          delete next[msg.senderId!];
          return next;
        });
      }

      if (hasMoreNewerRef.current) {
        if (msg.senderId !== currentUserId) {
          setUnreadBelowCount((c) => c + 1);
        }
        return;
      }

      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      if (isNearBottomRef.current) {
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 60);
      } else if (msg.senderId !== currentUserId) {
        setUnreadBelowCount((c) => c + 1);
      }

      const isFromOther = msg.senderId !== currentUserId;
      if (
        isFromOther &&
        isNearBottomRef.current &&
        !hasMoreNewerRef.current &&
        appStateRef.current === "active"
      ) {
        void mobileApi.markConversationRead(serverUrl, token, convId).catch(() => {});
      }
    };

    const onUpdated = (updatedMsg: ChatMessageDTO) => {
      if (updatedMsg.conversationId !== convId) return;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== updatedMsg.id) return m;
          const normalizedReactions = (updatedMsg.reactions ?? m.reactions ?? []).map((r) => ({
            ...r,
            reactedByMe: Array.isArray(r.userIds)
              ? r.userIds.includes(currentUserId)
              : r.reactedByMe,
          }));
          return {
            ...updatedMsg,
            personalPinnedAt: m.personalPinnedAt ?? updatedMsg.personalPinnedAt ?? null,
            poll:
              updatedMsg.poll && m.poll
                ? normalizePollForUser(updatedMsg.poll, currentUserId, m.poll)
                : updatedMsg.poll,
            reactions: normalizedReactions,
          };
        }),
      );
      setServerPinnedMessages((prev) =>
        prev.map((m) =>
          m.id === updatedMsg.id
            ? { ...m, ...updatedMsg, personalPinnedAt: m.personalPinnedAt }
            : m,
        ),
      );
    };

    const onDeleted = (payload: {
      conversationId: string;
      messageId: string;
      deletedAt: string;
    }) => {
      if (payload.conversationId !== convId) return;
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
                pinnedAt: null,
                personalPinnedAt: null,
              }
            : m,
        ),
      );
      setServerPinnedMessages((prev) => prev.filter((m) => m.id !== payload.messageId));
      setReplyTo((prev) => (prev?.id === payload.messageId ? null : prev));
      setEditingMessage((prev) => (prev?.id === payload.messageId ? null : prev));
    };

    const onReaction = (payload: {
      conversationId: string;
      messageId: string;
      reactions: ChatMessageDTO["reactions"];
    }) => {
      if (payload.conversationId !== convId) return;
      const normalized = (payload.reactions ?? []).map((r) => ({
        ...r,
        reactedByMe: Array.isArray(r.userIds)
          ? r.userIds.includes(currentUserId)
          : r.reactedByMe,
      }));
      setMessages((prev) =>
        prev.map((m) =>
          m.id === payload.messageId ? { ...m, reactions: normalized } : m,
        ),
      );
    };

    const onPinned = (payload: {
      conversationId: string;
      messageId: string;
      pinnedAt: string | null;
      scope?: PinScope;
    }) => {
      if (payload.conversationId !== convId) return;
      const scope = payload.scope ?? "all";
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== payload.messageId) return m;
          return scope === "self"
            ? { ...m, personalPinnedAt: payload.pinnedAt }
            : { ...m, pinnedAt: payload.pinnedAt };
        }),
      );
      void refreshPinnedFromServer(convId);
    };

    const onPollUpdated = (payload: { conversationId: string; poll: PollDTO }) => {
      if (payload.conversationId !== convId) return;
      setMessages((prev) =>
        prev.map((m) => {
          if (!m.poll || m.poll.id !== payload.poll.id) return m;
          return {
            ...m,
            poll: normalizePollForUser(payload.poll, currentUserId, m.poll),
          };
        }),
      );
    };

    const onTyping = (payload: ConversationTypingEventDTO) => {
      if (payload.conversationId !== convId || payload.userId === currentUserId) return;
      const prevTimer = typingExpireTimersRef.current.get(payload.userId);
      if (prevTimer) {
        clearTimeout(prevTimer);
        typingExpireTimersRef.current.delete(payload.userId);
      }

      if (!payload.isTyping) {
        setTypingUsers((prev) => {
          if (!(payload.userId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.userId];
          return next;
        });
        return;
      }

      setTypingUsers((prev) => ({
        ...prev,
        [payload.userId]: payload.displayName,
      }));
      const timer = setTimeout(() => {
        typingExpireTimersRef.current.delete(payload.userId);
        setTypingUsers((prev) => {
          if (!(payload.userId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.userId];
          return next;
        });
      }, 5000);
      typingExpireTimersRef.current.set(payload.userId, timer);
    };

    const onRead = (payload: ConversationReadEventDTO) => {
      if (payload.conversationId !== convId || payload.userId === currentUserId) return;
      setPeerLastReadAt((prev) => {
        if (!prev || Date.parse(payload.lastReadAt) >= Date.parse(prev)) {
          return payload.lastReadAt;
        }
        return prev;
      });
    };

    socket.on("connect", onConnect);
    socket.on("message:new", onNew);
    socket.on("message:updated", onUpdated);
    socket.on("message:deleted", onDeleted);
    socket.on("message:reaction", onReaction);
    socket.on("message:pinned", onPinned);
    socket.on("poll:updated", onPollUpdated);
    socket.on("conversation:typing", onTyping);
    socket.on("conversation:read", onRead);

    return () => {
      if (socket.connected) {
        socket.emit("typing:stop", { conversationId: convId });
      }
      leaveRoom();
      socket.off("connect", onConnect);
      socket.off("message:new", onNew);
      socket.off("message:updated", onUpdated);
      socket.off("message:deleted", onDeleted);
      socket.off("message:reaction", onReaction);
      socket.off("message:pinned", onPinned);
      socket.off("poll:updated", onPollUpdated);
      socket.off("conversation:typing", onTyping);
      socket.off("conversation:read", onRead);
    };
  }, [socket, conversation.id, currentUserId, serverUrl, token, refreshPinnedFromServer]);

  // Merged pinned list (includes older pinned messages returned by server)
  const pinnedMessages = useMemo(() => {
    const byId = new Map<string, ChatMessageDTO>();
    for (const m of serverPinnedMessages) {
      if (!m.deletedAt && (m.pinnedAt || m.personalPinnedAt)) {
        byId.set(m.id, m);
      }
    }
    for (const m of messages) {
      if (m.deletedAt) {
        byId.delete(m.id);
      } else if (m.pinnedAt || m.personalPinnedAt) {
        byId.set(m.id, m);
      } else {
        byId.delete(m.id);
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
    );
  }, [messages, serverPinnedMessages]);

  // Debounced in-chat search
  useEffect(() => {
    if (!searchOpen) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    const convId = conversation.id;
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void mobileApi
        .listMessages(serverUrl, token, convId, { q, limit: 50, signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted && activeConvIdRef.current === convId) {
            setSearchResults(res.messages);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted && activeConvIdRef.current === convId) {
            setSearching(false);
          }
        });
    }, 280);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchOpen, searchQuery, conversation.id, serverUrl, token]);

  const emitTypingChange = useCallback(
    (nextText: string) => {
      if (!socket || !socket.connected || !canPost || editingMessage) return;
      const convId = conversation.id;
      if (!nextText.trim()) {
        if (typingStopTimerRef.current) {
          clearTimeout(typingStopTimerRef.current);
          typingStopTimerRef.current = null;
        }
        typingEmitLastRef.current = 0;
        socket.emit("typing:stop", { conversationId: convId });
        return;
      }

      const now = Date.now();
      if (now - typingEmitLastRef.current >= 1400) {
        typingEmitLastRef.current = now;
        socket.emit("typing:start", { conversationId: convId });
      }
      if (typingStopTimerRef.current) clearTimeout(typingStopTimerRef.current);
      typingStopTimerRef.current = setTimeout(() => {
        typingStopTimerRef.current = null;
        typingEmitLastRef.current = 0;
        if (socket.connected) {
          socket.emit("typing:stop", { conversationId: convId });
        }
      }, 2500);
    },
    [socket, canPost, editingMessage, conversation.id],
  );

  const handleChangeComposerText = (next: string) => {
    setText(next);
    emitTypingChange(next);
  };

  const stopTypingImmediately = useCallback(() => {
    if (typingStopTimerRef.current) {
      clearTimeout(typingStopTimerRef.current);
      typingStopTimerRef.current = null;
    }
    typingEmitLastRef.current = 0;
    if (socket?.connected) {
      socket.emit("typing:stop", { conversationId: conversation.id });
    }
  }, [socket, conversation.id]);

  const handleSend = async () => {
    const content = text.trim();
    if (!content || sending || !canPost) return;
    const convId = conversation.id;
    setSending(true);
    setError(null);
    stopTypingImmediately();

    try {
      if (editingMessage) {
        const targetId = editingMessage.id;
        const res = await mobileApi.editMessage(serverUrl, token, convId, targetId, content);
        if (activeConvIdRef.current !== convId) return;
        setMessages((prev) =>
          prev.map((m) => (m.id === targetId ? { ...m, ...res.message } : m)),
        );
        setEditingMessage(null);
        setText(getChatDraft(convId));
      } else {
        const replyId = replyTo?.id;
        const res = await mobileApi.sendMessage(serverUrl, token, convId, {
          content,
          replyToId: replyId,
        });
        if (activeConvIdRef.current !== convId) return;
        if (hasMoreNewerRef.current) {
          await handleJumpToLatest();
        } else {
          setMessages((prev) =>
            prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
          );
          setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
        }
        setText("");
        setChatDraft(convId, "");
        setReplyTo(null);
        flushChatDrafts();
      }
    } catch (err) {
      if (activeConvIdRef.current === convId) {
        setError(
          err instanceof Error
            ? err.message
            : editingMessage
              ? "Не удалось отредактировать сообщение"
              : "Не удалось отправить сообщение",
        );
      }
    } finally {
      if (activeConvIdRef.current === convId) {
        setSending(false);
      }
    }
  };

  const handlePickImage = async () => {
    if (!canPost || sending || recordingVoice) return;
    setAttachMenuOpen(false);
    const convId = conversation.id;
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        setError("Нет доступа к галерее");
        return;
      }
      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ["images", "videos"],
        allowsMultipleSelection: true,
        selectionLimit: 10,
        quality: 0.85,
      });
      if (picked.canceled || !picked.assets || picked.assets.length === 0) return;
      if (activeConvIdRef.current !== convId) return;

      const replyId = replyTo?.id;
      const caption = text.trim() || undefined;
      const files = picked.assets.map((asset, idx) => ({
        uri: asset.uri,
        name:
          asset.fileName ||
          `${asset.type === "video" ? "video" : "photo"}-${Date.now()}-${idx}.${asset.type === "video" ? "mp4" : "jpg"}`,
        type: asset.mimeType || (asset.type === "video" ? "video/mp4" : "image/jpeg"),
      }));

      setSending(true);
      setError(null);
      stopTypingImmediately();

      const res = await mobileApi.uploadAttachment(serverUrl, token, convId, files, {
        caption,
        replyToId: replyId,
      });
      if (activeConvIdRef.current !== convId) return;

      if (hasMoreNewerRef.current) {
        await handleJumpToLatest();
      } else {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      }
      setText("");
      setChatDraft(convId, "");
      setReplyTo(null);
      flushChatDrafts();
    } catch (err) {
      if (activeConvIdRef.current === convId) {
        setError(err instanceof Error ? err.message : "Не удалось загрузить вложение");
      }
    } finally {
      if (activeConvIdRef.current === convId) {
        setSending(false);
      }
    }
  };

  const handlePickFile = async () => {
    if (!canPost || sending || recordingVoice) return;
    setAttachMenuOpen(false);
    const convId = conversation.id;
    try {
      const picked = await File.pickFileAsync({ multipleFiles: true });
      if (picked.canceled || !picked.result || picked.result.length === 0) return;
      if (activeConvIdRef.current !== convId) return;

      const replyId = replyTo?.id;
      const caption = text.trim() || undefined;
      const files = picked.result.slice(0, 10).map((f) => ({
        uri: f.uri,
        name: f.name || `file-${Date.now()}`,
        type: f.type || "application/octet-stream",
      }));

      setSending(true);
      setError(null);
      stopTypingImmediately();

      const res = await mobileApi.uploadAttachment(serverUrl, token, convId, files, {
        caption,
        replyToId: replyId,
      });
      if (activeConvIdRef.current !== convId) return;

      if (hasMoreNewerRef.current) {
        await handleJumpToLatest();
      } else {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      }
      setText("");
      setChatDraft(convId, "");
      setReplyTo(null);
      flushChatDrafts();
    } catch (err) {
      if (activeConvIdRef.current === convId) {
        setError(err instanceof Error ? err.message : "Не удалось загрузить файл");
      }
    } finally {
      if (activeConvIdRef.current === convId) {
        setSending(false);
      }
    }
  };

  const handleStartVoiceRecord = async () => {
    if (!canPost || sending || recordingVoice || editingMessage) return;
    setError(null);
    pauseActiveMobileVoicePlayer();
    stopTypingImmediately();

    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setError("Нет доступа к микрофону для записи голосового сообщения");
        return;
      }

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });
      await recorder.prepareToRecordAsync();
      voiceSamplesRef.current = [];
      voiceStartMsRef.current = Date.now();
      setLiveMeterBars([]);
      setRecordingElapsedSec(0);
      recorder.record();
      voiceCancelOnUnmountRef.current = true;
      setRecordingVoice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось начать запись голоса");
      await cleanupActiveRecording();
    }
  };

  const handleCancelVoiceRecord = async () => {
    await cleanupActiveRecording();
  };

  const handleSendVoiceRecord = async () => {
    if (!recordingVoice) return;
    const convId = conversation.id;
    const replyId = replyTo?.id;
    const elapsedSec = Math.max(
      1,
      Math.round(
        Math.max(recorderState.durationMillis || 0, Date.now() - voiceStartMsRef.current) / 1000,
      ),
    );
    const waveform = downsampleWaveform(voiceSamplesRef.current, 28);

    voiceCancelOnUnmountRef.current = false;
    setRecordingVoice(false);
    setRecordingElapsedSec(0);
    setLiveMeterBars([]);
    voiceSamplesRef.current = [];

    let recordedUri: string | null = null;
    setSending(true);
    setError(null);
    try {
      await recorder.stop();
      recordedUri = recorder.uri ?? null;
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      }).catch(() => {});

      if (!recordedUri) {
        setError("Не удалось сохранить голосовую запись");
        return;
      }

      const res = await mobileApi.uploadVoiceAttachment(
        serverUrl,
        token,
        convId,
        {
          uri: recordedUri,
          name: `voice-${Date.now()}.m4a`,
          type: "audio/mp4",
        },
        {
          durationSec: elapsedSec,
          waveform,
          replyToId: replyId,
        },
      );

      if (activeConvIdRef.current !== convId) return;
      if (hasMoreNewerRef.current) {
        await handleJumpToLatest();
      } else {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      }
      setReplyTo(null);
    } catch (err) {
      if (activeConvIdRef.current === convId) {
        setError(err instanceof Error ? err.message : "Не удалось отправить голосовое сообщение");
      }
    } finally {
      if (recordedUri) {
        try {
          const f = new File(recordedUri);
          if (f.exists) f.delete();
        } catch {
          // ignore
        }
      }
      if (activeConvIdRef.current === convId) {
        setSending(false);
      }
    }
  };

  const handleReact = async (msg: ChatMessageDTO, emoji: string) => {
    setMenuMessage(null);
    setMoreReactionsOpen(false);
    if (msg.deletedAt) return;
    try {
      const res = await mobileApi.toggleReaction(serverUrl, token, conversation.id, msg.id, emoji);
      setMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, reactions: res.reactions } : m)),
      );
    } catch {
      // Ignore
    }
  };

  const handleTogglePin = async (msg: ChatMessageDTO, scope: PinScope) => {
    setMenuMessage(null);
    setMoreReactionsOpen(false);
    if (msg.deletedAt) return;
    const currentlyPinned =
      scope === "self" ? Boolean(msg.personalPinnedAt) : Boolean(msg.pinnedAt);
    try {
      const res = await mobileApi.togglePinMessage(
        serverUrl,
        token,
        conversation.id,
        msg.id,
        !currentlyPinned,
        scope,
      );
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msg.id
            ? {
                ...m,
                pinnedAt: res.pinnedAt,
                personalPinnedAt: res.personalPinnedAt,
              }
            : m,
        ),
      );
      void refreshPinnedFromServer(conversation.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось обновить закрепление");
    }
  };

  const handleStartEdit = (msg: ChatMessageDTO) => {
    setMenuMessage(null);
    setMoreReactionsOpen(false);
    setReplyTo(null);
    setEditingMessage(msg);
    setText(msg.content);
  };

  const handleCancelEdit = () => {
    setEditingMessage(null);
    setText(getChatDraft(conversation.id));
  };

  const handleDeleteMessage = (msg: ChatMessageDTO) => {
    setMenuMessage(null);
    setMoreReactionsOpen(false);
    Alert.alert("Удалить сообщение?", "Сообщение будет удалено без возможности восстановления.", [
      { text: "Отмена", style: "cancel" },
      {
        text: "Удалить",
        style: "destructive",
        onPress: () => {
          void (async () => {
            try {
              const res = await mobileApi.deleteMessage(
                serverUrl,
                token,
                conversation.id,
                msg.id,
              );
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === msg.id
                    ? {
                        ...m,
                        content: "",
                        deletedAt: res.deletedAt,
                        attachments: [],
                        linkPreviews: [],
                        poll: null,
                        pinnedAt: null,
                        personalPinnedAt: null,
                      }
                    : m,
                ),
              );
              setServerPinnedMessages((prev) => prev.filter((m) => m.id !== msg.id));
            } catch (err) {
              setError(err instanceof Error ? err.message : "Не удалось удалить сообщение");
            }
          })();
        },
      },
    ]);
  };

  const handleCreatePoll = async (payload: {
    question: string;
    options: string[];
    allowMultiple: boolean;
    isAnonymous: boolean;
  }) => {
    const convId = conversation.id;
    setCreatingPoll(true);
    try {
      const res = await mobileApi.createPoll(serverUrl, token, convId, payload);
      if (activeConvIdRef.current !== convId) return;
      if (hasMoreNewerRef.current) {
        await handleJumpToLatest();
      } else {
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message],
        );
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      }
      setPollCreatorOpen(false);
    } finally {
      if (activeConvIdRef.current === convId) {
        setCreatingPoll(false);
      }
    }
  };

  const handleVotePoll = async (
    poll: PollDTO,
    optionId: string,
    currentlyVoted: boolean,
  ) => {
    if (votingPollId === poll.id || poll.closedAt) return;
    setVotingPollId(poll.id);
    try {
      const optionIds = poll.allowMultiple
        ? [optionId]
        : currentlyVoted
          ? []
          : [optionId];
      const res = await mobileApi.votePoll(serverUrl, token, poll.id, optionIds);
      if (res.poll) {
        setMessages((prev) =>
          prev.map((m) => (m.poll?.id === poll.id ? { ...m, poll: res.poll } : m)),
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось проголосовать");
    } finally {
      setVotingPollId((cur) => (cur === poll.id ? null : cur));
    }
  };

  const handleForwardSubmit = async (targetConversationIds: string[]) => {
    if (!forwardMessage || forwarding) return;
    setForwarding(true);
    try {
      await mobileApi.forwardMessages(serverUrl, token, conversation.id, {
        messageIds: [forwardMessage.id],
        targetConversationIds,
      });
      setForwardMessage(null);
    } finally {
      setForwarding(false);
    }
  };

  const typingNames = Object.values(typingUsers);
  const headerSubtitle = useMemo(() => {
    if (typingNames.length === 1) {
      return { text: `${typingNames[0]} печатает...`, accent: true };
    }
    if (typingNames.length > 1) {
      return { text: `${typingNames.slice(0, 2).join(", ")} печатают...`, accent: true };
    }
    if (conversation.type === "dm") {
      if (peerPresence?.status === "in_call") {
        return { text: "в звонке", accent: true };
      }
      if (peerPresence?.status === "online") {
        return { text: "в сети", accent: true };
      }
      const lastSeen = formatLastSeenLabel(peerPresence?.status, peerPresence?.lastSeenAt);
      if (lastSeen) {
        return { text: lastSeen, accent: false };
      }
      return {
        text: (conversation.hasExternalMember ?? conversation.hasExternalParticipants)
          ? "Внешний собеседник"
          : "Личный чат",
        accent: false,
      };
    }
    return { text: `${conversation.memberCount} участн.`, accent: false };
  }, [
    typingNames,
    conversation.type,
    conversation.hasExternalMember,
    conversation.hasExternalParticipants,
    conversation.memberCount,
    peerPresence?.status,
    peerPresence?.lastSeenAt,
  ]);

  const forwardCandidates = useMemo(() => {
    if (conversations.some((c) => c.id === conversation.id)) return conversations;
    return [conversation, ...conversations];
  }, [conversations, conversation]);

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={Platform.OS === "ios" ? insets.top : 0}
    >
      {/* Шапка чата */}
      <View style={styles.header}>
        <Pressable testID="chat-back-btn" style={styles.backBtn} onPress={onBack}>
          <Ionicons name="arrow-back" size={22} color={COLORS.text} />
        </Pressable>

        <Pressable style={styles.headerProfileTouch} onPress={() => setChatInfoOpen(true)}>
          <View style={styles.avatarWrap}>
            <View style={[styles.avatar, { backgroundColor: getAvatarColor(conversation.title) }]}>
              <Text style={styles.avatarText}>{getInitials(conversation.title)}</Text>
            </View>
            {conversation.type === "dm" &&
              (peerPresence?.status === "online" || peerPresence?.status === "in_call") && (
                <View
                  style={[
                    styles.presenceDot,
                    peerPresence.status === "in_call"
                      ? styles.presenceDotInCall
                      : styles.presenceDotOnline,
                  ]}
                />
              )}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.title} numberOfLines={1}>
              {conversation.title}
            </Text>
            <Text
              style={[
                styles.subtitle,
                headerSubtitle.accent && {
                  color:
                    peerPresence?.status === "online" && typingNames.length === 0
                      ? COLORS.success
                      : COLORS.primary,
                  fontWeight: "600",
                },
              ]}
              numberOfLines={1}
            >
              {headerSubtitle.text}
            </Text>
          </View>
        </Pressable>

        <View style={styles.headerActions}>
          <Pressable style={styles.headerIconBtn} onPress={() => setSearchOpen((prev) => !prev)}>
            <Ionicons
              name={searchOpen ? "close" : "search"}
              size={18}
              color={searchOpen ? COLORS.primary : COLORS.textMuted}
            />
          </Pressable>
          {canDirectCall && (
            <>
              <Pressable
                testID="chat-audio-call-btn"
                style={styles.callIconBtn}
                onPress={() => onStartDirectCall?.(conversation.id, false)}
              >
                <Ionicons name="call" size={18} color={COLORS.primary} />
              </Pressable>
              <Pressable
                testID="chat-video-call-btn"
                style={styles.callIconBtn}
                onPress={() => onStartDirectCall?.(conversation.id, true)}
              >
                <Ionicons name="videocam" size={18} color={COLORS.primary} />
              </Pressable>
            </>
          )}
          <Pressable style={styles.headerIconBtn} onPress={() => setChatInfoOpen(true)}>
            <Ionicons name="information-circle-outline" size={19} color={COLORS.textMuted} />
          </Pressable>
        </View>
      </View>

      {/* Поиск внутри чата */}
      {searchOpen && (
        <View style={styles.inChatSearchWrap}>
          <View style={styles.inChatSearchRow}>
            <Ionicons name="search" size={15} color={COLORS.textMuted} />
            <TextInput
              style={styles.inChatSearchInput}
              placeholder="Поиск по сообщениям в этом чате..."
              placeholderTextColor={COLORS.textDim}
              value={searchQuery}
              onChangeText={setSearchQuery}
              autoFocus
            />
            {searchQuery.length > 0 && (
              <Pressable onPress={() => setSearchQuery("")}>
                <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
              </Pressable>
            )}
          </View>
          {searchQuery.trim().length > 0 && (
            <View style={styles.searchResultsBox}>
              {searching ? (
                <ActivityIndicator size="small" color={COLORS.primary} style={{ padding: 10 }} />
              ) : searchResults.length === 0 ? (
                <Text style={styles.searchEmptyText}>Ничего не найдено</Text>
              ) : (
                <FlatList
                  data={searchResults}
                  keyExtractor={(m) => m.id}
                  style={{ maxHeight: 180 }}
                  keyboardShouldPersistTaps="handled"
                  renderItem={({ item }) => (
                    <Pressable
                      style={styles.searchResultRow}
                      onPress={() => {
                        setSearchOpen(false);
                        void jumpToMessage(item.id);
                      }}
                    >
                      <View style={styles.searchResultTop}>
                        <Text style={styles.searchResultSender} numberOfLines={1}>
                          {item.senderName}
                        </Text>
                        <Text style={styles.searchResultTime}>
                          {formatShortTime(item.createdAt)}
                        </Text>
                      </View>
                      <Text style={styles.searchResultPreview} numberOfLines={1}>
                        {formatMobilePreview(item.type, item.content, item.deletedAt)}
                      </Text>
                    </Pressable>
                  )}
                />
              )}
            </View>
          )}
        </View>
      )}

      {/* Баннер закрепленных сообщений */}
      {pinnedMessages.length > 0 && (
        <Pressable style={styles.pinBanner} onPress={() => setPinnedModalOpen(true)}>
          <Ionicons name="pin" size={14} color={COLORS.primary} />
          <Text style={styles.pinBannerText} numberOfLines={1}>
            Закреплено ({pinnedMessages.length}):{" "}
            {formatMobilePreview(
              pinnedMessages[pinnedMessages.length - 1]!.type,
              pinnedMessages[pinnedMessages.length - 1]!.content,
              pinnedMessages[pinnedMessages.length - 1]!.deletedAt,
            )}
          </Text>
        </Pressable>
      )}

      {error && (
        <Pressable style={styles.errorBanner} onPress={() => setError(null)}>
          <Text style={styles.errorText}>{error}</Text>
        </Pressable>
      )}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={COLORS.primary} />
        </View>
      ) : (
        <View style={{ flex: 1 }}>
          <FlatList
            ref={listRef}
            data={messages}
            keyExtractor={(m) => m.id}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={100}
            onScrollToIndexFailed={(info) => {
              setTimeout(() => {
                if (messages.length === 0) return;
                listRef.current?.scrollToIndex({
                  index: Math.max(0, Math.min(info.index, messages.length - 1)),
                  animated: true,
                  viewPosition: 0.4,
                });
              }, 160);
            }}
            onScroll={(e) => {
              const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
              const distanceFromBottom =
                contentSize.height - contentOffset.y - layoutMeasurement.height;
              const nowNearBottom = distanceFromBottom <= 140;
              const becameNearBottom = !isNearBottomRef.current && nowNearBottom;
              isNearBottomRef.current = nowNearBottom;

              if (
                becameNearBottom &&
                !hasMoreNewerRef.current &&
                unreadBelowCount > 0 &&
                appStateRef.current === "active"
              ) {
                setUnreadBelowCount(0);
                void mobileApi
                  .markConversationRead(serverUrl, token, conversation.id)
                  .catch(() => {});
              }
            }}
            onContentSizeChange={() => {
              if (suppressAutoScrollRef.current) return;
              if (!initialScrollDoneRef.current && messages.length > 0) {
                initialScrollDoneRef.current = true;
                listRef.current?.scrollToEnd({ animated: false });
              } else if (isNearBottomRef.current && !hasMoreNewerRef.current) {
                listRef.current?.scrollToEnd({ animated: false });
              }
            }}
            ListHeaderComponent={
              hasMoreOlder ? (
                <Pressable
                  style={styles.historyBtn}
                  disabled={loadingOlder}
                  onPress={() => void handleLoadOlder()}
                >
                  <Text style={styles.historyBtnText}>
                    {loadingOlder ? "Загрузка..." : "Загрузить более ранние сообщения"}
                  </Text>
                </Pressable>
              ) : null
            }
            ListFooterComponent={
              hasMoreNewer ? (
                <Pressable
                  style={styles.historyBtn}
                  disabled={loadingNewer}
                  onPress={() => void handleLoadNewer()}
                >
                  <Text style={styles.historyBtnText}>
                    {loadingNewer ? "Загрузка..." : "Загрузить более новые сообщения"}
                  </Text>
                </Pressable>
              ) : null
            }
            renderItem={({ item }) => {
              const isSystem = item.type === "system" || item.type === "call_log";
              if (isSystem) {
                return (
                  <View style={styles.systemMsg}>
                    <Text style={styles.systemMsgText}>{item.content}</Text>
                  </View>
                );
              }
              const isMine = item.senderId === currentUserId;
              const isDeleted = Boolean(item.deletedAt);
              const isHighlighted = highlightedId === item.id;
              const mediaItem =
                !isDeleted && (item.type === "sticker" || item.type === "gif")
                  ? parseMediaContent(item.content)
                  : null;
              const trimmedContent = item.content.trim();
              const attCount = item.attachments?.length ?? 0;
              const isRedundantAttText =
                (item.type === "voice" && trimmedContent === "Голосовое сообщение") ||
                (attCount > 0 &&
                  (item.attachments!.some((a) => a.fileName === trimmedContent) ||
                    (attCount > 1 && trimmedContent === `Файлы (${attCount})`)));
              const isPollMessage = item.type === "poll" && Boolean(item.poll);
              const isPinnedAny = Boolean(item.pinnedAt || item.personalPinnedAt);
              const isReadByPeer = Boolean(
                isMine &&
                  !isDeleted &&
                  peerLastReadAt &&
                  Date.parse(item.createdAt) <= Date.parse(peerLastReadAt),
              );

              return (
                <Pressable
                  onLongPress={() => {
                    if (!isDeleted) setMenuMessage(item);
                  }}
                  style={[
                    styles.bubbleWrap,
                    isMine ? styles.bubbleWrapMine : styles.bubbleWrapOther,
                    isHighlighted && styles.highlightedRow,
                  ]}
                >
                  <View
                    style={[
                      styles.bubble,
                      isMine ? styles.bubbleMine : styles.bubbleOther,
                      isHighlighted && styles.highlightedBubble,
                    ]}
                  >
                    {!isMine && (
                      <Text style={styles.senderName}>
                        {item.senderName}
                        {item.senderRole === "ai_agent" ? " · ИИ" : ""}
                      </Text>
                    )}

                    {!isDeleted && item.forwardedFrom && (
                      <View style={styles.forwardedHeader}>
                        <Ionicons name="arrow-redo-outline" size={12} color="#7dd3fc" />
                        <Text style={styles.forwardedText} numberOfLines={1}>
                          Переслано от {item.forwardedFrom.senderName}
                          {item.forwardedFrom.chatTitle
                            ? ` · ${item.forwardedFrom.chatTitle}`
                            : ""}
                        </Text>
                      </View>
                    )}

                    {!isDeleted && item.replyTo && (
                      <Pressable
                        style={styles.replyQuote}
                        onPress={() => void jumpToMessage(item.replyTo!.id)}
                      >
                        <Text style={styles.replyQuoteAuthor} numberOfLines={1}>
                          {item.replyTo.senderName}
                        </Text>
                        <Text style={styles.replyQuoteText} numberOfLines={1}>
                          {formatMobilePreview(item.replyTo.type, item.replyTo.content)}
                        </Text>
                      </Pressable>
                    )}

                    {isDeleted ? (
                      <Text style={styles.deletedMsgText}>Сообщение удалено</Text>
                    ) : (
                      <>
                        {mediaItem && (
                          <Image
                            source={{ uri: buildAuthAssetUrl(serverUrl, mediaItem.url, token) }}
                            style={styles.attImage}
                            resizeMode="contain"
                          />
                        )}

                        {item.attachments?.map((att) => {
                          const attUrl = buildAuthAssetUrl(serverUrl, att.url, token);
                          if (att.kind === "image") {
                            return (
                              <Pressable
                                key={att.id}
                                onPress={() =>
                                  setLightboxState({ url: attUrl, fileName: att.fileName })
                                }
                              >
                                <Image
                                  source={{ uri: attUrl }}
                                  style={styles.attImage}
                                  resizeMode="cover"
                                />
                              </Pressable>
                            );
                          }
                          if (att.kind === "audio") {
                            return (
                              <MobileVoicePlayer
                                key={att.id}
                                src={attUrl}
                                durationSec={att.durationSec}
                                waveform={att.waveform}
                                isOutgoing={isMine}
                              />
                            );
                          }
                          return (
                            <Pressable
                              key={att.id}
                              style={styles.attFile}
                              onPress={() => {
                                void Linking.openURL(attUrl).catch(() => {});
                              }}
                            >
                              <Ionicons
                                name={
                                  att.kind === "video"
                                    ? "videocam-outline"
                                    : "document-attach-outline"
                                }
                                size={17}
                                color={COLORS.primary}
                              />
                              <View style={{ flex: 1, minWidth: 0 }}>
                                <Text style={styles.attFileName} numberOfLines={1}>
                                  {att.fileName}
                                </Text>
                                <Text style={styles.attFileSize}>
                                  {formatFileSize(att.sizeBytes)}
                                </Text>
                              </View>
                              <Ionicons name="download-outline" size={16} color={COLORS.textMuted} />
                            </Pressable>
                          );
                        })}

                        {isPollMessage && item.poll && (
                          <MobilePollCard
                            poll={item.poll}
                            voting={votingPollId === item.poll.id}
                            onVote={(optId, currentlyVoted) =>
                              void handleVotePoll(item.poll!, optId, currentlyVoted)
                            }
                          />
                        )}

                        {!mediaItem &&
                          !isRedundantAttText &&
                          !isPollMessage &&
                          Boolean(item.content) && (
                            <MobileMarkdownText content={item.content} isOutgoing={isMine} />
                          )}

                        <MobileLinkPreviews previews={item.linkPreviews} />
                      </>
                    )}

                    <View style={styles.msgMeta}>
                      {!isDeleted && isPinnedAny && (
                        <Ionicons
                          name="pin"
                          size={11}
                          color={item.pinnedAt ? "#7dd3fc" : COLORS.textMuted}
                          style={{ marginRight: 4 }}
                        />
                      )}
                      {!isDeleted && Boolean(item.editedAt) && (
                        <Text style={styles.editedTag}>изм. </Text>
                      )}
                      <Text style={styles.msgTime}>{formatShortTime(item.createdAt)}</Text>
                      {isMine && !isDeleted && (
                        <Ionicons
                          name={isReadByPeer ? "checkmark-done" : "checkmark"}
                          size={13}
                          color={isReadByPeer ? "#7dd3fc" : COLORS.textMuted}
                          style={{ marginLeft: 4 }}
                        />
                      )}
                    </View>

                    {!isDeleted && item.reactions && item.reactions.length > 0 && (
                      <View style={styles.reactionsRow}>
                        {item.reactions.map((r) => (
                          <Pressable
                            key={r.emoji}
                            style={[
                              styles.reactionBadge,
                              r.reactedByMe && styles.reactionBadgeActive,
                            ]}
                            onPress={() => void handleReact(item, r.emoji)}
                          >
                            <Text style={styles.reactionText}>
                              {r.emoji} {r.count}
                            </Text>
                          </Pressable>
                        ))}
                      </View>
                    )}
                  </View>
                </Pressable>
              );
            }}
          />

          {(hasMoreNewer || unreadBelowCount > 0) && (
            <Pressable style={styles.jumpBottomBtn} onPress={() => void handleJumpToLatest()}>
              <Ionicons name="arrow-down" size={16} color="#fff" />
              {unreadBelowCount > 0 && (
                <View style={styles.jumpBottomBadge}>
                  <Text style={styles.jumpBottomBadgeText}>{unreadBelowCount}</Text>
                </View>
              )}
            </Pressable>
          )}
        </View>
      )}

      {canPost ? (
        <View style={styles.composerWrap}>
          {editingMessage && (
            <View style={styles.replyBar}>
              <View style={{ flex: 1 }}>
                <Text style={styles.replyBarTitle}>Редактирование сообщения</Text>
                <Text style={styles.replyBarBody} numberOfLines={1}>
                  {editingMessage.content}
                </Text>
              </View>
              <Pressable onPress={handleCancelEdit}>
                <Ionicons name="close" size={18} color={COLORS.textMuted} />
              </Pressable>
            </View>
          )}

          {!editingMessage && replyTo && (
            <View style={styles.replyBar}>
              <View style={{ flex: 1 }}>
                <Text style={styles.replyBarTitle}>Ответ для {replyTo.senderName}</Text>
                <Text style={styles.replyBarBody} numberOfLines={1}>
                  {formatMobilePreview(replyTo.type, replyTo.content, replyTo.deletedAt)}
                </Text>
              </View>
              <Pressable onPress={() => setReplyTo(null)}>
                <Ionicons name="close" size={18} color={COLORS.textMuted} />
              </Pressable>
            </View>
          )}

          {recordingVoice ? (
            <View style={styles.recordingRow}>
              <Pressable
                style={styles.recordCancelBtn}
                onPress={() => void handleCancelVoiceRecord()}
              >
                <Ionicons name="trash-outline" size={20} color={COLORS.danger} />
              </Pressable>

              <View style={styles.recordIndicatorBox}>
                <View style={styles.recordDot} />
                <Text style={styles.recordTimer}>{formatDurationClock(recordingElapsedSec)}</Text>
                <View style={styles.liveWaveRow}>
                  {liveMeterBars.map((bar, idx) => (
                    <View
                      key={idx}
                      style={[styles.liveWaveBar, { height: Math.max(4, (bar / 100) * 20) }]}
                    />
                  ))}
                </View>
              </View>

              <Pressable
                style={styles.sendBtn}
                disabled={sending}
                onPress={() => void handleSendVoiceRecord()}
              >
                <Ionicons name="send" size={18} color="#fff" />
              </Pressable>
            </View>
          ) : (
            <View style={styles.composerRow}>
              {!editingMessage && (
                <>
                  <Pressable
                    style={styles.attachBtn}
                    disabled={sending}
                    onPress={() => setAttachMenuOpen(true)}
                  >
                    <Ionicons name="add-circle-outline" size={23} color={COLORS.textMuted} />
                  </Pressable>
                  <Pressable
                    style={styles.attachBtn}
                    disabled={sending}
                    onPress={() => void handlePickImage()}
                  >
                    <Ionicons name="image-outline" size={22} color={COLORS.textMuted} />
                  </Pressable>
                </>
              )}

              <TextInput
                testID="chat-message-input"
                style={styles.input}
                placeholder={editingMessage ? "Изменить сообщение..." : "Сообщение..."}
                placeholderTextColor={COLORS.textDim}
                value={text}
                onChangeText={handleChangeComposerText}
                multiline
              />

              {text.trim().length > 0 || Boolean(editingMessage) ? (
                <Pressable
                  testID="chat-send-btn"
                  style={[styles.sendBtn, (!text.trim() || sending) && { opacity: 0.45 }]}
                  disabled={!text.trim() || sending}
                  onPress={() => void handleSend()}
                >
                  {sending ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Ionicons name={editingMessage ? "checkmark" : "send"} size={18} color="#fff" />
                  )}
                </Pressable>
              ) : (
                <Pressable
                  testID="chat-mic-btn"
                  style={[styles.micBtn, sending && { opacity: 0.45 }]}
                  disabled={sending}
                  onPress={() => void handleStartVoiceRecord()}
                  onLongPress={() => void handleStartVoiceRecord()}
                >
                  {sending ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Ionicons name="mic" size={19} color="#fff" />
                  )}
                </Pressable>
              )}
            </View>
          )}
        </View>
      ) : (
        <View style={styles.readOnlyBar}>
          <Text style={styles.readOnlyText}>Канал только для чтения</Text>
        </View>
      )}

      {/* Меню выбора вложения / опроса */}
      <Modal
        visible={attachMenuOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setAttachMenuOpen(false)}
      >
        <Pressable style={styles.menuBackdrop} onPress={() => setAttachMenuOpen(false)}>
          <View style={styles.menuCard}>
            <Text style={styles.sheetTitle}>Прикрепить</Text>
            <Pressable style={styles.menuAction} onPress={() => void handlePickImage()}>
              <Ionicons name="images-outline" size={19} color={COLORS.primary} />
              <Text style={styles.menuActionText}>Фото или видео из галереи</Text>
            </Pressable>
            <Pressable style={styles.menuAction} onPress={() => void handlePickFile()}>
              <Ionicons name="document-attach-outline" size={19} color={COLORS.primary} />
              <Text style={styles.menuActionText}>Файл / документ</Text>
            </Pressable>
            {currentUserRole !== "guest" && (
              <Pressable
                style={styles.menuAction}
                onPress={() => {
                  setAttachMenuOpen(false);
                  setPollCreatorOpen(true);
                }}
              >
                <Ionicons name="stats-chart-outline" size={19} color={COLORS.primary} />
                <Text style={styles.menuActionText}>Создать опрос</Text>
              </Pressable>
            )}
          </View>
        </Pressable>
      </Modal>

      {/* Контекстное меню сообщения */}
      <Modal
        visible={Boolean(menuMessage)}
        transparent
        animationType="fade"
        onRequestClose={() => {
          setMenuMessage(null);
          setMoreReactionsOpen(false);
        }}
      >
        <Pressable
          style={styles.menuBackdrop}
          onPress={() => {
            setMenuMessage(null);
            setMoreReactionsOpen(false);
          }}
        >
          {menuMessage && (
            <Pressable style={styles.menuCard} onPress={(e) => e.stopPropagation()}>
              <View style={styles.quickReactions}>
                {QUICK_REACTIONS.map((emoji) => (
                  <Pressable
                    key={emoji}
                    style={styles.quickReactionBtn}
                    onPress={() => void handleReact(menuMessage, emoji)}
                  >
                    <Text style={{ fontSize: 22 }}>{emoji}</Text>
                  </Pressable>
                ))}
                <Pressable
                  style={styles.quickReactionBtn}
                  onPress={() => setMoreReactionsOpen((prev) => !prev)}
                >
                  <Ionicons
                    name={moreReactionsOpen ? "chevron-up" : "add-circle-outline"}
                    size={22}
                    color={COLORS.textMuted}
                  />
                </Pressable>
              </View>

              {moreReactionsOpen && (
                <View style={styles.extraReactions}>
                  {EXTRA_REACTIONS.map((emoji) => (
                    <Pressable
                      key={emoji}
                      style={styles.quickReactionBtn}
                      onPress={() => void handleReact(menuMessage, emoji)}
                    >
                      <Text style={{ fontSize: 20 }}>{emoji}</Text>
                    </Pressable>
                  ))}
                </View>
              )}

              {canPost && (
                <Pressable
                  style={styles.menuAction}
                  onPress={() => {
                    setEditingMessage(null);
                    setReplyTo(menuMessage);
                    setMenuMessage(null);
                    setMoreReactionsOpen(false);
                  }}
                >
                  <Ionicons name="arrow-undo-outline" size={18} color={COLORS.text} />
                  <Text style={styles.menuActionText}>Ответить</Text>
                </Pressable>
              )}

              {Boolean(menuMessage.content) &&
                menuMessage.type !== "sticker" &&
                menuMessage.type !== "gif" && (
                  <Pressable
                    style={styles.menuAction}
                    onPress={() => {
                      if (typeof Clipboard?.setString === "function") {
                        Clipboard.setString(menuMessage.content);
                      }
                      setMenuMessage(null);
                      setMoreReactionsOpen(false);
                    }}
                  >
                    <Ionicons name="copy-outline" size={18} color={COLORS.text} />
                    <Text style={styles.menuActionText}>Копировать текст</Text>
                  </Pressable>
                )}

              {canPost &&
                menuMessage.senderId === currentUserId &&
                menuMessage.type === "text" && (
                  <Pressable
                    style={styles.menuAction}
                    onPress={() => handleStartEdit(menuMessage)}
                  >
                    <Ionicons name="pencil-outline" size={18} color={COLORS.text} />
                    <Text style={styles.menuActionText}>Редактировать</Text>
                  </Pressable>
                )}

              <Pressable
                style={styles.menuAction}
                onPress={() => {
                  const target = menuMessage;
                  setMenuMessage(null);
                  setMoreReactionsOpen(false);
                  setForwardMessage(target);
                }}
              >
                <Ionicons name="arrow-redo-outline" size={18} color={COLORS.text} />
                <Text style={styles.menuActionText}>Переслать</Text>
              </Pressable>

              {canPost && (
                <Pressable
                  style={styles.menuAction}
                  onPress={() => void handleTogglePin(menuMessage, "all")}
                >
                  <Ionicons name="pin-outline" size={18} color={COLORS.text} />
                  <Text style={styles.menuActionText}>
                    {menuMessage.pinnedAt ? "Открепить у всех" : "Закрепить для всех"}
                  </Text>
                </Pressable>
              )}

              <Pressable
                style={styles.menuAction}
                onPress={() => void handleTogglePin(menuMessage, "self")}
              >
                <Ionicons name="bookmark-outline" size={18} color={COLORS.text} />
                <Text style={styles.menuActionText}>
                  {menuMessage.personalPinnedAt ? "Открепить у себя" : "Закрепить только для меня"}
                </Text>
              </Pressable>

              {(menuMessage.senderId === currentUserId || canManageMessages) && (
                <Pressable
                  style={styles.menuAction}
                  onPress={() => handleDeleteMessage(menuMessage)}
                >
                  <Ionicons name="trash-outline" size={18} color={COLORS.danger} />
                  <Text style={[styles.menuActionText, { color: COLORS.danger }]}>Удалить</Text>
                </Pressable>
              )}
            </Pressable>
          )}
        </Pressable>
      </Modal>

      {/* Список закрепленных сообщений */}
      <Modal
        visible={pinnedModalOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setPinnedModalOpen(false)}
      >
        <View style={styles.menuBackdrop}>
          <View style={styles.pinnedModal}>
            <View style={styles.pinnedHeader}>
              <Text style={styles.pinnedTitle}>Закреплённые сообщения</Text>
              <Pressable onPress={() => setPinnedModalOpen(false)}>
                <Ionicons name="close" size={22} color={COLORS.textMuted} />
              </Pressable>
            </View>
            <FlatList
              data={pinnedMessages}
              keyExtractor={(m) => m.id}
              renderItem={({ item }) => (
                <Pressable
                  style={styles.pinnedItem}
                  onPress={() => {
                    setPinnedModalOpen(false);
                    void jumpToMessage(item.id);
                  }}
                >
                  <View style={styles.pinnedItemTop}>
                    <Text style={styles.pinnedAuthor}>{item.senderName}</Text>
                    <View style={styles.pinnedBadgesRow}>
                      {item.pinnedAt && (
                        <View style={styles.pinScopeBadge}>
                          <Text style={styles.pinScopeBadgeText}>Для всех</Text>
                        </View>
                      )}
                      {item.personalPinnedAt && (
                        <View style={[styles.pinScopeBadge, styles.pinScopeSelfBadge]}>
                          <Text style={styles.pinScopeBadgeText}>Только мне</Text>
                        </View>
                      )}
                    </View>
                  </View>
                  <Text style={styles.pinnedContent} numberOfLines={2}>
                    {formatMobilePreview(item.type, item.content, item.deletedAt)}
                  </Text>
                </Pressable>
              )}
            />
          </View>
        </View>
      </Modal>

      {/* Создание опроса */}
      <MobilePollCreatorModal
        visible={pollCreatorOpen}
        submitting={creatingPoll}
        onClose={() => setPollCreatorOpen(false)}
        onSubmit={handleCreatePoll}
      />

      {/* Пересылка сообщения */}
      <MobileForwardModal
        visible={Boolean(forwardMessage)}
        conversations={forwardCandidates}
        currentUserRole={currentUserRole}
        busy={forwarding}
        onClose={() => setForwardMessage(null)}
        onForward={handleForwardSubmit}
      />

      {/* Лайтбокс изображения */}
      <MobileImageLightbox
        visible={Boolean(lightboxState)}
        imageUrl={lightboxState?.url ?? null}
        fileName={lightboxState?.fileName ?? null}
        onClose={() => setLightboxState(null)}
      />

      {/* Информация о чате, медиа/файлы/ссылки, mute/archive, выход */}
      <MobileChatInfoModal
        visible={chatInfoOpen}
        serverUrl={serverUrl}
        token={token}
        currentUserId={currentUserId}
        currentUserRole={currentUserRole}
        conversation={conversation}
        onClose={() => setChatInfoOpen(false)}
        onConversationUpdated={onConversationUpdated}
        onLeftConversation={onLeftConversation}
        onOpenImageLightbox={(url, fileName) => setLightboxState({ url, fileName })}
        onJumpToMessage={(messageId) => void jumpToMessage(messageId)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 10,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  backBtn: { padding: 6 },
  headerProfileTouch: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  avatarWrap: { position: "relative" },
  avatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  avatarText: { color: "#fff", fontWeight: "700", fontSize: 13 },
  presenceDot: {
    position: "absolute",
    right: -1,
    bottom: -1,
    width: 11,
    height: 11,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: COLORS.surface,
  },
  presenceDotOnline: { backgroundColor: COLORS.success },
  presenceDotInCall: { backgroundColor: COLORS.primary },
  title: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  subtitle: { color: COLORS.textMuted, fontSize: 11 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: 4 },
  headerIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  callIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: COLORS.surfaceAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  inChatSearchWrap: {
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  inChatSearchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 12,
    paddingHorizontal: 10,
    height: 36,
  },
  inChatSearchInput: { flex: 1, color: COLORS.text, fontSize: 13 },
  searchResultsBox: {
    marginTop: 8,
    backgroundColor: COLORS.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  searchEmptyText: {
    color: COLORS.textMuted,
    fontSize: 12,
    textAlign: "center",
    paddingVertical: 12,
  },
  searchResultRow: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  searchResultTop: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  searchResultSender: { color: COLORS.primary, fontSize: 11.5, fontWeight: "600" },
  searchResultTime: { color: COLORS.textDim, fontSize: 10.5 },
  searchResultPreview: { color: COLORS.text, fontSize: 12.5, marginTop: 2 },
  pinBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: COLORS.surface,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  pinBannerText: { flex: 1, color: COLORS.text, fontSize: 12 },
  errorBanner: { backgroundColor: "rgba(244,63,94,0.2)", padding: 8 },
  errorText: { color: "#fecdd3", fontSize: 12, textAlign: "center" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  listContent: { padding: 12, gap: 8 },
  historyBtn: {
    alignSelf: "center",
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginVertical: 4,
  },
  historyBtnText: { color: COLORS.primary, fontSize: 12, fontWeight: "600" },
  systemMsg: {
    alignSelf: "center",
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 4,
    marginVertical: 4,
  },
  systemMsgText: { color: COLORS.textMuted, fontSize: 11, textAlign: "center" },
  bubbleWrap: { flexDirection: "row", marginVertical: 2, borderRadius: 12 },
  bubbleWrapMine: { justifyContent: "flex-end" },
  bubbleWrapOther: { justifyContent: "flex-start" },
  highlightedRow: { backgroundColor: "rgba(51,144,236,0.16)" },
  bubble: { maxWidth: "84%", borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  bubbleMine: { backgroundColor: COLORS.outgoingBubble, borderBottomRightRadius: 4 },
  bubbleOther: { backgroundColor: COLORS.incomingBubble, borderBottomLeftRadius: 4 },
  highlightedBubble: {
    borderWidth: 1.5,
    borderColor: COLORS.primary,
  },
  senderName: { color: COLORS.primary, fontSize: 11, fontWeight: "600", marginBottom: 3 },
  forwardedHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginBottom: 4,
  },
  forwardedText: { color: "#7dd3fc", fontSize: 11, fontStyle: "italic", flexShrink: 1 },
  replyQuote: {
    borderLeftWidth: 2,
    borderLeftColor: COLORS.primary,
    paddingLeft: 8,
    marginBottom: 5,
  },
  replyQuoteAuthor: { color: COLORS.primary, fontSize: 11, fontWeight: "600" },
  replyQuoteText: { color: COLORS.textMuted, fontSize: 11 },
  deletedMsgText: { color: COLORS.textMuted, fontSize: 13, fontStyle: "italic" },
  attImage: { width: 220, height: 160, borderRadius: 10, marginBottom: 6 },
  attFile: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "rgba(0,0,0,0.22)",
    borderRadius: 8,
    padding: 8,
    marginBottom: 6,
  },
  attFileName: { color: COLORS.text, fontSize: 12.5, fontWeight: "500" },
  attFileSize: { color: COLORS.textMuted, fontSize: 10.5 },
  msgMeta: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", marginTop: 4 },
  editedTag: { color: COLORS.textMuted, fontSize: 10, fontStyle: "italic" },
  msgTime: { color: COLORS.textMuted, fontSize: 10 },
  reactionsRow: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 6 },
  reactionBadge: {
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  reactionBadgeActive: { backgroundColor: "rgba(51,144,236,0.35)" },
  reactionText: { color: COLORS.text, fontSize: 12 },
  jumpBottomBtn: {
    position: "absolute",
    right: 14,
    bottom: 14,
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: COLORS.surfaceAlt,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 4,
    elevation: 4,
  },
  jumpBottomBadge: {
    position: "absolute",
    top: -6,
    right: -4,
    backgroundColor: COLORS.primary,
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  jumpBottomBadgeText: { color: "#fff", fontSize: 10, fontWeight: "700" },
  composerWrap: {
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
    paddingHorizontal: 8,
    paddingVertical: 8,
  },
  replyBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderLeftWidth: 3,
    borderLeftColor: COLORS.primary,
    paddingLeft: 8,
    paddingBottom: 6,
    marginBottom: 4,
  },
  replyBarTitle: { color: COLORS.primary, fontSize: 11, fontWeight: "600" },
  replyBarBody: { color: COLORS.textMuted, fontSize: 12 },
  composerRow: { flexDirection: "row", alignItems: "flex-end", gap: 6 },
  attachBtn: { padding: 6 },
  input: {
    flex: 1,
    maxHeight: 110,
    backgroundColor: COLORS.surfaceAlt,
    color: COLORS.text,
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 9,
    fontSize: 14,
  },
  sendBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  micBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.primaryDark,
    alignItems: "center",
    justifyContent: "center",
  },
  recordingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 40,
  },
  recordCancelBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: "rgba(244,63,94,0.16)",
    alignItems: "center",
    justifyContent: "center",
  },
  recordIndicatorBox: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.surfaceAlt,
    borderRadius: 20,
    paddingHorizontal: 12,
    height: 38,
  },
  recordDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: COLORS.danger,
  },
  recordTimer: {
    color: COLORS.text,
    fontSize: 13,
    fontWeight: "700",
    minWidth: 36,
  },
  liveWaveRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 2,
    height: 22,
  },
  liveWaveBar: {
    width: 3,
    borderRadius: 2,
    backgroundColor: COLORS.primary,
  },
  readOnlyBar: {
    padding: 12,
    backgroundColor: COLORS.surface,
    borderTopWidth: 1,
    borderTopColor: COLORS.surfaceBorder,
    alignItems: "center",
  },
  readOnlyText: { color: COLORS.textMuted, fontSize: 12 },
  menuBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.6)",
    justifyContent: "center",
    padding: 24,
  },
  menuCard: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.surfaceBorder,
  },
  sheetTitle: { color: COLORS.text, fontSize: 15, fontWeight: "700", marginBottom: 8 },
  quickReactions: {
    flexDirection: "row",
    justifyContent: "space-around",
    alignItems: "center",
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    marginBottom: 8,
  },
  extraReactions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "space-around",
    gap: 6,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
    marginBottom: 8,
  },
  quickReactionBtn: { padding: 4 },
  menuAction: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10 },
  menuActionText: { color: COLORS.text, fontSize: 14 },
  pinnedModal: {
    backgroundColor: COLORS.surface,
    borderRadius: 16,
    padding: 16,
    maxHeight: "74%",
  },
  pinnedHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  pinnedTitle: { color: COLORS.text, fontSize: 16, fontWeight: "700" },
  pinnedItem: {
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.surfaceBorder,
  },
  pinnedItemTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  pinnedAuthor: { color: COLORS.primary, fontSize: 12, fontWeight: "600" },
  pinnedBadgesRow: { flexDirection: "row", gap: 4 },
  pinScopeBadge: {
    backgroundColor: "rgba(51,144,236,0.2)",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  pinScopeSelfBadge: {
    backgroundColor: "rgba(139,92,246,0.22)",
  },
  pinScopeBadgeText: { color: COLORS.text, fontSize: 10, fontWeight: "600" },
  pinnedContent: { color: COLORS.text, fontSize: 13, marginTop: 3 },
});
