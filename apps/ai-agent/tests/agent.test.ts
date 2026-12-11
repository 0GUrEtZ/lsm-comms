import assert from "node:assert/strict";
import test from "node:test";
import type { AiAgentRuntimeConfigDTO, TranscriptUtteranceDTO } from "@lsm/shared";
import {
  decodeAudioToPcm48k,
  LivekitVoicePublisher,
  resolveLivekitWsUrls,
} from "../src/livekit-publisher.js";
import { runLlmCompletion } from "../src/llm/router.js";
import { SessionPriorityQueue } from "../src/priority-queue.js";
import {
  buildUnifiedDialogueContext,
  compactUtterancesForPrompt,
  formatInterruptedMemoryBlock,
  recordAgentSpeechAttempt,
  type AgentSpeechAttempt,
} from "../src/session-manager.js";
import { cleanServerSttText } from "../src/stt/transcriber.js";
import { executeAgentTool, getEnabledToolDefinitions } from "../src/tools/registry.js";

function makeRuntimeConfig(
  overrides: Partial<AiAgentRuntimeConfigDTO> = {},
): AiAgentRuntimeConfigDTO {
  return {
    agentName: "Плюшкин",
    wakeWords: ["плюшкин"],
    heartbeatIntervalSec: 30,
    proactiveConfidenceThreshold: 0.78,
    silenceWaitMs: 700,
    maxSilenceWaitMs: 4000,
    postProcessOnlyIfRecorded: false,
    systemPromptExtra: "",
    glossary: [],
    llmProvider: "openai_compatible",
    llmBaseUrl: "http://127.0.0.1:11434/v1",
    llmModel: "qwen2.5",
    llmFastModel: "",
    llmFallbackModels: [],
    hasLlmApiKey: false,
    llmTemperature: 0.2,
    llmCustomHeaders: {},
    openRouterSiteUrl: "",
    openRouterAppName: "LSM.Comms",
    modelProxyUrl: "",
    modelProxyProfile: "",
    modelProxyProviderHeader: "",
    hasModelProxyApiKey: false,
    oauthPreset: "custom",
    oauthApiProtocol: "openai",
    oauthAuthorizeUrl: "",
    oauthTokenUrl: "",
    oauthApiBaseUrl: "",
    oauthClientId: "",
    hasOauthClientSecret: false,
    oauthScopes: "",
    oauthAccountLabel: "",
    oauthConnected: false,
    oauthExpiresAt: null,
    clientSttDefault: "auto",
    clientWhisperModel: "",
    serverSttEngine: "auto",
    serverSttUrl: "",
    hasServerSttApiKey: false,
    serverSttModel: "gigaam-v3-e2e-ctc",
    whisperCppBinPath: "whisper-cli",
    whisperCppModelPath: "",
    ttsEngine: "auto",
    piperBinPath: "piper",
    piperModelPath: "",
    ttsApiUrl: "",
    hasTtsApiKey: false,
    ttsModel: "",
    ttsVoice: "ru_m5",
    ttsSpeed: 1,
    jiraEnabled: true,
    jiraDeployment: "cloud",
    jiraBaseUrl: "",
    jiraAuthType: "cloud_api_token",
    jiraEmailOrUsername: "",
    hasJiraToken: false,
    jiraDefaultProjectKey: "DEV",
    jiraDefaultIssueType: "Task",
    jiraAllowSelfSignedTls: false,
    confluenceEnabled: true,
    confluenceDeployment: "cloud",
    confluenceBaseUrl: "",
    confluenceAuthType: "cloud_api_token",
    confluenceEmailOrUsername: "",
    hasConfluenceToken: false,
    confluenceDefaultSpaceKey: "DEV",
    confluenceAllowSelfSignedTls: false,
    poolMode: "auto",
    poolMinWorkers: 1,
    poolMaxWorkers: 2,
    poolDesiredWorkers: 1,
    poolMaxSessionsPerWorker: 5,
    poolScaleUpUtilizationPct: 75,
    poolScaleDownIdleSec: 120,
    poolMaxConcurrentPostProcess: 2,
    updatedAt: new Date(0).toISOString(),
    llmApiKey: null,
    modelProxyApiKey: null,
    oauthClientSecret: null,
    oauthAccessToken: null,
    oauthRefreshToken: null,
    serverSttApiKey: null,
    ttsApiKey: null,
    jiraToken: null,
    confluenceToken: null,
    ...overrides,
  };
}

function build48kMonoWavBase64(sampleCount: number, amplitude = 10_000): string {
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(48_000, 24);
  buf.writeUInt32LE(48_000 * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i++) {
    buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, 44 + i * 2);
  }
  return buf.toString("base64");
}

test("livekit-publisher: resolveLivekitWsUrls ordering, conversion & dedup", () => {
  const prevPlushkin = process.env.PLUSHKIN_LIVEKIT_URL;
  const prevHost = process.env.LIVEKIT_HOST;
  try {
    process.env.PLUSHKIN_LIVEKIT_URL = "http://livekit-internal:7880/";
    process.env.LIVEKIT_HOST = "https://livekit-host.local:7880/";
    assert.deepEqual(resolveLivekitWsUrls("https://meet.example.com/"), [
      "ws://livekit-internal:7880",
      "wss://livekit-host.local:7880",
      "wss://meet.example.com",
    ]);

    // Deduplicates identical endpoints and skips invalid schemes
    process.env.PLUSHKIN_LIVEKIT_URL = "wss://meet.example.com";
    process.env.LIVEKIT_HOST = "ftp://invalid.local";
    assert.deepEqual(resolveLivekitWsUrls("https://meet.example.com/"), [
      "wss://meet.example.com",
    ]);

    delete process.env.PLUSHKIN_LIVEKIT_URL;
    delete process.env.LIVEKIT_HOST;
    assert.deepEqual(resolveLivekitWsUrls("ws://localhost:7880"), ["ws://localhost:7880"]);
    assert.deepEqual(resolveLivekitWsUrls(null), []);
  } finally {
    if (prevPlushkin === undefined) delete process.env.PLUSHKIN_LIVEKIT_URL;
    else process.env.PLUSHKIN_LIVEKIT_URL = prevPlushkin;
    if (prevHost === undefined) delete process.env.LIVEKIT_HOST;
    else process.env.LIVEKIT_HOST = prevHost;
  }
});

test("livekit-publisher: decodeAudioToPcm48k guards & WAV fast-path + disposal guards", async () => {
  // Empty and short guards
  assert.equal(await decodeAudioToPcm48k("", "audio/wav"), null);
  assert.equal(await decodeAudioToPcm48k(Buffer.from("tiny").toString("base64"), "audio/wav"), null);

  // Invalid non-audio data >= 64 bytes returns null gracefully
  const garbage = Buffer.alloc(128, 0xaa).toString("base64");
  assert.equal(await decodeAudioToPcm48k(garbage, "audio/mpeg"), null);

  // Valid 48kHz mono PCM16 WAV hits fast-path and applies 1.45x gain + peak limiting
  const wavB64 = build48kMonoWavBase64(1024, 30_000);
  const pcm = await decodeAudioToPcm48k(wavB64, "audio/wav");
  assert.ok(pcm instanceof Int16Array);
  assert.equal(pcm.length, 1024);
  assert.equal(pcm[0], 31128, "Expected peak limiter clamp at 31128");
  assert.equal(pcm[1], -31128, "Expected negative peak limiter clamp at -31128");

  // Pre-connect / disposal state guards on LivekitVoicePublisher
  const pub = new LivekitVoicePublisher({
    urls: [],
    token: "",
    roomName: "room-1",
    sessionId: "session-12345678",
  });
  assert.equal(pub.isConnected(), false);
  pub.stopSpeaking();
  const speakBeforeConnect = await pub.speakPcm(new Int16Array(960));
  assert.equal(speakBeforeConnect.completed, false);
  assert.equal(await pub.connect(50), false);

  await pub.disconnect();
  assert.equal(pub.isConnected(), false);
  pub.stopSpeaking();
  assert.equal(await pub.connect(50), false, "Disposed publisher must refuse connect");
});

test("stt/transcriber: cleanServerSttText filters Whisper/ASR hallucinations and keeps real speech", () => {
  const rejected = [
    null,
    undefined,
    "",
    "   ",
    "а",
    "...",
    "?!",
    "[Музыка]",
    "(тишина)",
    "[аплодисменты] (смех)",
    "Субтитры сделал DimaTorzok",
    "Субтитры создавал кто-то",
    "Субтитры подготовил автор",
    "Редактор субтитров А.Иванов",
    "Продолжение следует...",
    "Подписывайтесь на канал!",
    "Спасибо за просмотр",
    "угу",
    "ага.",
    "мммм",
    "эм...",
    "хм?",
  ];

  for (const sample of rejected) {
    assert.equal(cleanServerSttText(sample), null, `Expected null for: ${String(sample)}`);
  }

  assert.equal(
    cleanServerSttText(" [шум]  Плюшкин,   покажи статус   задач (кашель) "),
    "Плюшкин, покажи статус задач",
  );
});

test("tools/registry: privilege tier enforcement prevents external guests from receiving corporate/room tools", async () => {
  const cfg = makeRuntimeConfig({ jiraEnabled: true, confluenceEnabled: true });

  // External guest in active meeting: ONLY comms_send_chat_message, zero room/jira/confluence/comms_* tools
  const extMeetingTools = getEnabledToolDefinitions(cfg, {
    speakerTier: "external",
    hasMeetingSession: true,
    isChatMention: false,
  });
  const extNames = extMeetingTools.map((t) => t.name);
  assert.deepEqual(extNames, ["comms_send_chat_message"]);
  assert.ok(!extNames.some((n) => n.startsWith("room_")));
  assert.ok(!extNames.some((n) => n.startsWith("jira_")));
  assert.ok(!extNames.some((n) => n.startsWith("confluence_")));
  assert.ok(!extNames.some((n) => n.startsWith("calendar_")));
  assert.ok(!extNames.some((n) => n.startsWith("meeting_")));
  assert.ok(!extNames.includes("comms_list_users"));
  assert.ok(!extNames.includes("comms_list_meetings"));
  assert.ok(!extNames.includes("comms_create_meeting"));
  assert.ok(!extNames.includes("comms_read_chat_history"));

  // External guest in chat mention: completely empty tool list
  assert.deepEqual(
    getEnabledToolDefinitions(cfg, {
      speakerTier: "external",
      isChatMention: true,
      hasMeetingSession: false,
    }),
    [],
  );

  // Internal employee: gets corporate & meeting tools EXCEPT room_end_meeting
  const internalNames = getEnabledToolDefinitions(cfg, {
    speakerTier: "internal",
    hasMeetingSession: true,
  }).map((t) => t.name);
  assert.ok(internalNames.includes("comms_list_users"));
  assert.ok(internalNames.includes("jira_search_issues"));
  assert.ok(internalNames.includes("confluence_search"));
  assert.ok(internalNames.includes("room_get_state"));
  assert.ok(internalNames.includes("room_mute_participant"));
  assert.ok(!internalNames.includes("room_end_meeting"));

  // Organizer: additionally gets room_end_meeting
  const organizerNames = getEnabledToolDefinitions(cfg, {
    speakerTier: "organizer",
    hasMeetingSession: true,
  }).map((t) => t.name);
  assert.ok(organizerNames.includes("room_end_meeting"));

  // Heartbeat and transcript permission flags filter tools properly
  const heartbeatNames = getEnabledToolDefinitions(cfg, {
    speakerTier: "organizer",
    isHeartbeat: true,
    canSearchTranscript: false,
  }).map((t) => t.name);
  assert.ok(heartbeatNames.includes("room_get_state"));
  assert.ok(!heartbeatNames.includes("room_recording"));
  assert.ok(!heartbeatNames.includes("room_end_meeting"));
  assert.ok(!heartbeatNames.includes("meeting_search_transcript"));

  // Jira & Confluence disabled in non-heuristic mode hides those tools
  const disabledCfg = makeRuntimeConfig({
    llmProvider: "openai_compatible",
    jiraEnabled: false,
    confluenceEnabled: false,
  });
  const disabledNames = getEnabledToolDefinitions(disabledCfg, { speakerTier: "organizer" }).map(
    (t) => t.name,
  );
  assert.ok(!disabledNames.some((n) => n.startsWith("jira_")));
  assert.ok(!disabledNames.some((n) => n.startsWith("confluence_")));

  // Defense-in-depth execution guard rejects external & internal escalation attempts
  const fakeCtx = (tier: "external" | "internal") => ({
    sessionId: "chat-mention:unit-test",
    apiBaseUrl: "http://127.0.0.1:4000/api/v1/connector",
    bearerToken: "unused",
    requesterTier: tier,
  });

  for (const forbidden of [
    "room_get_state",
    "room_mute_all",
    "room_end_meeting",
    "jira_create_issue",
    "confluence_search",
    "comms_list_users",
  ]) {
    const res = await executeAgentTool(forbidden, {}, cfg, fakeCtx("external"));
    assert.equal(res.ok, false);
    assert.equal(res.error, "Forbidden for external guest");
  }

  const internalEnd = await executeAgentTool("room_end_meeting", {}, cfg, fakeCtx("internal"));
  assert.equal(internalEnd.ok, false);
  assert.equal(internalEnd.error, "Forbidden for internal employee");
});

test("priority-queue: Priority 1 direct wake jumps ahead of normal messages and coalesces floor bursts", async () => {
  const queue = new SessionPriorityQueue();
  const order: string[] = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  // Occupy session queue with an active task so subsequent enqueues wait in the priority queue
  const p0 = queue.enqueue("sess-1", 2, async () => {
    order.push("active-normal");
    await firstGate;
  });

  // Enqueue 3 normal utterances (priority 2) + 2 coalesced floor updates (priority 0) + 1 direct wake (priority 1)
  const pN1 = queue.enqueue("sess-1", 2, async () => {
    order.push("normal-1");
  });
  const pN2 = queue.enqueue("sess-1", 2, async () => {
    order.push("normal-2");
  });
  const pFloor1 = queue.enqueue(
    "sess-1",
    0,
    async () => {
      order.push("floor-stale");
    },
    { coalesceKey: "floor" },
  );
  const pFloor2 = queue.enqueue(
    "sess-1",
    0,
    async () => {
      order.push("floor-latest");
    },
    { coalesceKey: "floor" },
  );
  const pDirect = queue.enqueue("sess-1", 1, async () => {
    order.push("direct-wake");
  });

  releaseFirst();
  await Promise.all([p0, pN1, pN2, pFloor1, pFloor2, pDirect]);

  assert.deepEqual(order, [
    "active-normal",
    "floor-latest",
    "direct-wake",
    "normal-1",
    "normal-2",
  ]);
});

test("session-manager: interrupted speech memory survives bare-wake ack and repeats accurately", async () => {
  const nowIso = new Date().toISOString();
  const mockSession = {
    transcriptBuffer: [] as TranscriptUtteranceDTO[],
    recentAgentTurns: [] as AgentSpeechAttempt[],
    activeSpeechAttempt: null as AgentSpeechAttempt | null,
    lastInterruptedSpeech: null as AgentSpeechAttempt | null,
    lastSpokenSpeech: null as AgentSpeechAttempt | null,
  };

  // 1. Plushkin starts speaking an important point and gets interrupted
  const attempt: AgentSpeechAttempt = {
    id: "sp-1",
    spokenText: "Нужно не забыть перенести базу данных в пятницу вечером после бэкапа.",
    chatText: "Нужно не забыть перенести базу данных в пятницу вечером после бэкапа.",
    priority: "direct",
    replyToSpeaker: "Иван",
    status: "speaking",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  recordAgentSpeechAttempt(mockSession, attempt);
  assert.equal(mockSession.activeSpeechAttempt?.id, "sp-1");

  recordAgentSpeechAttempt(mockSession, {
    ...attempt,
    status: "interrupted",
    interruptedBy: "Иван",
  });
  assert.equal(mockSession.activeSpeechAttempt, null);
  assert.equal(mockSession.lastInterruptedSpeech?.id, "sp-1");

  // 2. User says bare "Плюшкин" -> "Да, слушаю!" MUST NOT wipe out lastInterruptedSpeech!
  recordAgentSpeechAttempt(mockSession, {
    id: "sp-ack",
    spokenText: "Да, слушаю!",
    chatText: "Да, слушаю!",
    priority: "direct",
    replyToSpeaker: "Иван",
    status: "completed",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  assert.equal(
    mockSession.lastInterruptedSpeech?.id,
    "sp-1",
    'Trivial "Да, слушаю!" ack must never overwrite interrupted speech memory',
  );

  // 3. Prompt memory block & unified dialogue context include the interrupted speech
  const memBlock = formatInterruptedMemoryBlock(mockSession);
  assert.ok(memBlock.includes("перенести базу данных в пятницу"));

  mockSession.transcriptBuffer.push({
    id: "u-1",
    meetingId: "m-1",
    conversationId: "c-1",
    speakerId: "user-1",
    speakerIdentity: "user:user-1",
    speakerName: "Иван",
    text: "Плюшкин, повтори что ты хотел сказать?",
    isFinal: true,
    source: "server_stt",
    language: "ru",
    confidence: 0.95,
    wakeWordDetected: true,
    wakeCommand: "повтори что ты хотел сказать?",
    startedAt: nowIso,
    endedAt: nowIso,
    createdAt: nowIso,
  });

  const timeline = buildUnifiedDialogueContext(mockSession, "Плюшкин");
  assert.ok(timeline.includes("ты начал говорить, но тебя перебили"));
  assert.ok(timeline.includes("перенести базу данных"));

  // 4. Local heuristic repeats the exact interrupted speech when asked "повтори"
  const cfg = makeRuntimeConfig({ llmProvider: "local_heuristic" });
  const repeatRes = await runLlmCompletion({
    config: cfg,
    messages: [
      { role: "system", content: "Ты — Плюшкин" },
      {
        role: "user",
        content: `${memBlock}\n\nК тебе напрямую обратился(ась) Иван: "повтори, что ты хотел сказать?"`,
      },
    ],
  });
  assert.ok(
    repeatRes.content.includes("перенести базу данных в пятницу"),
    `Expected repeat response to include interrupted text, got: ${repeatRes.content}`,
  );

  // 5. Once Plushkin completes a substantive reply, lastInterruptedSpeech clears while lastSpokenSpeech remains
  recordAgentSpeechAttempt(mockSession, {
    id: "sp-2",
    spokenText: repeatRes.content,
    chatText: repeatRes.content,
    priority: "direct",
    replyToSpeaker: "Иван",
    status: "completed",
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  assert.equal(mockSession.lastInterruptedSpeech, null);
  assert.equal(mockSession.lastSpokenSpeech?.id, "sp-2");
});

test("session-manager & router: bounded history compaction and abortable heartbeat LLM", async () => {
  const baseMs = Date.parse("2026-12-11T10:00:00.000Z");
  const burst: TranscriptUtteranceDTO[] = [];
  for (let i = 0; i < 40; i++) {
    const ts = new Date(baseMs + i * 5000).toISOString();
    burst.push({
      id: `u-${i}`,
      meetingId: "m-1",
      conversationId: "c-1",
      speakerId: "u1",
      speakerIdentity: "user:u1",
      speakerName: i % 2 === 0 ? "Анна" : "Борис",
      text: `Обсуждаем пункт повестки номер ${i} и детали архитектуры микросервисов.`,
      isFinal: true,
      source: "server_stt",
      language: "ru",
      confidence: 0.92,
      wakeWordDetected: false,
      wakeCommand: null,
      startedAt: ts,
      endedAt: ts,
      createdAt: ts,
    });
  }

  const compacted = compactUtterancesForPrompt(burst, {
    maxItems: 10,
    maxChars: 600,
    includeTimestamp: true,
  });
  assert.ok(compacted.length <= 620, `Compacted context exceeded char budget: ${compacted.length}`);
  assert.ok(compacted.includes("номер 39"), "Compacted context must retain newest utterances");
  assert.ok(!compacted.includes("номер 0"), "Compacted context must drop oldest overflow utterances");

  // Pre-aborted AbortSignal must abort immediately without fallback
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      runLlmCompletion({
        config: makeRuntimeConfig({ llmProvider: "local_heuristic" }),
        messages: [{ role: "user", content: "test" }],
        abortSignal: ac.signal,
      }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
});
