import { useState } from "react";
import {
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { COLORS } from "../theme";
import type {
  ActiveAgentSessionDTO,
  AgentHeartbeatEventDTO,
  AgentMode,
  AgentToolExecutionDTO,
  RegisteredAgentDTO,
  TranscriptUtteranceDTO,
} from "../types";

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
  segments: TranscriptUtteranceDTO[];
  latestHeartbeat: AgentHeartbeatEventDTO | null;
  toolLogs: AgentToolExecutionDTO[];
  onSendUtterance: (text: string) => Promise<void>;
}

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
  segments,
  latestHeartbeat,
  toolLogs,
  onSendUtterance,
}: PlushkinModalProps) {
  const [inputText, setInputText] = useState("");
  const [sending, setSending] = useState(false);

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
              <Text style={styles.subtitle}>
                {activeAgent
                  ? `${STATUS_LABEL[activeAgent.status] ?? activeAgent.status} • ${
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
                <Text style={styles.modeBtnDesc}>Wake-word, Heartbeat, Jira</Text>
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
              {isHost && (
                <Pressable style={styles.dangerChip} disabled={busy} onPress={onDisconnect}>
                  <Text style={styles.chipText}>Отключить</Text>
                </Pressable>
              )}
            </View>
          )}
        </View>

        <ScrollView style={styles.body} contentContainerStyle={{ paddingBottom: 24, gap: 12 }}>
          {latestHeartbeat && (
            <View style={styles.heartbeatCard}>
              <Text style={styles.sectionTitle}>
                Heartbeat #{latestHeartbeat.tickNumber} • {Math.round(latestHeartbeat.confidence * 100)}%
              </Text>
              <Text style={styles.cardText}>{latestHeartbeat.summary}</Text>
              {!!latestHeartbeat.reason && (
                <Text style={styles.mutedText}>{latestHeartbeat.reason}</Text>
              )}
            </View>
          )}

          {toolLogs.length > 0 && (
            <View style={styles.sectionBox}>
              <Text style={styles.sectionTitle}>Действия (Jira / Confluence / Comms)</Text>
              {toolLogs.slice(0, 6).map((log) => (
                <View key={log.id} style={styles.toolItem}>
                  <Text style={styles.toolProvider}>
                    {log.provider.toUpperCase()} • {log.toolName}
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
                Реплики участников появятся здесь. В мобильной версии вы также можете отправить
                команду Плюшкину напрямую ниже.
              </Text>
            ) : (
              segments.slice(-30).map((seg) => (
                <View
                  key={seg.id}
                  style={[styles.segItem, seg.wakeWordDetected && styles.segItemWake]}
                >
                  <Text style={styles.segHeader}>
                    {seg.speakerName} • {seg.startedAt.slice(11, 19)}
                    {seg.wakeWordDetected ? " • ПЛЮШКИН" : ""}
                  </Text>
                  <Text style={styles.cardText}>{seg.text}</Text>
                </View>
              ))
            )}
          </View>
        </ScrollView>

        <View style={styles.inputRow}>
          <TextInput
            value={inputText}
            onChangeText={setInputText}
            placeholder="Плюшкин, поставь задачу / найди в Confluence..."
            placeholderTextColor={COLORS.textMuted}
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
  body: { flex: 1, paddingHorizontal: 14, paddingTop: 12 },
  heartbeatCard: {
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: "rgba(167,139,250,0.35)",
    backgroundColor: "rgba(139,92,246,0.12)",
    gap: 4,
  },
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
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    paddingBottom: 24,
    borderTopWidth: 1,
    borderTopColor: "rgba(255,255,255,0.08)",
    backgroundColor: "#0b1220",
  },
  textInput: {
    flex: 1,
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
