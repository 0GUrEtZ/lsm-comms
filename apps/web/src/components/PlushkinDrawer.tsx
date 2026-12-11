import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Bot,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FileText,
  HelpCircle,
  History,
  ListChecks,
  Loader2,
  Lock,
  Mic,
  MicOff,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  Wrench,
  X,
} from "lucide-react";
import {
  findTtsVoicePreset,
  TTS_VOICE_CATALOG,
  type AgentHeartbeatEventDTO,
  type AgentMode,
  type AgentSessionStatus,
  type AgentToolExecutionDTO,
  type AgentToolProgressEventDTO,
  type ClientSttMode,
  type MeetingActionItemDTO,
  type MeetingAiInsightsDTO,
  type MeetingCatchUpResponseDTO,
  type SpeakerTalkTimeDTO,
  type TranscriptExportFormat,
  type TranscriptUtteranceDTO,
  type TtsEngine,
} from "@lsm/shared";
import { api, type RegisteredAgentDTO } from "../api";
import { isSafeHttpUrl } from "../lib/uiHelpers";

type PlushkinDrawerTab = "overview" | "insights" | "transcript";

export interface PlushkinDrawerProps {
  open: boolean;
  onClose: () => void;
  meetingId: string;
  meetingTitle?: string;
  authToken: string;
  mutationToken?: string | null;
  canManageInsights?: boolean;
  isHost: boolean;
  agents: RegisteredAgentDTO[];
  activeAgent: {
    sessionId: string;
    agentId: string;
    displayName: string;
    mode: AgentMode;
    status: AgentSessionStatus;
    detail?: string | null;
  } | null;
  agentBusy: boolean;
  onInviteAgent: (mode: AgentMode, agentId?: string) => void;
  onSwitchMode: (mode: AgentMode) => void;
  onDisconnectAgent: () => void;
  onStopSpeech: () => void;
  agentVoiceMuted: boolean;
  onToggleAgentVoiceMuted: () => void;
  isAgentPlayingAudio: boolean;
  sttMode: ClientSttMode;
  onChangeSttMode: (mode: ClientSttMode) => void;
  sttStatus: {
    state: "idle" | "loading_model" | "listening" | "error";
    engine: "server_vad" | "web_speech" | "off";
    detail?: string;
    progress?: number;
  };
  interimCaption: string;
  interimWakeDetected: boolean;
  segments: TranscriptUtteranceDTO[];
  latestHeartbeat: AgentHeartbeatEventDTO | null;
  toolLogs: AgentToolExecutionDTO[];
  toolProgress?: AgentToolProgressEventDTO | null;
  insights?: MeetingAiInsightsDTO | null;
  talkTime?: SpeakerTalkTimeDTO[];
  onInsightsChange?: (next: MeetingAiInsightsDTO | null) => void;
  onRefreshInsights?: () => Promise<void> | void;
  onSendManualUtterance: (text: string, forceDirect: boolean) => Promise<void>;
  ttsEngine?: TtsEngine;
  ttsVoice?: string;
  canChangeVoice?: boolean;
  voiceChanging?: boolean;
  onChangeVoice?: (engine: TtsEngine, voice: string) => Promise<void>;
}

const STATUS_META: Record<
  AgentSessionStatus,
  { label: string; badgeClass: string }
> = {
  requested: { label: "Подключается...", badgeClass: "bg-amber-500/20 text-amber-200" },
  joining: { label: "Входит...", badgeClass: "bg-amber-500/20 text-amber-200" },
  listening: { label: "Слушает", badgeClass: "bg-emerald-500/20 text-emerald-200" },
  thinking: { label: "Думает...", badgeClass: "bg-violet-500/25 text-violet-200" },
  waiting_for_silence: { label: "Ждёт паузу", badgeClass: "bg-sky-500/20 text-sky-200" },
  speaking: { label: "Говорит", badgeClass: "bg-fuchsia-500/25 text-fuchsia-200" },
  summarizing: { label: "Саммари...", badgeClass: "bg-indigo-500/25 text-indigo-200" },
  disconnected: { label: "Отключён", badgeClass: "bg-zinc-600/30 text-zinc-300" },
  error: { label: "Ошибка", badgeClass: "bg-rose-500/25 text-rose-200" },
};

const SOURCE_LABELS: Record<TranscriptUtteranceDTO["source"], string> = {
  server_stt: "Сервер STT",
  client_whisper: "Whisper",
  client_webspeech: "Браузер STT",
  client_mobile: "Mobile",
  server_whisper: "Запись",
  manual: "Текст",
};

const PROVIDER_BADGE: Record<AgentToolExecutionDTO["provider"], string> = {
  jira: "bg-blue-500/20 text-blue-200 border-blue-400/25",
  confluence: "bg-cyan-500/20 text-cyan-200 border-cyan-400/25",
  comms: "bg-emerald-500/20 text-emerald-200 border-emerald-400/25",
  room: "bg-amber-500/20 text-amber-200 border-amber-400/25",
};

const TALK_BAR_COLORS = [
  "bg-violet-400",
  "bg-sky-400",
  "bg-emerald-400",
  "bg-amber-400",
  "bg-fuchsia-400",
  "bg-cyan-400",
] as const;

function formatDurationShort(seconds: number): string {
  const safe = Math.max(1, Math.round(seconds));
  const mins = Math.floor(safe / 60);
  const rem = safe % 60;
  if (mins === 0) return `${rem}с`;
  return rem > 0 ? `${mins}м ${rem}с` : `${mins}м`;
}

function buildInsightsMarkdown(
  meetingTitle: string | undefined,
  insights: MeetingAiInsightsDTO,
): string {
  const lines: string[] = [
    meetingTitle ? `# Итоги встречи: ${meetingTitle}` : "# Итоги встречи",
    "",
  ];
  if (insights.summary?.trim()) {
    lines.push("## Резюме", "", insights.summary.trim(), "");
  }
  if (Array.isArray(insights.decisions) && insights.decisions.length > 0) {
    lines.push("## Решения", "");
    for (const dec of insights.decisions) {
      lines.push(`- ${dec}`);
    }
    lines.push("");
  }
  if (Array.isArray(insights.actionItems) && insights.actionItems.length > 0) {
    lines.push("## Задачи", "");
    for (const item of insights.actionItems) {
      const mark = item.status === "done" ? "x" : " ";
      const meta = [
        item.assigneeName ? `@${item.assigneeName}` : null,
        item.dueDate ? `срок: ${item.dueDate}` : null,
        item.jiraKey ? item.jiraKey : null,
      ]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- [${mark}] ${item.text}${meta ? ` (${meta})` : ""}`);
    }
    lines.push("");
  }
  if (Array.isArray(insights.openQuestions) && insights.openQuestions.length > 0) {
    lines.push("## Открытые вопросы", "");
    for (const q of insights.openQuestions) {
      lines.push(`- ${q}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function deriveClientTalkTime(segments: TranscriptUtteranceDTO[]): SpeakerTalkTimeDTO[] {
  const eligible = segments.filter(
    (s) => s.isFinal !== false && s.speakerIdentity !== "server:whisper",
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
    const startMs = Date.parse(seg.startedAt ?? "");
    const endMs = Date.parse(seg.endedAt ?? "");
    const rawSec =
      Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, (endMs - startMs) / 1000) : 0;
    const words = seg.text.trim().split(/\s+/).filter(Boolean).length;
    const estSec = rawSec >= 0.8 && rawSec <= 180 ? rawSec : Math.max(1, words * 0.45);
    const key = seg.speakerIdentity || seg.speakerName || "speaker";
    const existing = agg.get(key);
    if (existing) {
      existing.utteranceCount += 1;
      existing.rawSeconds += estSec;
    } else {
      agg.set(key, {
        speakerIdentity: key,
        speakerName: seg.speakerName || "Участник",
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
  const totalSec = list.reduce((sum, item) => sum + item.estimatedSeconds, 0);

  return list
    .map((item) => ({
      ...item,
      sharePct: totalSec > 0 ? Math.round((item.estimatedSeconds / totalSec) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.estimatedSeconds - a.estimatedSeconds || b.utteranceCount - a.utteranceCount);
}

function TranscriptSegmentRow({ seg }: { seg: TranscriptUtteranceDTO }) {
  return (
    <div
      className={`rounded-xl px-3 py-2 text-xs min-w-0 ${
        seg.wakeWordDetected
          ? "border border-violet-400/40 bg-violet-500/15"
          : "border border-white/[0.06] bg-white/[0.03]"
      }`}
    >
      <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-400 min-w-0">
        <span className="truncate font-semibold text-zinc-200">{seg.speakerName}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          {seg.wakeWordDetected && (
            <span className="rounded bg-violet-500/35 px-1.5 py-0.5 text-[9px] font-semibold text-violet-100">
              ПЛЮШКИН
            </span>
          )}
          <span>{SOURCE_LABELS[seg.source] ?? seg.source}</span>
          <span className="font-mono">{(seg.startedAt ?? "").slice(11, 19)}</span>
        </div>
      </div>
      <p className="mt-1 break-words [overflow-wrap:anywhere] text-zinc-100 leading-snug">
        {seg.text}
      </p>
    </div>
  );
}

export function PlushkinDrawer({
  open,
  onClose,
  meetingId,
  meetingTitle,
  authToken,
  mutationToken,
  canManageInsights = false,
  isHost,
  agents,
  activeAgent,
  agentBusy,
  onInviteAgent,
  onSwitchMode,
  onDisconnectAgent,
  onStopSpeech,
  agentVoiceMuted,
  onToggleAgentVoiceMuted,
  isAgentPlayingAudio,
  sttMode,
  onChangeSttMode,
  sttStatus,
  interimCaption,
  interimWakeDetected,
  segments,
  latestHeartbeat,
  toolLogs,
  toolProgress = null,
  insights = null,
  talkTime = [],
  onInsightsChange,
  onRefreshInsights,
  onSendManualUtterance,
  ttsEngine,
  ttsVoice,
  canChangeVoice = false,
  voiceChanging = false,
  onChangeVoice,
}: PlushkinDrawerProps) {
  const [activeTab, setActiveTab] = useState<PlushkinDrawerTab>("overview");
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [commandInput, setCommandInput] = useState("");
  const [sending, setSending] = useState(false);
  const [heartbeatExpanded, setHeartbeatExpanded] = useState(false);

  // Catch-up ("Что я пропустил?") state
  const [catchUpLoading, setCatchUpLoading] = useState(false);
  const [catchUpData, setCatchUpData] = useState<MeetingCatchUpResponseDTO | null>(null);
  const [catchUpError, setCatchUpError] = useState<string | null>(null);

  // Insights tab state
  const [togglingItemId, setTogglingItemId] = useState<string | null>(null);
  const [creatingJiraItemId, setCreatingJiraItemId] = useState<string | null>(null);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [copiedInsights, setCopiedInsights] = useState(false);
  const [refreshingInsights, setRefreshingInsights] = useState(false);

  // Transcript tab state
  const [transcriptQuery, setTranscriptQuery] = useState("");
  const [exportingFormat, setExportingFormat] = useState<TranscriptExportFormat | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    setCatchUpData(null);
    setCatchUpError(null);
    setInsightsError(null);
    setTranscriptQuery("");
    setExportError(null);
  }, [meetingId]);

  const effectiveTalkTime = useMemo(
    () => (Array.isArray(talkTime) && talkTime.length > 0 ? talkTime : deriveClientTalkTime(segments)),
    [segments, talkTime],
  );

  const filteredSegments = useMemo(() => {
    const q = transcriptQuery.trim().toLowerCase();
    if (!q) return segments;
    return segments.filter(
      (seg) =>
        seg.text.toLowerCase().includes(q) ||
        seg.speakerName.toLowerCase().includes(q),
    );
  }, [segments, transcriptQuery]);

  if (!open) return null;

  const plushkinDefault =
    agents.find((a) => a.slug === "plushkin") ?? agents[0] ?? null;
  const effectiveAgentId = selectedAgentId || plushkinDefault?.id || "";
  const statusInfo = activeAgent
    ? STATUS_META[activeAgent.status] ?? STATUS_META.listening
    : STATUS_META.disconnected;
  const activeVoicePreset = findTtsVoicePreset(ttsVoice);
  const isHeartbeatLong = Boolean(latestHeartbeat && latestHeartbeat.summary.length > 180);

  const decisions = Array.isArray(insights?.decisions) ? insights.decisions : [];
  const actionItems = Array.isArray(insights?.actionItems) ? insights.actionItems : [];
  const openQuestions = Array.isArray(insights?.openQuestions) ? insights.openQuestions : [];
  const openActionItemsCount = actionItems.filter((item) => item.status !== "done").length;
  const hasAnyInsights = Boolean(
    insights &&
      (insights.summary?.trim() ||
        decisions.length > 0 ||
        actionItems.length > 0 ||
        openQuestions.length > 0),
  );

  const handleSelectTab = (tab: PlushkinDrawerTab) => {
    setActiveTab(tab);
    if ((tab === "insights" || tab === "transcript") && onRefreshInsights) {
      void onRefreshInsights();
    }
  };

  const handleSubmit = async (e: FormEvent, forceDirect: boolean) => {
    e.preventDefault();
    const text = commandInput.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      await onSendManualUtterance(text, forceDirect);
      setCommandInput("");
    } catch {
      // Error surfaced by parent
    } finally {
      setSending(false);
    }
  };

  const handleCatchUp = async () => {
    if (!authToken || catchUpLoading) return;
    setCatchUpLoading(true);
    setCatchUpError(null);
    try {
      const res = await api.requestPlushkinCatchUp(authToken, meetingId);
      setCatchUpData(res);
    } catch (err) {
      setCatchUpError(
        err instanceof Error ? err.message : "Не удалось получить приватную сводку",
      );
    } finally {
      setCatchUpLoading(false);
    }
  };

  const handleToggleActionItem = async (item: MeetingActionItemDTO) => {
    const tokenToUse = mutationToken || authToken;
    if (!canManageInsights || !tokenToUse || togglingItemId) return;
    setInsightsError(null);
    setTogglingItemId(item.id);
    try {
      const nextStatus = item.status === "done" ? "open" : "done";
      const res = await api.toggleMeetingActionItem(tokenToUse, meetingId, item.id, nextStatus);
      onInsightsChange?.(res.insights);
    } catch (err) {
      setInsightsError(
        err instanceof Error ? err.message : "Не удалось обновить статус задачи",
      );
    } finally {
      setTogglingItemId(null);
    }
  };

  const handleCreateJira = async (item: MeetingActionItemDTO) => {
    const tokenToUse = mutationToken || authToken;
    if (!canManageInsights || !tokenToUse || creatingJiraItemId) return;
    setInsightsError(null);
    setCreatingJiraItemId(item.id);
    try {
      const res = await api.createJiraFromActionItem(tokenToUse, meetingId, item.id);
      onInsightsChange?.(res.insights);
    } catch (err) {
      setInsightsError(
        err instanceof Error ? err.message : "Не удалось создать задачу в Jira",
      );
    } finally {
      setCreatingJiraItemId(null);
    }
  };

  const handleCopyInsights = async () => {
    if (!insights) return;
    const text = buildInsightsMarkdown(meetingTitle, insights);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedInsights(true);
      window.setTimeout(() => setCopiedInsights(false), 2000);
    } catch {
      setInsightsError("Не удалось скопировать итоги в буфер обмена");
    }
  };

  const handleManualRefreshInsights = async () => {
    if (!onRefreshInsights || refreshingInsights) return;
    setRefreshingInsights(true);
    try {
      await onRefreshInsights();
    } finally {
      setRefreshingInsights(false);
    }
  };

  const handleExportTranscript = async (format: TranscriptExportFormat) => {
    if (!authToken || exportingFormat) return;
    setExportError(null);
    setExportingFormat(format);
    try {
      const { blob, filename } = await api.downloadMeetingTranscriptExport(
        authToken,
        meetingId,
        format,
        transcriptQuery.trim() || undefined,
      );
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Не удалось экспортировать транскрипт",
      );
    } finally {
      setExportingFormat(null);
    }
  };

  return (
    <aside
      data-testid="plushkin-drawer"
      className="flex h-full w-full max-w-full sm:w-[376px] sm:shrink-0 min-w-0 flex-col overflow-hidden border-l border-white/10 bg-[#17212b]/98 text-slate-100 backdrop-blur-xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3 shrink-0 min-w-0">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/30 to-fuchsia-500/30 border border-violet-400/30">
            <Bot className="h-5 w-5 text-violet-200" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="truncate text-sm font-semibold">
                {activeAgent?.displayName || "Плюшкин (ИИ-агент)"}
              </span>
              <span
                data-testid="plushkin-status-badge"
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${statusInfo.badgeClass}`}
              >
                {statusInfo.label}
              </span>
            </div>
            <p className="truncate text-[11px] text-zinc-400">
              {activeAgent?.detail ||
                (activeAgent
                  ? activeAgent.mode === "active_voice"
                    ? "Активный режим · Wake-word + Heartbeat"
                    : "Режим постобработки (запись → саммари)"
                  : "Постобработка записей и активный ассистент")}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="shrink-0 rounded-lg p-1.5 text-zinc-400 hover:bg-white/10 hover:text-white cursor-pointer"
          aria-label="Закрыть панель Плюшкина"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 3-Tab Switcher */}
      <div className="border-b border-white/10 px-4 py-2 bg-white/[0.02] shrink-0 min-w-0">
        <div
          role="tablist"
          aria-label="Разделы Плюшкина"
          className="flex items-center gap-1 rounded-xl border border-white/10 bg-black/30 p-1 min-w-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            data-testid="plushkin-tab-overview"
            onClick={() => handleSelectTab("overview")}
            className={`shrink-0 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition cursor-pointer ${
              activeTab === "overview"
                ? "bg-violet-500/30 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            Обзор
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "insights"}
            data-testid="plushkin-tab-insights"
            onClick={() => handleSelectTab("insights")}
            className={`flex flex-1 min-w-0 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition cursor-pointer ${
              activeTab === "insights"
                ? "bg-violet-500/30 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span className="truncate">Задачи и решения</span>
            {openActionItemsCount > 0 && (
              <span className="shrink-0 rounded-full bg-violet-400/30 px-1.5 py-0.2 text-[9px] font-semibold text-violet-100">
                {openActionItemsCount}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "transcript"}
            data-testid="plushkin-tab-transcript"
            onClick={() => handleSelectTab("transcript")}
            className={`shrink-0 inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition cursor-pointer ${
              activeTab === "transcript"
                ? "bg-violet-500/30 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span>Транскрипт</span>
            {segments.length > 0 && (
              <span className="text-[9px] text-zinc-300/80 tabular-nums">
                {segments.length}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 min-w-0">
        {activeTab === "overview" && (
          <>
            {/* Mode & Controls */}
            <div className="space-y-2.5 min-w-0">
              {isHost && !activeAgent && (
                <div className="space-y-2 min-w-0">
                  {agents.length > 1 && (
                    <select
                      data-testid="plushkin-agent-select"
                      value={effectiveAgentId}
                      onChange={(e) => setSelectedAgentId(e.target.value)}
                      className="h-8 w-full min-w-0 rounded-lg border border-white/10 bg-[#242f3d] px-2.5 text-xs text-slate-100"
                    >
                      {agents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.displayName} ({a.slug})
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="invite-plushkin-active-btn"
                      disabled={agentBusy || !effectiveAgentId}
                      onClick={() => onInviteAgent("active_voice", effectiveAgentId)}
                      className="flex flex-col items-start rounded-xl border border-violet-400/35 bg-violet-500/20 px-3 py-2 text-left hover:bg-violet-500/30 disabled:opacity-50 transition cursor-pointer min-w-0"
                    >
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-violet-100">
                        <Sparkles className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">Активный</span>
                      </span>
                      <span className="mt-0.5 text-[10px] leading-snug text-violet-200/80">
                        Голос, «Плюшкин», Heartbeat, Jira
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid="invite-plushkin-post-btn"
                      disabled={agentBusy || !effectiveAgentId}
                      onClick={() => onInviteAgent("passive_notetaker", effectiveAgentId)}
                      className="flex flex-col items-start rounded-xl border border-white/15 bg-white/[0.05] px-3 py-2 text-left hover:bg-white/[0.1] disabled:opacity-50 transition cursor-pointer min-w-0"
                    >
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-zinc-100">
                        <Activity className="h-3.5 w-3.5 shrink-0 text-sky-300" />
                        <span className="truncate">Постобработка</span>
                      </span>
                      <span className="mt-0.5 text-[10px] leading-snug text-zinc-400">
                        Тихо · Запись → STT → Саммари
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {activeAgent && (
                <div className="space-y-2 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
                    {isHost ? (
                      <div className="inline-flex rounded-lg border border-white/10 bg-black/30 p-0.5 text-[11px] min-w-0">
                        <button
                          type="button"
                          data-testid="switch-mode-active-btn"
                          disabled={agentBusy}
                          onClick={() => onSwitchMode("active_voice")}
                          className={`rounded-md px-2.5 py-1 transition cursor-pointer ${
                            activeAgent.mode === "active_voice"
                              ? "bg-violet-500/35 text-violet-100 font-medium"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          Активный
                        </button>
                        <button
                          type="button"
                          data-testid="switch-mode-post-btn"
                          disabled={agentBusy}
                          onClick={() => onSwitchMode("passive_notetaker")}
                          className={`rounded-md px-2.5 py-1 transition cursor-pointer ${
                            activeAgent.mode === "passive_notetaker"
                              ? "bg-sky-500/30 text-sky-100 font-medium"
                              : "text-zinc-400 hover:text-zinc-200"
                          }`}
                        >
                          Постобработка
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-zinc-400">
                        {activeAgent.mode === "active_voice" ? "Активный режим" : "Постобработка"}
                      </span>
                    )}

                    {isHost && (
                      <button
                        type="button"
                        data-testid="disconnect-plushkin-btn"
                        disabled={agentBusy}
                        onClick={onDisconnectAgent}
                        className="shrink-0 rounded-lg border border-rose-400/25 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-200 hover:bg-rose-500/25 cursor-pointer"
                      >
                        Отключить
                      </button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onToggleAgentVoiceMuted}
                      title={agentVoiceMuted ? "Включить голос Плюшкина" : "Выключить голос Плюшкина"}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition cursor-pointer ${
                        agentVoiceMuted
                          ? "border-rose-400/30 bg-rose-500/15 text-rose-200"
                          : "border-white/10 bg-white/[0.05] text-zinc-200 hover:bg-white/10"
                      }`}
                    >
                      {agentVoiceMuted ? (
                        <VolumeX className="h-3.5 w-3.5" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5" />
                      )}
                      <span>{agentVoiceMuted ? "Голос выкл" : "Голос вкл"}</span>
                    </button>

                    {(isAgentPlayingAudio || activeAgent.status === "speaking") && (
                      <button
                        type="button"
                        data-testid="stop-plushkin-speech-btn"
                        onClick={onStopSpeech}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-[11px] text-amber-100 hover:bg-amber-500/30 cursor-pointer"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        <span>Прервать речь</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Unified compact Speech & Voice controls */}
              <div className="rounded-xl border border-white/10 bg-black/25 divide-y divide-white/[0.07] min-w-0">
                {/* Per-user VAD / STT selector */}
                <div className="px-3 py-2 space-y-1.5 min-w-0">
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 min-w-0 text-[11px] font-medium text-zinc-300">
                      {sttStatus.state === "listening" ? (
                        <Mic className="h-3.5 w-3.5 shrink-0 text-emerald-400 animate-pulse" />
                      ) : (
                        <MicOff className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      )}
                      <span className="truncate">Распознавание</span>
                    </span>
                    <select
                      data-testid="client-stt-mode-select"
                      value={sttMode === "whisper_local" ? "server_vad" : sttMode}
                      onChange={(e) => onChangeSttMode(e.target.value as ClientSttMode)}
                      className="h-7 w-full min-w-0 rounded-md border border-white/10 bg-[#242f3d] px-2 text-[11px] text-slate-100 focus:border-violet-400/50 focus:outline-none"
                    >
                      <option value="auto">Авто (Серверный STT)</option>
                      <option value="server_vad">Серверный STT (VAD)</option>
                      <option value="web_speech">Браузерный STT</option>
                      <option value="off">Выкл</option>
                    </select>
                  </div>
                  {sttStatus.detail && (
                    <p className="truncate text-[10px] text-zinc-400" title={sttStatus.detail}>
                      {sttStatus.detail}
                    </p>
                  )}
                  {interimCaption && (
                    <div
                      className={`rounded-lg px-2 py-1 text-[11px] break-words [overflow-wrap:anywhere] ${
                        interimWakeDetected
                          ? "bg-violet-500/25 text-violet-100 border border-violet-400/40"
                          : "bg-white/[0.04] text-zinc-300"
                      }`}
                    >
                      {interimWakeDetected && (
                        <span className="mr-1.5 font-semibold text-violet-200">[Плюшкин!]</span>
                      )}
                      {interimCaption}
                    </div>
                  )}
                </div>

                {/* Plushkin TTS voice indicator / live selector for admins */}
                <div className="px-3 py-2 space-y-1 min-w-0">
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 min-w-0 text-[11px] font-medium text-zinc-300">
                      <Volume2 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                      <span className="truncate">Голос бота</span>
                    </span>
                    {canChangeVoice && onChangeVoice ? (
                      <select
                        data-testid="plushkin-drawer-voice-select"
                        aria-label="Выбор голоса Плюшкина"
                        disabled={voiceChanging}
                        value={activeVoicePreset?.id ?? ""}
                        onChange={(e) => {
                          const preset = findTtsVoicePreset(e.target.value);
                          if (preset) {
                            void onChangeVoice(preset.engine, preset.id);
                          }
                        }}
                        className="h-7 w-full min-w-0 rounded-md border border-white/10 bg-[#242f3d] px-2 text-[11px] text-slate-100 disabled:opacity-50 focus:border-violet-400/50 focus:outline-none"
                      >
                        {!activeVoicePreset && ttsVoice && (
                          <option value="">{ttsVoice}</option>
                        )}
                        <optgroup label="TeraTTSv2 (44.1 кГц · Open RAIL-M)">
                          {TTS_VOICE_CATALOG.filter((v) => v.engine === "teratts_v2").map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.shortLabel}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Silero TTS v5 (48 кГц · ~100 мс)">
                          {TTS_VOICE_CATALOG.filter((v) => v.engine === "silero_v5").map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.shortLabel}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Piper / Edge">
                          {TTS_VOICE_CATALOG.filter(
                            (v) => v.engine === "piper" || v.engine === "edge_neural",
                          ).map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.shortLabel}
                            </option>
                          ))}
                        </optgroup>
                      </select>
                    ) : (
                      <span
                        data-testid="plushkin-drawer-voice-badge"
                        className="truncate text-right text-[11px] text-zinc-300"
                      >
                        {activeVoicePreset?.shortLabel || ttsVoice || ttsEngine || "Авто"}
                      </span>
                    )}
                  </div>
                  <p className="h-3.5 truncate text-[10px] text-zinc-400">
                    {activeVoicePreset
                      ? `${Math.round(activeVoicePreset.sampleRateHz / 100) / 10} кГц · ${activeVoicePreset.licenseNote}`
                      : ttsVoice || "Голос по умолчанию"}
                  </p>
                </div>
              </div>
            </div>

            {/* Live Tool Progress Pill */}
            {toolProgress && (
              <div
                data-testid="plushkin-tool-progress"
                className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs min-w-0 ${
                  toolProgress.status === "error"
                    ? "border-rose-400/35 bg-rose-500/15 text-rose-100"
                    : toolProgress.status === "done"
                      ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-100"
                      : "border-sky-400/35 bg-sky-500/15 text-sky-100"
                }`}
              >
                {toolProgress.status === "running" ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-300" />
                ) : toolProgress.status === "done" ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-300" />
                ) : (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-300" />
                )}
                <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[9px] font-semibold uppercase">
                  {toolProgress.provider}
                </span>
                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                  {toolProgress.label}
                </span>
              </div>
            )}

            {/* Private "Что я пропустил?" Catch-up button & card */}
            <div className="space-y-2 min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <button
                  type="button"
                  data-testid="plushkin-catchup-btn"
                  disabled={!canManageInsights || catchUpLoading || !authToken}
                  title={!canManageInsights ? "Доступно только сотрудникам" : undefined}
                  onClick={() => void handleCatchUp()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-indigo-400/35 bg-indigo-500/20 px-3 text-xs font-medium text-indigo-100 hover:bg-indigo-500/30 disabled:opacity-50 transition cursor-pointer min-w-0"
                >
                  {catchUpLoading ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  ) : (
                    <History className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    {catchUpLoading ? "Готовлю сводку..." : "Что я пропустил?"}
                  </span>
                </button>
                <span className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-400">
                  <Lock className="h-3 w-3" />
                  Приватно
                </span>
              </div>

              {catchUpError && (
                <div className="flex items-start justify-between gap-2 rounded-xl border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs text-rose-200 min-w-0">
                  <span className="break-words [overflow-wrap:anywhere]">{catchUpError}</span>
                  <button
                    type="button"
                    onClick={() => setCatchUpError(null)}
                    className="shrink-0 text-rose-300 hover:text-white cursor-pointer"
                    aria-label="Скрыть ошибку сводки"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {catchUpData && (
                <div
                  data-testid="plushkin-catchup-card"
                  className="rounded-xl border border-indigo-400/30 bg-indigo-500/[0.1] p-3 space-y-2 min-w-0"
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-200 min-w-0">
                      <Lock className="h-3 w-3 shrink-0" />
                      <span className="truncate">Приватная сводка (только вам)</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setCatchUpData(null)}
                      className="shrink-0 rounded p-0.5 text-zinc-400 hover:text-white cursor-pointer"
                      aria-label="Закрыть приватную сводку"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-zinc-100">
                    {catchUpData.summary}
                  </p>
                  {Array.isArray(catchUpData.keyPoints) && catchUpData.keyPoints.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-white/10">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-indigo-200/80">
                        Ключевые тезисы
                      </div>
                      <ul className="space-y-1 text-[11px] text-zinc-200 list-disc pl-4">
                        {catchUpData.keyPoints.map((kp, i) => (
                          <li key={i} className="break-words [overflow-wrap:anywhere]">
                            {kp}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {Array.isArray(catchUpData.decisions) && catchUpData.decisions.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-white/10">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300/90">
                        Решения
                      </div>
                      <ul className="space-y-0.5 text-[11px] text-zinc-200 list-disc pl-4">
                        {catchUpData.decisions.map((d, i) => (
                          <li key={i} className="break-words [overflow-wrap:anywhere]">
                            {d}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {Array.isArray(catchUpData.actionItems) && catchUpData.actionItems.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-white/10">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-200/90">
                        Задачи ({catchUpData.actionItems.length})
                      </div>
                      <ul className="space-y-0.5 text-[11px] text-zinc-200 list-disc pl-4">
                        {catchUpData.actionItems.map((it) => (
                          <li key={it.id} className="break-words [overflow-wrap:anywhere]">
                            {it.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Heartbeat Rolling Summary */}
            {latestHeartbeat && (
              <div
                data-testid="plushkin-heartbeat-card"
                className="rounded-xl border border-violet-400/25 bg-violet-500/[0.08] p-3 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-violet-200 min-w-0">
                    <Activity className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">Heartbeat #{latestHeartbeat.tickNumber}</span>
                  </span>
                  <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-[10px] text-zinc-200">
                    {latestHeartbeat.decision === "silent"
                      ? "Молчу"
                      : latestHeartbeat.decision === "speak"
                        ? "Ответил голосом"
                        : "Выполнил действие"}{" "}
                    · {Math.round(latestHeartbeat.confidence * 100)}%
                  </span>
                </div>
                <p
                  className={`mt-1.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-zinc-200 ${
                    isHeartbeatLong && !heartbeatExpanded ? "line-clamp-4" : ""
                  }`}
                >
                  {latestHeartbeat.summary}
                </p>
                {isHeartbeatLong && (
                  <button
                    type="button"
                    onClick={() => setHeartbeatExpanded((prev) => !prev)}
                    className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-violet-300 hover:text-violet-200 cursor-pointer"
                  >
                    {heartbeatExpanded ? (
                      <>
                        <ChevronUp className="h-3 w-3" />
                        Свернуть
                      </>
                    ) : (
                      <>
                        <ChevronDown className="h-3 w-3" />
                        Показать полностью
                      </>
                    )}
                  </button>
                )}
                {latestHeartbeat.reason && (
                  <p className="mt-1 break-words text-[10px] text-zinc-400">
                    {latestHeartbeat.reason}
                  </p>
                )}
              </div>
            )}

            {/* Tool Executions (Jira / Confluence / Comms / Room) */}
            {toolLogs.length > 0 && (
              <div data-testid="plushkin-tools-feed" className="space-y-1.5 min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  <Wrench className="h-3 w-3 shrink-0" />
                  <span className="truncate">Действия (Jira / Confluence / Comms / Room)</span>
                </div>
                {toolLogs.slice(0, 6).map((log) => (
                  <div
                    key={log.id}
                    className="rounded-lg border border-white/10 bg-white/[0.03] px-2.5 py-2 text-xs min-w-0"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <span
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium uppercase ${PROVIDER_BADGE[log.provider]}`}
                      >
                        {log.provider}
                      </span>
                      <span
                        className={`truncate text-[10px] font-mono ${
                          log.status === "ok" ? "text-emerald-300" : "text-rose-300"
                        }`}
                      >
                        {log.toolName}
                      </span>
                    </div>
                    <p className="mt-1 break-words [overflow-wrap:anywhere] text-zinc-200">
                      {log.summary}
                    </p>
                    {isSafeHttpUrl(log.url) && (
                      <a
                        href={log.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="mt-1 inline-flex items-center gap-1 text-[11px] text-sky-300 hover:underline"
                      >
                        Открыть ссылку
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Latest Per-Speaker Transcript Preview */}
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <span className="truncate">Транскрипт ({segments.length})</span>
                {segments.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => handleSelectTab("transcript")}
                    className="shrink-0 text-[10px] font-medium normal-case text-violet-300 hover:text-violet-200 cursor-pointer"
                  >
                    Весь и экспорт →
                  </button>
                ) : (
                  <span className="shrink-0 text-[10px] font-normal normal-case text-zinc-500">
                    Скажите «Плюшкин, ...»
                  </span>
                )}
              </div>

              {segments.length === 0 ? (
                <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-zinc-400">
                  Реплики участников появятся здесь автоматически при распознавании речи или
                  отправке команды ниже.
                </div>
              ) : (
                <div data-testid="plushkin-transcript-list" className="space-y-1.5 min-w-0">
                  {segments.slice(-15).map((seg) => (
                    <TranscriptSegmentRow key={seg.id} seg={seg} />
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === "insights" && (
          <div className="space-y-3 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200 min-w-0">
                <ListChecks className="h-4 w-4 shrink-0 text-violet-300" />
                <span className="truncate">Итоги и задачи</span>
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                {onRefreshInsights && (
                  <button
                    type="button"
                    disabled={refreshingInsights}
                    onClick={() => void handleManualRefreshInsights()}
                    title="Обновить инсайты"
                    aria-label="Обновить инсайты"
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-white/[0.05] text-zinc-300 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${refreshingInsights ? "animate-spin" : ""}`} />
                  </button>
                )}
                <button
                  type="button"
                  data-testid="plushkin-copy-insights-btn"
                  disabled={!hasAnyInsights}
                  onClick={() => void handleCopyInsights()}
                  className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/20 px-2.5 text-[11px] font-medium text-violet-100 hover:bg-violet-500/30 disabled:opacity-40 cursor-pointer"
                >
                  {copiedInsights ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-300" />
                      <span>Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Копировать итоги</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {insightsError && (
              <div className="flex items-start justify-between gap-2 rounded-xl border border-rose-400/30 bg-rose-500/15 px-3 py-2 text-xs text-rose-200 min-w-0">
                <span className="break-words [overflow-wrap:anywhere]">{insightsError}</span>
                <button
                  type="button"
                  onClick={() => setInsightsError(null)}
                  className="shrink-0 text-rose-300 hover:text-white cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {!hasAnyInsights ? (
              <div className="rounded-xl border border-dashed border-white/10 p-5 text-center space-y-2 text-xs text-zinc-400">
                <Sparkles className="h-5 w-5 mx-auto text-violet-300/70" />
                <p className="leading-relaxed">
                  Здесь появятся принятые решения, список задач (Action Items) с созданием в Jira
                  в 1 клик и открытые вопросы, когда Плюшкин проанализирует встречу.
                </p>
              </div>
            ) : (
              <>
                {insights?.summary?.trim() && (
                  <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3 space-y-1 min-w-0">
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Текущее резюме
                    </div>
                    <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs leading-relaxed text-zinc-200">
                      {insights.summary}
                    </p>
                  </div>
                )}

                {/* Decisions */}
                {decisions.length > 0 && (
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-emerald-300/90">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>Решения ({decisions.length})</span>
                    </div>
                    <div className="space-y-1.5">
                      {decisions.map((dec, idx) => (
                        <div
                          key={`${idx}-${dec.slice(0, 20)}`}
                          className="flex items-start gap-2 rounded-xl border border-emerald-400/20 bg-emerald-500/[0.06] px-3 py-2 text-xs text-zinc-100 min-w-0"
                        >
                          <Check className="h-3.5 w-3.5 mt-0.5 shrink-0 text-emerald-400" />
                          <span className="break-words [overflow-wrap:anywhere] leading-snug">
                            {dec}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Action Items */}
                <div className="space-y-1.5 min-w-0">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-violet-300/90">
                    <CheckSquare className="h-3.5 w-3.5 shrink-0" />
                    <span>Задачи ({actionItems.length})</span>
                  </div>

                  {actionItems.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-white/10 p-3 text-center text-xs text-zinc-400">
                      Поручения и задачи пока не выделены.
                    </div>
                  ) : (
                    <div className="space-y-2 min-w-0">
                      {actionItems.map((item) => {
                        const isDone = item.status === "done";
                        const isToggling = togglingItemId === item.id;
                        const isCreatingJira = creatingJiraItemId === item.id;
                        return (
                          <div
                            key={item.id}
                            data-testid={`plushkin-action-item-${item.id}`}
                            className={`rounded-xl border p-2.5 space-y-2 min-w-0 transition ${
                              isDone
                                ? "border-white/[0.06] bg-white/[0.02] opacity-80"
                                : "border-white/12 bg-white/[0.04]"
                            }`}
                          >
                            <div className="flex items-start gap-2 min-w-0">
                              <button
                                type="button"
                                data-testid={`plushkin-action-toggle-${item.id}`}
                                disabled={!canManageInsights || isToggling}
                                onClick={() => void handleToggleActionItem(item)}
                                title={
                                  canManageInsights
                                    ? isDone
                                      ? "Вернуть в работу"
                                      : "Отметить выполненной"
                                    : "Доступно только сотрудникам"
                                }
                                aria-label={isDone ? "Отметить открытой" : "Отметить выполненной"}
                                className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border transition cursor-pointer disabled:opacity-50 ${
                                  isDone
                                    ? "border-emerald-400 bg-emerald-500/30 text-emerald-200"
                                    : "border-white/30 bg-black/30 text-transparent hover:border-violet-400"
                                }`}
                              >
                                {isToggling ? (
                                  <Loader2 className="h-3 w-3 animate-spin text-violet-300" />
                                ) : (
                                  <Check className="h-3 w-3" />
                                )}
                              </button>
                              <p
                                className={`flex-1 min-w-0 text-xs leading-snug break-words [overflow-wrap:anywhere] ${
                                  isDone ? "line-through text-zinc-400" : "text-zinc-100"
                                }`}
                              >
                                {item.text}
                              </p>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-1.5 pl-6 min-w-0">
                              <div className="flex flex-wrap items-center gap-1 min-w-0">
                                {item.assigneeName && (
                                  <span className="max-w-full truncate rounded-md bg-white/[0.07] px-1.5 py-0.5 text-[10px] text-zinc-300">
                                    @{item.assigneeName}
                                  </span>
                                )}
                                {item.dueDate && (
                                  <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-200">
                                    {item.dueDate}
                                  </span>
                                )}
                              </div>

                              {item.jiraKey ? (
                                isSafeHttpUrl(item.jiraUrl) ? (
                                  <a
                                    data-testid={`plushkin-action-jira-badge-${item.id}`}
                                    href={item.jiraUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-blue-400/35 bg-blue-500/20 px-2 py-0.5 text-[10px] font-semibold text-blue-200 hover:bg-blue-500/30"
                                  >
                                    <span>{item.jiraKey}</span>
                                    <ExternalLink className="h-2.5 w-2.5" />
                                  </a>
                                ) : (
                                  <span
                                    data-testid={`plushkin-action-jira-badge-${item.id}`}
                                    className="inline-flex shrink-0 items-center rounded-md border border-blue-400/35 bg-blue-500/20 px-2 py-0.5 text-[10px] font-semibold text-blue-200"
                                  >
                                    {item.jiraKey}
                                  </span>
                                )
                              ) : (
                                canManageInsights && (
                                  <button
                                    type="button"
                                    data-testid={`plushkin-action-jira-btn-${item.id}`}
                                    disabled={isCreatingJira || Boolean(creatingJiraItemId)}
                                    onClick={() => void handleCreateJira(item)}
                                    className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-blue-400/35 bg-blue-500/15 px-2 text-[10px] font-medium text-blue-100 hover:bg-blue-500/25 disabled:opacity-50 transition cursor-pointer"
                                  >
                                    {isCreatingJira ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      <ExternalLink className="h-3 w-3" />
                                    )}
                                    <span>{isCreatingJira ? "Создаю..." : "В Jira"}</span>
                                  </button>
                                )
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Open Questions */}
                {openQuestions.length > 0 && (
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-amber-300/90">
                      <HelpCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Открытые вопросы ({openQuestions.length})</span>
                    </div>
                    <div className="space-y-1.5">
                      {openQuestions.map((q, idx) => (
                        <div
                          key={`${idx}-${q.slice(0, 20)}`}
                          className="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] px-3 py-2 text-xs text-zinc-100 min-w-0"
                        >
                          <HelpCircle className="h-3.5 w-3.5 mt-0.5 shrink-0 text-amber-300" />
                          <span className="break-words [overflow-wrap:anywhere] leading-snug">
                            {q}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {activeTab === "transcript" && (
          <div className="space-y-3 min-w-0">
            {/* Speaker Talk-Time Analytics */}
            {effectiveTalkTime.length > 0 && (
              <div
                data-testid="plushkin-talk-time"
                className="rounded-xl border border-white/10 bg-black/25 p-3 space-y-2.5 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <BarChart3 className="h-3.5 w-3.5 shrink-0 text-violet-300" />
                    <span className="truncate">Время речи спикеров</span>
                  </span>
                  <span className="shrink-0 text-[10px] font-normal normal-case text-zinc-500">
                    {effectiveTalkTime.length} уч.
                  </span>
                </div>
                <div className="space-y-2 min-w-0">
                  {effectiveTalkTime.map((sp, idx) => {
                    const barColor = TALK_BAR_COLORS[idx % TALK_BAR_COLORS.length];
                    return (
                      <div key={sp.speakerIdentity} className="space-y-1 min-w-0">
                        <div className="flex items-center justify-between gap-2 text-[11px] min-w-0">
                          <span className="truncate font-medium text-zinc-200">
                            {sp.speakerName}
                          </span>
                          <span className="shrink-0 tabular-nums text-[10px] text-zinc-400">
                            {formatDurationShort(sp.estimatedSeconds)} · {sp.sharePct}% ({sp.utteranceCount})
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                          <div
                            className={`h-full rounded-full transition-all ${barColor}`}
                            style={{ width: `${Math.max(4, Math.min(100, sp.sharePct))}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Search & Export Toolbar */}
            <div className="space-y-2 min-w-0">
              <div className="relative flex items-center min-w-0">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-zinc-400" />
                <input
                  type="text"
                  data-testid="plushkin-transcript-search"
                  value={transcriptQuery}
                  onChange={(e) => setTranscriptQuery(e.target.value)}
                  placeholder="Поиск по спикеру или фразе..."
                  className="h-8 w-full min-w-0 rounded-xl border border-white/10 bg-[#242f3d]/70 pl-8 pr-7 text-xs text-slate-100 placeholder:text-slate-400 focus:border-violet-400/50 focus:outline-none"
                />
                {transcriptQuery && (
                  <button
                    type="button"
                    onClick={() => setTranscriptQuery("")}
                    aria-label="Очистить поиск"
                    className="absolute right-2 rounded p-0.5 text-zinc-400 hover:text-white cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                  <FileText className="h-3.5 w-3.5 shrink-0" />
                  <span>Экспорт:</span>
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  {(["md", "txt", "srt"] as const).map((fmt) => {
                    const busy = exportingFormat === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        data-testid={`plushkin-export-${fmt}`}
                        disabled={!canManageInsights || Boolean(exportingFormat) || !authToken}
                        title={!canManageInsights ? "Доступно только сотрудникам" : undefined}
                        onClick={() => void handleExportTranscript(fmt)}
                        className="inline-flex h-7 items-center gap-1 rounded-lg border border-white/12 bg-white/[0.05] px-2.5 text-[11px] font-mono text-zinc-200 hover:bg-white/10 disabled:opacity-45 transition cursor-pointer"
                      >
                        {busy ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        <span>.{fmt}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {exportError && (
                <div className="rounded-lg border border-rose-400/30 bg-rose-500/15 px-2.5 py-1.5 text-[11px] text-rose-200 break-words [overflow-wrap:anywhere]">
                  {exportError}
                </div>
              )}
            </div>

            {/* Full Transcript Feed */}
            {filteredSegments.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-zinc-400">
                {segments.length === 0
                  ? "Реплики участников появятся здесь автоматически при распознавании речи или отправке команды ниже."
                  : "По вашему запросу реплик не найдено."}
              </div>
            ) : (
              <div data-testid="plushkin-transcript-list" className="space-y-1.5 min-w-0">
                {filteredSegments.slice(-200).map((seg) => (
                  <TranscriptSegmentRow key={seg.id} seg={seg} />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Direct utterance / command composer (always pinned for instant commands) */}
      <form
        onSubmit={(e) => void handleSubmit(e, true)}
        className="border-t border-white/10 p-3 bg-[#131c26]/80 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0">
          <input
            type="text"
            data-testid="plushkin-command-input"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder="Плюшкин, поставь запись / замьють / создай задачу..."
            className="h-9 flex-1 min-w-0 rounded-xl border border-white/10 bg-[#242f3d] px-3 text-xs text-slate-100 placeholder:text-slate-400 focus:border-violet-400/50 focus:outline-none"
          />
          <button
            type="submit"
            data-testid="plushkin-command-send"
            disabled={sending || !commandInput.trim()}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-40 cursor-pointer"
            title="Отправить Плюшкину"
          >
            <Send className="h-4 w-4" />
          </button>
        </div>
      </form>
    </aside>
  );
}
