import { useState, type FormEvent } from "react";
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Mic,
  MicOff,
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
  type ClientSttMode,
  type TranscriptUtteranceDTO,
  type TtsEngine,
} from "@lsm/shared";
import type { RegisteredAgentDTO } from "../api";
import { isSafeHttpUrl } from "../lib/uiHelpers";

export interface PlushkinDrawerProps {
  open: boolean;
  onClose: () => void;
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

export function PlushkinDrawer({
  open,
  onClose,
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
  onSendManualUtterance,
  ttsEngine,
  ttsVoice,
  canChangeVoice = false,
  voiceChanging = false,
  onChangeVoice,
}: PlushkinDrawerProps) {
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [commandInput, setCommandInput] = useState("");
  const [sending, setSending] = useState(false);
  const [heartbeatExpanded, setHeartbeatExpanded] = useState(false);

  if (!open) return null;

  const plushkinDefault =
    agents.find((a) => a.slug === "plushkin") ?? agents[0] ?? null;
  const effectiveAgentId = selectedAgentId || plushkinDefault?.id || "";
  const statusInfo = activeAgent
    ? STATUS_META[activeAgent.status] ?? STATUS_META.listening
    : STATUS_META.disconnected;
  const activeVoicePreset = findTtsVoicePreset(ttsVoice);
  const isHeartbeatLong = Boolean(latestHeartbeat && latestHeartbeat.summary.length > 180);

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

  return (
    <aside
      data-testid="plushkin-drawer"
      className="flex h-full w-full sm:w-[376px] shrink-0 flex-col overflow-hidden border-l border-white/10 bg-[#111827]/95 text-zinc-100 backdrop-blur-xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-white/10 px-4 py-3 shrink-0">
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

      {/* Mode & Controls */}
      <div className="space-y-2.5 border-b border-white/10 px-4 py-3 bg-white/[0.02] shrink-0">
        {isHost && !activeAgent && (
          <div className="space-y-2">
            {agents.length > 1 && (
              <select
                data-testid="plushkin-agent-select"
                value={effectiveAgentId}
                onChange={(e) => setSelectedAgentId(e.target.value)}
                className="h-8 w-full min-w-0 rounded-lg border border-white/10 bg-black/30 px-2.5 text-xs text-zinc-200"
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
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-1.5">
              {isHost ? (
                <div className="inline-flex rounded-lg border border-white/10 bg-black/30 p-0.5 text-[11px]">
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
                {agentVoiceMuted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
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
        <div className="rounded-xl border border-white/10 bg-black/25 divide-y divide-white/[0.07]">
          {/* Per-user VAD / STT selector */}
          <div className="px-3 py-2 space-y-1.5">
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
                className="h-7 w-full min-w-0 rounded-md border border-white/10 bg-zinc-900 px-2 text-[11px] text-zinc-200 focus:border-violet-400/50 focus:outline-none"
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
          <div className="px-3 py-2 space-y-1">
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
                  className="h-7 w-full min-w-0 rounded-md border border-white/10 bg-zinc-900 px-2 text-[11px] text-zinc-200 disabled:opacity-50 focus:border-violet-400/50 focus:outline-none"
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

      {/* Scrollable Body: Heartbeat Summary + Tool Logs + Live Transcript */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 min-w-0">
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
              <p className="mt-1 break-words text-[10px] text-zinc-400">{latestHeartbeat.reason}</p>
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
                <p className="mt-1 break-words [overflow-wrap:anywhere] text-zinc-200">{log.summary}</p>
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

        {/* Live Per-Speaker Transcript */}
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            <span className="truncate">Транскрипт ({segments.length})</span>
            <span className="shrink-0 text-[10px] font-normal normal-case text-zinc-500">
              Скажите «Плюшкин, ...»
            </span>
          </div>

          {segments.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-zinc-400">
              Реплики участников появятся здесь автоматически при распознавании речи или
              отправке команды ниже.
            </div>
          ) : (
            <div data-testid="plushkin-transcript-list" className="space-y-1.5 min-w-0">
              {segments.slice(-40).map((seg) => (
                <div
                  key={seg.id}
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
                      <span>{SOURCE_LABELS[seg.source]}</span>
                      <span className="font-mono">{seg.startedAt.slice(11, 19)}</span>
                    </div>
                  </div>
                  <p className="mt-1 break-words [overflow-wrap:anywhere] text-zinc-100 leading-snug">
                    {seg.text}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Direct utterance / command composer (great when muted or without browser STT) */}
      <form
        onSubmit={(e) => void handleSubmit(e, true)}
        className="border-t border-white/10 p-3 bg-black/20 shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0">
          <input
            type="text"
            data-testid="plushkin-command-input"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            placeholder="Плюшкин, поставь запись / замьють / создай задачу..."
            className="h-9 flex-1 min-w-0 rounded-xl border border-white/10 bg-white/[0.06] px-3 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-violet-400/50 focus:outline-none"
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
