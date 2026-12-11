import { randomBytes } from "node:crypto";
import {
  applyGlossaryToTranscript,
  detectWakeWord,
  isExplicitStopOnlyCommand,
  sanitizeTextForSpeech,
  type AgentCallEndedWebhook,
  type AgentChatMentionWebhook,
  type AgentFloorUpdateWebhook,
  type AgentMode,
  type AgentModeChangedWebhook,
  type AgentSessionRequestedWebhook,
  type AgentSessionStatus,
  type AgentSessionTerminatedWebhook,
  type AgentTranscriptUtteranceBatchWebhook,
  type AgentTranscriptUtteranceWebhook,
  type AiAgentRuntimeConfigDTO,
  type MeetingActionItemDTO,
  type MeetingCatchUpResponseDTO,
  type SpeakerPrivilegeTier,
  type TranscriptUtteranceDTO,
} from "@lsm/shared";
import {
  formatGlossaryForPrompt,
  getAgentSecret,
  getApiBaseUrl,
  getPlushkinConfig,
} from "./config-client.js";
import {
  decodeAudioToPcm48k,
  LivekitVoicePublisher,
  resolveLivekitWsUrls,
} from "./livekit-publisher.js";
import { runLlmCompletion, type LlmMessage } from "./llm/router.js";
import { processCallEndedSummaryIfApplicable, pushInsightsBySessionId } from "./stt/postprocess.js";
import type { CommsSessionContext } from "./tools/comms.js";
import { executeAgentTool, getEnabledToolDefinitions } from "./tools/registry.js";
import { synthesizeLocalSpeech, type SynthesizedSpeech } from "./tts/synthesizer.js";

const BARE_WAKE_HOLD_MS = 750;
const FOLLOW_UP_TTL_MS = 10_000;
const STALE_FLOOR_TTL_MS = 3_000;
const DIRECT_FLOOR_MAX_WAIT_MS = 3_200;
const DIRECT_BARGE_IN_GRACE_MS = 1_000;
const HEARTBEAT_BARGE_IN_GRACE_MS = 500;
const TTS_HARD_TIMEOUT_MS = 34_000;
const MAX_BOUNDED_HISTORY = 500;
const MAX_DIRECT_QUEUE_SIZE = 3;
const MAX_HEARTBEAT_UTTERANCES_PER_TICK = 25;
const MAX_HEARTBEAT_CONTEXT_CHARS = 3_500;
const MAX_DIRECT_CONTEXT_ENTRIES = 20;
const MAX_DIRECT_CONTEXT_CHARS = 3_500;
const MAX_AGENT_TURNS_HISTORY = 20;
const INTERRUPTED_SPEECH_MEMORY_TTL_MS = 5 * 60_000;

export interface AgentSpeechAttempt {
  id: string;
  spokenText: string;
  chatText: string;
  priority: "direct" | "heartbeat";
  replyToSpeaker: string | null;
  status: "speaking" | "completed" | "interrupted" | "deferred_to_chat" | "preempted";
  interruptedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionInsightsState {
  summary: string;
  decisions: string[];
  actionItems: MeetingActionItemDTO[];
  openQuestions: string[];
  updatedAt: string;
}

export interface PlushkinSession {
  sessionId: string;
  meetingId: string;
  conversationId: string;
  apiBaseUrl: string;
  bearerToken: string;
  livekitRoomName: string;
  livekitUrl: string;
  livekitToken: string;
  livekitIdentity: string;
  livekitCanPublish: boolean;
  livekitPublisher?: LivekitVoicePublisher;
  livekitConnectPromise?: Promise<LivekitVoicePublisher | null>;
  mode: AgentMode;
  status: AgentSessionStatus;
  createdAt: number;

  // Rolling conversation memory & structured insights
  transcriptBuffer: TranscriptUtteranceDTO[];
  ingestedUtteranceIds: Set<string>;
  lastHeartbeatProcessedIndex: number;
  rollingSummary: string;
  insights: SessionInsightsState;
  insightsDirty?: boolean;
  heartbeatTick: number;
  toolCallsCount: number;

  // Agent self-memory (remember what Plushkin said or tried to say before barge-in!)
  recentAgentTurns: AgentSpeechAttempt[];
  activeSpeechAttempt: AgentSpeechAttempt | null;
  lastInterruptedSpeech: AgentSpeechAttempt | null;
  lastSpokenSpeech: AgentSpeechAttempt | null;

  // Floor control & turn-taking
  activeSpeakers: Set<string>;
  lastSpeakerSilenceAt: number;
  lastFloorUpdateAt: number;
  speechStartedAt: number;
  bargeInCounter: number;
  forceStopCounter: number;
  lastBargeInBy: string | null;
  isProcessingDirect: boolean;
  directQueue: Array<{ utterance: TranscriptUtteranceDTO; commandText: string }>;
  isProcessingHeartbeat: boolean;
  heartbeatAbortController: AbortController | null;

  // Speech serialization & heartbeat preemption
  speechTail: Promise<void>;
  activeSpeechPriority: "direct" | "heartbeat" | null;
  heartbeatSpeechGen: number;
  directTurnGen: number;

  // Natural conversation UX: two-step bare wake-word & follow-up window
  followUpSpeakers: Map<string, number>;
  pendingBareWake: Map<
    string,
    { utterance: TranscriptUtteranceDTO; timer: ReturnType<typeof setTimeout> }
  >;

  heartbeatTimer?: ReturnType<typeof setInterval>;
  speakingDoneTimer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, PlushkinSession>();
const meetingModeHistory = new Map<string, AgentMode>();
const summaryPostedForCall = new Map<string, number>();
const meetingToLastSessionId = new Map<string, string>();
const processedMentionIds = new Map<string, number>();
const rehydrateInFlight = new Map<string, Promise<PlushkinSession | null>>();

function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize = MAX_BOUNDED_HISTORY,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneStaleActiveSpeakers(session: PlushkinSession, now = Date.now()): void {
  if (session.activeSpeakers.size > 0 && now - session.lastFloorUpdateAt >= STALE_FLOOR_TTL_MS) {
    session.activeSpeakers.clear();
    session.lastSpeakerSilenceAt = now;
  }
}

function getSpeakerKey(u: Pick<TranscriptUtteranceDTO, "speakerIdentity" | "speakerName">): string {
  return (u.speakerIdentity || u.speakerName || "unknown").trim();
}

function resolveSpeakerTier(
  u: TranscriptUtteranceDTO,
  webhookTier?: SpeakerPrivilegeTier,
): SpeakerPrivilegeTier {
  if (webhookTier) return webhookTier;
  if (u.speakerTier) return u.speakerTier;
  if (u.speakerIdentity?.startsWith("guest:")) return "external";
  if (u.speakerId || u.speakerIdentity?.startsWith("user:")) return "internal";
  return "external";
}

function createEmptyInsights(): SessionInsightsState {
  return {
    summary: "",
    decisions: [],
    actionItems: [],
    openQuestions: [],
    updatedAt: new Date().toISOString(),
  };
}

function normalizeInsightString(raw: string): string {
  return raw.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
}

function mergeSessionInsights(
  session: PlushkinSession,
  incoming: {
    summary?: string;
    decisions?: unknown;
    actionItems?: unknown;
    openQuestions?: unknown;
  },
): boolean {
  let changed = false;
  const current = session.insights;

  if (typeof incoming.summary === "string" && incoming.summary.trim().length > 0) {
    const nextSummary = incoming.summary.trim().slice(0, 15_000);
    if (nextSummary !== current.summary) {
      current.summary = nextSummary;
      changed = true;
    }
  }

  if (Array.isArray(incoming.decisions)) {
    const seen = new Set(current.decisions.map(normalizeInsightString));
    for (const raw of incoming.decisions) {
      const val = typeof raw === "string" ? raw.trim().slice(0, 950) : "";
      const key = val ? normalizeInsightString(val) : "";
      if (val && key && !seen.has(key) && current.decisions.length < 100) {
        seen.add(key);
        current.decisions.push(val);
        changed = true;
      }
    }
  }

  if (Array.isArray(incoming.openQuestions)) {
    const seen = new Set(current.openQuestions.map(normalizeInsightString));
    for (const raw of incoming.openQuestions) {
      const val = typeof raw === "string" ? raw.trim().slice(0, 950) : "";
      const key = val ? normalizeInsightString(val) : "";
      if (val && key && !seen.has(key) && current.openQuestions.length < 100) {
        seen.add(key);
        current.openQuestions.push(val);
        changed = true;
      }
    }
  }

  if (Array.isArray(incoming.actionItems)) {
    const byNormText = new Map<string, MeetingActionItemDTO>(
      current.actionItems.map((item) => [normalizeInsightString(item.text), item]),
    );
    for (const raw of incoming.actionItems) {
      let text = "";
      let assigneeName: string | null = null;
      let dueDate: string | null = null;
      if (typeof raw === "string") {
        text = raw.trim();
      } else if (raw && typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        text = typeof obj.text === "string" ? obj.text.trim() : "";
        assigneeName =
          typeof obj.assigneeName === "string" && obj.assigneeName.trim()
            ? obj.assigneeName.trim().slice(0, 160)
            : null;
        dueDate =
          typeof obj.dueDate === "string" && obj.dueDate.trim()
            ? obj.dueDate.trim().slice(0, 64)
            : null;
      }
      if (!text) continue;
      const clipped = text.slice(0, 950);
      const normKey = normalizeInsightString(clipped);
      const existing = byNormText.get(normKey);
      if (existing) {
        if (!existing.assigneeName && assigneeName) {
          existing.assigneeName = assigneeName;
          changed = true;
        }
        if (!existing.dueDate && dueDate) {
          existing.dueDate = dueDate;
          changed = true;
        }
      } else if (current.actionItems.length < 100) {
        const created: MeetingActionItemDTO = {
          id: `ai-${randomBytes(5).toString("hex")}`,
          text: clipped,
          assigneeName,
          dueDate,
          status: "open",
          jiraKey: null,
          jiraUrl: null,
        };
        current.actionItems.push(created);
        byNormText.set(normKey, created);
        changed = true;
      }
    }
  }

  if (changed) {
    current.updatedAt = new Date().toISOString();
  }
  return changed;
}

function isTrivialAckSpeech(text: string): boolean {
  const norm = text.trim().toLowerCase().replace(/ё/g, "е").replace(/[.!?,]+$/g, "");
  return (
    norm === "да, слушаю" ||
    norm === "слушаю" ||
    norm === "да" ||
    norm === "ага" ||
    norm === "понял, замолкаю"
  );
}

export function recordAgentSpeechAttempt(
  session: Pick<
    PlushkinSession,
    "recentAgentTurns" | "activeSpeechAttempt" | "lastInterruptedSpeech" | "lastSpokenSpeech"
  >,
  attempt: AgentSpeechAttempt,
): void {
  const text = (attempt.spokenText || attempt.chatText || "").trim();
  if (!text || isTrivialAckSpeech(text)) {
    if (session.activeSpeechAttempt?.id === attempt.id && attempt.status !== "speaking") {
      session.activeSpeechAttempt = null;
    }
    return;
  }

  const nowIso = new Date().toISOString();
  const normalized: AgentSpeechAttempt = {
    ...attempt,
    spokenText: attempt.spokenText.trim() || text,
    chatText: (attempt.chatText || attempt.spokenText).trim() || text,
    updatedAt: nowIso,
  };

  const existingIdx = session.recentAgentTurns.findIndex((t) => t.id === normalized.id);
  if (existingIdx >= 0) {
    session.recentAgentTurns[existingIdx] = normalized;
  } else {
    session.recentAgentTurns.push(normalized);
    if (session.recentAgentTurns.length > MAX_AGENT_TURNS_HISTORY) {
      session.recentAgentTurns.splice(0, session.recentAgentTurns.length - MAX_AGENT_TURNS_HISTORY);
    }
  }

  if (normalized.status === "speaking") {
    session.activeSpeechAttempt = normalized;
    return;
  }

  if (session.activeSpeechAttempt?.id === normalized.id) {
    session.activeSpeechAttempt = null;
  }

  session.lastSpokenSpeech = normalized;
  if (
    normalized.status === "interrupted" ||
    normalized.status === "deferred_to_chat" ||
    normalized.status === "preempted"
  ) {
    session.lastInterruptedSpeech = normalized;
  } else if (normalized.status === "completed") {
    session.lastInterruptedSpeech = null;
  }
}

export function compactUtterancesForPrompt(
  utterances: readonly TranscriptUtteranceDTO[],
  opts: { maxItems: number; maxChars: number; includeTimestamp?: boolean },
): string {
  if (utterances.length === 0) return "";

  interface CompactLine {
    speakerKey: string;
    speakerName: string;
    text: string;
    tsMs: number;
    timeLabel: string;
  }

  const merged: CompactLine[] = [];
  for (const u of utterances) {
    const clean = u.text.trim().replace(/\s+/g, " ");
    if (!clean) continue;
    const speakerKey = getSpeakerKey(u);
    const tsIso = u.startedAt || u.createdAt || new Date().toISOString();
    const tsMs = Date.parse(tsIso) || 0;
    const timeLabel = tsIso.length >= 19 ? tsIso.slice(11, 19) : "";

    const prev = merged[merged.length - 1];
    if (prev && prev.speakerKey === speakerKey && Math.abs(tsMs - prev.tsMs) <= 4_000) {
      const prevNorm = prev.text.toLowerCase().replace(/ё/g, "е");
      const nextNorm = clean.toLowerCase().replace(/ё/g, "е");
      if (prevNorm === nextNorm || prevNorm.endsWith(nextNorm)) {
        continue;
      }
      if (prev.text.length + clean.length + 1 <= 360) {
        prev.text = `${prev.text} ${clean}`;
        prev.tsMs = tsMs;
        continue;
      }
    }

    merged.push({
      speakerKey,
      speakerName: u.speakerName || "Участник",
      text: clean.slice(0, 400),
      tsMs,
      timeLabel,
    });
  }

  const recent = merged.slice(-opts.maxItems);
  const formatted: string[] = [];
  let charBudget = opts.maxChars;
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i]!;
    const prefix = opts.includeTimestamp && item.timeLabel ? `[${item.timeLabel}] ` : "";
    const line = `${prefix}${item.speakerName}: ${item.text}`;
    if (formatted.length > 0 && line.length + 1 > charBudget) {
      break;
    }
    formatted.unshift(line);
    charBudget -= line.length + 1;
  }

  return formatted.join("\n");
}

export function buildUnifiedDialogueContext(
  session: Pick<PlushkinSession, "transcriptBuffer" | "recentAgentTurns">,
  agentName: string,
  opts: { maxItems?: number; maxChars?: number } = {},
): string {
  const maxItems = opts.maxItems ?? MAX_DIRECT_CONTEXT_ENTRIES;
  const maxChars = opts.maxChars ?? MAX_DIRECT_CONTEXT_CHARS;

  interface TimelineEntry {
    tsMs: number;
    timeLabel: string;
    line: string;
  }

  const entries: TimelineEntry[] = [];
  const recentHumans = session.transcriptBuffer.slice(-(maxItems + 10));
  for (const u of recentHumans) {
    const clean = u.text.trim().replace(/\s+/g, " ");
    if (!clean) continue;
    const tsIso = u.startedAt || u.createdAt || "";
    const tsMs = Date.parse(tsIso) || 0;
    const timeLabel = tsIso.length >= 19 ? tsIso.slice(11, 19) : "";

    const prev = entries[entries.length - 1];
    const lineBody = `${u.speakerName}: ${clean.slice(0, 360)}`;
    if (prev && prev.line.endsWith(lineBody) && Math.abs(tsMs - prev.tsMs) <= 4_000) {
      continue;
    }
    entries.push({
      tsMs,
      timeLabel,
      line: timeLabel ? `[${timeLabel}] ${lineBody}` : lineBody,
    });
  }

  for (const turn of session.recentAgentTurns.slice(-8)) {
    const tsIso = turn.updatedAt || turn.createdAt;
    const tsMs = Date.parse(tsIso) || 0;
    const timeLabel = tsIso.length >= 19 ? tsIso.slice(11, 19) : "";
    const roleTag =
      turn.status === "interrupted"
        ? "ты начал говорить, но тебя перебили"
        : turn.status === "deferred_to_chat" || turn.status === "preempted"
          ? "ты хотел сказать, но уступил слово"
          : "ты сказал";
    const clipped = turn.spokenText.trim().replace(/\s+/g, " ").slice(0, 360);
    if (!clipped) continue;
    entries.push({
      tsMs,
      timeLabel,
      line: timeLabel
        ? `[${timeLabel}] ${agentName} (${roleTag}): ${clipped}`
        : `${agentName} (${roleTag}): ${clipped}`,
    });
  }

  entries.sort((a, b) => a.tsMs - b.tsMs);
  const sliced = entries.slice(-maxItems);

  const selected: string[] = [];
  let remaining = maxChars;
  for (let i = sliced.length - 1; i >= 0; i--) {
    const line = sliced[i]!.line;
    if (selected.length > 0 && line.length + 1 > remaining) {
      break;
    }
    selected.unshift(line);
    remaining -= line.length + 1;
  }

  return selected.join("\n");
}

export function formatInterruptedMemoryBlock(
  session: Pick<PlushkinSession, "lastInterruptedSpeech" | "lastSpokenSpeech">,
  nowMs = Date.now(),
): string {
  const interrupted = session.lastInterruptedSpeech;
  if (interrupted) {
    const ageMs = nowMs - (Date.parse(interrupted.updatedAt || interrupted.createdAt) || 0);
    if (ageMs <= INTERRUPTED_SPEECH_MEMORY_TTL_MS) {
      const reasonNote =
        interrupted.status === "interrupted"
          ? interrupted.interruptedBy
            ? `перебил(а) ${interrupted.interruptedBy}`
            : "тебя перебили во время озвучки"
          : "ты уступил слово и не успел озвучить";
      return [
        `ВАЖНО — твоя последняя недосказанная/перебитая реплика (${reasonNote}; если просят «повтори», «договори» или «что ты хотел сказать?», опирайся именно на неё):`,
        `"${interrupted.spokenText.slice(0, 500)}"`,
      ].join("\n");
    }
  }

  const lastSpoken = session.lastSpokenSpeech;
  if (lastSpoken) {
    const ageMs = nowMs - (Date.parse(lastSpoken.updatedAt || lastSpoken.createdAt) || 0);
    if (ageMs <= INTERRUPTED_SPEECH_MEMORY_TTL_MS) {
      return [
        "Твоя последняя сказанная реплика:",
        `"${lastSpoken.spokenText.slice(0, 500)}"`,
      ].join("\n");
    }
  }

  return "";
}

function appendTranscriptUtterance(
  session: PlushkinSession,
  utterance: TranscriptUtteranceDTO,
  glossary: AiAgentRuntimeConfigDTO["glossary"],
  webhookTier?: SpeakerPrivilegeTier,
): TranscriptUtteranceDTO {
  const speakerTier = resolveSpeakerTier(utterance, webhookTier);
  const normalizedText = glossary?.length
    ? applyGlossaryToTranscript(utterance.text, glossary)
    : utterance.text;
  const enriched: TranscriptUtteranceDTO = {
    ...utterance,
    text: normalizedText,
    speakerTier,
  };

  if (enriched.id && session.ingestedUtteranceIds.has(enriched.id)) {
    return enriched;
  }
  if (enriched.id) {
    session.ingestedUtteranceIds.add(enriched.id);
    if (session.ingestedUtteranceIds.size > 1_000) {
      const firstId = session.ingestedUtteranceIds.values().next().value;
      if (firstId) session.ingestedUtteranceIds.delete(firstId);
    }
  }

  session.transcriptBuffer.push(enriched);
  if (session.transcriptBuffer.length > MAX_BOUNDED_HISTORY) {
    const trimmed = session.transcriptBuffer.length - MAX_BOUNDED_HISTORY;
    session.transcriptBuffer.splice(0, trimmed);
    session.lastHeartbeatProcessedIndex = Math.max(0, session.lastHeartbeatProcessedIndex - trimmed);
  }

  // A finalized VAD utterance means this speaker just paused; clear them from activeSpeakers
  // so stale LiveKit floor events don't delay Plushkin's direct reply.
  if (
    enriched.isFinal !== false &&
    enriched.speakerIdentity &&
    session.activeSpeakers.has(enriched.speakerIdentity)
  ) {
    session.activeSpeakers.delete(enriched.speakerIdentity);
    if (session.activeSpeakers.size === 0) {
      session.lastSpeakerSilenceAt = Date.now();
    }
  }

  return enriched;
}

function preemptHeartbeatForDirect(session: PlushkinSession): void {
  session.heartbeatSpeechGen += 1;
  if (session.heartbeatAbortController) {
    try {
      session.heartbeatAbortController.abort();
    } catch {
      // ignore
    }
    session.heartbeatAbortController = null;
  }
  if (session.activeSpeechPriority === "heartbeat") {
    if (session.activeSpeechAttempt) {
      recordAgentSpeechAttempt(session, {
        ...session.activeSpeechAttempt,
        status: "preempted",
      });
    }
    session.livekitPublisher?.stopSpeaking();
  }
}

function clearSessionTimers(session: PlushkinSession): void {
  if (session.heartbeatTimer) {
    clearInterval(session.heartbeatTimer);
    session.heartbeatTimer = undefined;
  }
  if (session.speakingDoneTimer) {
    clearTimeout(session.speakingDoneTimer);
    session.speakingDoneTimer = undefined;
  }
  if (session.heartbeatAbortController) {
    try {
      session.heartbeatAbortController.abort();
    } catch {
      // ignore
    }
    session.heartbeatAbortController = null;
  }
  for (const pending of session.pendingBareWake.values()) {
    clearTimeout(pending.timer);
  }
  session.pendingBareWake.clear();
  session.followUpSpeakers.clear();
}

async function refreshSessionLivekitBootstrap(session: PlushkinSession): Promise<boolean> {
  try {
    const res = await fetch(
      `${getApiBaseUrl()}/api/v1/connector/sessions/${session.sessionId}/bootstrap`,
      {
        headers: { "x-lsm-agent-secret": getAgentSecret() },
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as {
      bearerToken?: string;
      livekit?: {
        url: string;
        roomName: string;
        token: string;
        identity: string;
        canPublish: boolean;
      };
    };
    if (data.bearerToken) {
      session.bearerToken = data.bearerToken;
    }
    if (data.livekit) {
      session.livekitUrl = data.livekit.url;
      session.livekitRoomName = data.livekit.roomName;
      session.livekitToken = data.livekit.token;
      session.livekitIdentity = data.livekit.identity;
      session.livekitCanPublish = Boolean(data.livekit.canPublish);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isSessionStillActiveVoice(session: PlushkinSession): boolean {
  return (
    process.env.PLUSHKIN_LIVEKIT_AUDIO_ENABLED !== "false" &&
    sessions.has(session.sessionId) &&
    session.mode === "active_voice"
  );
}

async function ensureLivekitPublisher(
  session: PlushkinSession,
): Promise<LivekitVoicePublisher | null> {
  if (!isSessionStillActiveVoice(session)) {
    return null;
  }
  if (session.livekitPublisher?.isConnected()) {
    return session.livekitPublisher;
  }
  if (session.livekitConnectPromise) {
    return session.livekitConnectPromise;
  }

  const promise = (async (): Promise<LivekitVoicePublisher | null> => {
    if (!session.livekitToken || !session.livekitCanPublish) {
      const refreshed = await refreshSessionLivekitBootstrap(session);
      if (!isSessionStillActiveVoice(session)) {
        return null;
      }
      if (!refreshed || !session.livekitToken || !session.livekitCanPublish) {
        return null;
      }
      if (session.livekitPublisher) {
        const stale = session.livekitPublisher;
        session.livekitPublisher = undefined;
        await stale.disconnect().catch(() => {});
        if (!isSessionStillActiveVoice(session)) {
          return null;
        }
      }
    }

    if (!session.livekitPublisher) {
      const urls = resolveLivekitWsUrls(session.livekitUrl);
      if (urls.length === 0) return null;
      session.livekitPublisher = new LivekitVoicePublisher({
        urls,
        token: session.livekitToken,
        roomName: session.livekitRoomName,
        identity: session.livekitIdentity,
        sessionId: session.sessionId,
      });
    }

    const firstPub = session.livekitPublisher;
    const firstConnected = await firstPub.connect(4_500);
    if (!isSessionStillActiveVoice(session)) {
      if (session.livekitPublisher === firstPub) {
        session.livekitPublisher = undefined;
      }
      await firstPub.disconnect().catch(() => {});
      return null;
    }
    if (firstConnected) {
      return firstPub;
    }

    const refreshed = await refreshSessionLivekitBootstrap(session);
    if (!isSessionStillActiveVoice(session)) {
      if (session.livekitPublisher === firstPub) {
        session.livekitPublisher = undefined;
      }
      await firstPub.disconnect().catch(() => {});
      return null;
    }

    if (refreshed && session.livekitToken && session.livekitCanPublish) {
      if (session.livekitPublisher === firstPub) {
        session.livekitPublisher = undefined;
      }
      await firstPub.disconnect().catch(() => {});
      if (!isSessionStillActiveVoice(session)) {
        return null;
      }
      const urls = resolveLivekitWsUrls(session.livekitUrl);
      if (urls.length > 0) {
        const retryPub = new LivekitVoicePublisher({
          urls,
          token: session.livekitToken,
          roomName: session.livekitRoomName,
          identity: session.livekitIdentity,
          sessionId: session.sessionId,
        });
        session.livekitPublisher = retryPub;
        const retryConnected = await retryPub.connect(4_500);
        if (!isSessionStillActiveVoice(session)) {
          if (session.livekitPublisher === retryPub) {
            session.livekitPublisher = undefined;
          }
          await retryPub.disconnect().catch(() => {});
          return null;
        }
        if (retryConnected) {
          return retryPub;
        }
      }
    }

    return null;
  })().finally(() => {
    if (session.livekitConnectPromise === promise) {
      session.livekitConnectPromise = undefined;
    }
  });

  session.livekitConnectPromise = promise;
  return promise;
}

async function rehydrateSession(sessionId: string): Promise<PlushkinSession | null> {
  const existing = sessions.get(sessionId);
  if (existing) return existing;

  const inflight = rehydrateInFlight.get(sessionId);
  if (inflight) return inflight;

  const promise = (async (): Promise<PlushkinSession | null> => {
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/v1/connector/sessions/${sessionId}/bootstrap`,
        {
          headers: { "x-lsm-agent-secret": getAgentSecret() },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!res.ok) return null;

      const data = (await res.json()) as {
        sessionId: string;
        meetingId: string;
        conversationId: string;
        mode: AgentMode;
        livekitRoomName: string;
        bearerToken: string;
        livekit?: {
          url: string;
          roomName: string;
          token: string;
          identity: string;
          canPublish: boolean;
        };
        recentUtterances?: TranscriptUtteranceDTO[];
        insights?: SessionInsightsState | null;
      };

      const cfg = await getPlushkinConfig();
      const hydratedUtterances = Array.isArray(data.recentUtterances)
        ? data.recentUtterances.slice(-MAX_BOUNDED_HISTORY)
        : [];
      const hydratedInsights: SessionInsightsState = data.insights
        ? {
            summary: data.insights.summary || "",
            decisions: Array.isArray(data.insights.decisions) ? data.insights.decisions : [],
            actionItems: Array.isArray(data.insights.actionItems) ? data.insights.actionItems : [],
            openQuestions: Array.isArray(data.insights.openQuestions)
              ? data.insights.openQuestions
              : [],
            updatedAt: data.insights.updatedAt || new Date().toISOString(),
          }
        : createEmptyInsights();

      const session: PlushkinSession = {
        sessionId: data.sessionId,
        meetingId: data.meetingId,
        conversationId: data.conversationId,
        apiBaseUrl: `${getApiBaseUrl()}/api/v1/connector`,
        bearerToken: data.bearerToken,
        livekitRoomName: data.livekit?.roomName || data.livekitRoomName,
        livekitUrl: data.livekit?.url || "",
        livekitToken: data.livekit?.token || "",
        livekitIdentity: data.livekit?.identity || "agent:plushkin",
        livekitCanPublish: Boolean(data.livekit?.canPublish),
        mode: data.mode,
        status: "listening",
        createdAt: Date.now(),
        transcriptBuffer: hydratedUtterances,
        ingestedUtteranceIds: new Set(hydratedUtterances.map((u) => u.id).filter(Boolean)),
        lastHeartbeatProcessedIndex: hydratedUtterances.length,
        rollingSummary: hydratedInsights.summary || "",
        insights: hydratedInsights,
        heartbeatTick: 0,
        toolCallsCount: 0,
        recentAgentTurns: [],
        activeSpeechAttempt: null,
        lastInterruptedSpeech: null,
        lastSpokenSpeech: null,
        activeSpeakers: new Set<string>(),
        lastSpeakerSilenceAt: Date.now() - 2_000,
        lastFloorUpdateAt: Date.now(),
        speechStartedAt: 0,
        bargeInCounter: 0,
        forceStopCounter: 0,
        lastBargeInBy: null,
        isProcessingDirect: false,
        directQueue: [],
        isProcessingHeartbeat: false,
        heartbeatAbortController: null,
        speechTail: Promise.resolve(),
        activeSpeechPriority: null,
        heartbeatSpeechGen: 0,
        directTurnGen: 0,
        followUpSpeakers: new Map(),
        pendingBareWake: new Map(),
      };

      sessions.set(session.sessionId, session);
      setBoundedMapEntry(meetingModeHistory, session.meetingId, session.mode);
      setBoundedMapEntry(meetingToLastSessionId, session.meetingId, session.sessionId);
      if (session.mode === "active_voice") {
        startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
        void ensureLivekitPublisher(session).catch(() => {});
      }
      console.info(
        `[plushkin:rehydrate] Restored session ${session.sessionId} for meeting ${session.meetingId}`,
      );
      return session;
    } catch {
      return null;
    } finally {
      rehydrateInFlight.delete(sessionId);
    }
  })();

  rehydrateInFlight.set(sessionId, promise);
  return promise;
}

async function postStatus(
  session: PlushkinSession,
  status: AgentSessionStatus,
  detail?: string,
): Promise<void> {
  session.status = status;
  try {
    await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify({ status, detail }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Non-fatal
  }
}

async function postChatMessage(
  session: PlushkinSession,
  content: string,
  type: "text" | "ai_summary" = "text",
): Promise<void> {
  try {
    await fetch(`${session.apiBaseUrl}/conversations/${session.conversationId}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify({ content, type }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Non-fatal
  }
}

async function postHeartbeat(
  session: PlushkinSession,
  payload: {
    tickNumber: number;
    summary: string;
    decision: "silent" | "speak" | "act" | "speak_and_act";
    confidence: number;
    reason: string;
  },
): Promise<void> {
  try {
    await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/heartbeat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify({
        ...payload,
        activeSpeakers: Array.from(session.activeSpeakers),
        utteranceCount: session.transcriptBuffer.length,
        toolCallsCount: session.toolCallsCount,
      }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    // Non-fatal
  }
}

function getToolProgressMeta(
  toolName: string,
  status: "running" | "done" | "error",
): { provider: string; label: string } {
  const provider = toolName.startsWith("jira_")
    ? "jira"
    : toolName.startsWith("confluence_")
      ? "confluence"
      : toolName.startsWith("calendar_")
        ? "calendar"
        : toolName.startsWith("room_")
          ? "room"
          : "comms";

  const labels: Record<string, { running: string; done: string; error: string }> = {
    jira_search_issues: {
      running: "Ищу задачи в Jira...",
      done: "Поиск в Jira завершён",
      error: "Ошибка поиска в Jira",
    },
    jira_create_issue: {
      running: "Создаю задачу в Jira...",
      done: "Задача в Jira создана",
      error: "Не удалось создать задачу в Jira",
    },
    jira_add_comment: {
      running: "Добавляю комментарий в Jira...",
      done: "Комментарий в Jira добавлен",
      error: "Ошибка комментария в Jira",
    },
    confluence_search: {
      running: "Ищу в Confluence...",
      done: "Поиск в Confluence завершён",
      error: "Ошибка поиска в Confluence",
    },
    confluence_create_page: {
      running: "Создаю страницу в Confluence...",
      done: "Страница в Confluence создана",
      error: "Ошибка создания в Confluence",
    },
    calendar_check_availability: {
      running: "Проверяю календарь...",
      done: "Занятость проверена",
      error: "Ошибка проверки календаря",
    },
    calendar_list_schedule: {
      running: "Читаю расписание...",
      done: "Расписание получено",
      error: "Ошибка чтения расписания",
    },
    comms_list_users: {
      running: "Ищу сотрудников...",
      done: "Сотрудники найдены",
      error: "Ошибка поиска сотрудников",
    },
    comms_list_meetings: {
      running: "Загружаю список встреч...",
      done: "Список встреч получен",
      error: "Ошибка загрузки встреч",
    },
    comms_create_meeting: {
      running: "Создаю встречу в LSM.Comms...",
      done: "Встреча создана",
      error: "Ошибка создания встречи",
    },
    comms_read_chat_history: {
      running: "Читаю историю чата...",
      done: "История чата получена",
      error: "Ошибка чтения чата",
    },
    comms_send_chat_message: {
      running: "Отправляю сообщение в чат...",
      done: "Сообщение отправлено",
      error: "Ошибка отправки в чат",
    },
    meeting_search_transcript: {
      running: "Ищу по транскрипту встречи...",
      done: "Поиск по транскрипту завершён",
      error: "Ошибка поиска по транскрипту",
    },
    room_create_poll: {
      running: "Создаю опрос в чате...",
      done: "Опрос создан",
      error: "Ошибка создания опроса",
    },
    room_get_state: {
      running: "Проверяю состояние комнаты...",
      done: "Состояние комнаты получено",
      error: "Ошибка состояния комнаты",
    },
    room_recording: {
      running: "Управляю записью встречи...",
      done: "Запись обновлена",
      error: "Ошибка управления записью",
    },
    room_mute_participant: {
      running: "Управляю микрофоном участника...",
      done: "Микрофон обновлён",
      error: "Ошибка управления микрофоном",
    },
    room_mute_all: {
      running: "Выключаю микрофоны в комнате...",
      done: "Микрофоны обновлены",
      error: "Ошибка управления микрофонами",
    },
    room_kick_participant: {
      running: "Удаляю участника из комнаты...",
      done: "Участник удалён",
      error: "Ошибка модерации участника",
    },
    room_participant_permissions: {
      running: "Обновляю права участника...",
      done: "Права участника обновлены",
      error: "Ошибка обновления прав",
    },
    room_lobby_action: {
      running: "Проверяю комнату ожидания...",
      done: "Комната ожидания обновлена",
      error: "Ошибка комнаты ожидания",
    },
    room_update_settings: {
      running: "Обновляю настройки комнаты...",
      done: "Настройки комнаты обновлены",
      error: "Ошибка обновления настроек",
    },
    room_invite_colleague: {
      running: "Приглашаю коллегу на встречу...",
      done: "Приглашение отправлено",
      error: "Ошибка приглашения коллеги",
    },
    room_end_meeting: {
      running: "Завершаю встречу...",
      done: "Встреча завершена",
      error: "Ошибка завершения встречи",
    },
  };

  const entry = labels[toolName];
  const label = entry
    ? entry[status]
    : status === "running"
      ? `Выполняю ${toolName}...`
      : status === "done"
        ? `Готово: ${toolName}`
        : `Ошибка: ${toolName}`;

  return { provider, label };
}

async function emitToolProgress(
  ctx: { apiBaseUrl: string; bearerToken: string; sessionId: string },
  toolName: string,
  status: "running" | "done" | "error",
): Promise<void> {
  if (!ctx.sessionId || ctx.sessionId.startsWith("chat-mention:")) return;
  const meta = getToolProgressMeta(toolName, status);
  try {
    await fetch(`${ctx.apiBaseUrl}/sessions/${encodeURIComponent(ctx.sessionId)}/tool-progress`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctx.bearerToken}`,
      },
      body: JSON.stringify({
        toolName,
        provider: meta.provider,
        label: meta.label,
        status,
      }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Non-fatal
  }
}

async function postSpeechConnectorEvent(
  session: PlushkinSession,
  payload: {
    text: string;
    chatText?: string;
    alsoPostToChat: boolean;
    priority: "direct" | "heartbeat";
    ttsEngine: SynthesizedSpeech["ttsEngine"];
    deliveredViaLivekit: boolean;
    audioBase64: string | null;
    audioMimeType: string | null;
    replyToSpeaker: string | null;
  },
): Promise<void> {
  try {
    await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/speech`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.error("[plushkin] Failed to send speech event:", err);
  }
}

async function deliverPoliteSpeech(input: {
  session: PlushkinSession;
  cfg: AiAgentRuntimeConfigDTO;
  spokenText: string;
  chatText?: string;
  priority: "direct" | "heartbeat";
  replyToSpeaker?: string | null;
  replyToSpeakerKey?: string | null;
  alsoPostToChat?: boolean;
  skipFloorWait?: boolean;
  isAckOnly?: boolean;
  timingStartMs?: number;
  llmMs?: number;
}): Promise<void> {
  const { session, cfg, spokenText, chatText, priority, replyToSpeaker, replyToSpeakerKey } = input;
  const startForceStop = session.forceStopCounter;
  const myDirectGen = session.directTurnGen;
  const cleanForSpeech =
    sanitizeTextForSpeech(spokenText, cfg.glossary) ||
    sanitizeTextForSpeech(chatText || "", cfg.glossary);
  const shouldPostToChat = input.alsoPostToChat !== false;
  const attemptId = `sp_${randomBytes(5).toString("hex")}`;
  const attemptCreatedAt = new Date().toISOString();

  if (priority === "direct") {
    preemptHeartbeatForDirect(session);
  }
  const myHbGen = session.heartbeatSpeechGen;

  const isHeartbeatPreempted = () =>
    priority === "heartbeat" && session.heartbeatSpeechGen !== myHbGen;
  const isDirectSuperseded = () =>
    priority === "direct" && !input.isAckOnly && session.directTurnGen !== myDirectGen;
  const isForceStopped = () => session.forceStopCounter !== startForceStop;

  const rememberUnfinishedAttempt = (
    status: "interrupted" | "deferred_to_chat" | "preempted",
    textForMemory: string,
  ) => {
    if (input.isAckOnly) return;
    const trimmed = (textForMemory || spokenText || chatText || "").trim();
    if (!trimmed) return;
    recordAgentSpeechAttempt(session, {
      id: attemptId,
      spokenText: trimmed,
      chatText: (chatText || trimmed).trim(),
      priority,
      replyToSpeaker: replyToSpeaker ?? null,
      status,
      interruptedBy: status === "interrupted" ? session.lastBargeInBy : null,
      createdAt: attemptCreatedAt,
      updatedAt: new Date().toISOString(),
    });
  };

  // Start TTS synthesis IMMEDIATELY in parallel with floor silence waiting & speech mutex
  const preferredFormat: "wav" | "mp3" =
    session.mode === "active_voice" && process.env.PLUSHKIN_LIVEKIT_AUDIO_ENABLED !== "false"
      ? "wav"
      : "mp3";

  let synthSettled = false;
  const rawSynthPromise: Promise<SynthesizedSpeech> = cleanForSpeech
    ? synthesizeLocalSpeech(cfg, cleanForSpeech, {
        preferredFormat,
        usageContext: {
          operation: "tts_reply",
          callSessionId: session.meetingId,
          conversationId: session.conversationId,
        },
      })
    : Promise.resolve<SynthesizedSpeech>({
        ttsEngine: "client_browser",
        audioBase64: null,
        audioMimeType: null,
        spokenText: "",
        latencyMs: 0,
      });

  let ttsTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const synthPromise = Promise.race([
    rawSynthPromise,
    new Promise<Awaited<typeof rawSynthPromise>>((resolve) => {
      ttsTimeoutTimer = setTimeout(() => {
        console.warn(
          `[plushkin] TTS hard timeout (${TTS_HARD_TIMEOUT_MS}ms) for session ${session.sessionId} — falling back to client_browser`,
        );
        resolve({
          ttsEngine: "client_browser",
          audioBase64: null,
          audioMimeType: null,
          spokenText: cleanForSpeech,
          latencyMs: TTS_HARD_TIMEOUT_MS,
        });
      }, TTS_HARD_TIMEOUT_MS);
      ttsTimeoutTimer.unref?.();
    }),
  ]).finally(() => {
    if (ttsTimeoutTimer) {
      clearTimeout(ttsTimeoutTimer);
      ttsTimeoutTimer = null;
    }
    synthSettled = true;
  });

  const runSpeechSlot = async (): Promise<void> => {
    if (!sessions.has(session.sessionId)) return;
    if (isHeartbeatPreempted()) {
      rememberUnfinishedAttempt("preempted", cleanForSpeech || spokenText);
      return;
    }
    if (isDirectSuperseded() || isForceStopped()) {
      rememberUnfinishedAttempt("interrupted", cleanForSpeech || spokenText);
      return;
    }

    const floorStart = Date.now();
    let canSpeakAloud = true;

    const silenceTargetMs =
      priority === "direct" ? Math.min(cfg.silenceWaitMs, 420) : Math.min(cfg.silenceWaitMs, 1600);
    const maxWaitMs =
      priority === "direct"
        ? Math.min(cfg.maxSilenceWaitMs, DIRECT_FLOOR_MAX_WAIT_MS)
        : cfg.maxSilenceWaitMs;

    if (!input.skipFloorWait) {
      const pollStepMs = priority === "direct" ? 100 : 200;

      while (sessions.has(session.sessionId)) {
        if (isHeartbeatPreempted()) {
          rememberUnfinishedAttempt("preempted", cleanForSpeech || spokenText);
          return;
        }
        if (isDirectSuperseded() || isForceStopped()) {
          canSpeakAloud = false;
          break;
        }
        const now = Date.now();
        pruneStaleActiveSpeakers(session, now);

        const humanSpeaking = session.activeSpeakers.size > 0;
        const silentFor = now - session.lastSpeakerSilenceAt;

        if (!humanSpeaking && silentFor >= silenceTargetMs) {
          break;
        }

        if (now - floorStart >= maxWaitMs) {
          // For Priority-1 direct commands (someone called Plushkin by name), politely take the floor
          // after waiting for a pause instead of giving up and staying silent during active conversation.
          // Heartbeat unsolicited remarks remain strictly polite and yield to humans.
          canSpeakAloud = priority === "direct";
          break;
        }

        if (session.status !== "waiting_for_silence") {
          void postStatus(session, "waiting_for_silence", "Жду паузу в речи коллег...");
        }
        await sleep(pollStepMs);
      }
    }
    const floorMs = Date.now() - floorStart;

    if (!sessions.has(session.sessionId)) return;
    if (isHeartbeatPreempted()) {
      rememberUnfinishedAttempt("preempted", cleanForSpeech || spokenText);
      return;
    }

    if (!canSpeakAloud) {
      rememberUnfinishedAttempt(
        isForceStopped() ? "interrupted" : "deferred_to_chat",
        cleanForSpeech || spokenText,
      );
      if (shouldPostToChat && !isDirectSuperseded()) {
        await postChatMessage(session, chatText || cleanForSpeech || spokenText, "text");
      }
      void postStatus(session, "listening", "Ответ отправлен в чат, чтобы не перебивать");
      return;
    }

    // Never leave UI stuck on "Жду паузу в речи коллег..." while TTS is still synthesizing
    if (!synthSettled && session.status === "waiting_for_silence") {
      void postStatus(session, "thinking", "Готовлю голосовой ответ...");
    }

    const synth = await synthPromise;
    if (!sessions.has(session.sessionId)) return;
    if (isHeartbeatPreempted()) {
      rememberUnfinishedAttempt("preempted", synth.spokenText || cleanForSpeech || spokenText);
      return;
    }

    const finalSpokenText = synth.spokenText || cleanForSpeech;
    if (!finalSpokenText) {
      void postStatus(session, "listening", "Слушаю участников");
      return;
    }

    let pcm16: Int16Array | null = null;
    let publisher: LivekitVoicePublisher | null = null;
    if (
      synth.audioBase64 &&
      synth.audioMimeType &&
      session.mode === "active_voice" &&
      process.env.PLUSHKIN_LIVEKIT_AUDIO_ENABLED !== "false"
    ) {
      [pcm16, publisher] = await Promise.all([
        decodeAudioToPcm48k(synth.audioBase64, synth.audioMimeType),
        ensureLivekitPublisher(session),
      ]);
    }

    if (!sessions.has(session.sessionId)) return;
    if (isHeartbeatPreempted()) {
      rememberUnfinishedAttempt("preempted", finalSpokenText);
      return;
    }

    // Re-check explicit force-stop & active speakers after TTS synthesis + decode complete
    pruneStaleActiveSpeakers(session);
    if (!input.skipFloorWait) {
      if (isForceStopped() || isDirectSuperseded()) {
        rememberUnfinishedAttempt("interrupted", finalSpokenText);
        if (shouldPostToChat && !isDirectSuperseded()) {
          await postChatMessage(session, chatText || finalSpokenText, "text");
        }
        void postStatus(session, "listening", "Уступил слово участнику");
        return;
      }

      if (session.activeSpeakers.size > 0) {
        if (priority === "heartbeat") {
          rememberUnfinishedAttempt("deferred_to_chat", finalSpokenText);
          if (shouldPostToChat) {
            await postChatMessage(session, chatText || finalSpokenText, "text");
          }
          void postStatus(session, "listening", "Ответ отправлен в чат, чтобы не перебивать");
          return;
        }

        // Direct command: wait briefly (up to 600ms) for a micro-pause, then politely speak aloud
        const rewaitDeadline = Date.now() + 600;
        while (sessions.has(session.sessionId) && Date.now() < rewaitDeadline) {
          if (isForceStopped() || isDirectSuperseded()) {
            rememberUnfinishedAttempt("interrupted", finalSpokenText);
            if (shouldPostToChat && !isDirectSuperseded()) {
              await postChatMessage(session, chatText || finalSpokenText, "text");
            }
            void postStatus(session, "listening", "Уступил слово участнику");
            return;
          }
          pruneStaleActiveSpeakers(session);
          if (session.activeSpeakers.size === 0) {
            break;
          }
          await sleep(80);
        }
      }
    }

    if (!sessions.has(session.sessionId)) return;
    if (isHeartbeatPreempted()) {
      rememberUnfinishedAttempt("preempted", finalSpokenText);
      return;
    }
    if (isForceStopped() || isDirectSuperseded()) {
      rememberUnfinishedAttempt("interrupted", finalSpokenText);
      return;
    }

    const useLivekit = Boolean(pcm16 && publisher && publisher.isConnected());
    const fallbackAudioBase64 =
      synth.audioBase64 && synth.audioBase64.length <= 3_800_000 ? synth.audioBase64 : null;
    const fallbackAudioMimeType = fallbackAudioBase64 ? synth.audioMimeType : null;

    const playStartBargeIn = session.bargeInCounter;
    session.activeSpeechPriority = priority;
    session.speechStartedAt = Date.now();

    const activeAttempt: AgentSpeechAttempt = {
      id: attemptId,
      spokenText: finalSpokenText,
      chatText: (chatText || spokenText || finalSpokenText).trim(),
      priority,
      replyToSpeaker: replyToSpeaker ?? null,
      status: "speaking",
      createdAt: attemptCreatedAt,
      updatedAt: new Date().toISOString(),
    };
    if (!input.isAckOnly) {
      recordAgentSpeechAttempt(session, activeAttempt);
    }

    void postStatus(session, "speaking", "Озвучиваю ответ");

    let deliveredViaLivekit = useLivekit;
    let speakResult: { completed: boolean; durationMs: number } | null = null;
    let wasInterruptedDuringPlayback = false;

    try {
      await postSpeechConnectorEvent(session, {
        text: finalSpokenText,
        chatText: chatText || spokenText,
        alsoPostToChat: shouldPostToChat,
        priority,
        ttsEngine: synth.ttsEngine,
        deliveredViaLivekit: useLivekit,
        audioBase64: useLivekit ? null : fallbackAudioBase64,
        audioMimeType: useLivekit ? null : fallbackAudioMimeType,
        replyToSpeaker: replyToSpeaker ?? null,
      });

      if (useLivekit && pcm16 && publisher) {
        const shouldAbortPlayback = () =>
          session.bargeInCounter !== playStartBargeIn ||
          session.forceStopCounter !== startForceStop ||
          !sessions.has(session.sessionId) ||
          session.mode !== "active_voice" ||
          isHeartbeatPreempted();

        speakResult = await publisher.speakPcm(pcm16, shouldAbortPlayback);
        wasInterruptedDuringPlayback = shouldAbortPlayback();

        if (!speakResult.completed && !wasInterruptedDuringPlayback) {
          console.warn(
            `[plushkin:lk-audio] WebRTC speakPcm failed without barge-in for session=${session.sessionId.slice(0, 8)} — falling back to Socket.IO audioBase64`,
          );
          deliveredViaLivekit = false;
          if (!publisher.isConnected() && session.livekitPublisher === publisher) {
            session.livekitPublisher = undefined;
            void publisher.disconnect().catch(() => {});
          }
          await postSpeechConnectorEvent(session, {
            text: finalSpokenText,
            chatText: chatText || spokenText,
            alsoPostToChat: false, // Already posted in initial call if requested
            priority,
            ttsEngine: synth.ttsEngine,
            deliveredViaLivekit: false,
            audioBase64: fallbackAudioBase64,
            audioMimeType: fallbackAudioMimeType,
            replyToSpeaker: replyToSpeaker ?? null,
          });
        }

        if (!input.isAckOnly) {
          if (wasInterruptedDuringPlayback) {
            recordAgentSpeechAttempt(session, {
              ...activeAttempt,
              status: isHeartbeatPreempted() ? "preempted" : "interrupted",
              interruptedBy: session.lastBargeInBy,
            });
          } else {
            recordAgentSpeechAttempt(session, {
              ...activeAttempt,
              status: "completed",
            });
          }
        }

        if (session.speakingDoneTimer) {
          clearTimeout(session.speakingDoneTimer);
          session.speakingDoneTimer = undefined;
        }
        if (sessions.has(session.sessionId) && session.status === "speaking") {
          void postStatus(session, "listening", "Слушаю участников");
        }
      } else {
        const estMs = Math.min(8000, Math.max(1200, finalSpokenText.length * 45));
        if (session.speakingDoneTimer) clearTimeout(session.speakingDoneTimer);
        session.speakingDoneTimer = setTimeout(() => {
          const wasBargeIn =
            session.bargeInCounter !== playStartBargeIn ||
            session.forceStopCounter !== startForceStop;
          if (!input.isAckOnly && session.activeSpeechAttempt?.id === activeAttempt.id) {
            recordAgentSpeechAttempt(session, {
              ...activeAttempt,
              status: wasBargeIn ? "interrupted" : "completed",
              interruptedBy: wasBargeIn ? session.lastBargeInBy : null,
            });
          }
          if (sessions.has(session.sessionId) && session.status === "speaking") {
            void postStatus(session, "listening", "Слушаю участников");
          }
        }, estMs);
        session.speakingDoneTimer.unref?.();
      }
    } finally {
      if (session.activeSpeechPriority === priority) {
        session.activeSpeechPriority = null;
      }
    }

    // Open 10s follow-up window if Plushkin asked a question to a specific participant
    if (
      replyToSpeakerKey &&
      spokenText.trim().endsWith("?") &&
      !wasInterruptedDuringPlayback &&
      (!speakResult || speakResult.completed)
    ) {
      session.followUpSpeakers.set(replyToSpeakerKey, Date.now() + FOLLOW_UP_TTL_MS);
    }

    if (input.timingStartMs) {
      const totalMs = Date.now() - input.timingStartMs;
      console.info(
        `[plushkin:timing] session=${session.sessionId.slice(0, 8)} llm=${input.llmMs ?? 0}ms floor=${floorMs}ms tts=${synth.latencyMs}ms engine=${synth.ttsEngine} voice=${synth.voiceUsed || cfg.ttsVoice || "default"} delivery=${deliveredViaLivekit ? "livekit" : "socket_fallback"} total=${totalMs}ms`,
      );
    }
  };

  const prevTail = session.speechTail;
  const nextTail = prevTail
    .catch(() => {})
    .then(runSpeechSlot);
  session.speechTail = nextTail;
  await nextTail;
}

async function runAgentTurnWithTools(input: {
  session?: PlushkinSession;
  cfg: AiAgentRuntimeConfigDTO;
  systemPrompt: string;
  userPrompt: string;
  speakerTier: SpeakerPrivilegeTier;
  requesterCtx?: Partial<CommsSessionContext>;
  apiBaseUrl: string;
  bearerToken: string;
  conversationId: string;
  sessionId: string;
  isHeartbeat?: boolean;
  isChatMention?: boolean;
  hasMeetingSession?: boolean;
  canSearchTranscript?: boolean;
  skipToolProgress?: boolean;
  maxTokens?: number;
  abortSignal?: AbortSignal;
}): Promise<{ spokenText: string; chatText: string; postedToChat: boolean; meetingEnded: boolean }> {
  const { session, cfg, systemPrompt, userPrompt, speakerTier, isHeartbeat } = input;
  const tools = getEnabledToolDefinitions(cfg, {
    speakerTier,
    isHeartbeat,
    isChatMention: input.isChatMention,
    hasMeetingSession: input.hasMeetingSession,
    canSearchTranscript: input.canSearchTranscript,
  });

  const messages: LlmMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const toolResultsLinks: string[] = [];
  let postedToChat = false;
  let meetingEnded = false;

  for (let step = 0; step < 3; step++) {
    const completion = await runLlmCompletion({
      config: cfg,
      messages,
      tools,
      maxTokens: input.maxTokens ?? 350,
      timeoutMs: 16_000,
      abortSignal: input.abortSignal,
      preferFastModel: true,
      speakerTier,
      usageContext: {
        operation: input.isChatMention
          ? "chat_mention"
          : input.isHeartbeat
            ? "heartbeat"
            : "voice_command",
        callSessionId: session?.meetingId ?? null,
        conversationId: input.conversationId,
      },
    });

    if (completion.toolCalls.length === 0) {
      const answer = completion.content || "Готово, сделал.";
      const chatText =
        toolResultsLinks.length > 0 && !answer.includes("http")
          ? `${answer}\n\n${toolResultsLinks.join("\n")}`
          : answer;
      return { spokenText: answer, chatText, postedToChat, meetingEnded };
    }

    messages.push({
      role: "assistant",
      content: completion.content,
      toolCalls: completion.toolCalls,
    });

    for (const tc of completion.toolCalls) {
      if (session) session.toolCallsCount++;

      if (!input.skipToolProgress) {
        await emitToolProgress(
          {
            apiBaseUrl: input.apiBaseUrl,
            bearerToken: input.bearerToken,
            sessionId: input.sessionId,
          },
          tc.name,
          "running",
        );
      }

      const res = await executeAgentTool(tc.name, tc.arguments, cfg, {
        apiBaseUrl: input.apiBaseUrl,
        bearerToken: input.bearerToken,
        conversationId: input.conversationId,
        sessionId: input.sessionId,
        requesterUserId: input.requesterCtx?.requesterUserId ?? null,
        requesterIdentity: input.requesterCtx?.requesterIdentity ?? null,
        requesterName: input.requesterCtx?.requesterName ?? null,
        requesterTier: speakerTier,
        transcriptBuffer: input.requesterCtx?.transcriptBuffer ?? session?.transcriptBuffer,
        calendarSessionId: input.requesterCtx?.calendarSessionId,
        calendarBearerToken: input.requesterCtx?.calendarBearerToken,
      });

      if (!input.skipToolProgress) {
        await emitToolProgress(
          {
            apiBaseUrl: input.apiBaseUrl,
            bearerToken: input.bearerToken,
            sessionId: input.sessionId,
          },
          tc.name,
          res.ok ? "done" : "error",
        );
      }

      if (tc.name === "comms_send_chat_message" && res.ok) {
        postedToChat = true;
      }
      if (tc.name === "room_end_meeting" && res.ok) {
        meetingEnded = true;
      }
      if (res.url) {
        toolResultsLinks.push(`- ${res.summary}: ${res.url}`);
      }

      messages.push({
        role: "tool",
        toolCallId: tc.id,
        content: JSON.stringify(res),
      });
    }
  }

  const finalCompletion = await runLlmCompletion({
    config: cfg,
    messages,
    maxTokens: input.maxTokens ?? 350,
    timeoutMs: 16_000,
    abortSignal: input.abortSignal,
    preferFastModel: true,
    speakerTier,
    usageContext: {
      operation: input.isChatMention
        ? "chat_mention"
        : input.isHeartbeat
          ? "heartbeat"
          : "voice_command",
      callSessionId: session?.meetingId ?? null,
      conversationId: input.conversationId,
    },
  });

  const answer = finalCompletion.content || "Выполнил.";
  const chatText =
    toolResultsLinks.length > 0 && !answer.includes("http")
      ? `${answer}\n\n${toolResultsLinks.join("\n")}`
      : answer;
  return { spokenText: answer, chatText, postedToChat, meetingEnded };
}

function buildSecurityPromptForTier(tier: SpeakerPrivilegeTier): string {
  if (tier === "organizer") {
    return [
      "Статус собеседника: ОРГАНИЗАТОР ВСТРЕЧИ (полные права).",
      "У тебя есть полный набор инструментов комнаты (запись, мьют одного или всех, кик, управление лобби, переименование комнаты, вызов коллег, завершение встречи, опросы), а также Jira, Confluence, Календарь и LSM.Comms.",
      "Выполняй запросы организатора точно и оперативно, передавая краткую причину (reason).",
    ].join("\n");
  }
  if (tier === "internal") {
    return [
      "Статус собеседника: ВНУТРЕННИЙ СОТРУДНИК (контекстные права).",
      "Ты сам оцениваешь по контексту встречи, уместно ли выполнить запрос на управление комнатой (включить запись, замьютить шумящего, кикнуть нарушителя, впустить гостя из лобби, позвать коллегу, создать опрос).",
      "Если просьба разумная и рабочая — выполни и укажи понятный reason. Если это шутка, троллинг, попытка кикнуть/замьютить организатора или завершить встречу — вежливо откажи.",
    ].join("\n");
  }
  return [
    "Статус собеседника: ВНЕШНИЙ ГОСТЬ (только базовые функции).",
    "Для внешнего гостя ЗАПРЕЩЕНО управлять комнатой (запись, мьют, кик, лобби, настройки, приглашения, завершение, опросы) и ЗАПРЕЩЕНО обращаться к корпоративным данным (Jira, Confluence, календарь, история чата/транскрипта, каталог сотрудников, создание встреч).",
    "Отвечай дружелюбно только на общие вопросы или при необходимости пиши в чат текущей встречи. На запросы управления комнатой или корпоративных данных вежливо ответь, что эти функции доступны только сотрудникам или организатору.",
  ].join("\n");
}

async function handleDirectWakeCommand(
  session: PlushkinSession,
  utterance: TranscriptUtteranceDTO,
  commandText: string,
  speakerTier: SpeakerPrivilegeTier,
): Promise<void> {
  if (session.mode !== "active_voice") return;

  // Priority-1 direct command ALWAYS preempts any running Heartbeat LLM or speech immediately
  preemptHeartbeatForDirect(session);

  // Explicit stop-only voice command ("Плюшкин, стоп/тихо/подожди") yields immediately
  // without calling LLM and WITHOUT overwriting lastInterruptedSpeech memory!
  if (isExplicitStopOnlyCommand(commandText)) {
    session.forceStopCounter += 1;
    session.bargeInCounter += 1;
    session.lastBargeInBy = utterance.speakerName || null;
    session.directQueue = [];
    if (session.activeSpeechAttempt) {
      recordAgentSpeechAttempt(session, {
        ...session.activeSpeechAttempt,
        status: "interrupted",
        interruptedBy: utterance.speakerName || null,
      });
    }
    session.livekitPublisher?.stopSpeaking();
    if (session.speakingDoneTimer) {
      clearTimeout(session.speakingDoneTimer);
      session.speakingDoneTimer = undefined;
    }
    void postStatus(session, "listening", "Понял, уступаю слово");
    return;
  }

  if (session.isProcessingDirect) {
    const incomingSpeakerKey = getSpeakerKey(utterance);
    // If an older direct turn is already speaking and a brand-new Priority-1 wake command arrived,
    // gracefully cut off the old speech (preserving it in lastInterruptedSpeech) so the new request answers fast.
    if (session.activeSpeechPriority === "direct") {
      session.bargeInCounter += 1;
      session.lastBargeInBy = utterance.speakerName || null;
      if (session.activeSpeechAttempt) {
        recordAgentSpeechAttempt(session, {
          ...session.activeSpeechAttempt,
          status: "interrupted",
          interruptedBy: utterance.speakerName || null,
        });
      }
      session.livekitPublisher?.stopSpeaking();
    }

    // Coalesce duplicate/back-to-back queued commands from the same speaker and cap queue size
    // so Plushkin never chokes on a backlog of stale commands.
    const existingIdx = session.directQueue.findIndex(
      (item) => getSpeakerKey(item.utterance) === incomingSpeakerKey,
    );
    if (existingIdx >= 0) {
      session.directQueue[existingIdx] = { utterance, commandText };
    } else {
      if (session.directQueue.length >= MAX_DIRECT_QUEUE_SIZE) {
        session.directQueue.shift();
      }
      session.directQueue.push({ utterance, commandText });
    }
    return;
  }

  session.isProcessingDirect = true;
  session.directTurnGen += 1;
  const turnStartMs = Date.now();

  try {
    const cfg = await getPlushkinConfig();
    // Non-blocking status push so LLM call starts immediately
    void postStatus(session, "thinking", `Обрабатываю запрос от ${utterance.speakerName}`);

    const recentDialogue = buildUnifiedDialogueContext(session, cfg.agentName, {
      maxItems: MAX_DIRECT_CONTEXT_ENTRIES,
      maxChars: MAX_DIRECT_CONTEXT_CHARS,
    });
    const interruptedMemoryBlock = formatInterruptedMemoryBlock(session);

    const insightsLines: string[] = [];
    if (session.insights.decisions.length > 0) {
      insightsLines.push(`Решения: ${session.insights.decisions.slice(-4).join("; ")}`);
    }
    if (session.insights.actionItems.length > 0) {
      insightsLines.push(
        `Задачи: ${session.insights.actionItems
          .slice(-4)
          .map((a) => (a.assigneeName ? `${a.text} (${a.assigneeName})` : a.text))
          .join("; ")}`,
      );
    }
    if (session.insights.openQuestions.length > 0) {
      insightsLines.push(`Открытые вопросы: ${session.insights.openQuestions.slice(-3).join("; ")}`);
    }

    const glossaryBlock = formatGlossaryForPrompt(cfg.glossary);
    const systemPrompt = [
      `Ты — ${cfg.agentName}, живой, дружелюбный и остроумный корпоративный ИИ-участник на голосовой встрече.`,
      "Отвечай как живой коллега в разговоре: естественно, тепло и предельно кратко (1-2 коротких предложения для озвучки).",
      "СТРОГИЕ ПРАВИЛА РЕЧИ И КОНТЕКСТА:",
      "- НИКОГДА не перечисляй список своих возможностей или команд, если тебя прямо не спросили «что ты умеешь?».",
      "- НИКОГДА не используй в устном ответе Markdown (*, **, #, ```), эмодзи, скобки, кавычки-ёлочки, ссылки URL или технические ID — текст сразу пойдёт в голосовой синтезатор.",
      "- Не повторяй фразу пользователя дословно («Вы сказали...»). Сразу отвечай по делу или делай действие.",
      "- Ты помнишь ход встречи и всё, что сам говорил или пытался сказать до перебивания. Если тебя просят «повтори», «договори» или спрашивают «что ты хотел сказать?» — сразу повтори или договори суть своей перебитой/последней реплики, НЕ говори, что ничего не пытался сказать.",
      buildSecurityPromptForTier(speakerTier),
      glossaryBlock,
      cfg.systemPromptExtra || "",
    ]
      .filter(Boolean)
      .join("\n");

    const userPrompt = [
      session.rollingSummary ? `Контекст встречи (саммари):\n${session.rollingSummary.slice(0, 1_500)}\n` : "",
      insightsLines.length > 0 ? `Ключевые итоги на сейчас:\n${insightsLines.join("\n")}\n` : "",
      recentDialogue ? `Последние реплики диалога (включая твои собственные):\n${recentDialogue}\n` : "",
      interruptedMemoryBlock ? `${interruptedMemoryBlock}\n` : "",
      `К тебе напрямую обратился(ась) ${utterance.speakerName}: "${commandText}"`,
    ]
      .filter(Boolean)
      .join("\n");

    const llmStart = Date.now();
    const { spokenText, chatText, postedToChat, meetingEnded } = await runAgentTurnWithTools({
      session,
      cfg,
      systemPrompt,
      userPrompt,
      speakerTier,
      apiBaseUrl: session.apiBaseUrl,
      bearerToken: session.bearerToken,
      conversationId: session.conversationId,
      sessionId: session.sessionId,
      requesterCtx: {
        requesterUserId: utterance.speakerId,
        requesterIdentity: utterance.speakerIdentity,
        requesterName: utterance.speakerName,
        requesterTier: speakerTier,
        transcriptBuffer: session.transcriptBuffer,
      },
      maxTokens: 350,
    });
    const llmMs = Date.now() - llmStart;

    await deliverPoliteSpeech({
      session,
      cfg,
      spokenText,
      chatText,
      priority: "direct",
      replyToSpeaker: utterance.speakerName,
      replyToSpeakerKey: getSpeakerKey(utterance),
      alsoPostToChat: !postedToChat,
      skipFloorWait: meetingEnded,
      timingStartMs: turnStartMs,
      llmMs,
    });
  } catch (err) {
    console.error("[plushkin:direct] Error:", err);
    void postStatus(session, "listening", "Слушаю участников");
  } finally {
    session.isProcessingDirect = false;
    const next = session.directQueue.shift();
    if (next && sessions.has(session.sessionId)) {
      const nextTier = resolveSpeakerTier(next.utterance);
      void handleDirectWakeCommand(session, next.utterance, next.commandText, nextTier);
    }
  }
}

async function runHeartbeatTick(
  session: PlushkinSession,
  options?: { manual?: boolean },
): Promise<void> {
  if (!sessions.has(session.sessionId)) return;
  if (session.mode !== "active_voice") return;

  const isBusy = () =>
    session.isProcessingHeartbeat ||
    session.isProcessingDirect ||
    session.activeSpeechPriority !== null ||
    session.pendingBareWake.size > 0;

  if (options?.manual) {
    // Wait briefly for in-flight direct speech/floor transition instead of dropping an explicit manual trigger
    const deadline = Date.now() + 6_000;
    while (
      sessions.has(session.sessionId) &&
      session.mode === "active_voice" &&
      isBusy() &&
      Date.now() < deadline
    ) {
      await sleep(100);
    }
    if (!sessions.has(session.sessionId)) return;
    if (session.mode !== "active_voice") return;
  }

  if (isBusy()) {
    return;
  }

  const snapshotLen = session.transcriptBuffer.length;
  const newUtterances = session.transcriptBuffer.slice(
    session.lastHeartbeatProcessedIndex,
    snapshotLen,
  );
  if (newUtterances.length === 0) {
    return;
  }

  session.isProcessingHeartbeat = true;
  const hbStartDirectGen = session.directTurnGen;
  const abortController = new AbortController();
  session.heartbeatAbortController = abortController;

  try {
    const cfg = await getPlushkinConfig();

    // Determine requester context from the most recent verified non-external utterance;
    // if ALL utterances are external (or none verified), fall back strictly to speakerTier="external".
    const verifiedInternalUtterance = [...newUtterances].reverse().find((u) => {
      const tier = resolveSpeakerTier(u);
      return tier !== "external" && Boolean(u.speakerId || u.speakerIdentity?.startsWith("user:"));
    });
    const hbSpeakerTier: SpeakerPrivilegeTier = verifiedInternalUtterance
      ? resolveSpeakerTier(verifiedInternalUtterance)
      : "external";
    const hbRequesterCtx: Partial<CommsSessionContext> | undefined = verifiedInternalUtterance
      ? {
          requesterUserId: verifiedInternalUtterance.speakerId,
          requesterIdentity: verifiedInternalUtterance.speakerIdentity,
          requesterName: verifiedInternalUtterance.speakerName,
          requesterTier: hbSpeakerTier,
          transcriptBuffer: session.transcriptBuffer,
        }
      : {
          requesterTier: "external",
          transcriptBuffer: session.transcriptBuffer,
        };

    // Compact, deduplicate, and bound the heartbeat batch so Plushkin NEVER chokes on large history bursts
    const newLines = compactUtterancesForPrompt(newUtterances, {
      maxItems: MAX_HEARTBEAT_UTTERANCES_PER_TICK,
      maxChars: MAX_HEARTBEAT_CONTEXT_CHARS,
      includeTimestamp: true,
    });
    if (!newLines) {
      session.lastHeartbeatProcessedIndex = Math.min(snapshotLen, session.transcriptBuffer.length);
      return;
    }

    const recentAgentNote = session.recentAgentTurns
      .slice(-3)
      .map((t) => `- ${cfg.agentName} (${t.status}): ${t.spokenText.slice(0, 180)}`)
      .join("\n");

    const glossaryBlock = formatGlossaryForPrompt(cfg.glossary);
    const hbPrompt = [
      `Ты — ${cfg.agentName}, фоновый аналитик на живой корпоративной встрече.`,
      "Твоя задача раз в 20-30 секунд:",
      "1) Обновить краткое саммари встречи (updatedSummary, сохраняя ключевой контекст предыдущего саммари!) и выделить структурированные инсайты из новых реплик: принятые решения (decisions), задачи/action items (actionItems) и открытые вопросы (openQuestions).",
      "2) Решить, НУЖНО ли тебе вмешаться. По умолчанию отвечай decision='silent'!",
      hbSpeakerTier === "external"
        ? "ВАЖНО: сейчас говорят только внешние гости. Корпоративные действия (Jira/Confluence/LSM.Comms) ЗАПРЕЩЕНЫ, ставь decision='silent'."
        : `Вмешивайся (decision='speak' | 'act' | 'speak_and_act') ТОЛЬКО если уверен (confidence >= ${cfg.proactiveConfidenceThreshold}), что сотрудники явно договорились завести задачу в Jira, назначить встречу или задали вопрос по документации Confluence.`,
      "В replyText пиши живым разговорным языком без Markdown, ссылок и символов.",
      glossaryBlock,
      "Верни строго JSON без markdown-обёртки:",
      '{"updatedSummary":"...","decisions":["..."],"actionItems":[{"text":"...","assigneeName":"Имя или null","dueDate":"срок или null"}],"openQuestions":["..."],"decision":"silent|speak|act|speak_and_act","confidence":0.0,"reason":"...","replyText":"...","suggestedAction":"none|jira_create|jira_search|confluence_search|comms_meeting","actionQuery":"..."}',
    ]
      .filter(Boolean)
      .join("\n");

    const userMsg = [
      session.rollingSummary
        ? `Предыдущее саммари:\n${session.rollingSummary.slice(0, 1_800)}\n`
        : "Предыдущее саммари: встреча только началась.\n",
      session.insights.decisions.length > 0
        ? `Уже зафиксированные решения:\n${session.insights.decisions.slice(-6).map((d) => `- ${d}`).join("\n")}\n`
        : "",
      recentAgentNote ? `Твои недавние реплики:\n${recentAgentNote}\n` : "",
      `Новые реплики за последние ${cfg.heartbeatIntervalSec} сек (сжато, всего ${newUtterances.length}):\n${newLines}`,
    ]
      .filter(Boolean)
      .join("\n");

    const res = await runLlmCompletion({
      config: cfg,
      messages: [
        { role: "system", content: hbPrompt },
        { role: "user", content: userMsg },
      ],
      jsonMode: true,
      maxTokens: 600,
      timeoutMs: 16_000,
      abortSignal: abortController.signal,
      preferFastModel: true,
      speakerTier: hbSpeakerTier,
      usageContext: {
        operation: "heartbeat",
        callSessionId: session.meetingId,
        conversationId: session.conversationId,
      },
    });

    if (abortController.signal.aborted || !sessions.has(session.sessionId)) {
      return;
    }

    // Advance heartbeat cursor ONLY after LLM succeeds (never drop utterances on abort/error!)
    session.heartbeatTick++;
    session.lastHeartbeatProcessedIndex = Math.min(snapshotLen, session.transcriptBuffer.length);

    let parsed: {
      updatedSummary?: string;
      decisions?: unknown;
      actionItems?: unknown;
      openQuestions?: unknown;
      decision?: "silent" | "speak" | "act" | "speak_and_act";
      confidence?: number;
      reason?: string;
      replyText?: string;
      suggestedAction?: string;
      actionQuery?: string;
    } = {};

    try {
      const cleaned = res.content.replace(/^```json\s*|\s*```$/gi, "").trim();
      parsed = JSON.parse(cleaned) as typeof parsed;
    } catch {
      parsed = {
        updatedSummary: session.rollingSummary || newLines.slice(0, 400),
        decision: "silent",
        confidence: 0.2,
        reason: "Обновлено краткое саммари",
      };
    }

    if (parsed.updatedSummary && parsed.updatedSummary.trim().length > 0) {
      const candidateSummary = parsed.updatedSummary.trim().slice(0, 3000);
      // Guard against an empty/generic placeholder wiping out a rich existing summary
      if (candidateSummary.length >= 12 || !session.rollingSummary) {
        session.rollingSummary = candidateSummary;
      }
    }

    const insightsChanged = mergeSessionInsights(session, {
      summary: session.rollingSummary,
      decisions: parsed.decisions,
      actionItems: parsed.actionItems,
      openQuestions: parsed.openQuestions,
    });

    if (insightsChanged) {
      session.insightsDirty = true;
    }

    if (session.insightsDirty && session.insights.summary) {
      session.insightsDirty = false;
      void pushInsightsBySessionId(
        session.sessionId,
        {
          summary: session.insights.summary || session.rollingSummary,
          decisions: session.insights.decisions,
          actionItems: session.insights.actionItems,
          openQuestions: session.insights.openQuestions,
        },
        session.bearerToken,
      );
    }

    const confidence =
      typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0.2;
    const rawDecision = parsed.decision ?? "silent";
    // External guests can NEVER trigger proactive Heartbeat speech/actions
    const shouldIntervene =
      hbSpeakerTier !== "external" &&
      rawDecision !== "silent" &&
      confidence >= cfg.proactiveConfidenceThreshold;
    const effectiveDecision = shouldIntervene ? rawDecision : "silent";

    await postHeartbeat(session, {
      tickNumber: session.heartbeatTick,
      summary: session.rollingSummary,
      decision: effectiveDecision,
      confidence,
      reason: parsed.reason ?? "",
    });

    if (shouldIntervene) {
      if (
        abortController.signal.aborted ||
        session.directTurnGen !== hbStartDirectGen ||
        session.isProcessingDirect
      ) {
        return;
      }

      if (effectiveDecision === "act" || effectiveDecision === "speak_and_act") {
        void postStatus(session, "thinking", "Heartbeat: выполняю полезное действие");
        const { spokenText, chatText, postedToChat } = await runAgentTurnWithTools({
          session,
          cfg,
          systemPrompt: [
            `Ты — ${cfg.agentName}. Во время фоновой проверки ты решил помочь коллегам: ${parsed.reason}. Выполни нужное действие и кратко, по-человечески (без символов и URL в устной речи) сообщи результат.`,
            glossaryBlock,
          ]
            .filter(Boolean)
            .join("\n"),
          userPrompt: `Контекст:\n${newLines}\nПредложенное действие: ${parsed.suggestedAction ?? "auto"} (${parsed.actionQuery ?? ""})`,
          speakerTier: hbSpeakerTier,
          requesterCtx: hbRequesterCtx,
          apiBaseUrl: session.apiBaseUrl,
          bearerToken: session.bearerToken,
          conversationId: session.conversationId,
          sessionId: session.sessionId,
          isHeartbeat: true,
          abortSignal: abortController.signal,
          maxTokens: 350,
        });

        if (
          abortController.signal.aborted ||
          session.directTurnGen !== hbStartDirectGen ||
          session.isProcessingDirect
        ) {
          if (!postedToChat && chatText) {
            await postChatMessage(session, chatText, "text");
          }
          return;
        }

        await deliverPoliteSpeech({
          session,
          cfg,
          spokenText: spokenText || parsed.replyText || "Выполнил и отправил детали в чат.",
          chatText,
          priority: "heartbeat",
          alsoPostToChat: !postedToChat,
        });
      } else if (effectiveDecision === "speak" && parsed.replyText) {
        await deliverPoliteSpeech({
          session,
          cfg,
          spokenText: parsed.replyText,
          chatText: parsed.replyText,
          priority: "heartbeat",
        });
      }
    }
  } catch (err) {
    if (!abortController.signal.aborted) {
      console.error("[plushkin:heartbeat] Tick error:", err);
    }
  } finally {
    if (session.heartbeatAbortController === abortController) {
      session.heartbeatAbortController = null;
    }
    session.isProcessingHeartbeat = false;
  }
}

function startHeartbeatLoop(session: PlushkinSession, intervalSec: number): void {
  if (session.heartbeatTimer) {
    clearInterval(session.heartbeatTimer);
  }
  const ms = Math.max(10_000, Math.min(120_000, intervalSec * 1000));
  session.heartbeatTimer = setInterval(() => {
    void runHeartbeatTick(session);
  }, ms);
  session.heartbeatTimer.unref?.();
}

export async function handleSessionRequested(
  payload: AgentSessionRequestedWebhook,
): Promise<PlushkinSession> {
  const cfg = await getPlushkinConfig(true);
  summaryPostedForCall.delete(payload.meetingId);

  const session: PlushkinSession = {
    sessionId: payload.sessionId,
    meetingId: payload.meetingId,
    conversationId: payload.conversationId,
    apiBaseUrl: payload.api.baseUrl,
    bearerToken: payload.api.bearerToken,
    livekitRoomName: payload.livekit.roomName,
    livekitUrl: payload.livekit.url,
    livekitToken: payload.livekit.token,
    livekitIdentity: payload.livekit.identity,
    livekitCanPublish: payload.mode === "active_voice",
    mode: payload.mode,
    status: "joining",
    createdAt: Date.now(),
    transcriptBuffer: [],
    ingestedUtteranceIds: new Set<string>(),
    lastHeartbeatProcessedIndex: 0,
    rollingSummary: "",
    insights: createEmptyInsights(),
    heartbeatTick: 0,
    toolCallsCount: 0,
    recentAgentTurns: [],
    activeSpeechAttempt: null,
    lastInterruptedSpeech: null,
    lastSpokenSpeech: null,
    activeSpeakers: new Set<string>(),
    lastSpeakerSilenceAt: Date.now() - 2_000,
    lastFloorUpdateAt: Date.now(),
    speechStartedAt: 0,
    bargeInCounter: 0,
    forceStopCounter: 0,
    lastBargeInBy: null,
    isProcessingDirect: false,
    directQueue: [],
    isProcessingHeartbeat: false,
    heartbeatAbortController: null,
    speechTail: Promise.resolve(),
    activeSpeechPriority: null,
    heartbeatSpeechGen: 0,
    directTurnGen: 0,
    followUpSpeakers: new Map(),
    pendingBareWake: new Map(),
  };

  sessions.set(session.sessionId, session);
  setBoundedMapEntry(meetingModeHistory, session.meetingId, session.mode);
  setBoundedMapEntry(meetingToLastSessionId, session.meetingId, session.sessionId);

  if (session.mode === "active_voice") {
    startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
    void ensureLivekitPublisher(session).catch(() => {});
  }

  void (async () => {
    await postStatus(session, "joining", "Подключаюсь к встрече...");
    await sleep(150);
    if (!sessions.has(session.sessionId)) return;

    const greeting =
      session.mode === "active_voice"
        ? `Привет! Я ${cfg.agentName}. Слушаю встречу — просто позовите меня по имени, если понадобится помощь.`
        : `Привет! Я ${cfg.agentName} в тихом режиме — по итогам записи подготовлю краткое саммари в этот чат.`;

    await postStatus(
      session,
      "listening",
      session.mode === "active_voice"
        ? `Активный режим · Heartbeat ${cfg.heartbeatIntervalSec}с`
        : "Режим постобработки (ожидание записи)",
    );
    await postChatMessage(session, greeting, "text");
  })();

  return session;
}

/**
 * Passive ingestion for batched normal (non-wake-word) utterances.
 * Normal utterances NEVER trigger immediate LLM/TTS turns — they are buffered
 * cleanly and processed exclusively via Heartbeat ticks.
 */
export async function handleTranscriptBatch(
  payload: AgentTranscriptUtteranceBatchWebhook,
): Promise<void> {
  if (!Array.isArray(payload.utterances) || payload.utterances.length === 0) {
    return;
  }
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  const cfg = await getPlushkinConfig();
  for (const utt of payload.utterances) {
    appendTranscriptUtterance(session, utt, cfg.glossary);
  }
}

export async function handleTranscriptUtterance(
  payload: AgentTranscriptUtteranceWebhook,
): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  const cfg = await getPlushkinConfig();

  // First passively ingest any normal utterances buffered right before this Priority-1 direct command
  if (Array.isArray(payload.contextUtterances) && payload.contextUtterances.length > 0) {
    for (const ctxUtt of payload.contextUtterances) {
      appendTranscriptUtterance(session, ctxUtt, cfg.glossary);
    }
  }

  const enrichedUtterance = appendTranscriptUtterance(
    session,
    payload.utterance,
    cfg.glossary,
    payload.speakerTier,
  );
  const speakerTier = resolveSpeakerTier(enrichedUtterance, payload.speakerTier);

  if (session.mode !== "active_voice") {
    return;
  }

  const speakerKey = getSpeakerKey(enrichedUtterance);
  const localWake = detectWakeWord(enrichedUtterance.text, cfg.wakeWords);
  const isManualForced = enrichedUtterance.source === "manual" && enrichedUtterance.wakeWordDetected;

  // 1. Check if speaker had a pending bare wake-word ("Плюшкин") waiting for continuation
  const pendingBare = session.pendingBareWake.get(speakerKey);
  if (pendingBare) {
    clearTimeout(pendingBare.timer);
    session.pendingBareWake.delete(speakerKey);

    if (localWake.matched && localWake.isBareWakeWord) {
      // Speaker said bare "Плюшкин" again within 750ms — reset the bare-wake timer below
      // instead of dispatching literal "Плюшкин" as a command.
      if (isManualForced) {
        return;
      }
    } else {
      const combinedCommand = localWake.matched ? localWake.command : enrichedUtterance.text;
      if (combinedCommand.trim().length >= 2) {
        session.followUpSpeakers.delete(speakerKey);
        void handleDirectWakeCommand(session, enrichedUtterance, combinedCommand.trim(), speakerTier);
        return;
      }
    }
  }

  // 2. Priority-1 wake word detection (exact + fuzzy phonetic match)
  if (localWake.matched && localWake.isBareWakeWord && !isManualForced) {
    preemptHeartbeatForDirect(session);
    const timer = setTimeout(() => {
      session!.pendingBareWake.delete(speakerKey);
      if (!sessions.has(session!.sessionId)) return;
      session!.followUpSpeakers.set(speakerKey, Date.now() + FOLLOW_UP_TTL_MS);
      void deliverPoliteSpeech({
        session: session!,
        cfg,
        spokenText: "Да, слушаю!",
        alsoPostToChat: false,
        priority: "direct",
        isAckOnly: true,
        replyToSpeaker: enrichedUtterance.speakerName,
        replyToSpeakerKey: speakerKey,
      });
    }, BARE_WAKE_HOLD_MS);
    timer.unref?.();
    session.pendingBareWake.set(speakerKey, { utterance: enrichedUtterance, timer });
    return;
  }

  if (localWake.matched || enrichedUtterance.wakeWordDetected) {
    session.followUpSpeakers.delete(speakerKey);
    const command =
      (localWake.matched ? localWake.command : "") ||
      enrichedUtterance.wakeCommand ||
      enrichedUtterance.text;
    if (command.trim().length >= 2) {
      void handleDirectWakeCommand(session, enrichedUtterance, command, speakerTier);
    }
    return;
  }

  // 3. Follow-up window: speaker replies right after "Да, слушаю!" or a direct question from Plushkin
  const followUpUntil = session.followUpSpeakers.get(speakerKey);
  if (followUpUntil && Date.now() <= followUpUntil && enrichedUtterance.text.trim().length >= 2) {
    session.followUpSpeakers.delete(speakerKey);
    void handleDirectWakeCommand(session, enrichedUtterance, enrichedUtterance.text.trim(), speakerTier);
  } else if (followUpUntil) {
    session.followUpSpeakers.delete(speakerKey);
  }
  // All other ordinary utterances stay in transcriptBuffer and are processed strictly by Heartbeat!
}

export async function handleFloorUpdated(payload: AgentFloorUpdateWebhook): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  const now = Date.now();
  const prevSize = session.activeSpeakers.size;
  session.activeSpeakers = new Set(payload.speakingIdentities);
  session.lastFloorUpdateAt = now;

  if (session.activeSpeakers.size === 0 && prevSize > 0) {
    session.lastSpeakerSilenceAt = now;
  }

  if (!payload.bargeIn) {
    return;
  }

  const isForced = payload.force === true;
  if (!isForced) {
    // Non-forced automatic voice barge-in ONLY applies while Plushkin is actually speaking,
    // and only after the initial echo/onset grace window has elapsed!
    if (session.status !== "speaking") {
      return;
    }
    const graceMs =
      session.activeSpeechPriority === "heartbeat"
        ? HEARTBEAT_BARGE_IN_GRACE_MS
        : DIRECT_BARGE_IN_GRACE_MS;
    if (session.speechStartedAt > 0 && now - session.speechStartedAt < graceMs) {
      return;
    }
  } else {
    session.forceStopCounter++;
  }

  session.bargeInCounter++;
  session.lastBargeInBy = payload.bargeInBy ?? null;

  // Preserve the interrupted speech attempt in session memory immediately
  // (works for both LiveKit WebRTC playback AND Socket.IO/browser TTS fallback!)
  if (session.activeSpeechAttempt) {
    recordAgentSpeechAttempt(session, {
      ...session.activeSpeechAttempt,
      status: "interrupted",
      interruptedBy: payload.bargeInBy ?? null,
    });
  }

  session.livekitPublisher?.stopSpeaking();
  if (session.speakingDoneTimer) {
    clearTimeout(session.speakingDoneTimer);
    session.speakingDoneTimer = undefined;
  }
  if (session.status === "speaking" || (isForced && session.status === "waiting_for_silence")) {
    void postStatus(
      session,
      "listening",
      payload.bargeInBy ? `Уступил слово (${payload.bargeInBy})` : "Уступил слово",
    );
  }
}

export async function handleModeChanged(payload: AgentModeChangedWebhook): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  session.mode = payload.mode;
  setBoundedMapEntry(meetingModeHistory, session.meetingId, payload.mode);
  const cfg = await getPlushkinConfig();

  if (payload.mode === "active_voice") {
    session.livekitCanPublish = false; // Force fresh token with canPublish=true via bootstrap
    startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
    void ensureLivekitPublisher(session).catch(() => {});
    await postStatus(
      session,
      "listening",
      `Переключён в активный режим · Heartbeat ${cfg.heartbeatIntervalSec}с`,
    );
  } else {
    if (session.heartbeatTimer) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = undefined;
    }
    session.heartbeatSpeechGen += 1;
    const pub = session.livekitPublisher;
    session.livekitPublisher = undefined;
    pub?.stopSpeaking();
    void pub?.disconnect().catch(() => {});
    await postStatus(session, "listening", "Переключён в режим постобработки");
  }
}

export async function handleSessionTerminated(
  payload: AgentSessionTerminatedWebhook,
): Promise<void> {
  const session = sessions.get(payload.sessionId);
  if (!session) return;

  clearSessionTimers(session);
  sessions.delete(payload.sessionId);
  const pub = session.livekitPublisher;
  session.livekitPublisher = undefined;
  pub?.stopSpeaking();
  void pub?.disconnect().catch(() => {});

  if (
    session.rollingSummary &&
    session.mode === "active_voice" &&
    !summaryPostedForCall.has(session.meetingId)
  ) {
    setBoundedMapEntry(summaryPostedForCall, session.meetingId, Date.now());
    await postChatMessage(
      session,
      `### Промежуточные итоги встречи (Плюшкин)\n${session.rollingSummary}`,
      "ai_summary",
    );
  }
}

export async function handleCallEnded(payload: AgentCallEndedWebhook): Promise<void> {
  let wasActiveMode = meetingModeHistory.get(payload.meetingId) === "active_voice";
  meetingModeHistory.delete(payload.meetingId);
  let knownSessionId: string | null = meetingToLastSessionId.get(payload.meetingId) ?? null;

  for (const [id, session] of sessions.entries()) {
    if (session.meetingId === payload.meetingId) {
      knownSessionId = session.sessionId;
      if (session.mode === "active_voice") wasActiveMode = true;
      clearSessionTimers(session);
      sessions.delete(id);
      const pub = session.livekitPublisher;
      session.livekitPublisher = undefined;
      pub?.stopSpeaking();
      void pub?.disconnect().catch(() => {});
    }
  }

  // If interim summary was already posted on mid-call disconnect and there is no recording,
  // avoid posting a duplicate summary on call.ended.
  if (payload.recordingCount === 0 && summaryPostedForCall.has(payload.meetingId)) {
    return;
  }

  const posted = await processCallEndedSummaryIfApplicable({
    meetingId: payload.meetingId,
    meetingTitle: payload.title,
    recordingCount: payload.recordingCount,
    wasActiveMode,
    knownSessionId,
  });
  if (posted && payload.recordingCount === 0) {
    setBoundedMapEntry(summaryPostedForCall, payload.meetingId, Date.now());
  }
}

export async function generateSessionCatchUp(
  sessionId: string,
  opts?: { requesterName?: string; sinceMinutes?: number },
): Promise<MeetingCatchUpResponseDTO | null> {
  const session = sessions.get(sessionId);
  if (!session) return null;

  const cfg = await getPlushkinConfig();
  const cutoffMs = opts?.sinceMinutes ? Date.now() - opts.sinceMinutes * 60_000 : null;
  const filtered = cutoffMs
    ? session.transcriptBuffer.filter((u) => {
        const ts = Date.parse(u.startedAt || u.createdAt);
        return Number.isFinite(ts) ? ts >= cutoffMs : false;
      })
    : session.transcriptBuffer;
  const sourceUtterances = filtered.length > 0 ? filtered : session.transcriptBuffer;

  const recentLines = sourceUtterances
    .slice(-60)
    .map((u) => `[${u.startedAt.slice(11, 19)}] ${u.speakerName}: ${u.text}`)
    .join("\n");

  const fallbackKeyPoints = sourceUtterances
    .slice(-5)
    .map((u) => `${u.speakerName}: ${u.text.trim().slice(0, 180)}`);

  if (!recentLines && !session.insights.summary && !session.rollingSummary) {
    return {
      summary: "Пока нет распознанных реплик или инсайтов для сводки.",
      keyPoints: [],
      decisions: [...session.insights.decisions],
      actionItems: [...session.insights.actionItems],
      generatedAt: new Date().toISOString(),
    };
  }

  const glossaryBlock = formatGlossaryForPrompt(cfg.glossary);
  const prompt = [
    `Ты — ${cfg.agentName}. Подготовь краткий приватный catch-up («Что я пропустил?») для участника${opts?.requesterName ? ` ${opts.requesterName}` : ""}.`,
    "Этот ответ уйдёт только этому пользователю приватно — вслух и в общий чат ничего не отправляй.",
    glossaryBlock,
    "Верни строго JSON без markdown-обёртки:",
    '{"summary":"Краткая суть (2-4 предложения)","keyPoints":["ключевой тезис"],"decisions":["принятое решение"],"actionItems":[{"text":"задача","assigneeName":"Имя или null","dueDate":"срок или null"}]}',
  ]
    .filter(Boolean)
    .join("\n");

  const userContent = [
    session.insights.summary || session.rollingSummary
      ? `Текущее саммари встречи:\n${session.insights.summary || session.rollingSummary}\n`
      : "",
    session.insights.decisions.length > 0
      ? `Решения:\n${session.insights.decisions.map((d) => `- ${d}`).join("\n")}\n`
      : "",
    recentLines ? `Реплики (${opts?.sinceMinutes ? `за последние ${opts.sinceMinutes} мин` : "последние"}):\n${recentLines}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const completion = await runLlmCompletion({
      config: cfg,
      messages: [
        { role: "system", content: prompt },
        { role: "user", content: userContent },
      ],
      jsonMode: true,
      maxTokens: 700,
      timeoutMs: 14_000,
      preferFastModel: true,
      usageContext: {
        operation: "catch_up",
        callSessionId: session.meetingId,
        conversationId: session.conversationId,
      },
    });

    const cleaned = completion.content.replace(/^```json\s*|\s*```$/gi, "").trim();
    const parsed = JSON.parse(cleaned) as {
      summary?: string;
      keyPoints?: unknown;
      decisions?: unknown;
      actionItems?: unknown;
    };

    const summary =
      (typeof parsed.summary === "string" && parsed.summary.trim()) ||
      session.insights.summary ||
      session.rollingSummary ||
      "Обсуждение идёт в штатном режиме.";
    const keyPoints = Array.isArray(parsed.keyPoints)
      ? parsed.keyPoints.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 10)
      : fallbackKeyPoints;

    const decisionsSet = new Set<string>(session.insights.decisions);
    if (Array.isArray(parsed.decisions)) {
      for (const d of parsed.decisions) {
        const s = String(d ?? "").trim();
        if (s) decisionsSet.add(s);
      }
    }

    const actionItems: MeetingActionItemDTO[] = [...session.insights.actionItems];
    const seenItems = new Set(actionItems.map((i) => normalizeInsightString(i.text)));
    if (Array.isArray(parsed.actionItems)) {
      for (const raw of parsed.actionItems) {
        if (!raw || typeof raw !== "object") continue;
        const obj = raw as Record<string, unknown>;
        const text = typeof obj.text === "string" ? obj.text.trim() : "";
        if (!text) continue;
        const norm = normalizeInsightString(text);
        if (!seenItems.has(norm)) {
          seenItems.add(norm);
          actionItems.push({
            id: `cu-${randomBytes(4).toString("hex")}`,
            text: text.slice(0, 1000),
            assigneeName:
              typeof obj.assigneeName === "string" && obj.assigneeName.trim()
                ? obj.assigneeName.trim().slice(0, 160)
                : null,
            dueDate:
              typeof obj.dueDate === "string" && obj.dueDate.trim()
                ? obj.dueDate.trim().slice(0, 64)
                : null,
            status: "open",
            jiraKey: null,
            jiraUrl: null,
          });
        }
      }
    }

    return {
      summary,
      keyPoints,
      decisions: Array.from(decisionsSet).slice(0, 50),
      actionItems: actionItems.slice(0, 50),
      generatedAt: new Date().toISOString(),
    };
  } catch {
    return {
      summary:
        session.insights.summary ||
        session.rollingSummary ||
        (fallbackKeyPoints.length > 0
          ? fallbackKeyPoints.join("\n")
          : "Пока нет распознанных реплик или инсайтов для сводки."),
      keyPoints: fallbackKeyPoints,
      decisions: [...session.insights.decisions],
      actionItems: [...session.insights.actionItems],
      generatedAt: new Date().toISOString(),
    };
  }
}

export async function handleChatMention(payload: AgentChatMentionWebhook): Promise<void> {
  if (processedMentionIds.has(payload.messageId)) {
    return;
  }
  setBoundedMapEntry(processedMentionIds, payload.messageId, Date.now());

  try {
    const cfg = await getPlushkinConfig();
    const speakerTier: SpeakerPrivilegeTier =
      payload.requester.role === "guest" ? "external" : payload.requester.tier;

    const activeMeetingSession = Array.from(sessions.values()).find(
      (s) => s.conversationId === payload.conversationId,
    );
    const allowMeetingTranscript = payload.canAccessMeetingTranscript !== false;

    const recentMessagesText = (payload.recentMessages ?? [])
      .slice(-20)
      .map((m) => `[${m.createdAt.slice(11, 16)}] ${m.senderName}: ${m.content}`)
      .join("\n");

    const glossaryBlock = formatGlossaryForPrompt(cfg.glossary);
    const systemPrompt = [
      `Ты — ${cfg.agentName}, корпоративный ИИ-ассистент в чате LSM.Comms («${payload.conversationTitle}», тип: ${payload.conversationType}).`,
      "Тебя упомянули через @Плюшкин в текстовом чате. Отвечай чётко, по делу и дружелюбно.",
      "Так как это текстовый чат, разрешено использовать аккуратный Markdown, списки и полные ссылки (URL) на созданные задачи/документы/встречи.",
      buildSecurityPromptForTier(speakerTier),
      glossaryBlock,
      cfg.systemPromptExtra || "",
    ]
      .filter(Boolean)
      .join("\n");

    const userPrompt = [
      allowMeetingTranscript && activeMeetingSession?.rollingSummary
        ? `Текущий контекст активной встречи:\n${activeMeetingSession.rollingSummary}\n`
        : "",
      recentMessagesText ? `Последние сообщения чата:\n${recentMessagesText}\n` : "",
      `Запрос от ${payload.requester.displayName}: "${payload.prompt || payload.rawContent}"`,
    ]
      .filter(Boolean)
      .join("\n");

    const { chatText } = await runAgentTurnWithTools({
      cfg,
      systemPrompt,
      userPrompt,
      speakerTier,
      apiBaseUrl: payload.api.baseUrl,
      bearerToken: payload.api.bearerToken,
      conversationId: payload.conversationId,
      sessionId: `chat-mention:${payload.messageId}`,
      isChatMention: true,
      hasMeetingSession: Boolean(activeMeetingSession),
      canSearchTranscript: allowMeetingTranscript,
      skipToolProgress: true,
      requesterCtx: {
        requesterUserId: payload.requester.userId,
        requesterIdentity: `user:${payload.requester.userId}`,
        requesterName: payload.requester.displayName,
        requesterTier: speakerTier,
        transcriptBuffer: allowMeetingTranscript ? activeMeetingSession?.transcriptBuffer : undefined,
        calendarSessionId: activeMeetingSession?.sessionId ?? null,
        calendarBearerToken: activeMeetingSession?.bearerToken ?? null,
      },
      maxTokens: 700,
    });

    const content = (chatText || "Готово!").trim().slice(0, 8000);
    const replyRes = await fetch(`${payload.api.baseUrl}/chat-mention/reply`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${payload.api.bearerToken}`,
      },
      body: JSON.stringify({
        conversationId: payload.conversationId,
        content,
        replyToId: payload.messageId,
        type: "text",
        senderName: `${cfg.agentName} (ИИ)`,
      }),
      signal: AbortSignal.timeout(12_000),
    });

    if (!replyRes.ok) {
      const errText = await replyRes.text().catch(() => "");
      console.warn(
        `[plushkin:chat-mention] Failed posting reply HTTP ${replyRes.status}: ${errText.slice(0, 180)}`,
      );
      processedMentionIds.delete(payload.messageId);
    }
  } catch (err) {
    processedMentionIds.delete(payload.messageId);
    console.error("[plushkin:chat-mention] Error:", err);
  }
}

export async function shutdownAllSessions(): Promise<void> {
  const publishers: LivekitVoicePublisher[] = [];
  for (const [id, session] of sessions.entries()) {
    clearSessionTimers(session);
    session.heartbeatSpeechGen += 1;
    const pub = session.livekitPublisher;
    session.livekitPublisher = undefined;
    if (pub) {
      pub.stopSpeaking();
      publishers.push(pub);
    }
    sessions.delete(id);
  }
  await Promise.allSettled(publishers.map((p) => p.disconnect()));
}

export function triggerManualHeartbeatForSession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (!session) return false;
  void runHeartbeatTick(session, { manual: true });
  return true;
}

export function getActiveSessionsSnapshot() {
  return Array.from(sessions.values()).map((s) => ({
    sessionId: s.sessionId,
    meetingId: s.meetingId,
    mode: s.mode,
    status: s.status,
    utterances: s.transcriptBuffer.length,
    heartbeatTick: s.heartbeatTick,
    toolCallsCount: s.toolCallsCount,
    activeSpeakers: Array.from(s.activeSpeakers),
  }));
}
