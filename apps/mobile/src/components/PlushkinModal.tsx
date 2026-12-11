import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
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
  type RegisteredAgentDTO,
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

interface PlushkinModalProps {
  visible: boolean;
  onClose: () => void;
  isHost: boolean;
  agents: RegisteredAgentDTO[];
  activeAgent: ActiveAgentSessionDTO | null;
  busy: boolean;
  onInvite: (mode: AgentMode) => void;
  onSwitchMode: (mode: AgentMode) => void;
  onDisconnect: () => void;
  onStopSpeech: () => void;
  voiceMuted?: boolean;
  onToggleVoiceMuted?: () => void;
  serverSttAvailable?: boolean;
  segments: TranscriptUtteranceDTO[];
  latestHeartbeat: AgentHeartbeatEventDTO | null;
  toolLogs: AgentToolExecutionDTO[];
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

const MAX_MOBILE_VOICE_MS = 10_000;

export function PlushkinModal({
  visible,
  onClose,
  isHost,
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
  onSendUtterance,
  onSendAudioChunk,
  ttsEngine,
  ttsVoice,
  canChangeVoice = false,
  voiceChanging = false,
  onChangeVoice,
}: PlushkinModalProps) {
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);
  const [heartbeatExpanded, setHeartbeatExpanded] = useState(false);
  const [voicePickerOpen, setVoicePickerOpen] = useState(false);
  const [recordingVoice, setRecordingVoice] = useState(false);
  const [transcribingVoice, setTranscribingVoice] = useState(false);
  const [sttStatusText, setSttStatusText] = useState<string>(
    serverSttAvailable
      ? "Серверный STT готов — нажмите микрофон для голосовой реплики"
      : "Серверный STT отключён администратором",
  );

  const recorder = useAudioRecorder(RecordingPresets.LOW_QUALITY);
  const recordingStartedAtRef = useRef<string | null>(null);
  const autoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!recordingVoice && !transcribingVoice) {
      setSttStatusText(
        serverSttAvailable
          ? "Серверный STT готов — нажмите микрофон для голосовой реплики"
          : "Серверный STT отключён администратором",
      );
    }
  }, [recordingVoice, serverSttAvailable, transcribingVoice]);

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

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.container}>
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Ionicons name="sparkles" size={20} color="#c4b5fd" />
            <View style={{ flex: 1 }}>
              <Text style={styles.title} numberOfLines={1}>
                {activeAgent?.displayName || "Плюшкин (ИИ-агент)"}
              </Text>
              <Text style={styles.subtitle} numberOfLines={2}>
                {activeAgent
                  ? `${activeAgent.detail || STATUS_LABEL[activeAgent.status] || activeAgent.status} • ${
                      activeAgent.mode === "active_voice" ? "Активный" : "Постобработка"
                    }`
                  : "Постобработка и активный ассистент"}
              </Text>
            </View>
          </View>
          <Pressable style={styles.closeBtn} onPress={onClose}>
            <Ionicons name="close" size={20} color="#fff" />
          </Pressable>
        </View>

        {/* Controls */}
        <View style={styles.controlsBox}>
          {isHost && !activeAgent && (
            <View style={styles.modeRow}>
              <Pressable
                style={[styles.modeBtn, styles.modeBtnPrimary]}
                disabled={busy || agents.length === 0}
                onPress={() => onInvite("active_voice")}
              >
                <Text style={styles.modeBtnTitle}>Активный Плюшкин</Text>
                <Text style={styles.modeBtnDesc}>Серверный STT, Heartbeat, Jira</Text>
              </Pressable>
              <Pressable
                style={styles.modeBtn}
                disabled={busy || agents.length === 0}
                onPress={() => onInvite("passive_notetaker")}
              >
                <Text style={styles.modeBtnTitle}>Постобработка</Text>
                <Text style={styles.modeBtnDesc}>Запись → Саммари</Text>
              </Pressable>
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
                  <Text style={styles.chipText}>{voiceMuted ? "Без звука" : "Голос вкл"}</Text>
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

          {/* Voice indicator & live selector for admins */}
          <View style={styles.voiceBox}>
            <View style={styles.voiceHeaderRow}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Ionicons name="volume-medium-outline" size={15} color="#c4b5fd" />
                <Text style={styles.sttBannerText} numberOfLines={1}>
                  Голос: {findMobileTtsVoicePreset(ttsVoice)?.shortLabel || ttsVoice || ttsEngine || "Авто"}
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
                        void onChangeVoice(v.engine, v.id).then(() => setVoicePickerOpen(false));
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

        <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 24, gap: 12 }}>
          {latestHeartbeat && (
            <View style={styles.heartbeatCard}>
              <View style={styles.heartbeatHeader}>
                <Text style={styles.sectionTitle} numberOfLines={1}>
                  Heartbeat #{latestHeartbeat.tickNumber} • {Math.round(latestHeartbeat.confidence * 100)}%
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

          {toolLogs.length > 0 && (
            <View style={styles.sectionBox}>
              <Text style={styles.sectionTitle}>Действия (Jira / Confluence / Comms / Room)</Text>
              {toolLogs.slice(0, 6).map((log) => (
                <View key={log.id} style={styles.toolItem}>
                  <Text style={[styles.toolProvider, { color: PROVIDER_COLOR[log.provider] }]}>
                    {PROVIDER_LABEL[log.provider]} • {log.toolName}
                  </Text>
                  <Text style={styles.cardText}>{log.summary}</Text>
                  {log.url && /^https?:\/\//i.test(log.url) && (
                    <Pressable onPress={() => void Linking.openURL(log.url!)}>
                      <Text style={styles.linkText}>Открыть ссылку</Text>
                    </Pressable>
                  )}
                </View>
              ))}
            </View>
          )}

          <View style={styles.sectionBox}>
            <Text style={styles.sectionTitle}>Транскрипт участников ({segments.length})</Text>
            {segments.length === 0 ? (
              <Text style={styles.mutedText}>
                Реплики участников появятся здесь. Нажмите на микрофон ниже для голосовой фразы
                через серверный STT или введите команду текстом.
              </Text>
            ) : (
              segments.slice(-30).map((seg) => (
                <View
                  key={seg.id}
                  style={[styles.segItem, seg.wakeWordDetected && styles.segItemWake]}
                >
                  <Text style={styles.segHeader}>
                    {seg.speakerName} • {SOURCE_LABEL[seg.source] ?? seg.source} •{" "}
                    {seg.startedAt.slice(11, 19)}
                    {seg.wakeWordDetected ? " • ПЛЮШКИН" : ""}
                  </Text>
                  <Text style={styles.cardText}>{seg.text}</Text>
                </View>
              ))
            )}
          </View>
        </ScrollView>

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
                recordingVoice ? "Остановить запись фразы" : "Сказать фразу через серверный STT"
              }
            >
              {transcribingVoice ? (
                <ActivityIndicator size="small" color="#fff" />
              ) : (
                <Ionicons
                  name={recordingVoice ? "stop" : "mic"}
                  size={18}
                  color="#fff"
                />
              )}
            </Pressable>
          )}
          <TextInput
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
            style={[styles.sendBtn, (!inputText.trim() || sending) && { opacity: 0.45 }]}
            disabled={!inputText.trim() || sending}
            onPress={() => void handleSend()}
          >
            <Ionicons name="send" size={18} color="#fff" />
          </Pressable>
        </View>
      </View>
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
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
  },
  headerLeft: { flexDirection: "row", alignItems: "center", gap: 10, flex: 1 },
  title: { color: "#fff", fontSize: 16, fontWeight: "700" },
  subtitle: { color: "#94a3b8", fontSize: 12, marginTop: 2 },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(255,255,255,0.1)",
    alignItems: "center",
    justifyContent: "center",
  },
  controlsBox: {
    padding: 12,
    gap: 10,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.08)",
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
  sectionTitle: { color: "#c4b5fd", fontSize: 12, fontWeight: "700" },
  cardText: { color: "#f1f5f9", fontSize: 13, lineHeight: 18 },
  mutedText: { color: "#94a3b8", fontSize: 12 },
  toolItem: {
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(255,255,255,0.05)",
    gap: 3,
  },
  toolProvider: { color: "#38bdf8", fontSize: 11, fontWeight: "700" },
  linkText: { color: "#7dd3fc", fontSize: 12, textDecorationLine: "underline", marginTop: 2 },
  segItem: {
    borderRadius: 10,
    padding: 10,
    backgroundColor: "rgba(255,255,255,0.04)",
    gap: 3,
  },
  segItemWake: {
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.5)",
    backgroundColor: "rgba(139,92,246,0.16)",
  },
  segHeader: { color: "#94a3b8", fontSize: 11, fontWeight: "600" },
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
