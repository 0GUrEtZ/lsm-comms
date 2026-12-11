import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  BarChart2,
  Bot,
  CalendarClock,
  Check,
  Clock,
  Loader2,
  Lock,
  Mic,
  Paperclip,
  Pencil,
  Send,
  Sticker,
  Trash2,
  X,
} from "lucide-react";
import type {
  ChatMessageDTO,
  ConversationMemberDTO,
  MediaLibraryItemDTO,
  ReplyPreviewDTO,
} from "@lsm/shared";
import { loadChatDraft, saveChatDraft } from "../../lib/chatDrafts";
import { acquireSharedSocket } from "../../lib/sharedSocket";
import { EmojiStickerGifPicker } from "../EmojiStickerGifPicker";
import { formatMessagePreview } from "./chatUtils";

export interface MessageComposerHandle {
  focus: () => void;
  clearAfterSend: () => void;
  getText: () => string;
}

export interface MessageComposerProps {
  conversationId: string;
  token: string;
  isEmployee: boolean;
  canPost: boolean;
  readOnlyReason?: string;
  members?: ConversationMemberDTO[];
  replyTo: ReplyPreviewDTO | null;
  editingMessage: ChatMessageDTO | null;
  sending: boolean;
  uploading: boolean;
  uploadProgress: number;
  scheduling: boolean;
  scheduledCount: number;
  onCancelReply: () => void;
  onCancelEdit: () => void;
  onSendMessage: (text: string) => Promise<boolean>;
  onSaveEdit: (messageId: string, text: string) => Promise<boolean>;
  onSelectMediaItem: (kind: "sticker" | "gif", item: MediaLibraryItemDTO) => Promise<boolean>;
  onSendVoice: (
    voiceFile: File,
    durationSec: number,
    waveform: number[],
  ) => Promise<void>;
  onQueueFiles: (files: File[], currentText: string) => void;
  onOpenScheduleModal: (currentText: string) => void;
  onOpenScheduledDrawer: () => void;
  onOpenPollModal: () => void;
  onRequestEditLastOwn: () => void;
  onComposerError: (message: string | null) => void;
  loadMediaLibrary: () => Promise<{
    stickers: MediaLibraryItemDTO[];
    gifs: MediaLibraryItemDTO[];
  }>;
  onUploadMediaLibraryItem?: (
    kind: "sticker" | "gif",
    title: string,
    file: File,
  ) => Promise<MediaLibraryItemDTO>;
}

interface MentionOption {
  id: string;
  insertName: string;
  label: string;
  sublabel?: string;
  isAi?: boolean;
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

export const MessageComposer = forwardRef<MessageComposerHandle, MessageComposerProps>(
  function MessageComposer(
    {
      conversationId,
      token,
      isEmployee,
      canPost,
      readOnlyReason,
      members,
      replyTo,
      editingMessage,
      sending,
      uploading,
      uploadProgress,
      scheduling,
      scheduledCount,
      onCancelReply,
      onCancelEdit,
      onSendMessage,
      onSaveEdit,
      onSelectMediaItem,
      onSendVoice,
      onQueueFiles,
      onOpenScheduleModal,
      onOpenScheduledDrawer,
      onOpenPollModal,
      onRequestEditLastOwn,
      onComposerError,
      loadMediaLibrary,
      onUploadMediaLibraryItem,
    },
    ref,
  ) {
    const conversationIdRef = useRef(conversationId);
    conversationIdRef.current = conversationId;
    const [draftState, setDraftState] = useState<{ conversationId: string; text: string }>(() => ({
      conversationId,
      text: loadChatDraft(conversationId).text,
    }));
    const text =
      draftState.conversationId === conversationId
        ? draftState.text
        : editingMessage
          ? editingMessage.content
          : loadChatDraft(conversationId).text;
    const setText = useCallback((nextText: string) => {
      setDraftState({ conversationId: conversationIdRef.current, text: nextText });
    }, []);
    const [cursorPos, setCursorPos] = useState(() => loadChatDraft(conversationId).text.length);
    const [mentionIndex, setMentionIndex] = useState(0);
    const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
    const [mediaPickerOpen, setMediaPickerOpen] = useState(false);

    // Voice recording state
    const [isRecordingVoice, setIsRecordingVoice] = useState(false);
    const [recordingSeconds, setRecordingSeconds] = useState(0);
    const [liveWaveform, setLiveWaveform] = useState<number[]>([]);

    const textInputRef = useRef<HTMLTextAreaElement>(null);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const mediaPickerWrapRef = useRef<HTMLDivElement>(null);

    const mediaRecorderRef = useRef<MediaRecorder | null>(null);
    const recordingStreamRef = useRef<MediaStream | null>(null);
    const audioContextRef = useRef<AudioContext | null>(null);
    const recordingChunksRef = useRef<Blob[]>([]);
    const recordingSamplesRef = useRef<number[]>([]);
    const recordingStartedAtRef = useRef<number>(0);
    const recordingTimerRef = useRef<number | null>(null);
    const recordingSampleTimerRef = useRef<number | null>(null);
    const shouldSendRecordingRef = useRef(false);
    const recordingStartingRef = useRef(false);
    const recordingSessionIdRef = useRef(0);

    const typingIdleTimerRef = useRef<number | null>(null);
    const lastTypingStartAtRef = useRef(0);
    const isTypingActiveRef = useRef(false);
    const prevConversationIdRef = useRef(conversationId);
    const prevEditingIdRef = useRef<string | null>(null);
    const textRef = useRef(text);
    textRef.current = text;

    const emitTypingStop = useCallback(() => {
      if (typingIdleTimerRef.current !== null) {
        window.clearTimeout(typingIdleTimerRef.current);
        typingIdleTimerRef.current = null;
      }
      if (!isTypingActiveRef.current) return;
      isTypingActiveRef.current = false;
      lastTypingStartAtRef.current = 0;
      const { socket, release } = acquireSharedSocket(token);
      if (socket.connected) {
        socket.emit("typing:stop", { conversationId });
      }
      release();
    }, [conversationId, token]);

    const emitTypingStart = useCallback(() => {
      if (!canPost) return;
      const now = Date.now();
      if (now - lastTypingStartAtRef.current >= 1200) {
        lastTypingStartAtRef.current = now;
        isTypingActiveRef.current = true;
        const { socket, release } = acquireSharedSocket(token);
        if (socket.connected) {
          socket.emit("typing:start", { conversationId });
        }
        release();
      }
      if (typingIdleTimerRef.current !== null) {
        window.clearTimeout(typingIdleTimerRef.current);
      }
      typingIdleTimerRef.current = window.setTimeout(() => {
        emitTypingStop();
      }, 3000);
    }, [canPost, conversationId, emitTypingStop, token]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          textInputRef.current?.focus();
        },
        clearAfterSend: () => {
          setText("");
          setCursorPos(0);
          saveChatDraft(conversationId, { text: "", replyTo: null });
          emitTypingStop();
        },
        getText: () => textRef.current,
      }),
      [conversationId, emitTypingStop, setText],
    );

    // Load draft on conversation change
    useEffect(() => {
      if (prevConversationIdRef.current !== conversationId) {
        prevConversationIdRef.current = conversationId;
        const draft = loadChatDraft(conversationId);
        setText(draft.text);
        setCursorPos(draft.text.length);
        setMediaPickerOpen(false);
        setDismissedMentionKey(null);
        setMentionIndex(0);
      }
    }, [conversationId, setText]);

    // Sync editingMessage <-> textarea
    useEffect(() => {
      const nextEditId = editingMessage?.id ?? null;
      if (prevEditingIdRef.current === nextEditId) return;
      prevEditingIdRef.current = nextEditId;

      if (editingMessage) {
        setText(editingMessage.content);
        setCursorPos(editingMessage.content.length);
        setMediaPickerOpen(false);
        requestAnimationFrame(() => {
          const ta = textInputRef.current;
          if (ta) {
            ta.focus();
            const len = editingMessage.content.length;
            ta.setSelectionRange(len, len);
          }
        });
      } else {
        const draft = loadChatDraft(conversationId);
        setText(draft.text);
        setCursorPos(draft.text.length);
      }
    }, [editingMessage, conversationId, setText]);

    // Persist draft (when not editing) + auto-resize textarea
    useEffect(() => {
      if (draftState.conversationId !== conversationId) {
        return;
      }
      if (!editingMessage) {
        saveChatDraft(conversationId, { text: draftState.text, replyTo });
      }
      const ta = textInputRef.current;
      if (ta) {
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
      }
    }, [conversationId, draftState, replyTo, editingMessage]);

    useEffect(() => {
      if (!canPost) {
        setMediaPickerOpen(false);
      }
    }, [canPost]);

    // Stop typing on unmount / conversation switch
    useEffect(() => {
      return () => {
        if (typingIdleTimerRef.current !== null) {
          window.clearTimeout(typingIdleTimerRef.current);
          typingIdleTimerRef.current = null;
        }
        if (isTypingActiveRef.current) {
          isTypingActiveRef.current = false;
          const { socket, release } = acquireSharedSocket(token);
          if (socket.connected) {
            socket.emit("typing:stop", { conversationId });
          }
          release();
        }
      };
    }, [conversationId, token]);

    // Outside click close for media picker
    useEffect(() => {
      if (!mediaPickerOpen) return;
      const onMouseDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        if (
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
    }, [mediaPickerOpen]);

    // Voice recorder cleanup on conversation change or unmount
    const cleanupVoiceRecorderResources = useCallback(() => {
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
    }, []);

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
    }, [conversationId, cleanupVoiceRecorderResources]);

    // Mid-text cursor-aware @mention detection
    const activeMentionMatch = useMemo(() => {
      if (!canPost) return null;
      const safePos = Math.max(0, Math.min(cursorPos, text.length));
      const beforeCursor = text.slice(0, safePos);
      const match = beforeCursor.match(/(^|\s)@([^\s]*)$/);
      if (!match) return null;
      const prefixSpace = match[1] ?? "";
      const query = match[2] ?? "";
      const atStart = (match.index ?? 0) + prefixSpace.length;
      return {
        atStart,
        endPos: safePos,
        query,
        key: `${atStart}:${query}`,
      };
    }, [canPost, text, cursorPos]);

    const mentionSuggestions = useMemo<MentionOption[]>(() => {
      if (!activeMentionMatch || !canPost) return [];
      const query = activeMentionMatch.query.toLowerCase();
      const items: MentionOption[] = [];

      if (!query || "all".startsWith(query) || "все участники".includes(query)) {
        items.push({
          id: "__all__",
          insertName: "all",
          label: "@all",
          sublabel: "Все участники",
        });
      }

      const hasPlushkinMember = (members ?? []).some(
        (m) => m.displayName.trim().toLowerCase() === "плюшкин",
      );
      if (
        isEmployee &&
        !hasPlushkinMember &&
        (!query ||
          "плюшкин".startsWith(query) ||
          "plushkin".startsWith(query) ||
          "плюшкин".includes(query))
      ) {
        items.push({
          id: "__plushkin__",
          insertName: "Плюшкин",
          label: "@Плюшкин",
          sublabel: "ИИ-ассистент",
          isAi: true,
        });
      }

      for (const member of members ?? []) {
        if (!query || member.displayName.toLowerCase().includes(query)) {
          items.push({
            id: member.userId,
            insertName: member.displayName,
            label: `@${member.displayName}`,
            sublabel: member.isExternal ? "Внешний" : member.email ?? undefined,
            isAi: member.userRole === "ai_agent",
          });
        }
      }

      return items.slice(0, 8);
    }, [activeMentionMatch, canPost, isEmployee, members]);

    const showMentionDropdown =
      mentionSuggestions.length > 0 &&
      activeMentionMatch !== null &&
      dismissedMentionKey !== activeMentionMatch.key;

    useEffect(() => {
      setMentionIndex(0);
    }, [activeMentionMatch?.key]);

    function updateCursorFromTarget(ta: HTMLTextAreaElement) {
      setCursorPos(ta.selectionStart ?? ta.value.length);
    }

    function handleSelectMention(insertName: string) {
      if (!activeMentionMatch) return;
      const before = text.slice(0, activeMentionMatch.atStart);
      const after = text.slice(activeMentionMatch.endPos);
      const inserted = `@${insertName} `;
      const nextText = `${before}${inserted}${after}`;
      const nextCursor = before.length + inserted.length;

      setText(nextText);
      setCursorPos(nextCursor);
      setDismissedMentionKey(null);
      setMentionIndex(0);

      requestAnimationFrame(() => {
        const ta = textInputRef.current;
        if (ta) {
          ta.focus();
          ta.setSelectionRange(nextCursor, nextCursor);
        }
      });
    }

    function handleSelectEmoji(emoji: string) {
      if (!canPost) return;
      const ta = textInputRef.current;
      const start = ta?.selectionStart ?? cursorPos ?? text.length;
      const end = ta?.selectionEnd ?? start;
      const safeStart = Math.max(0, Math.min(start, text.length));
      const safeEnd = Math.max(safeStart, Math.min(end, text.length));

      const nextText = `${text.slice(0, safeStart)}${emoji}${text.slice(safeEnd)}`;
      const nextPos = safeStart + emoji.length;
      setText(nextText);
      setCursorPos(nextPos);
      if (!editingMessage) {
        emitTypingStart();
      }

      requestAnimationFrame(() => {
        const input = textInputRef.current;
        if (input) {
          input.focus();
          input.setSelectionRange(nextPos, nextPos);
        }
      });
    }

    function applyInlineMarkdownFormat(delimiter: string) {
      const ta = textInputRef.current;
      const start = ta?.selectionStart ?? cursorPos ?? text.length;
      const end = ta?.selectionEnd ?? start;
      const safeStart = Math.max(0, Math.min(start, text.length));
      const safeEnd = Math.max(safeStart, Math.min(end, text.length));

      const selected = text.slice(safeStart, safeEnd);
      const wrapped = `${delimiter}${selected}${delimiter}`;
      const nextText = `${text.slice(0, safeStart)}${wrapped}${text.slice(safeEnd)}`;

      setText(nextText);
      const nextSelStart = safeStart + delimiter.length;
      const nextSelEnd = safeEnd + delimiter.length;
      setCursorPos(nextSelEnd);

      requestAnimationFrame(() => {
        const input = textInputRef.current;
        if (input) {
          input.focus();
          input.setSelectionRange(nextSelStart, nextSelEnd);
        }
      });
    }

    async function handleSubmitForm(e?: FormEvent) {
      e?.preventDefault();
      if (!canPost) return;
      const trimmed = text.trim();
      if (!trimmed || sending || uploading) return;

      emitTypingStop();
      if (editingMessage) {
        const ok = await onSaveEdit(editingMessage.id, trimmed);
        if (ok) {
          const draft = loadChatDraft(conversationId);
          setText(draft.text);
          setCursorPos(draft.text.length);
        }
        return;
      }

      const ok = await onSendMessage(trimmed);
      if (ok) {
        setText("");
        setCursorPos(0);
        saveChatDraft(conversationId, { text: "", replyTo: null });
      }
    }

    function handleTextareaKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
      if (e.nativeEvent.isComposing) return;

      // Formatting shortcuts: Cmd/Ctrl + B, I, E
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        const code = e.code;
        const lower = e.key.toLowerCase();
        if (code === "KeyB" || lower === "b") {
          e.preventDefault();
          applyInlineMarkdownFormat("**");
          return;
        }
        if (code === "KeyI" || lower === "i") {
          e.preventDefault();
          applyInlineMarkdownFormat("*");
          return;
        }
        if (code === "KeyE" || lower === "e") {
          e.preventDefault();
          applyInlineMarkdownFormat("`");
          return;
        }
      }

      // Keyboard-navigable @mention dropdown
      if (showMentionDropdown) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionIndex((prev) => (prev + 1) % mentionSuggestions.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionIndex(
            (prev) => (prev - 1 + mentionSuggestions.length) % mentionSuggestions.length,
          );
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const picked =
            mentionSuggestions[mentionIndex % mentionSuggestions.length] ?? mentionSuggestions[0];
          if (picked) {
            handleSelectMention(picked.insertName);
          }
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          if (activeMentionMatch) {
            setDismissedMentionKey(activeMentionMatch.key);
          }
          return;
        }
      }

      // Escape cancels editing
      if (e.key === "Escape" && editingMessage) {
        e.preventDefault();
        onCancelEdit();
        return;
      }

      // ArrowUp on empty input -> edit last own message
      if (e.key === "ArrowUp" && text === "" && !editingMessage) {
        e.preventDefault();
        onRequestEditLastOwn();
        return;
      }

      // Enter sends message
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void handleSubmitForm();
      }
    }

    function handleTextChange(e: ChangeEvent<HTMLTextAreaElement>) {
      const next = e.target.value;
      setText(next);
      setCursorPos(e.target.selectionStart ?? next.length);
      if (dismissedMentionKey) {
        setDismissedMentionKey(null);
      }
      if (!editingMessage) {
        if (next.trim().length > 0) {
          emitTypingStart();
        } else {
          emitTypingStop();
        }
      }
    }

    function handleFileInputChange(e: ChangeEvent<HTMLInputElement>) {
      const selected = e.target.files ? Array.from(e.target.files) : [];
      e.target.value = "";
      if (selected.length > 0) {
        onQueueFiles(selected, text);
      }
    }

    function handleComposerPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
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
        onQueueFiles(files, text);
      }
    }

    async function handleStartVoiceRecording() {
      if (!canPost || isRecordingVoice || recordingStartingRef.current || uploading || sending) {
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        onComposerError("Ваш браузер не поддерживает запись голосовых сообщений");
        return;
      }

      recordingStartingRef.current = true;
      const mySessionId = ++recordingSessionIdRef.current;
      onComposerError(null);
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
        const supportedMime = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";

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
          void onSendVoice(voiceFile, elapsedSec, waveform);
        };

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
        onComposerError(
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

    if (!canPost) {
      return (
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
      );
    }

    const safeMentionIdx =
      mentionSuggestions.length > 0 ? mentionIndex % mentionSuggestions.length : 0;

    return (
      <div className="relative border-t border-white/[0.06] bg-[#17212b]">
        {mediaPickerOpen && (
          <div
            ref={mediaPickerWrapRef}
            className="absolute bottom-full left-3 z-30 mb-2 max-w-[calc(100%-1.5rem)]"
          >
            <EmojiStickerGifPicker
              open={mediaPickerOpen}
              onClose={() => setMediaPickerOpen(false)}
              token={token}
              isEmployee={isEmployee}
              onSelectEmoji={handleSelectEmoji}
              onSelectSticker={async (item) => {
                const ok = await onSelectMediaItem("sticker", item);
                if (ok) setMediaPickerOpen(false);
              }}
              onSelectGif={async (item) => {
                const ok = await onSelectMediaItem("gif", item);
                if (ok) setMediaPickerOpen(false);
              }}
              loadMediaLibrary={loadMediaLibrary}
              onUploadMedia={onUploadMediaLibraryItem}
            />
          </div>
        )}

        {showMentionDropdown && (
          <div
            data-testid="mention-dropdown"
            className="lsm-scroll absolute bottom-full left-3 right-3 z-20 mb-2 max-h-56 overflow-y-auto rounded-2xl border border-white/10 bg-[#17212b]/95 p-1.5 shadow-2xl backdrop-blur-md"
          >
            {mentionSuggestions.map((item, idx) => {
              const isSelected = idx === safeMentionIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`mention-option-${item.insertName}`}
                  onMouseEnter={() => setMentionIndex(idx)}
                  onClick={() => handleSelectMention(item.insertName)}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-xs transition-colors ${
                    isSelected ? "bg-sky-500/20 text-white" : "hover:bg-white/[0.07]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate font-medium text-sky-300">
                    {item.isAi && <Bot className="h-3.5 w-3.5 shrink-0 text-indigo-400" />}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.sublabel && (
                    <span className="shrink-0 truncate text-[11px] text-slate-400">
                      {item.sublabel}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {editingMessage && (
          <div
            data-testid="editing-banner"
            className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-[#17212b] px-4 py-2 text-xs"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 border-l-2 border-amber-400 pl-2.5">
              <Pencil className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <div className="min-w-0 flex-1">
                <div className="font-medium text-amber-300">Редактирование сообщения</div>
                <div className="truncate text-slate-300">{editingMessage.content}</div>
              </div>
            </div>
            <button
              type="button"
              data-testid="cancel-edit-btn"
              onClick={onCancelEdit}
              title="Отменить редактирование (Esc)"
              className="shrink-0 rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {!editingMessage && replyTo && (
          <div
            data-testid="reply-banner"
            className="flex items-center justify-between gap-2 border-b border-white/[0.06] bg-[#17212b] px-4 py-2 text-xs"
          >
            <div className="min-w-0 flex-1 border-l-2 border-sky-400 pl-2.5">
              <div className="font-medium text-sky-400">Ответ {replyTo.senderName}</div>
              <div className="truncate text-slate-300">
                {formatMessagePreview(replyTo.type, replyTo.content)}
              </div>
            </div>
            <button
              type="button"
              onClick={onCancelReply}
              title="Отменить ответ"
              className="shrink-0 rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {uploading && (
          <div
            data-testid="upload-progress-bar"
            className="border-b border-white/[0.06] bg-[#17212b] px-4 py-2 text-xs text-sky-300"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Загрузка файла...</span>
              </span>
              <span className="font-mono text-[11px] font-semibold tabular-nums">
                {uploadProgress}%
              </span>
            </div>
            <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-white/10">
              <div
                style={{ width: `${Math.max(4, Math.min(100, uploadProgress))}%` }}
                className="h-full rounded-full bg-sky-400 transition-all duration-150"
              />
            </div>
          </div>
        )}

        {isRecordingVoice ? (
          <div data-testid="voice-recording-bar" className="flex items-center gap-2.5 px-3 py-2.5">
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
          <form onSubmit={(e) => void handleSubmitForm(e)} className="flex min-w-0 items-center gap-2 px-3 py-2.5">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept="*/*"
              data-testid="chat-file-input"
              onChange={handleFileInputChange}
              className="hidden"
            />

            <div className="flex min-w-0 flex-1 items-end gap-1 rounded-3xl border border-white/[0.08] bg-[#0e1621] px-2 py-1 transition focus-within:border-sky-500/60">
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
                onChange={handleTextChange}
                onClick={(e) => updateCursorFromTarget(e.currentTarget)}
                onKeyUp={(e) => updateCursorFromTarget(e.currentTarget)}
                onSelect={(e) => updateCursorFromTarget(e.currentTarget)}
                onKeyDown={handleTextareaKeyDown}
                onPaste={handleComposerPaste}
                placeholder="Написать в чат..."
                className="max-h-32 w-full min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1.5 text-sm leading-5 text-slate-100 placeholder-slate-400 focus:outline-none"
              />

              {isEmployee && !editingMessage && scheduledCount > 0 && (
                <button
                  type="button"
                  data-testid="scheduled-messages-btn"
                  onClick={onOpenScheduledDrawer}
                  title={`Отложенные сообщения (${scheduledCount})`}
                  className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-sky-500/15 px-2 text-[11px] font-semibold text-sky-300 transition-colors hover:bg-sky-500/25"
                >
                  <CalendarClock className="h-3.5 w-3.5" />
                  <span>{scheduledCount}</span>
                </button>
              )}

              {isEmployee && !editingMessage && text.trim().length > 0 && (
                <button
                  type="button"
                  data-testid="schedule-open-btn"
                  disabled={uploading || sending || scheduling}
                  onClick={() => onOpenScheduleModal(text.trim())}
                  title="Отложить отправку"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sky-400 transition-colors hover:bg-sky-500/15 hover:text-sky-300 disabled:opacity-40"
                >
                  <Clock className="h-4 w-4" />
                </button>
              )}

              {isEmployee && !editingMessage && (
                <button
                  type="button"
                  data-testid="chat-poll-btn"
                  disabled={uploading || sending}
                  onClick={onOpenPollModal}
                  title="Создать опрос"
                  aria-label="Создать опрос"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-sky-300 disabled:opacity-40"
                >
                  <BarChart2 className="h-4 w-4" />
                </button>
              )}

              {!editingMessage && (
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
              )}
            </div>

            {editingMessage || text.trim().length > 0 ? (
              <button
                type="submit"
                disabled={sending || uploading || !text.trim()}
                onContextMenu={(e) => {
                  if (!isEmployee || editingMessage) return;
                  e.preventDefault();
                  onOpenScheduleModal(text.trim());
                }}
                title={
                  editingMessage
                    ? "Сохранить изменения"
                    : "Отправить (правый клик — отложить)"
                }
                className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-white shadow-md transition active:scale-95 disabled:opacity-35 disabled:shadow-none ${
                  editingMessage
                    ? "bg-amber-500 shadow-amber-500/20 hover:bg-amber-400"
                    : "bg-[#3390ec] shadow-sky-500/20 hover:bg-[#2b7fd4]"
                }`}
              >
                {editingMessage ? <Check className="h-4 w-4" /> : <Send className="h-4 w-4" />}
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
    );
  },
);
