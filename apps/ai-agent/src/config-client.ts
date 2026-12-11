import { createHash } from "node:crypto";
import {
  DEFAULT_WAKE_WORDS,
  type AiAgentRuntimeConfigDTO,
  type GlossaryEntryDTO,
} from "@lsm/shared";

export function formatGlossaryForPrompt(glossary?: GlossaryEntryDTO[]): string {
  if (!glossary || glossary.length === 0) return "";
  const lines = glossary
    .slice(0, 80)
    .map((g) => {
      const aliases = g.aliases?.length ? ` (синонимы: ${g.aliases.join(", ")})` : "";
      const desc = g.description?.trim() ? ` — ${g.description.trim()}` : "";
      return `- ${g.term}${aliases}${desc}`;
    });
  return `Корпоративный глоссарий и термины компании:\n${lines.join("\n")}`;
}

const CACHE_TTL_MS = 10_000;

let cachedConfig: AiAgentRuntimeConfigDTO | null = null;
let cacheExpiresAt = 0;

export function invalidatePlushkinConfigCache(): void {
  cachedConfig = null;
  cacheExpiresAt = 0;
}

export function getAgentSecret(): string {
  if (process.env.PLUSHKIN_WEBHOOK_SECRET && process.env.PLUSHKIN_WEBHOOK_SECRET.length >= 16) {
    return process.env.PLUSHKIN_WEBHOOK_SECRET;
  }
  if (process.env.NODE_ENV === "production" && process.env.JWT_SECRET) {
    return createHash("sha256")
      .update(`lsm-plushkin-secret:${process.env.JWT_SECRET}`, "utf8")
      .digest("hex");
  }
  return "dev_plushkin_webhook_secret_change_me";
}

export function getApiBaseUrl(): string {
  return (process.env.API_PUBLIC_URL ?? "http://localhost:4000").replace(/\/+$/, "");
}

function buildFallbackConfig(): AiAgentRuntimeConfigDTO {
  return {
    agentName: process.env.PLUSHKIN_NAME || "Плюшкин",
    wakeWords: [...DEFAULT_WAKE_WORDS],
    heartbeatIntervalSec: Number(process.env.PLUSHKIN_HEARTBEAT_SEC || 25),
    proactiveConfidenceThreshold: Number(process.env.PLUSHKIN_PROACTIVE_THRESHOLD || 0.78),
    silenceWaitMs: Number(process.env.PLUSHKIN_SILENCE_WAIT_MS || 1400),
    maxSilenceWaitMs: Number(process.env.PLUSHKIN_MAX_SILENCE_WAIT_MS || 9000),
    postProcessOnlyIfRecorded: process.env.PLUSHKIN_POSTPROCESS_ONLY_IF_RECORDED !== "false",
    systemPromptExtra: "",
    glossary: [],

    llmProvider:
      (process.env.PLUSHKIN_LLM_PROVIDER as AiAgentRuntimeConfigDTO["llmProvider"]) ||
      "local_heuristic",
    llmBaseUrl: process.env.PLUSHKIN_LLM_BASE_URL || "http://localhost:11434/v1",
    llmModel: process.env.PLUSHKIN_LLM_MODEL || "qwen2.5:7b",
    llmFastModel: process.env.PLUSHKIN_LLM_FAST_MODEL || "",
    llmFallbackModels: [],
    hasLlmApiKey: Boolean(process.env.PLUSHKIN_LLM_API_KEY),
    llmApiKey: process.env.PLUSHKIN_LLM_API_KEY || null,
    llmTemperature: 0.3,
    llmCustomHeaders: {},

    openRouterSiteUrl: process.env.WEB_URL || "http://localhost:5173",
    openRouterAppName: "LSM.Comms Плюшкин",

    modelProxyUrl: process.env.PLUSHKIN_MODELPROXY_URL || "https://api.modelproxy.org/v1",
    modelProxyProfile: "",
    modelProxyProviderHeader: "",
    hasModelProxyApiKey: Boolean(process.env.PLUSHKIN_MODELPROXY_API_KEY),
    modelProxyApiKey: process.env.PLUSHKIN_MODELPROXY_API_KEY || null,

    oauthPreset: "custom",
    oauthApiProtocol: "openai",
    oauthAuthorizeUrl: "",
    oauthTokenUrl: "",
    oauthApiBaseUrl: "",
    oauthClientId: "",
    hasOauthClientSecret: false,
    oauthClientSecret: null,
    oauthScopes: "",
    oauthAccountLabel: "",
    oauthConnected: false,
    oauthExpiresAt: null,
    oauthAccessToken: null,
    oauthRefreshToken: null,

    clientSttDefault: "auto",
    clientWhisperModel: "onnx-community/whisper-tiny",
    serverSttEngine:
      (process.env.PLUSHKIN_SERVER_STT_ENGINE as AiAgentRuntimeConfigDTO["serverSttEngine"]) ||
      "auto",
    serverSttUrl: process.env.PLUSHKIN_SERVER_STT_URL || "",
    hasServerSttApiKey: Boolean(process.env.PLUSHKIN_SERVER_STT_API_KEY),
    serverSttApiKey: process.env.PLUSHKIN_SERVER_STT_API_KEY || null,
    serverSttModel: process.env.PLUSHKIN_SERVER_STT_MODEL || "gigaam-v3-e2e-ctc",
    whisperCppBinPath: process.env.PLUSHKIN_WHISPER_CPP_BIN || "whisper-cli",
    whisperCppModelPath: process.env.PLUSHKIN_WHISPER_CPP_MODEL || "",

    ttsEngine: (process.env.PLUSHKIN_TTS_ENGINE as AiAgentRuntimeConfigDTO["ttsEngine"]) || "auto",
    piperBinPath: process.env.PLUSHKIN_PIPER_BIN || "piper",
    piperModelPath: process.env.PLUSHKIN_PIPER_MODEL || "",
    ttsApiUrl: process.env.PLUSHKIN_TTS_API_URL || "",
    hasTtsApiKey: Boolean(process.env.PLUSHKIN_TTS_API_KEY),
    ttsApiKey: process.env.PLUSHKIN_TTS_API_KEY || null,
    ttsModel: process.env.PLUSHKIN_TTS_MODEL || "gpt-4o-mini-tts",
    ttsVoice: process.env.PLUSHKIN_TTS_VOICE || "ru_m5",
    ttsSpeed: 1.0,

    jiraEnabled: Boolean(process.env.PLUSHKIN_JIRA_URL),
    jiraDeployment: "server_dc",
    jiraBaseUrl: process.env.PLUSHKIN_JIRA_URL || "",
    jiraAuthType: "pat",
    jiraEmailOrUsername: process.env.PLUSHKIN_JIRA_USER || "",
    hasJiraToken: Boolean(process.env.PLUSHKIN_JIRA_TOKEN),
    jiraToken: process.env.PLUSHKIN_JIRA_TOKEN || null,
    jiraDefaultProjectKey: process.env.PLUSHKIN_JIRA_PROJECT || "",
    jiraDefaultIssueType: process.env.PLUSHKIN_JIRA_ISSUE_TYPE || "Task",
    jiraAllowSelfSignedTls: process.env.PLUSHKIN_JIRA_SELF_SIGNED === "true",

    confluenceEnabled: Boolean(process.env.PLUSHKIN_CONFLUENCE_URL),
    confluenceDeployment: "server_dc",
    confluenceBaseUrl: process.env.PLUSHKIN_CONFLUENCE_URL || "",
    confluenceAuthType: "pat",
    confluenceEmailOrUsername: process.env.PLUSHKIN_CONFLUENCE_USER || "",
    hasConfluenceToken: Boolean(process.env.PLUSHKIN_CONFLUENCE_TOKEN),
    confluenceToken: process.env.PLUSHKIN_CONFLUENCE_TOKEN || null,
    confluenceDefaultSpaceKey: process.env.PLUSHKIN_CONFLUENCE_SPACE || "",
    confluenceAllowSelfSignedTls: process.env.PLUSHKIN_CONFLUENCE_SELF_SIGNED === "true",

    poolMode: (process.env.PLUSHKIN_POOL_MODE as "auto" | "manual") || "auto",
    poolMinWorkers: Number(process.env.PLUSHKIN_MIN_WORKERS || 1),
    poolMaxWorkers: Number(process.env.PLUSHKIN_MAX_WORKERS || 6),
    poolDesiredWorkers: Number(process.env.PLUSHKIN_DESIRED_WORKERS || 1),
    poolMaxSessionsPerWorker: Number(process.env.PLUSHKIN_MAX_SESSIONS_PER_WORKER || 3),
    poolScaleUpUtilizationPct: Number(process.env.PLUSHKIN_SCALE_UP_PCT || 70),
    poolScaleDownIdleSec: Number(process.env.PLUSHKIN_SCALE_DOWN_IDLE_SEC || 120),
    poolMaxConcurrentPostProcess: Number(process.env.PLUSHKIN_MAX_POSTPROCESS || 2),

    updatedAt: new Date().toISOString(),
  };
}

let inFlightConfigFetch: Promise<AiAgentRuntimeConfigDTO> | null = null;
const NEGATIVE_CACHE_TTL_MS = 5_000;

export async function getPlushkinConfig(forceRefresh = false): Promise<AiAgentRuntimeConfigDTO> {
  const now = Date.now();
  if (!forceRefresh && cachedConfig && now < cacheExpiresAt) {
    return cachedConfig;
  }

  if (!forceRefresh && inFlightConfigFetch) {
    return inFlightConfigFetch;
  }

  const promise = (async (): Promise<AiAgentRuntimeConfigDTO> => {
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/v1/connector/config`, {
        headers: {
          "x-lsm-agent-secret": getAgentSecret(),
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { config: AiAgentRuntimeConfigDTO };
        cachedConfig = data.config;
        cacheExpiresAt = Date.now() + CACHE_TTL_MS;
        return cachedConfig;
      }
    } catch {
      // Fallback to cached or env defaults
    }

    const fallback = cachedConfig ?? buildFallbackConfig();
    cachedConfig = fallback;
    cacheExpiresAt = Date.now() + NEGATIVE_CACHE_TTL_MS;
    return fallback;
  })();

  inFlightConfigFetch = promise;
  try {
    return await promise;
  } finally {
    if (inFlightConfigFetch === promise) {
      inFlightConfigFetch = null;
    }
  }
}

export async function persistRefreshedOAuthTokens(input: {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: string | null;
}): Promise<void> {
  try {
    await fetch(`${getApiBaseUrl()}/api/v1/connector/oauth/tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-lsm-agent-secret": getAgentSecret(),
      },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(5_000),
    });
    cachedConfig = null;
  } catch {
    // Ignore transient persistence errors
  }
}
