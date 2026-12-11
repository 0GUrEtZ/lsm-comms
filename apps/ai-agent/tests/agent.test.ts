import assert from "node:assert/strict";
import test from "node:test";
import type { AiAgentRuntimeConfigDTO } from "@lsm/shared";
import {
  decodeAudioToPcm48k,
  LivekitVoicePublisher,
  resolveLivekitWsUrls,
} from "../src/livekit-publisher.js";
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
