import {
  detectWakeWord,
  type AgentCallEndedWebhook,
  type AgentFloorUpdateWebhook,
  type AgentMode,
  type AgentModeChangedWebhook,
  type AgentSessionRequestedWebhook,
  type AgentSessionStatus,
  type AgentSessionTerminatedWebhook,
  type AgentTranscriptUtteranceWebhook,
  type AiAgentRuntimeConfigDTO,
  type TranscriptUtteranceDTO,
} from "@lsm/shared";
import { getPlushkinConfig } from "./config-client.js";
import { runLlmCompletion, type LlmMessage } from "./llm/router.js";
import { processCallEndedSummaryIfApplicable } from "./stt/postprocess.js";
import { executeAgentTool, getEnabledToolDefinitions } from "./tools/registry.js";
import { synthesizeLocalSpeech } from "./tts/synthesizer.js";

export interface PlushkinSession {
  sessionId: string;
  meetingId: string;
  conversationId: string;
  apiBaseUrl: string;
  bearerToken: string;
  livekitRoomName: string;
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
  bargeInCounter: number;
  isProcessingDirect: boolean;
  directQueue: Array<{ utterance: TranscriptUtteranceDTO; commandText: string }>;
  isProcessingHeartbeat: boolean;

  heartbeatTimer?: ReturnType<typeof setInterval>;
  speakingDoneTimer?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, PlushkinSession>();
const meetingModeHistory = new Map<string, AgentMode>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
}): Promise<void> {
  const { session, cfg, spokenText, chatText, priority, replyToSpeaker } = input;
  const startBargeIn = session.bargeInCounter;

  // Turn-taking: wait until no human is actively speaking so Plushkin doesn't interrupt colleagues!
  const waitStart = Date.now();
  let canSpeakAloud = true;

  while (sessions.has(session.sessionId)) {
    const humanSpeaking = session.activeSpeakers.size > 0;
    const silentFor = Date.now() - session.lastSpeakerSilenceAt;

    if (!humanSpeaking && silentFor >= Math.min(cfg.silenceWaitMs, 1600)) {
      break;
    }

    if (session.bargeInCounter !== startBargeIn) {
      canSpeakAloud = false;
      break;
    }

    if (Date.now() - waitStart >= cfg.maxSilenceWaitMs) {
      // Room is busy: never talk over colleagues — post politely to chat instead!
      canSpeakAloud = false;
      break;
    }

    if (session.status !== "waiting_for_silence") {
      await postStatus(session, "waiting_for_silence", "Жду паузу в речи коллег...");
    }
    await sleep(250);
  }

  if (!sessions.has(session.sessionId)) return;

  if (!canSpeakAloud) {
    // Respect colleagues: send full response to chat without speaking aloud
    await postChatMessage(session, chatText || spokenText, "text");
    await postStatus(session, "listening", "Ответ отправлен в чат, чтобы не перебивать");
    return;
  }

  await postStatus(session, "speaking", "Озвучиваю ответ");
  const synth = await synthesizeLocalSpeech(cfg, spokenText);

  if (session.bargeInCounter !== startBargeIn || !sessions.has(session.sessionId)) {
    await postChatMessage(session, chatText || spokenText, "text");
    await postStatus(session, "listening", "Уступил слово участнику");
    return;
  }

  try {
    await fetch(`${session.apiBaseUrl}/sessions/${session.sessionId}/speech`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.bearerToken}`,
      },
      body: JSON.stringify({
        text: spokenText,
        chatText: chatText || spokenText,
        alsoPostToChat: true,
        priority,
        ttsEngine: synth.ttsEngine,
        audioBase64: synth.audioBase64,
        audioMimeType: synth.audioMimeType,
        replyToSpeaker: replyToSpeaker ?? null,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    console.error("[plushkin] Failed to send speech event:", err);
  }

  // Return to listening after brief playback window (non-blocking so queued commands aren't stalled)
  const estMs = Math.min(8000, Math.max(1200, spokenText.length * 45));
  if (session.speakingDoneTimer) clearTimeout(session.speakingDoneTimer);
  session.speakingDoneTimer = setTimeout(() => {
    if (sessions.has(session.sessionId) && session.status === "speaking") {
      void postStatus(session, "listening", "Слушаю участников");
    }
  }, estMs);
  session.speakingDoneTimer.unref?.();
}

async function runAgentTurnWithTools(input: {
  session: PlushkinSession;
  cfg: AiAgentRuntimeConfigDTO;
  systemPrompt: string;
  userPrompt: string;
}): Promise<{ spokenText: string; chatText: string }> {
  const { session, cfg, systemPrompt, userPrompt } = input;
  const tools = getEnabledToolDefinitions(cfg);

  const messages: LlmMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];

  const toolResultsLinks: string[] = [];

  for (let step = 0; step < 3; step++) {
    const completion = await runLlmCompletion({
      config: cfg,
      messages,
      tools,
    });

    if (completion.toolCalls.length === 0) {
      const answer = completion.content || "Готово, задача обработана.";
      const chatText =
        toolResultsLinks.length > 0 && !answer.includes("http")
          ? `${answer}\n\n${toolResultsLinks.join("\n")}`
          : answer;
      return { spokenText: answer, chatText };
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
      });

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
  });

  const answer = finalCompletion.content || "Выполнил запрошенные действия.";
  const chatText =
    toolResultsLinks.length > 0 && !answer.includes("http")
      ? `${answer}\n\n${toolResultsLinks.join("\n")}`
      : answer;
  return { spokenText: answer, chatText };
}

async function handleDirectWakeCommand(
  session: PlushkinSession,
  utterance: TranscriptUtteranceDTO,
  commandText: string,
): Promise<void> {
  if (session.mode !== "active_voice") return;
  if (session.isProcessingDirect) {
    if (session.directQueue.length < 10) {
      session.directQueue.push({ utterance, commandText });
    }
    return;
  }
  session.isProcessingDirect = true;

  try {
    const cfg = await getPlushkinConfig();
    await postStatus(session, "thinking", `Обрабатываю запрос от ${utterance.speakerName}`);

    const recentContext = session.transcriptBuffer
      .slice(-12)
      .map((u) => `${u.speakerName}: ${u.text}`)
      .join("\n");

    const systemPrompt = [
      `Ты — ${cfg.agentName}, вежливый и точный корпоративный ИИ-ассистент на голосовой встрече LSM.Comms.`,
      "Отвечай кратко и по делу на русском языке (1-3 предложения для голоса), без воды.",
      "У тебя есть инструменты для Jira (поиск, создание задач, комментарии), Confluence (поиск и создание документации) и LSM.Comms (создание встреч, поиск коллег, сообщения в чат).",
      "Если просят поставить задачу, найти документацию или назначить встречу — обязательно вызови соответствующий инструмент!",
      cfg.systemPromptExtra || "",
    ]
      .filter(Boolean)
      .join("\n");

    const userPrompt = [
      session.rollingSummary ? `Текущее саммари встречи:\n${session.rollingSummary}\n` : "",
      recentContext ? `Последние реплики:\n${recentContext}\n` : "",
      `К тебе напрямую обратился(ась) ${utterance.speakerName}: "${commandText}"`,
    ]
      .filter(Boolean)
      .join("\n");

    const { spokenText, chatText } = await runAgentTurnWithTools({
      session,
      cfg,
      systemPrompt,
      userPrompt,
    });

    await deliverPoliteSpeech({
      session,
      cfg,
      spokenText,
      chatText,
      priority: "direct",
      replyToSpeaker: utterance.speakerName,
    });
  } catch (err) {
    console.error("[plushkin:direct] Error:", err);
    await postStatus(session, "listening", "Слушаю участников");
  } finally {
    session.isProcessingDirect = false;
    const next = session.directQueue.shift();
    if (next && sessions.has(session.sessionId)) {
      void handleDirectWakeCommand(session, next.utterance, next.commandText);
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
      `Ты — ${cfg.agentName}, фоновый heartbeat-аналитик на живой корпоративной встрече.`,
      "Твоя задача раз в 20-30 секунд:",
      "1) Обновить краткое инкрементальное саммари встречи (rolling summary).",
      "2) Решить, НУЖНО ли тебе вмешаться в диалог. По умолчанию отвечай decision='silent'!",
      `Вмешивайся (decision='speak' | 'act' | 'speak_and_act') ТОЛЬКО если уверен (confidence >= ${cfg.proactiveConfidenceThreshold}), что можешь реально помочь: например, участники задали вопрос по документации Confluence/задачам Jira, явно договорились завести задачу или назначить встречу.`,
      "НИКОГДА не перебивай и не встревай с банальностями.",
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
        await postStatus(session, "thinking", "Heartbeat: выполняю полезное действие");
        const { spokenText, chatText } = await runAgentTurnWithTools({
          session,
          cfg,
          systemPrompt: `Ты — ${cfg.agentName}. Во время heartbeat-проверки ты решил помочь коллегам: ${parsed.reason}. Выполни нужное действие через инструменты Jira/Confluence/Comms и кратко сообщи результат.`,
          userPrompt: `Контекст:\n${newLines}\nПредложенное действие: ${parsed.suggestedAction ?? "auto"} (${parsed.actionQuery ?? ""})`,
        });

        await deliverPoliteSpeech({
          session,
          cfg,
          spokenText: spokenText || parsed.replyText || "Выполнил действие и отправил детали в чат.",
          chatText,
          priority: "heartbeat",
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
    mode: payload.mode,
    status: "joining",
    createdAt: Date.now(),
    transcriptBuffer: [],
    lastHeartbeatProcessedIndex: 0,
    rollingSummary: "",
    heartbeatTick: 0,
    toolCallsCount: 0,
    activeSpeakers: new Set<string>(),
    lastSpeakerSilenceAt: Date.now(),
    bargeInCounter: 0,
    isProcessingDirect: false,
    directQueue: [],
    isProcessingHeartbeat: false,
  };

  sessions.set(session.sessionId, session);
  meetingModeHistory.set(session.meetingId, session.mode);

  if (session.mode === "active_voice") {
    startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
  }

  void (async () => {
    await postStatus(session, "joining", "Подключаюсь к встрече...");
    await sleep(250);
    if (!sessions.has(session.sessionId)) return;

    const greeting =
      session.mode === "active_voice"
        ? `Привет! Я **${cfg.agentName}** (активный режим). Слушаю локальные транскрипты участников, откликаюсь на имя «${cfg.agentName}», раз в ${cfg.heartbeatIntervalSec} сек обновляю саммари и могу работать с Jira, Confluence и LSM.Comms, не перебивая коллег.`
        : `Привет! Я **${cfg.agentName}** (режим постобработки). Во время созвона не вмешиваюсь — если включена запись встречи, после её завершения выполню локальную транскрибацию и подготовлю нейро-саммари в этот чат.`;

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
  const session = sessions.get(payload.sessionId);
  if (!session) return;

  const u = payload.utterance;
  session.transcriptBuffer.push(u);
  if (session.transcriptBuffer.length > 500) {
    const trimmed = session.transcriptBuffer.length - 500;
    session.transcriptBuffer.splice(0, trimmed);
    session.lastHeartbeatProcessedIndex = Math.max(0, session.lastHeartbeatProcessedIndex - trimmed);
  }

  if (session.mode !== "active_voice") {
    return;
  }

  const cfg = await getPlushkinConfig();
  const wake = u.wakeWordDetected
    ? { matched: true, command: u.wakeCommand || u.text }
    : detectWakeWord(u.text, cfg.wakeWords);

  if (wake.matched) {
    void handleDirectWakeCommand(session, u, wake.command || u.text);
  }
}

export function handleFloorUpdated(payload: AgentFloorUpdateWebhook): void {
  const session = sessions.get(payload.sessionId);
  if (!session) return;

  const prevSize = session.activeSpeakers.size;
  session.activeSpeakers = new Set(payload.speakingIdentities);

  if (session.activeSpeakers.size === 0 && prevSize > 0) {
    session.lastSpeakerSilenceAt = Date.now();
  }
  if (payload.bargeIn) {
    session.bargeInCounter++;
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
  const session = sessions.get(payload.sessionId);
  if (!session) return;

  session.mode = payload.mode;
  meetingModeHistory.set(session.meetingId, payload.mode);
  const cfg = await getPlushkinConfig();

  if (payload.mode === "active_voice") {
    startHeartbeatLoop(session, cfg.heartbeatIntervalSec);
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
    await postStatus(session, "listening", "Переключён в режим постобработки");
  }
}

export async function handleSessionTerminated(
  payload: AgentSessionTerminatedWebhook,
): Promise<void> {
  const session = sessions.get(payload.sessionId);
  if (!session) return;

  if (session.heartbeatTimer) {
    clearInterval(session.heartbeatTimer);
  }
  if (session.speakingDoneTimer) {
    clearTimeout(session.speakingDoneTimer);
  }
  sessions.delete(payload.sessionId);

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
      if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);
      if (session.speakingDoneTimer) clearTimeout(session.speakingDoneTimer);
      sessions.delete(id);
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
