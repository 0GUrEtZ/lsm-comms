import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Clipboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  useAudioRecorder,
} from "expo-audio";
import { File } from "expo-file-system";
import { Ionicons } from "@expo/vector-icons";
import { COLORS } from "../theme";
import {
  findMobileTtsVoicePreset,
  MOBILE_TTS_VOICES,
  type ActiveAgentSessionDTO,
  type AgentHeartbeatEventDTO,
  type AgentMode,
  type AgentToolExecutionDTO,
  type AgentToolProgressEventDTO,
  type MeetingActionItemDTO,
  type MeetingAiInsightsDTO,
  type MeetingCatchUpResponseDTO,
  type RegisteredAgentDTO,
  type SpeakerTalkTimeDTO,
  type TranscriptUtteranceDTO,
} from "../types";

export interface MobileAudioChunkInput {
  audioBase64: string;
  mimeType: string;
  startedAt: string;
  endedAt: string;
}

export interface MobileAudioChunkResult {
  utterance: TranscriptUtteranceDTO | null;
  ignored?: boolean;
  engine?: string;
  latencyMs?: number;
}

type PlushkinTabKey = "overview" | "insights" | "transcript";

interface PlushkinModalProps {
  visible: boolean;
  onClose: () => void;
  meetingTitle?: string;
  isHost: boolean;
  canManageInsights?: boolean;
  agents: RegisteredAgentDTO[];
  activeAgent: ActiveAgentSessionDTO | null;
  busy: boolean;
  onInvite: (mode: AgentMode, agentId?: string) => void;
  onSwitchMode: (mode: AgentMode) => void;
  onDisconnect: () => void;
  onStopSpeech: () => void;
  voiceMuted?: boolean;
  onToggleVoiceMuted?: () => void;
  serverSttAvailable?: boolean;
  segments: TranscriptUtteranceDTO[];
  latestHeartbeat: AgentHeartbeatEventDTO | null;
  toolLogs: AgentToolExecutionDTO[];
  toolProgress?: AgentToolProgressEventDTO | null;
  insights?: MeetingAiInsightsDTO | null;
  talkTime?: SpeakerTalkTimeDTO[];
  insightsLoading?: boolean;
  onRefreshInsights?: () => void;
  catchUp?: MeetingCatchUpResponseDTO | null;
  catchUpLoading?: boolean;
  catchUpError?: string | null;
  onRequestCatchUp?: (sinceMinutes?: number) => void;
  onToggleActionItem?: (item: MeetingActionItemDTO) => void;
  onCreateJiraFromActionItem?: (item: MeetingActionItemDTO) => void;
  togglingActionItemId?: string | null;
  creatingJiraItemId?: string | null;
  insightsActionError?: string | null;
  onSendUtterance: (text: string) => Promise<void>;
  onSendAudioChunk?: (chunk: MobileAudioChunkInput) => Promise<MobileAudioChunkResult>;
  ttsEngine?: string;
  ttsVoice?: string;
  canChangeVoice?: boolean;
  voiceChanging?: boolean;
  onChangeVoice?: (engine: string, voice: string) => Promise<void>;
}

const PROVIDER_COLOR: Record<AgentToolExecutionDTO["provider"], string> = {
  jira: "#60a5fa",
  confluence: "#34d399",
  comms: "#c084fc",
  room: "#fbbf24",
};

const PROVIDER_LABEL: Record<AgentToolExecutionDTO["provider"], string> = {
  jira: "JIRA",
  confluence: "CONFLUENCE",
  comms: "COMMS",
  room: "ROOM",
};

const SOURCE_LABEL: Record<string, string> = {
  server_stt: "Сервер STT",
  client_whisper: "Whisper",
  client_webspeech: "Браузер STT",
  client_mobile: "Mobile",
  server_whisper: "Запись",
  manual: "Текст",
};

const STATUS_LABEL: Record<string, string> = {
  requested: "Подключается...",
  joining: "Входит...",
  listening: "Слушает",
  thinking: "Думает...",
  waiting_for_silence: "Ждёт паузу",
  speaking: "Говорит",
  summarizing: "Саммари...",
  disconnected: "Отключён",
  error: "Ошибка",
};

const TALK_TIME_PALETTE = [
  "#8b5cf6",
  "#38bdf8",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#6366f1",
];

const MAX_MOBILE_VOICE_MS = 10_000;

function isSafeHttpUrl(url?: string | null): url is string {
  return Boolean(url && /^https?:\/\//i.test(url));
}

function formatUtteranceTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    }
  } catch {
    // Fallback below
  }
  return iso.length >= 19 ? iso.slice(11, 19) : iso;
}

function formatDurationSec(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  if (safe < 60) return `${safe}с`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs > 0 ? `${mins}м ${secs}с` : `${mins}м`;
}

function computeLocalTalkTime(segments: TranscriptUtteranceDTO[]): SpeakerTalkTimeDTO[] {
  const eligible = segments.filter(
    (seg) => seg.speakerIdentity !== "server:whisper" && seg.text.trim().length > 0,
  );
  if (eligible.length === 0) return [];

  const agg = new Map<
    string,
    {
      speakerIdentity: string;
      speakerName: string;
      speakerTier: string;
      utteranceCount: number;
      rawSeconds: number;
    }
  >();

  for (const seg of eligible) {
    const key = seg.speakerIdentity || seg.speakerName;
    let estSec = 0;
    if (seg.endedAt) {
      const diff = (Date.parse(seg.endedAt) - Date.parse(seg.startedAt)) / 1000;
      if (Number.isFinite(diff) && diff >= 0.8 && diff <= 180) {
        estSec = diff;
      }
    }
    if (estSec <= 0) {
      const words = seg.text.trim().split(/\s+/).filter(Boolean).length;
      estSec = Math.max(1, words * 0.45);
    }

    const existing = agg.get(key);
    if (existing) {
      existing.utteranceCount += 1;
      existing.rawSeconds += estSec;
    } else {
      agg.set(key, {
        speakerIdentity: key,
        speakerName: seg.speakerName,
        speakerTier: seg.speakerTier ?? "internal",
        utteranceCount: 1,
        rawSeconds: estSec,
      });
    }
  }

  const list = Array.from(agg.values()).map((item) => ({
    speakerIdentity: item.speakerIdentity,
    speakerName: item.speakerName,
    speakerTier: item.speakerTier,
    utteranceCount: item.utteranceCount,
    estimatedSeconds: Math.max(1, Math.round(item.rawSeconds)),
  }));

  const totalSeconds = list.reduce((sum, item) => sum + item.estimatedSeconds, 0);
  return list
    .map((item) => ({
      ...item,
      sharePct:
        totalSeconds > 0 ? Math.round((item.estimatedSeconds / totalSeconds) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.estimatedSeconds - a.estimatedSeconds || b.utteranceCount - a.utteranceCount);
}

function buildInsightsSummaryText(
  meetingTitle: string | undefined,
  insights: MeetingAiInsightsDTO | null | undefined,
): string {
  if (!insights) return "";
  const lines: string[] = [];
  if (meetingTitle?.trim()) {
    lines.push(`Итоги встречи: ${meetingTitle.trim()}`, "");
  }
  if (insights.summary.trim()) {
    lines.push("Резюме:", insights.summary.trim(), "");
  }
  if (insights.decisions.length > 0) {
    lines.push("Решения:");
    for (const d of insights.decisions) {
      lines.push(`• ${d}`);
    }
    lines.push("");
  }
  if (insights.actionItems.length > 0) {
    lines.push("Задачи (Action Items):");
    for (const item of insights.actionItems) {
      const mark = item.status === "done" ? "[x]" : "[ ]";
      const meta = [
        item.assigneeName ? `@${item.assigneeName}` : null,
        item.dueDate ? `до ${item.dueDate}` : null,
        item.jiraKey ? item.jiraKey : null,
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`${mark} ${item.text}${meta ? ` (${meta})` : ""}`);
    }
    lines.push("");
  }
  if (insights.openQuestions.length > 0) {
    lines.push("Открытые вопросы:");
    for (const q of insights.openQuestions) {
      lines.push(`? ${q}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

export function PlushkinModal({
  visible,
  onClose,
  meetingTitle,
  isHost,
  canManageInsights = true,
  agents,
  activeAgent,
  busy,
  onInvite,
  onSwitchMode,
  onDisconnect,
  onStopSpeech,
  voiceMuted = false,
  onToggleVoiceMuted,
  serverSttAvailable = true,
  segments,
  latestHeartbeat,
  toolLogs,
  toolProgress = null,
  insights = null,
  talkTime = [],
  insightsLoading = false,
  onRefreshInsights,
  catchUp = null,
  catchUpLoading = false,
  catchUpError = null,
  onRequestCatchUp,
  onToggleActionItem,
  onCreateJiraFromActionItem,
  togglingActionItemId = null,
  creatingJiraItemId = null,
  insightsActionError = null,
  onSendUtterance,
  onSendAudioChunk,
  ttsEngine,
  ttsVoice,
  canChangeVoice = false,
  voiceChanging = false,
  onChangeVoice,
}: PlushkinModalProps) {
  const [activeTab, setActiveTab] = useState<PlushkinTabKey>("overview");
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [heartbeatExpanded, setHeartbeatExpanded] = useState(false);
  const [catchUpCollapsed, setCatchUpCollapsed] = useState(false);
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [transcribingVoice, setTranscribingVoice] = useState(false);
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [sttStatusText, setSttStatusText] = useState<string>(
    serverSttAvailable
      ? "Серверный STT готов — нажмите микрофон для голосовой реплики"
      : "Серверный STT отключён администратором",
  );

  const recorder = useAudioRecorder(RecordingPresets.LOW_QUALITY);
  const recordingStartedAtRef = useRef<string | null>(null);
  const autoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const plushkinDefault = agents.find((a) => a.slug === "plushkin") ?? agents[0] ?? null;
  const effectiveAgentId = selectedAgentId || plushkinDefault?.id || "";

  useEffect(() => {
    if (!recordingVoice && !transcribingVoice) {
      setSttStatusText(
        serverSttAvailable
          ? "Серверный STT готов — нажмите микрофон для голосовой реплики"
          : "Серверный STT отключён администратором",
      );
    }
  }, [recordingVoice, serverSttAvailable, transcribingVoice]);

  useEffect(() => {
    if (catchUp) {
      setCatchUpCollapsed(false);
    }
  }, [catchUp]);

  const stopAndTranscribeVoice = useCallback(async () => {
    if (autoStopTimerRef.current) {
      clearTimeout(autoStopTimerRef.current);
      autoStopTimerRef.current = null;
    }
    setRecordingVoice(false);
    if (!onSendAudioChunk) return;

    const startedAt = recordingStartedAtRef.current ?? new Date().toISOString();
    recordingStartedAtRef.current = null;
    const endedAt = new Date().toISOString();

    setTranscribingVoice(true);
    setSttStatusText("Распознавание речи на сервере...");
    let recordedUri: string | null = null;
    try {
      await recorder.stop();
      recordedUri = recorder.uri ?? null;
      if (!recordedUri) {
        setSttStatusText("Не удалось получить аудиофайл записи");
        return;
      }

      const file = new File(recordedUri);
      const audioBase64 = await file.base64();
      try {
        if (file.exists) file.delete();
      } catch {
        // ignore cache cleanup error
      }

      if (!audioBase64 || audioBase64.length < 100) {
        setSttStatusText("Фраза слишком короткая — попробуйте ещё раз");
        return;
      }

      const res = await onSendAudioChunk({
        audioBase64,
        mimeType: "audio/m4a",
        startedAt,
        endedAt,
      });

      if (res.ignored || !res.utterance) {
        setSttStatusText("Речь не обнаружена (тишина или шум)");
      } else {
        const ms = typeof res.latencyMs === "number" ? ` · ${res.latencyMs} мс` : "";
        setSttStatusText(`Распознано (${res.engine || "server_stt"}${ms})`);
      }
    } catch (err) {
      if (recordedUri) {
        try {
          const f = new File(recordedUri);
          if (f.exists) f.delete();
        } catch {
          // ignore
        }
      }
      setSttStatusText(
        err instanceof Error ? `Ошибка STT: ${err.message}` : "Ошибка распознавания на сервере",
      );
    } finally {
      setTranscribingVoice(false);
    }
  }, [onSendAudioChunk, recorder]);

  const handleToggleVoiceCapture = useCallback(async () => {
    if (transcribingVoice || !onSendAudioChunk || !serverSttAvailable) return;

    if (recordingVoice) {
      await stopAndTranscribeVoice();
      return;
    }

    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setSttStatusText("Нет доступа к микрофону для записи реплики");
        return;
      }

      await recorder.prepareToRecordAsync();
      recordingStartedAtRef.current = new Date().toISOString();
      recorder.record();
      setRecordingVoice(true);
      setSttStatusText("Запись фразы (нажмите стоп, автостоп 10 с)...");

      if (autoStopTimerRef.current) clearTimeout(autoStopTimerRef.current);
      autoStopTimerRef.current = setTimeout(() => {
        autoStopTimerRef.current = null;
        void stopAndTranscribeVoice();
      }, MAX_MOBILE_VOICE_MS);
    } catch (err) {
      setRecordingVoice(false);
      setSttStatusText(
        err instanceof Error
          ? `Не удалось начать запись: ${err.message}`
          : "Не удалось захватить микрофон",
      );
    }
  }, [
    onSendAudioChunk,
    recorder,
    recordingVoice,
    serverSttAvailable,
    stopAndTranscribeVoice,
    transcribingVoice,
  ]);

  useEffect(() => {
    if (!visible && recordingVoice) {
      void stopAndTranscribeVoice();
    }
  }, [recordingVoice, stopAndTranscribeVoice, visible]);

  useEffect(() => {
    return () => {
      if (autoStopTimerRef.current) {
        clearTimeout(autoStopTimerRef.current);
        autoStopTimerRef.current = null;
      }
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const handleSend = async () => {
    const trimmed = inputText.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await onSendUtterance(trimmed);
      setInputText("");
    } catch {
      // Error surfaced by parent
    } finally {
      setSending(false);
    }
  };

  const handleSelectTab = (tab: PlushkinTabKey) => {
    setActiveTab(tab);
    if (tab !== "overview") {
      onRefreshInsights?.();
    }
  };

  const summaryText = useMemo(
    () => buildInsightsSummaryText(meetingTitle, insights),
    [insights, meetingTitle],
  );

  const handleCopySummary = useCallback(async () => {
    if (!summaryText) return;
    try {
      if (typeof Clipboard?.setString === "function") {
        Clipboard.setString(summaryText);
        setCopiedSummary(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopiedSummary(false);
        }, 2400);
        return;
      }
    } catch {
      // Fall back to Share sheet below
    }
    try {
      await Share.share({
        title: meetingTitle ? `Итоги: ${meetingTitle}` : "Итоги встречи",
        message: summaryText,
      });
    } catch {
      // Ignore user cancel
    }
  }, [meetingTitle, summaryText]);

  const handleShareSummary = useCallback(async () => {
    if (!summaryText) return;
    try {
      await Share.share({
        title: meetingTitle ? `Итоги: ${meetingTitle}` : "Итоги встречи",
        message: summaryText,
      });
    } catch {
      // Ignore user cancel
    }
  }, [meetingTitle, summaryText]);

  const effectiveTalkTime = useMemo(
    () => (talkTime.length > 0 ? talkTime : computeLocalTalkTime(segments)),
    [segments, talkTime],
  );

  const filteredSegments = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) {
      return segments.slice(-80);
    }
    return segments.filter(
      (seg) =>
        seg.text.toLowerCase().includes(q) ||
        seg.speakerName.toLowerCase().includes(q) ||
        (SOURCE_LABEL[seg.source] ?? seg.source).toLowerCase().includes(q),
    );
  }, [segments, transcriptQuery]);

  const actionItems = insights?.actionItems ?? [];
  const decisions = insights?.decisions ?? [];
  const openQuestions = insights?.openQuestions ?? [];
  const openActionCount = actionItems.filter((item) => item.status !== "done").length;
  const hasInsightsContent = Boolean(
    insights &&
      (insights.summary.trim() ||
        decisions.length > 0 ||
        actionItems.length > 0 ||
        openQuestions.length > 0),
  );
  const insightsBadgeCount = openActionCount > 0 ? openActionCount : decisions.length + openQuestions.length;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <View style={styles.headerIconCircle}>
              <Ionicons name="sparkles" size={18} color="#c4b5fd" />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={styles.headerTitleRow}>
                <Text style={styles.title} numberOfLines={1}>
                  {activeAgent?.displayName || "Плюшкин (ИИ-агент)"}
                </Text>
                {activeAgent && (
                  <View style={styles.statusPill}>
                    <Text style={styles.statusPillText} numberOfLines={1}>
                      {STATUS_LABEL[activeAgent.status] || activeAgent.status}
                    </Text>
                  </View>
                )}
              </View>
              <Text style={styles.subtitle} numberOfLines={1}>
                {activeAgent
                  ? activeAgent.detail ||
                    (activeAgent.mode === "active_voice"
                      ? "Активный режим · Wake-word + Heartbeat"
                      : "Постобработка (запись → саммари)")
                  : "Постобработка и активный ассистент"}
              </Text>
            </View>
          </View>
          <Pressable style={styles.closeBtn} onPress={onClose} accessibilityLabel="Закрыть панель Плюшкина">
            <Ionicons name="close" size={20} color="#fff" />
          </Pressable>
        </View>

        {/* 3-Tab Segmented Bar */}
        <View style={styles.tabBar}>
          <Pressable
            testID="plushkin-tab-overview"
            style={[styles.tabBtn, activeTab === "overview" && styles.tabBtnActive]}
            onPress={() => handleSelectTab("overview")}
          >
            <Text style={[styles.tabText, activeTab === "overview" && styles.tabTextActive]}>
              Обзор
            </Text>
            {toolProgress?.status === "running" && <View style={styles.tabLiveDot} />}
          </Pressable>

          <Pressable
            testID="plushkin-tab-insights"
            style={[styles.tabBtn, activeTab === "insights" && styles.tabBtnActive]}
            onPress={() => handleSelectTab("insights")}
          >
            <Text
              style={[styles.tabText, activeTab === "insights" && styles.tabTextActive]}
              numberOfLines={1}
            >
              Задачи и решения
            </Text>
            {insightsBadgeCount > 0 && (
              <View style={styles.tabCountBadge}>
                <Text style={styles.tabCountText}>{insightsBadgeCount}</Text>
              </View>
            )}
          </Pressable>

          <Pressable
            testID="plushkin-tab-transcript"
            style={[styles.tabBtn, activeTab === "transcript" && styles.tabBtnActive]}
            onPress={() => handleSelectTab("transcript")}
          >
            <Text style={[styles.tabText, activeTab === "transcript" && styles.tabTextActive]}>
              Транскрипт
            </Text>
            {segments.length > 0 && (
              <View style={styles.tabCountBadge}>
                <Text style={styles.tabCountText}>{segments.length}</Text>
              </View>
            )}
          </Pressable>
        </View>

        {/* TAB 1: ОБЗОР */}
        {activeTab === "overview" && (
          <>
            <ScrollView
              style={styles.body}
              contentContainerStyle={{ paddingBottom: 20, gap: 12 }}
              keyboardShouldPersistTaps="handled"
            >
              {/* Controls */}
              <View style={styles.controlsCard}>
                {isHost && !activeAgent && (
                  <View style={{ gap: 8 }}>
                    {agents.length > 1 && (
                      <ScrollView
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={{ gap: 6 }}
                      >
                        {agents.map((a) => {
                          const selected = a.id === effectiveAgentId;
                          return (
                            <Pressable
                              key={a.id}
                              style={[styles.chipBtn, selected && styles.chipBtnActive]}
                              onPress={() => setSelectedAgentId(a.id)}
                            >
                              <Text style={styles.chipText}>{a.displayName}</Text>
                            </Pressable>
                          );
                        })}
                      </ScrollView>
                    )}
                    <View style={styles.modeRow}>
                      <Pressable
                        style={[styles.modeBtn, styles.modeBtnPrimary]}
                        disabled={busy || !effectiveAgentId}
                        onPress={() => onInvite("active_voice", effectiveAgentId)}
                      >
                        <Text style={styles.modeBtnTitle}>Активный Плюшкин</Text>
                        <Text style={styles.modeBtnDesc}>Серверный STT, Heartbeat, Jira</Text>
                      </Pressable>
                      <Pressable
                        style={styles.modeBtn}
                        disabled={busy || !effectiveAgentId}
                        onPress={() => onInvite("passive_notetaker", effectiveAgentId)}
                      >
                        <Text style={styles.modeBtnTitle}>Постобработка</Text>
                        <Text style={styles.modeBtnDesc}>Запись → Саммари</Text>
                      </Pressable>
                    </View>
                  </View>
                )}

                {activeAgent && (
                  <View style={styles.activeRow}>
                    {isHost && (
                      <>
                        <Pressable
                          style={[
                            styles.chipBtn,
                            activeAgent.mode === "active_voice" && styles.chipBtnActive,
                          ]}
                          disabled={busy}
                          onPress={() => onSwitchMode("active_voice")}
                        >
                          <Text style={styles.chipText}>Активный</Text>
                        </Pressable>
                        <Pressable
                          style={[
                            styles.chipBtn,
                            activeAgent.mode === "passive_notetaker" && styles.chipBtnActive,
                          ]}
                          disabled={busy}
                          onPress={() => onSwitchMode("passive_notetaker")}
                        >
                          <Text style={styles.chipText}>Постобработка</Text>
                        </Pressable>
                      </>
                    )}
                    {activeAgent.status === "speaking" && (
                      <Pressable style={styles.warnChip} onPress={onStopSpeech}>
                        <Text style={styles.chipText}>Прервать</Text>
                      </Pressable>
                    )}
                    {onToggleVoiceMuted && (
                      <Pressable
                        style={[styles.chipBtn, voiceMuted && styles.warnChip]}
                        onPress={onToggleVoiceMuted}
                      >
                        <Text style={styles.chipText}>
                          {voiceMuted ? "Без звука" : "Голос вкл"}
                        </Text>
                      </Pressable>
                    )}
                    {isHost && (
                      <Pressable style={styles.dangerChip} disabled={busy} onPress={onDisconnect}>
                        <Text style={styles.chipText}>Отключить</Text>
                      </Pressable>
                    )}
                  </View>
                )}

                {/* Server STT status strip */}
                <View style={styles.sttBanner}>
                  <Ionicons
                    name={recordingVoice ? "radio-button-on" : "mic-outline"}
                    size={15}
                    color={
                      recordingVoice
                        ? "#fb7185"
                        : serverSttAvailable
                          ? "#34d399"
                          : "#94a3b8"
                    }
                  />
                  <Text style={styles.sttBannerText} numberOfLines={2}>
                    {sttStatusText}
                  </Text>
                </View>

                {/* Voice preset indicator & selector */}
                <View style={styles.voiceBox}>
                  <View style={styles.voiceHeaderRow}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                      <Ionicons name="volume-medium-outline" size={15} color="#c4b5fd" />
                      <Text style={styles.sttBannerText} numberOfLines={1}>
                        Голос:{" "}
                        {findMobileTtsVoicePreset(ttsVoice)?.shortLabel ||
                          ttsVoice ||
                          ttsEngine ||
                          "Авто"}
                      </Text>
                    </View>
                    {canChangeVoice && onChangeVoice && (
                      <Pressable
                        style={styles.chipBtn}
                        disabled={voiceChanging}
                        onPress={() => setVoicePickerOpen((prev) => !prev)}
                      >
                        <Text style={styles.chipText}>
                          {voiceChanging ? "Сохраняю..." : voicePickerOpen ? "Скрыть" : "Сменить"}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                  {voicePickerOpen && canChangeVoice && onChangeVoice && (
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={{ gap: 6, paddingTop: 6 }}
                    >
                      {MOBILE_TTS_VOICES.map((v) => {
                        const selected = (ttsVoice || "").toLowerCase() === v.id.toLowerCase();
                        return (
                          <Pressable
                            key={v.id}
                            style={[styles.chipBtn, selected && styles.chipBtnActive]}
                            disabled={voiceChanging}
                            onPress={() => {
                              void onChangeVoice(v.engine, v.id).then(() =>
                                setVoicePickerOpen(false),
                              );
                            }}
                          >
                            <Text style={styles.chipText}>{v.shortLabel}</Text>
                          </Pressable>
                        );
                      })}
                    </ScrollView>
                  )}
                </View>
              </View>

              {/* Live tool-execution progress badge */}
              {toolProgress && (
                <View
                  style={[
                    styles.toolProgressCard,
                    toolProgress.status === "done" && styles.toolProgressDone,
                    toolProgress.status === "error" && styles.toolProgressError,
                  ]}
                >
                  {toolProgress.status === "running" ? (
                    <ActivityIndicator size="small" color="#c4b5fd" />
                  ) : (
                    <Ionicons
                      name={toolProgress.status === "done" ? "checkmark-circle" : "alert-circle"}
                      size={18}
                      color={toolProgress.status === "done" ? "#34d399" : "#fda4af"}
                    />
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <View style={styles.toolProgressHeader}>
                      <Text style={styles.toolProgressProvider}>
                        {toolProgress.provider.toUpperCase()} · {toolProgress.toolName}
                      </Text>
                      <Text style={styles.toolProgressStatus}>
                        {toolProgress.status === "running"
                          ? "Выполняется..."
                          : toolProgress.status === "done"
                            ? "Готово"
                            : "Ошибка"}
                      </Text>
                    </View>
                    <Text style={styles.cardText}>{toolProgress.label}</Text>
                  </View>
                </View>
              )}

              {/* Private Catch-Up: "Что я пропустил?" */}
              {onRequestCatchUp && (
                <View style={styles.catchUpContainer}>
                  <View style={styles.catchUpButtonsRow}>
                    <Pressable
                      testID="plushkin-catchup-btn"
                      style={[
                        styles.catchUpBtn,
                        (!canManageInsights || catchUpLoading) && { opacity: 0.45 },
                      ]}
                      disabled={!canManageInsights || catchUpLoading}
                      onPress={() => onRequestCatchUp()}
                    >
                      {catchUpLoading ? (
                        <ActivityIndicator size="small" color="#fff" />
                      ) : (
                        <Ionicons name="time-outline" size={16} color="#fff" />
                      )}
                      <Text style={styles.catchUpBtnText}>Что я пропустил?</Text>
                    </Pressable>
                    <Pressable
                      style={[
                        styles.catchUpQuickBtn,
                        (!canManageInsights || catchUpLoading) && { opacity: 0.45 },
                      ]}
                      disabled={!canManageInsights || catchUpLoading}
                      onPress={() => onRequestCatchUp(10)}
                    >
                      <Text style={styles.catchUpQuickBtnText}>10 мин</Text>
                    </Pressable>
                  </View>
                  <Text style={styles.catchUpHint}>
                    Приватная сводка — видна только вам
                  </Text>

                  {catchUpError && (
                    <View style={styles.errorBanner}>
                      <Ionicons name="alert-circle-outline" size={15} color="#fda4af" />
                      <Text style={styles.errorBannerText}>{catchUpError}</Text>
                    </View>
                  )}

                  {catchUp && (
                    <View style={styles.catchUpCard}>
                      <View style={styles.catchUpCardHeader}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                          <Ionicons name="eye-off-outline" size={14} color="#7dd3fc" />
                          <Text style={styles.catchUpCardTitle}>
                            Личная сводка · {formatUtteranceTime(catchUp.generatedAt)}
                          </Text>
                        </View>
                        <Pressable onPress={() => setCatchUpCollapsed((p) => !p)}>
                          <Text style={styles.expandToggleText}>
                            {catchUpCollapsed ? "Развернуть" : "Свернуть"}
                          </Text>
                        </Pressable>
                      </View>
                      {!catchUpCollapsed && (
                        <View style={{ gap: 8, marginTop: 6 }}>
                          <Text style={styles.cardText}>{catchUp.summary}</Text>
                          {catchUp.keyPoints.length > 0 && (
                            <View style={{ gap: 3 }}>
                              <Text style={styles.catchUpSubheading}>Ключевые реплики:</Text>
                              {catchUp.keyPoints.map((pt, idx) => (
                                <Text key={`${idx}-${pt.slice(0, 16)}`} style={styles.catchUpBullet}>
                                  • {pt}
                                </Text>
                              ))}
                            </View>
                          )}
                          {catchUp.decisions.length > 0 && (
                            <View style={{ gap: 3 }}>
                              <Text style={styles.catchUpSubheading}>Решения:</Text>
                              {catchUp.decisions.map((d, idx) => (
                                <Text key={`${idx}-${d.slice(0, 16)}`} style={styles.catchUpBullet}>
                                  ✓ {d}
                                </Text>
                              ))}
                            </View>
                          )}
                          {catchUp.actionItems.length > 0 && (
                            <View style={{ gap: 3 }}>
                              <Text style={styles.catchUpSubheading}>Задачи:</Text>
                              {catchUp.actionItems.map((ai) => (
                                <Text key={ai.id} style={styles.catchUpBullet}>
                                  {ai.status === "done" ? "☑" : "☐"} {ai.text}
                                  {ai.assigneeName ? ` (@${ai.assigneeName})` : ""}
                                </Text>
                              ))}
                            </View>
                          )}
                        </View>
                      )}
                    </View>
                  )}
                </View>
              )}

              {/* Heartbeat Summary */}
              {latestHeartbeat && (
                <View style={styles.heartbeatCard}>
                  <View style={styles.heartbeatHeader}>
                    <Text style={styles.sectionTitle} numberOfLines={1}>
                      Heartbeat #{latestHeartbeat.tickNumber} •{" "}
                      {Math.round(latestHeartbeat.confidence * 100)}%
                    </Text>
                    {latestHeartbeat.summary.length > 180 && (
                      <Pressable onPress={() => setHeartbeatExpanded((prev) => !prev)}>
                        <Text style={styles.expandToggleText}>
                          {heartbeatExpanded ? "Свернуть" : "Развернуть"}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                  <Text
                    style={styles.cardText}
                    numberOfLines={
                      latestHeartbeat.summary.length > 180 && !heartbeatExpanded ? 4 : undefined
                    }
                  >
                    {latestHeartbeat.summary}
                  </Text>
                  {!!latestHeartbeat.reason && (
                    <Text style={styles.mutedText}>{latestHeartbeat.reason}</Text>
                  )}
                </View>
              )}

              {/* Tool Logs */}
              {toolLogs.length > 0 && (
                <View style={styles.sectionBox}>
                  <Text style={styles.sectionTitle}>
                    Действия (Jira / Confluence / Comms / Room)
                  </Text>
                  {toolLogs.slice(0, 8).map((log) => (
                    <View key={log.id} style={styles.toolItem}>
                      <View style={styles.toolItemTop}>
                        <Text
                          style={[
                            styles.toolProvider,
                            { color: PROVIDER_COLOR[log.provider] ?? "#38bdf8" },
                          ]}
                        >
                          {PROVIDER_LABEL[log.provider] ?? log.provider.toUpperCase()} •{" "}
                          {log.toolName}
                        </Text>
                        <Text
                          style={[
                            styles.toolStatusText,
                            { color: log.status === "ok" ? "#34d399" : "#fda4af" },
                          ]}
                        >
                          {log.status === "ok" ? "OK" : "ERR"}
                        </Text>
                      </View>
                      <Text style={styles.cardText}>{log.summary}</Text>
                      {isSafeHttpUrl(log.url) && (
                        <Pressable onPress={() => void Linking.openURL(log.url!)}>
                          <Text style={styles.linkText}>Открыть ссылку</Text>
                        </Pressable>
                      )}
                    </View>
                  ))}
                </View>
              )}

              {!latestHeartbeat && toolLogs.length === 0 && !toolProgress && (
                <View style={styles.emptyBox}>
                  <Text style={styles.mutedText}>
                    Отправьте голосовую или текстовую команду Плюшкину ниже — здесь появятся
                    живой прогресс, Heartbeat-сводка и журнал действий.
                  </Text>
                </View>
              )}
            </ScrollView>

            {/* Push-to-record + manual command input */}
            <View style={styles.inputRow}>
              {onSendAudioChunk && (
                <Pressable
                  style={[
                    styles.voiceBtn,
                    recordingVoice && styles.voiceBtnRecording,
                    (!serverSttAvailable || transcribingVoice) && { opacity: 0.45 },
                  ]}
                  disabled={!serverSttAvailable || transcribingVoice}
                  onPress={() => void handleToggleVoiceCapture()}
                  accessibilityLabel={
                    recordingVoice
                      ? "Остановить запись фразы"
                      : "Сказать фразу через серверный STT"
                  }
                >
                  {transcribingVoice ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Ionicons name={recordingVoice ? "stop" : "mic"} size={18} color="#fff" />
                  )}
                </Pressable>
              )}
              <TextInput
                testID="plushkin-command-input"
                value={inputText}
                onChangeText={setInputText}
                placeholder="Плюшкин, запусти запись / поставь задачу..."
                placeholderTextColor={COLORS.textMuted}
                multiline
                maxLength={500}
                style={styles.textInput}
                onSubmitEditing={() => void handleSend()}
              />
              <Pressable
                testID="plushkin-command-send"
                style={[styles.sendBtn, (!inputText.trim() || sending) && { opacity: 0.45 }]}
                disabled={!inputText.trim() || sending}
                onPress={() => void handleSend()}
              >
                <Ionicons name="send" size={18} color="#fff" />
              </Pressable>
            </View>
          </>
        )}

        {/* TAB 2: ЗАДАЧИ И РЕШЕНИЯ */}
        {activeTab === "insights" && (
          <ScrollView
            style={styles.body}
            contentContainerStyle={{ paddingBottom: 28, gap: 12 }}
          >
            {/* Actions Toolbar: Refresh, Copy, Share */}
            <View style={styles.insightsToolbar}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                {onRefreshInsights && (
                  <Pressable
                    style={styles.toolbarBtn}
                    disabled={insightsLoading}
                    onPress={onRefreshInsights}
                  >
                    {insightsLoading ? (
                      <ActivityIndicator size="small" color="#c4b5fd" />
                    ) : (
                      <Ionicons name="refresh" size={14} color="#c4b5fd" />
                    )}
                    <Text style={styles.toolbarBtnText}>Обновить</Text>
                  </Pressable>
                )}
                {insights?.updatedAt && (
                  <Text style={styles.mutedText} numberOfLines={1}>
                    {formatUtteranceTime(insights.updatedAt)}
                  </Text>
                )}
              </View>

              <Pressable
                testID="plushkin-copy-summary-btn"
                style={[styles.toolbarBtn, !hasInsightsContent && { opacity: 0.45 }]}
                disabled={!hasInsightsContent}
                onPress={() => void handleCopySummary()}
              >
                <Ionicons
                  name={copiedSummary ? "checkmark" : "copy-outline"}
                  size={14}
                  color={copiedSummary ? "#34d399" : "#cbd5e1"}
                />
                <Text
                  style={[styles.toolbarBtnText, copiedSummary && { color: "#34d399" }]}
                >
                  {copiedSummary ? "Скопировано" : "Копировать"}
                </Text>
              </Pressable>

              <Pressable
                testID="plushkin-share-summary-btn"
                style={[styles.toolbarBtn, !hasInsightsContent && { opacity: 0.45 }]}
                disabled={!hasInsightsContent}
                onPress={() => void handleShareSummary()}
              >
                <Ionicons name="share-outline" size={14} color="#cbd5e1" />
                <Text style={styles.toolbarBtnText}>Поделиться</Text>
              </Pressable>
            </View>

            {insightsActionError && (
              <View style={styles.errorBanner}>
                <Ionicons name="alert-circle-outline" size={15} color="#fda4af" />
                <Text style={styles.errorBannerText}>{insightsActionError}</Text>
              </View>
            )}

            {insightsLoading && !hasInsightsContent ? (
              <View style={styles.loadingStateBox}>
                <ActivityIndicator color="#c4b5fd" />
                <Text style={styles.mutedText}>Загрузка итогов встречи...</Text>
              </View>
            ) : !hasInsightsContent ? (
              <View style={styles.emptyBox}>
                <Ionicons name="document-text-outline" size={28} color="#64748b" />
                <Text style={styles.emptyTitle}>Решения и задачи пока не сформированы</Text>
                <Text style={styles.mutedText}>
                  Плюшкин автоматически выделяет ключевые решения, поручения и открытые вопросы по
                  ходу встречи или после постобработки.
                </Text>
              </View>
            ) : (
              <>
                {Boolean(insights?.summary.trim()) && (
                  <View style={styles.insightsCard}>
                    <Text style={styles.sectionTitle}>Резюме встречи</Text>
                    <Text style={styles.cardText}>{insights!.summary.trim()}</Text>
                  </View>
                )}

                {/* Action Items */}
                <View style={styles.sectionBox}>
                  <View style={styles.sectionHeaderRow}>
                    <Text style={styles.sectionTitle}>
                      Задачи ({actionItems.length})
                    </Text>
                    {actionItems.length > 0 && (
                      <Text style={styles.mutedText}>
                        Открытых: {openActionCount}
                      </Text>
                    )}
                  </View>

                  {actionItems.length === 0 ? (
                    <Text style={styles.mutedText}>Пункты действий пока не зафиксированы.</Text>
                  ) : (
                    actionItems.map((item) => {
                      const isDone = item.status === "done";
                      const isToggling = togglingActionItemId === item.id;
                      const isCreatingJira = creatingJiraItemId === item.id;

                      return (
                        <View
                          key={item.id}
                          style={[styles.actionItemCard, isDone && styles.actionItemCardDone]}
                        >
                          <View style={styles.actionItemMainRow}>
                            <Pressable
                              style={[
                                styles.checkboxBtn,
                                isDone && styles.checkboxBtnDone,
                                (!canManageInsights || isToggling) && { opacity: 0.6 },
                              ]}
                              disabled={!canManageInsights || isToggling || !onToggleActionItem}
                              onPress={() => onToggleActionItem?.(item)}
                              accessibilityLabel={
                                isDone ? "Отметить задачу открытой" : "Отметить задачу выполненной"
                              }
                            >
                              {isToggling ? (
                                <ActivityIndicator size="small" color="#c4b5fd" />
                              ) : (
                                <Ionicons
                                  name={isDone ? "checkmark" : "ellipse-outline"}
                                  size={14}
                                  color={isDone ? "#fff" : "#64748b"}
                                />
                              )}
                            </Pressable>

                            <View style={{ flex: 1, gap: 6, minWidth: 0 }}>
                              <Text
                                style={[
                                  styles.cardText,
                                  isDone && styles.actionItemTextDone,
                                ]}
                              >
                                {item.text}
                              </Text>

                              <View style={styles.actionItemMetaRow}>
                                {item.assigneeName ? (
                                  <View style={styles.metaChip}>
                                    <Ionicons name="person-outline" size={11} color="#cbd5e1" />
                                    <Text style={styles.metaChipText}>{item.assigneeName}</Text>
                                  </View>
                                ) : null}

                                {item.dueDate ? (
                                  <View style={styles.metaChip}>
                                    <Ionicons name="calendar-outline" size={11} color="#cbd5e1" />
                                    <Text style={styles.metaChipText}>{item.dueDate}</Text>
                                  </View>
                                ) : null}

                                {item.jiraKey ? (
                                  <Pressable
                                    style={styles.jiraLinkedBadge}
                                    disabled={!isSafeHttpUrl(item.jiraUrl)}
                                    onPress={() => {
                                      if (isSafeHttpUrl(item.jiraUrl)) {
                                        void Linking.openURL(item.jiraUrl);
                                      }
                                    }}
                                  >
                                    <Ionicons name="pricetag" size={11} color="#93c5fd" />
                                    <Text style={styles.jiraLinkedText}>{item.jiraKey}</Text>
                                    {isSafeHttpUrl(item.jiraUrl) && (
                                      <Ionicons name="open-outline" size={11} color="#93c5fd" />
                                    )}
                                  </Pressable>
                                ) : (
                                  canManageInsights &&
                                  onCreateJiraFromActionItem && (
                                    <Pressable
                                      style={[
                                        styles.createJiraBtn,
                                        isCreatingJira && { opacity: 0.6 },
                                      ]}
                                      disabled={isCreatingJira}
                                      onPress={() => onCreateJiraFromActionItem(item)}
                                    >
                                      {isCreatingJira ? (
                                        <ActivityIndicator size="small" color="#93c5fd" />
                                      ) : (
                                        <Ionicons name="add-circle-outline" size={13} color="#93c5fd" />
                                      )}
                                      <Text style={styles.createJiraBtnText}>
                                        {isCreatingJira ? "Создаю..." : "В Jira"}
                                      </Text>
                                    </Pressable>
                                  )
                                )}
                              </View>
                            </View>
                          </View>
                        </View>
                      );
                    })
                  )}
                </View>

                {/* Decisions */}
                <View style={styles.sectionBox}>
                  <Text style={styles.sectionTitle}>Решения ({decisions.length})</Text>
                  {decisions.length === 0 ? (
                    <Text style={styles.mutedText}>Принятых решений пока нет.</Text>
                  ) : (
                    decisions.map((decision, idx) => (
                      <View key={`${idx}-${decision.slice(0, 20)}`} style={styles.decisionItem}>
                        <Ionicons name="checkmark-circle" size={16} color="#34d399" />
                        <Text style={[styles.cardText, { flex: 1 }]}>{decision}</Text>
                      </View>
                    ))
                  )}
                </View>

                {/* Open Questions */}
                <View style={styles.sectionBox}>
                  <Text style={styles.sectionTitle}>Открытые вопросы ({openQuestions.length})</Text>
                  {openQuestions.length === 0 ? (
                    <Text style={styles.mutedText}>Открытых вопросов нет.</Text>
                  ) : (
                    openQuestions.map((question, idx) => (
                      <View key={`${idx}-${question.slice(0, 20)}`} style={styles.questionItem}>
                        <Ionicons name="help-circle" size={16} color="#fbbf24" />
                        <Text style={[styles.cardText, { flex: 1 }]}>{question}</Text>
                      </View>
                    ))
                  )}
                </View>
              </>
            )}
          </ScrollView>
        )}

        {/* TAB 3: ТРАНСКРИПТ */}
        {activeTab === "transcript" && (
          <View style={{ flex: 1 }}>
            {/* Keyword filter */}
            <View style={styles.searchBarWrap}>
              <View style={styles.searchInputBox}>
                <Ionicons name="search" size={15} color={COLORS.textMuted} />
                <TextInput
                  testID="plushkin-transcript-search-input"
                  value={transcriptQuery}
                  onChangeText={setTranscriptQuery}
                  placeholder="Фильтр по ключевому слову или спикеру..."
                  placeholderTextColor={COLORS.textMuted}
                  style={styles.searchInput}
                />
                {transcriptQuery.length > 0 && (
                  <Pressable hitSlop={6} onPress={() => setTranscriptQuery("")}>
                    <Ionicons name="close-circle" size={16} color={COLORS.textMuted} />
                  </Pressable>
                )}
              </View>
            </View>

            <ScrollView
              style={styles.body}
              contentContainerStyle={{ paddingBottom: 28, gap: 12 }}
              keyboardShouldPersistTaps="handled"
            >
              {/* Speaker Talk-Time Bars */}
              {effectiveTalkTime.length > 0 && (
                <View style={styles.talkTimeCard}>
                  <View style={styles.sectionHeaderRow}>
                    <Text style={styles.sectionTitle}>Время речи спикеров</Text>
                    {onRefreshInsights && (
                      <Pressable onPress={onRefreshInsights} hitSlop={6}>
                        <Ionicons name="refresh" size={14} color="#c4b5fd" />
                      </Pressable>
                    )}
                  </View>
                  <View style={{ gap: 8 }}>
                    {effectiveTalkTime.map((speaker, idx) => {
                      const barColor = TALK_TIME_PALETTE[idx % TALK_TIME_PALETTE.length]!;
                      const barWidthPct = Math.max(4, Math.min(100, speaker.sharePct));
                      return (
                        <View key={speaker.speakerIdentity} style={{ gap: 4 }}>
                          <View style={styles.talkTimeLabelRow}>
                            <Text style={styles.talkTimeName} numberOfLines={1}>
                              {speaker.speakerName}
                            </Text>
                            <Text style={styles.talkTimeStats}>
                              {formatDurationSec(speaker.estimatedSeconds)} · {speaker.utteranceCount}{" "}
                              репл. · {speaker.sharePct}%
                            </Text>
                          </View>
                          <View style={styles.talkTimeTrack}>
                            <View
                              style={[
                                styles.talkTimeFill,
                                { width: `${barWidthPct}%`, backgroundColor: barColor },
                              ]}
                            />
                          </View>
                        </View>
                      );
                    })}
                  </View>
                </View>
              )}

              {/* Utterances list */}
              <View style={styles.sectionBox}>
                <View style={styles.sectionHeaderRow}>
                  <Text style={styles.sectionTitle}>
                    Реплики ({filteredSegments.length}
                    {transcriptQuery.trim() ? ` из ${segments.length}` : ""})
                  </Text>
                  <Text style={styles.mutedText}>Скажите «Плюшкин, ...»</Text>
                </View>

                {segments.length === 0 ? (
                  <View style={styles.emptyBox}>
                    <Text style={styles.mutedText}>
                      Реплики участников появятся здесь. Перейдите во вкладку «Обзор», чтобы
                      записать голосовую фразу или отправить команду текстом.
                    </Text>
                  </View>
                ) : filteredSegments.length === 0 ? (
                  <View style={styles.emptyBox}>
                    <Text style={styles.mutedText}>
                      По запросу «{transcriptQuery.trim()}» реплик не найдено.
                    </Text>
                  </View>
                ) : (
                  filteredSegments.map((seg) => (
                    <View
                      key={seg.id}
                      style={[styles.segItem, seg.wakeWordDetected && styles.segItemWake]}
                    >
                      <View style={styles.segHeaderRow}>
                        <Text style={styles.segSpeaker} numberOfLines={1}>
                          {seg.speakerName}
                        </Text>
                        <Text style={styles.segHeader}>
                          {SOURCE_LABEL[seg.source] ?? seg.source} •{" "}
                          {formatUtteranceTime(seg.startedAt)}
                          {seg.wakeWordDetected ? " • ПЛЮШКИН" : ""}
                        </Text>
                      </View>
                      <Text style={styles.cardText}>{seg.text}</Text>
                    </View>
                  ))
                )}
              </View>
            </ScrollView>
          </View>
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0f172a" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingTop: 50,
    paddingBottom: 12,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 },
  headerIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 12,
    backgroundColor: "rgba(139, 92, 246, 0.22)",
    borderWidth: 1,
    borderColor: "rgba(167, 139, 250, 0.35)",
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitleRow: { flexDirection: "row", alignItems: "center", gap: 8, minWidth: 0 },
  title: { color: "#fff", fontSize: 16, fontWeight: "700", flexShrink: 1 },
  statusPill: {
    backgroundColor: "rgba(139, 92, 246, 0.28)",
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  statusPillText: { color: "#ddd6fe", fontSize: 10.5, fontWeight: "700" },
  subtitle: { color: "#94a3b8", fontSize: 11.5, marginTop: 2 },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(255,255,255,0.1)",
    alignItems: "center",
    justifyContent: "center",
  },
  tabBar: {
    flexDirection: "row",
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 6,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
    backgroundColor: "rgba(255,255,255,0.02)",
  },
  tabBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingVertical: 8,
    paddingHorizontal: 8,
    borderRadius: 10,
    backgroundColor: "rgba(255,255,255,0.04)",
  },
  tabBtnActive: {
    backgroundColor: "#7c3aed",
  },
  tabText: { color: "#94a3b8", fontSize: 12, fontWeight: "700" },
  tabTextActive: { color: "#fff" },
  tabCountBadge: {
    backgroundColor: "rgba(15, 23, 42, 0.55)",
    borderRadius: 999,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  tabCountText: { color: "#e2e8f0", fontSize: 10, fontWeight: "700" },
  tabLiveDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: "#34d399",
  },
  controlsCard: {
    borderRadius: 14,
    padding: 12,
    gap: 10,
    backgroundColor: "rgba(255,255,255,0.03)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  modeRow: { flexDirection: "row", gap: 10 },
  modeBtn: {
    flex: 1,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    backgroundColor: "rgba(255,255,255,0.05)",
  },
  modeBtnPrimary: {
    borderColor: "rgba(167,139,250,0.45)",
    backgroundColor: "rgba(139,92,246,0.22)",
  },
  modeBtnTitle: { color: "#fff", fontSize: 13, fontWeight: "700" },
  modeBtnDesc: { color: "#cbd5e1", fontSize: 11, marginTop: 2 },
  activeRow: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chipBtn: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  chipBtnActive: { backgroundColor: "#7c3aed" },
  warnChip: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: "#d97706",
  },
  dangerChip: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
    backgroundColor: "#be123c",
  },
  chipText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  sttBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: "rgba(255,255,255,0.04)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  sttBannerText: { color: "#cbd5e1", fontSize: 11.5, flex: 1 },
  voiceBox: {
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: "rgba(255,255,255,0.04)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  voiceHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  body: { flex: 1, paddingHorizontal: 14, paddingTop: 12 },
  toolProgressCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderRadius: 12,
    padding: 11,
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.45)",
    backgroundColor: "rgba(139,92,246,0.16)",
  },
  toolProgressDone: {
    borderColor: "rgba(52,211,153,0.45)",
    backgroundColor: "rgba(16,185,129,0.14)",
  },
  toolProgressError: {
    borderColor: "rgba(251,113,133,0.45)",
    backgroundColor: "rgba(244,63,94,0.14)",
  },
  toolProgressHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    marginBottom: 2,
  },
  toolProgressProvider: {
    color: "#ddd6fe",
    fontSize: 10.5,
    fontWeight: "700",
  },
  toolProgressStatus: {
    color: "#cbd5e1",
    fontSize: 10.5,
    fontWeight: "600",
  },
  catchUpContainer: { gap: 6 },
  catchUpButtonsRow: { flexDirection: "row", gap: 8 },
  catchUpBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    borderRadius: 12,
    paddingVertical: 11,
    paddingHorizontal: 14,
    backgroundColor: "#0284c7",
  },
  catchUpBtnText: { color: "#fff", fontSize: 13, fontWeight: "700" },
  catchUpQuickBtn: {
    borderRadius: 12,
    paddingVertical: 11,
    paddingHorizontal: 14,
    backgroundColor: "rgba(14, 165, 233, 0.2)",
    borderWidth: 1,
    borderColor: "rgba(56, 189, 248, 0.35)",
    alignItems: "center",
    justifyContent: "center",
  },
  catchUpQuickBtnText: { color: "#bae6fd", fontSize: 12.5, fontWeight: "700" },
  catchUpHint: { color: "#94a3b8", fontSize: 11, paddingHorizontal: 2 },
  catchUpCard: {
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "rgba(56,189,248,0.38)",
    backgroundColor: "rgba(14,165,233,0.12)",
  },
  catchUpCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  catchUpCardTitle: { color: "#bae6fd", fontSize: 12, fontWeight: "700" },
  catchUpSubheading: { color: "#7dd3fc", fontSize: 11.5, fontWeight: "700", marginTop: 2 },
  catchUpBullet: { color: "#e2e8f0", fontSize: 12.5, lineHeight: 17 },
  errorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(244, 63, 94, 0.14)",
    borderWidth: 1,
    borderColor: "rgba(251, 113, 133, 0.35)",
  },
  errorBannerText: { color: "#fecdd3", fontSize: 12, flex: 1 },
  heartbeatCard: {
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.35)",
    backgroundColor: "rgba(139,92,246,0.12)",
    gap: 4,
  },
  heartbeatHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  expandToggleText: { color: "#c4b5fd", fontSize: 11, fontWeight: "600" },
  sectionBox: { gap: 8 },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sectionTitle: { color: "#c4b5fd", fontSize: 12, fontWeight: "700" },
  cardText: { color: "#f1f5f9", fontSize: 13, lineHeight: 18 },
  mutedText: { color: "#94a3b8", fontSize: 12 },
  toolItem: {
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(255,255,255,0.05)",
    gap: 3,
  },
  toolItemTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  toolProvider: { color: "#38bdf8", fontSize: 11, fontWeight: "700", flex: 1 },
  toolStatusText: { fontSize: 10.5, fontWeight: "700" },
  linkText: { color: "#7dd3fc", fontSize: 12, textDecorationLine: "underline", marginTop: 2 },
  emptyBox: {
    borderRadius: 12,
    padding: 18,
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: "rgba(255,255,255,0.12)",
    alignItems: "center",
    gap: 6,
  },
  emptyTitle: { color: "#e2e8f0", fontSize: 13.5, fontWeight: "700", textAlign: "center" },
  loadingStateBox: {
    paddingVertical: 32,
    alignItems: "center",
    gap: 10,
  },
  insightsToolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  toolbarBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    backgroundColor: "rgba(255,255,255,0.07)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
  },
  toolbarBtnText: { color: "#e2e8f0", fontSize: 11.5, fontWeight: "600" },
  insightsCard: {
    borderRadius: 12,
    padding: 12,
    backgroundColor: "rgba(255,255,255,0.04)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.09)",
    gap: 6,
  },
  actionItemCard: {
    borderRadius: 12,
    padding: 11,
    backgroundColor: "rgba(255,255,255,0.05)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
  },
  actionItemCardDone: {
    backgroundColor: "rgba(16, 185, 129, 0.08)",
    borderColor: "rgba(52, 211, 153, 0.22)",
  },
  actionItemMainRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  checkboxBtn: {
    width: 24,
    height: 24,
    borderRadius: 7,
    borderWidth: 1.5,
    borderColor: "rgba(148, 163, 184, 0.55)",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  checkboxBtnDone: {
    backgroundColor: "#10b981",
    borderColor: "#10b981",
  },
  actionItemTextDone: {
    color: "#94a3b8",
    textDecorationLine: "line-through",
  },
  actionItemMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 8,
    paddingHorizontal: 7,
    paddingVertical: 3,
    backgroundColor: "rgba(255,255,255,0.07)",
  },
  metaChipText: { color: "#cbd5e1", fontSize: 11 },
  jiraLinkedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    backgroundColor: "rgba(59, 130, 246, 0.22)",
    borderWidth: 1,
    borderColor: "rgba(96, 165, 250, 0.45)",
  },
  jiraLinkedText: { color: "#93c5fd", fontSize: 11, fontWeight: "700" },
  createJiraBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 8,
    paddingHorizontal: 9,
    paddingVertical: 4,
    backgroundColor: "rgba(59, 130, 246, 0.16)",
    borderWidth: 1,
    borderColor: "rgba(96, 165, 250, 0.35)",
  },
  createJiraBtnText: { color: "#93c5fd", fontSize: 11, fontWeight: "700" },
  decisionItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(16, 185, 129, 0.08)",
    borderWidth: 1,
    borderColor: "rgba(52, 211, 153, 0.2)",
  },
  questionItem: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(245, 158, 11, 0.08)",
    borderWidth: 1,
    borderColor: "rgba(251, 191, 36, 0.2)",
  },
  searchBarWrap: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 2,
  },
  searchInputBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderRadius: 12,
    paddingHorizontal: 10,
    height: 38,
    backgroundColor: "rgba(255,255,255,0.06)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.09)",
  },
  searchInput: {
    flex: 1,
    color: "#fff",
    fontSize: 12.5,
    paddingVertical: 0,
  },
  talkTimeCard: {
    borderRadius: 12,
    padding: 12,
    backgroundColor: "rgba(255,255,255,0.04)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.08)",
    gap: 8,
  },
  talkTimeLabelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  talkTimeName: { color: "#f1f5f9", fontSize: 12, fontWeight: "600", flex: 1 },
  talkTimeStats: { color: "#94a3b8", fontSize: 11 },
  talkTimeTrack: {
    height: 6,
    borderRadius: 3,
    backgroundColor: "rgba(255,255,255,0.08)",
    overflow: "hidden",
  },
  talkTimeFill: {
    height: "100%",
    borderRadius: 3,
  },
  segItem: {
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(255,255,255,0.04)",
    gap: 4,
  },
  segItemWake: {
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.5)",
    backgroundColor: "rgba(139,92,246,0.16)",
  },
  segHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  segSpeaker: { color: "#e2e8f0", fontSize: 11.5, fontWeight: "700", flex: 1 },
  segHeader: { color: "#94a3b8", fontSize: 10.5, fontWeight: "600" },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    paddingBottom: 24,
    borderTopWidth: 1,
    borderTopColor: "rgba(255,255,255,0.08)",
    backgroundColor: "#0b1220",
  },
  voiceBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: "#0f766e",
    alignItems: "center",
    justifyContent: "center",
  },
  voiceBtnRecording: {
    backgroundColor: "#e11d48",
  },
  textInput: {
    flex: 1,
    minHeight: 40,
    maxHeight: 88,
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: "#fff",
    fontSize: 13,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: "#7c3aed",
    alignItems: "center",
    justifyContent: "center",
  },
});
