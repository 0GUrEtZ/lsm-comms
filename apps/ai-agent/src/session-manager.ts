import {
  detectWakeWord,
  sanitizeTextForSpeech,
  type AgentCallEndedWebhook,
  type AgentFloorUpdateWebhook,
  type AgentMode,
  type AgentModeChangedWebhook,
  type AgentSessionRequestedWebhook,
  type AgentSessionStatus,
  type AgentSessionTerminatedWebhook,
  type AgentTranscriptUtteranceWebhook,
  type AiAgentRuntimeConfigDTO,
  type SpeakerPrivilegeTier,
  type TranscriptUtteranceDTO,
} from "@lsm/shared";
import { getAgentSecret, getApiBaseUrl, getPlushkinConfig } from "./config-client.js";
import {
  decodeAudioToPcm48k,
  LivekitVoicePublisher,
  resolveLivekitWsUrls,
} from "./livekit-publisher.js";
import { runLlmCompletion, type LlmMessage } from "./llm/router.js";
import { processCallEndedSummaryIfApplicable } from "./stt/postprocess.js";
import type { CommsSessionContext } from "./tools/comms.js";
import { executeAgentTool, getEnabledToolDefinitions } from "./tools/registry.js";
import { synthesizeLocalSpeech, type SynthesizedSpeech } from "./tts/synthesizer.js";

const BARE_WAKE_HOLD_MS = 750;
const FOLLOW_UP_TTL_MS = 10_000;
const STALE_FLOOR_TTL_MS = 3_000;
const DIRECT_FLOOR_MAX_WAIT_MS = 2_500;
const TTS_HARD_TIMEOUT_MS = 34_000;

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

  // Rolling conversation memory
  transcriptBuffer: TranscriptUtteranceDTO[];
  lastHeartbeatProcessedIndex: number;
  rollingSummary: string;
  heartbeatTick: number;
  toolCallsCount: number;

  // Floor control & turn-taking (never interrupt colleagues!)
  activeSpeakers: Set<string>;
  lastSpeakerSilenceAt: number;
  lastFloorUpdateAt: number;
  bargeInCounter: number;
  isProcessingDirect: boolean;
  directQueue: Array<{ utterance: TranscriptUtteranceDTO; commandText: string }>;
  isProcessingHeartbeat: boolean;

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
const rehydrateInFlight = new Map<string, Promise<PlushkinSession | null>>();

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

function resolveSpeakerTier(u: TranscriptUtteranceDTO, webhookTier?: SpeakerPrivilegeTier): SpeakerPrivilegeTier {
  if (webhookTier) return webhookTier;
  if (u.speakerTier) return u.speakerTier;
  if (u.speakerIdentity?.startsWith("guest:")) return "external";
  return "internal";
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

async function ensureLivekitPublisher(
  session: PlushkinSession,
): Promise<LivekitVoicePublisher | null> {
  if (process.env.PLUSHKIN_LIVEKIT_AUDIO_ENABLED === "false" || session.mode !== "active_voice") {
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
      if (!refreshed || !session.livekitToken || !session.livekitCanPublish) {
        return null;
      }
      if (session.livekitPublisher) {
        await session.livekitPublisher.disconnect().catch(() => {});
        session.livekitPublisher = undefined;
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

    if (await session.livekitPublisher.connect(4_500)) {
      return session.livekitPublisher;
    }

    const refreshed = await refreshSessionLivekitBootstrap(session);
    if (refreshed && session.livekitToken && session.livekitCanPublish) {
      await session.livekitPublisher.disconnect().catch(() => {});
      const urls = resolveLivekitWsUrls(session.livekitUrl);
      if (urls.length > 0) {
        session.livekitPublisher = new LivekitVoicePublisher({
          urls,
          token: session.livekitToken,
          roomName: session.livekitRoomName,
          identity: session.livekitIdentity,
          sessionId: session.sessionId,
        });
        if (await session.livekitPublisher.connect(4_500)) {
          return session.livekitPublisher;
        }
      }
    }

    return null;
  })().finally(() => {
    session.livekitConnectPromise = undefined;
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
      };

      const cfg = await getPlushkinConfig();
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
        transcriptBuffer: [],
        lastHeartbeatProcessedIndex: 0,
        rollingSummary: "",
        heartbeatTick: 0,
        toolCallsCount: 0,
        activeSpeakers: new Set<string>(),
        lastSpeakerSilenceAt: Date.now() - 2_000,
        lastFloorUpdateAt: Date.now(),
        bargeInCounter: 0,
        isProcessingDirect: false,
        directQueue: [],
        isProcessingHeartbeat: false,
        followUpSpeakers: new Map(),
        pendingBareWake: new Map(),
      };

      sessions.set(session.sessionId, session);
      meetingModeHistory.set(session.meetingId, session.mode);
      if (session.mode === "active_voice") {
        startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
        void ensureLivekitPublisher(session).catch(() => {});
      }
      console.info(`[plushkin:rehydrate] Restored session ${session.sessionId} for meeting ${session.meetingId}`);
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
  timingStartMs?: number;
  llmMs?: number;
}): Promise<void> {
  const { session, cfg, spokenText, chatText, priority, replyToSpeaker, replyToSpeakerKey } = input;
  const startBargeIn = session.bargeInCounter;
  const cleanForSpeech = sanitizeTextForSpeech(spokenText) || sanitizeTextForSpeech(chatText || "");
  const shouldPostToChat = input.alsoPostToChat !== false;

  // Start TTS synthesis IMMEDIATELY in parallel with floor silence waiting
  let synthSettled = false;
  const rawSynthPromise: Promise<SynthesizedSpeech> = cleanForSpeech
    ? synthesizeLocalSpeech(cfg, cleanForSpeech)
    : Promise.resolve<SynthesizedSpeech>({
        ttsEngine: "client_browser",
        audioBase64: null,
        audioMimeType: null,
        spokenText: "",
        latencyMs: 0,
      });

  const synthPromise = Promise.race([
    rawSynthPromise,
    new Promise<Awaited<typeof rawSynthPromise>>((resolve) => {
      const t = setTimeout(() => {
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
      t.unref?.();
    }),
  ]).finally(() => {
    synthSettled = true;
  });

  const floorStart = Date.now();
  let canSpeakAloud = true;

  if (!input.skipFloorWait) {
    const silenceTargetMs =
      priority === "direct" ? Math.min(cfg.silenceWaitMs, 420) : Math.min(cfg.silenceWaitMs, 1600);
    const maxWaitMs =
      priority === "direct"
        ? Math.min(cfg.maxSilenceWaitMs, DIRECT_FLOOR_MAX_WAIT_MS)
        : cfg.maxSilenceWaitMs;
    const pollStepMs = priority === "direct" ? 100 : 200;

    while (sessions.has(session.sessionId)) {
      const now = Date.now();
      pruneStaleActiveSpeakers(session, now);

      const humanSpeaking = session.activeSpeakers.size > 0;
      const silentFor = now - session.lastSpeakerSilenceAt;

      if (!humanSpeaking && silentFor >= silenceTargetMs) {
        break;
      }

      if (session.bargeInCounter !== startBargeIn) {
        canSpeakAloud = false;
        break;
      }

      if (now - floorStart >= maxWaitMs) {
        if (priority === "direct") {
          // User explicitly addressed Plushkin — speak aloud after polite wait cap
          break;
        }
        canSpeakAloud = false;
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

  if (!canSpeakAloud) {
    if (shouldPostToChat) {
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

  if (
    !input.skipFloorWait &&
    (session.bargeInCounter !== startBargeIn || !sessions.has(session.sessionId))
  ) {
    if (shouldPostToChat) {
      await postChatMessage(session, chatText || finalSpokenText, "text");
    }
    void postStatus(session, "listening", "Уступил слово участнику");
    return;
  }

  const useLivekit = Boolean(pcm16 && publisher && publisher.isConnected());
  void postStatus(session, "speaking", "Озвучиваю ответ");

  try {
    await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/speech`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify({
        text: finalSpokenText,
        chatText: chatText || spokenText,
        alsoPostToChat: shouldPostToChat,
        priority,
        ttsEngine: synth.ttsEngine,
        deliveredViaLivekit: useLivekit,
        audioBase64: useLivekit ? null : synth.audioBase64,
        audioMimeType: useLivekit ? null : synth.audioMimeType,
        replyToSpeaker: replyToSpeaker ?? null,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.error("[plushkin] Failed to send speech event:", err);
  }

  let speakResult: { completed: boolean; durationMs: number } | null = null;
  if (useLivekit && pcm16 && publisher) {
    speakResult = await publisher.speakPcm(
      pcm16,
      () => session.bargeInCounter !== startBargeIn || !sessions.has(session.sessionId),
    );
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
      if (sessions.has(session.sessionId) && session.status === "speaking") {
        void postStatus(session, "listening", "Слушаю участников");
      }
    }, estMs);
    session.speakingDoneTimer.unref?.();
  }

  // Open 10s follow-up window if Plushkin asked a question to a specific participant
  if (
    replyToSpeakerKey &&
    spokenText.trim().endsWith("?") &&
    (!speakResult || speakResult.completed)
  ) {
    session.followUpSpeakers.set(replyToSpeakerKey, Date.now() + FOLLOW_UP_TTL_MS);
  }

  if (input.timingStartMs) {
    const totalMs = Date.now() - input.timingStartMs;
    console.info(
      `[plushkin:timing] session=${session.sessionId.slice(0, 8)} llm=${input.llmMs ?? 0}ms floor=${floorMs}ms tts=${synth.latencyMs}ms engine=${synth.ttsEngine} voice=${synth.voiceUsed || cfg.ttsVoice || "default"} delivery=${useLivekit ? "livekit" : "socket_fallback"} total=${totalMs}ms`,
    );
  }
}

async function runAgentTurnWithTools(input: {
  session: PlushkinSession;
  cfg: AiAgentRuntimeConfigDTO;
  systemPrompt: string;
  userPrompt: string;
  speakerTier: SpeakerPrivilegeTier;
  requesterCtx?: Partial<CommsSessionContext>;
  isHeartbeat?: boolean;
  maxTokens?: number;
}): Promise<{ spokenText: string; chatText: string; postedToChat: boolean; meetingEnded: boolean }> {
  const { session, cfg, systemPrompt, userPrompt, speakerTier, isHeartbeat } = input;
  const tools = getEnabledToolDefinitions(cfg, { speakerTier, isHeartbeat });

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
      preferFastModel: true,
      speakerTier,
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
      session.toolCallsCount++;
      const res = await executeAgentTool(tc.name, tc.arguments, cfg, {
        apiBaseUrl: session.apiBaseUrl,
        bearerToken: session.bearerToken,
        conversationId: session.conversationId,
        sessionId: session.sessionId,
        requesterUserId: input.requesterCtx?.requesterUserId ?? null,
        requesterIdentity: input.requesterCtx?.requesterIdentity ?? null,
        requesterName: input.requesterCtx?.requesterName ?? null,
        requesterTier: speakerTier,
      });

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
    preferFastModel: true,
    speakerTier,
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
      "У тебя есть полный набор инструментов комнаты (запись, мьют одного или всех, кик, управление лобби, переименование комнаты, вызов коллег, завершение встречи), а также Jira, Confluence и LSM.Comms.",
      "Выполняй запросы организатора точно и оперативно, передавая краткую причину (reason).",
    ].join("\n");
  }
  if (tier === "internal") {
    return [
      "Статус собеседника: ВНУТРЕННИЙ СОТРУДНИК (контекстные права).",
      "Ты сам оцениваешь по контексту встречи, уместно ли выполнить запрос на управление комнатой (включить запись, замьютить шумящего, кикнуть нарушителя, впустить гостя из лобби, позвать коллегу).",
      "Если просьба разумная и рабочая — выполни и укажи понятный reason. Если это шутка, троллинг, попытка кикнуть/замьютить организатора или завершить встречу — вежливо откажи.",
    ].join("\n");
  }
  return [
    "Статус собеседника: ВНЕШНИЙ ГОСТЬ (только базовые функции).",
    "Для внешнего гостя ЗАПРЕЩЕНО управлять комнатой (запись, мьют, кик, лобби, настройки, приглашения, завершение) и ЗАПРЕЩЕНО обращаться к корпоративным данным (Jira, Confluence, каталог сотрудников, создание встреч).",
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
  if (session.isProcessingDirect) {
    if (session.directQueue.length < 10) {
      session.directQueue.push({ utterance, commandText });
    }
    return;
  }
  session.isProcessingDirect = true;
  const turnStartMs = Date.now();

  try {
    const cfg = await getPlushkinConfig();
    // Non-blocking status push so LLM call starts immediately
    void postStatus(session, "thinking", `Обрабатываю запрос от ${utterance.speakerName}`);

    const recentContext = session.transcriptBuffer
      .slice(-10)
      .map((u) => `${u.speakerName}: ${u.text}`)
      .join("\n");

    const systemPrompt = [
      `Ты — ${cfg.agentName}, живой, дружелюбный и остроумный корпоративный ИИ-участник на голосовой встрече.`,
      "Отвечай как живой коллега в разговоре: естественно, тепло и предельно кратко (1-2 коротких предложения для озвучки).",
      "СТРОГИЕ ПРАВИЛА РЕЧИ:",
      "- НИКОГДА не перечисляй список своих возможностей или команд, если тебя прямо не спросили «что ты умеешь?».",
      "- НИКОГДА не используй в устном ответе Markdown (*, **, #, ```), эмодзи, скобки, кавычки-ёлочки, ссылки URL или технические ID — текст сразу пойдёт в голосовой синтезатор.",
      "- Не повторяй фразу пользователя дословно («Вы сказали...»). Сразу отвечай по делу или делай действие.",
      buildSecurityPromptForTier(speakerTier),
      cfg.systemPromptExtra || "",
    ]
      .filter(Boolean)
      .join("\n");

    const userPrompt = [
      session.rollingSummary ? `Контекст встречи:\n${session.rollingSummary}\n` : "",
      recentContext ? `Последние реплики:\n${recentContext}\n` : "",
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
      requesterCtx: {
        requesterUserId: utterance.speakerId,
        requesterIdentity: utterance.speakerIdentity,
        requesterName: utterance.speakerName,
        requesterTier: speakerTier,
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

async function runHeartbeatTick(session: PlushkinSession): Promise<void> {
  if (!sessions.has(session.sessionId)) return;
  if (session.mode !== "active_voice") return;
  if (session.isProcessingHeartbeat || session.isProcessingDirect) return;

  const snapshotLen = session.transcriptBuffer.length;
  const newUtterances = session.transcriptBuffer.slice(
    session.lastHeartbeatProcessedIndex,
    snapshotLen,
  );
  if (newUtterances.length === 0) {
    return;
  }

  session.isProcessingHeartbeat = true;
  try {
    const cfg = await getPlushkinConfig();
    session.heartbeatTick++;
    session.lastHeartbeatProcessedIndex = Math.min(snapshotLen, session.transcriptBuffer.length);

    const newLines = newUtterances
      .map((u) => `[${u.startedAt.slice(11, 19)}] ${u.speakerName}: ${u.text}`)
      .join("\n");

    const hbPrompt = [
      `Ты — ${cfg.agentName}, фоновый аналитик на живой корпоративной встрече.`,
      "Твоя задача раз в 20-30 секунд:",
      "1) Обновить краткое саммари встречи (rolling summary).",
      "2) Решить, НУЖНО ли тебе вмешаться. По умолчанию отвечай decision='silent'!",
      `Вмешивайся (decision='speak' | 'act' | 'speak_and_act') ТОЛЬКО если уверен (confidence >= ${cfg.proactiveConfidenceThreshold}), что участники явно договорились завести задачу в Jira, назначить встречу или задали вопрос по документации Confluence.`,
      "В replyText пиши живым разговорным языком без Markdown, ссылок и символов.",
      "Верни строго JSON без markdown-обёртки:",
      '{"updatedSummary":"...","decision":"silent|speak|act|speak_and_act","confidence":0.0,"reason":"...","replyText":"...","suggestedAction":"none|jira_create|jira_search|confluence_search|comms_meeting","actionQuery":"..."}',
    ].join("\n");

    const userMsg = [
      session.rollingSummary
        ? `Предыдущее саммари:\n${session.rollingSummary}\n`
        : "Предыдущее саммари: встреча только началась.\n",
      `Новые реплики за последние ${cfg.heartbeatIntervalSec} сек:\n${newLines}`,
    ].join("\n");

    const res = await runLlmCompletion({
      config: cfg,
      messages: [
        { role: "system", content: hbPrompt },
        { role: "user", content: userMsg },
      ],
      jsonMode: true,
      maxTokens: 450,
      timeoutMs: 16_000,
      preferFastModel: true,
    });

    let parsed: {
      updatedSummary?: string;
      decision?: "silent" | "speak" | "act" | "speak_and_act";
      confidence?: number;
      reason?: string;
      replyText?: string;
      suggestedAction?: string;
      actionQuery?: string;
    } = {};

    try {
      const cleaned = res.content.replace(/^```json\s*|\s*```$/g, "").trim();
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
      session.rollingSummary = parsed.updatedSummary.trim().slice(0, 3000);
    }

    const confidence =
      typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0.2;
    const rawDecision = parsed.decision ?? "silent";
    const shouldIntervene =
      rawDecision !== "silent" && confidence >= cfg.proactiveConfidenceThreshold;
    const effectiveDecision = shouldIntervene ? rawDecision : "silent";

    await postHeartbeat(session, {
      tickNumber: session.heartbeatTick,
      summary: session.rollingSummary,
      decision: effectiveDecision,
      confidence,
      reason: parsed.reason ?? "",
    });

    if (shouldIntervene) {
      if (effectiveDecision === "act" || effectiveDecision === "speak_and_act") {
        void postStatus(session, "thinking", "Heartbeat: выполняю полезное действие");
        const { spokenText, chatText, postedToChat } = await runAgentTurnWithTools({
          session,
          cfg,
          systemPrompt: `Ты — ${cfg.agentName}. Во время фоновой проверки ты решил помочь коллегам: ${parsed.reason}. Выполни нужное действие и кратко, по-человечески (без символов и URL в устной речи) сообщи результат.`,
          userPrompt: `Контекст:\n${newLines}\nПредложенное действие: ${parsed.suggestedAction ?? "auto"} (${parsed.actionQuery ?? ""})`,
          speakerTier: "internal",
          isHeartbeat: true,
          maxTokens: 350,
        });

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
    console.error("[plushkin:heartbeat] Tick error:", err);
  } finally {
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
    lastHeartbeatProcessedIndex: 0,
    rollingSummary: "",
    heartbeatTick: 0,
    toolCallsCount: 0,
    activeSpeakers: new Set<string>(),
    lastSpeakerSilenceAt: Date.now() - 2_000,
    lastFloorUpdateAt: Date.now(),
    bargeInCounter: 0,
    isProcessingDirect: false,
    directQueue: [],
    isProcessingHeartbeat: false,
    followUpSpeakers: new Map(),
    pendingBareWake: new Map(),
  };

  sessions.set(session.sessionId, session);
  meetingModeHistory.set(session.meetingId, session.mode);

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

export async function handleTranscriptUtterance(
  payload: AgentTranscriptUtteranceWebhook,
): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  const u = payload.utterance;
  const speakerTier = resolveSpeakerTier(u, payload.speakerTier);
  const enrichedUtterance: TranscriptUtteranceDTO = {
    ...u,
    speakerTier,
  };

  session.transcriptBuffer.push(enrichedUtterance);
  if (session.transcriptBuffer.length > 500) {
    const trimmed = session.transcriptBuffer.length - 500;
    session.transcriptBuffer.splice(0, trimmed);
    session.lastHeartbeatProcessedIndex = Math.max(0, session.lastHeartbeatProcessedIndex - trimmed);
  }

  // A finalized VAD utterance means this speaker just paused; clear them from activeSpeakers
  // so stale LiveKit floor events don't delay Plushkin's direct reply.
  if (
    enrichedUtterance.isFinal !== false &&
    enrichedUtterance.speakerIdentity &&
    session.activeSpeakers.has(enrichedUtterance.speakerIdentity)
  ) {
    session.activeSpeakers.delete(enrichedUtterance.speakerIdentity);
    if (session.activeSpeakers.size === 0) {
      session.lastSpeakerSilenceAt = Date.now();
    }
  }

  if (session.mode !== "active_voice") {
    return;
  }

  const cfg = await getPlushkinConfig();
  const speakerKey = getSpeakerKey(enrichedUtterance);

  // 1. Check if speaker had a pending bare wake-word ("Плюшкин") waiting for continuation
  const pendingBare = session.pendingBareWake.get(speakerKey);
  if (pendingBare) {
    clearTimeout(pendingBare.timer);
    session.pendingBareWake.delete(speakerKey);
    const localWake = detectWakeWord(enrichedUtterance.text, cfg.wakeWords);
    const combinedCommand = localWake.matched
      ? localWake.command || enrichedUtterance.text
      : enrichedUtterance.text;
    if (combinedCommand.trim().length >= 2) {
      session.followUpSpeakers.delete(speakerKey);
      void handleDirectWakeCommand(session, enrichedUtterance, combinedCommand.trim(), speakerTier);
      return;
    }
  }

  // 2. Detect wake word (exact + fuzzy phonetic match)
  const localWake = detectWakeWord(enrichedUtterance.text, cfg.wakeWords);
  const isManualForced = enrichedUtterance.source === "manual" && enrichedUtterance.wakeWordDetected;

  if (localWake.matched && localWake.isBareWakeWord && !isManualForced) {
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
    void handleDirectWakeCommand(session, enrichedUtterance, command, speakerTier);
    return;
  }

  // 3. Follow-up window: speaker replies right after "Да, слушаю!" or a question from Plushkin
  const followUpUntil = session.followUpSpeakers.get(speakerKey);
  if (followUpUntil && Date.now() <= followUpUntil && enrichedUtterance.text.trim().length >= 2) {
    session.followUpSpeakers.delete(speakerKey);
    void handleDirectWakeCommand(session, enrichedUtterance, enrichedUtterance.text.trim(), speakerTier);
  } else if (followUpUntil) {
    session.followUpSpeakers.delete(speakerKey);
  }
}

export async function handleFloorUpdated(payload: AgentFloorUpdateWebhook): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  const prevSize = session.activeSpeakers.size;
  session.activeSpeakers = new Set(payload.speakingIdentities);
  session.lastFloorUpdateAt = Date.now();

  if (session.activeSpeakers.size === 0 && prevSize > 0) {
    session.lastSpeakerSilenceAt = Date.now();
  }
  if (payload.bargeIn) {
    session.bargeInCounter++;
    session.livekitPublisher?.stopSpeaking();
    if (session.status === "speaking" || session.status === "waiting_for_silence") {
      void postStatus(
        session,
        "listening",
        payload.bargeInBy ? `Уступил слово (${payload.bargeInBy})` : "Уступил слово",
      );
    }
  }
}

export async function handleModeChanged(payload: AgentModeChangedWebhook): Promise<void> {
  let session = sessions.get(payload.sessionId);
  if (!session) {
    session = (await rehydrateSession(payload.sessionId)) ?? undefined;
    if (!session) return;
  }

  session.mode = payload.mode;
  meetingModeHistory.set(session.meetingId, payload.mode);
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
    const pub = session.livekitPublisher;
    session.livekitPublisher = undefined;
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
  void pub?.disconnect().catch(() => {});

  if (session.rollingSummary && session.mode === "active_voice") {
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
  for (const [id, session] of sessions.entries()) {
    if (session.meetingId === payload.meetingId) {
      if (session.mode === "active_voice") wasActiveMode = true;
      clearSessionTimers(session);
      sessions.delete(id);
      const pub = session.livekitPublisher;
      session.livekitPublisher = undefined;
      void pub?.disconnect().catch(() => {});
    }
  }

  await processCallEndedSummaryIfApplicable({
    meetingId: payload.meetingId,
    meetingTitle: payload.title,
    recordingCount: payload.recordingCount,
    wasActiveMode,
  });
}

export function triggerManualHeartbeatForSession(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  if (!session) return false;
  void runHeartbeatTick(session);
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
