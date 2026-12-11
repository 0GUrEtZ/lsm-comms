import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  DEFAULT_WAKE_WORDS,
  type AgentHeartbeatEventDTO,
  type AiAgentPublicConfigDTO,
  type AiAgentRuntimeConfigDTO,
  type GlossaryEntryDTO,
  type OAuthApiProtocol,
  type OAuthProviderPreset,
  type UpdateAiAgentConfigInput,
} from "@lsm/shared";
import { decryptSecret, encryptSecret } from "@lsm/shared/crypto";
import { db } from "../db/index.js";
import { aiAgentConfigs } from "../db/schema.js";
import { env } from "../env.js";

const CONFIG_ROW_ID = "default";

interface AiAgentSecrets {
  llmApiKey: string | null;
  modelProxyApiKey: string | null;
  oauthClientSecret: string | null;
  oauthAccessToken: string | null;
  oauthRefreshToken: string | null;
  serverSttApiKey: string | null;
  ttsApiKey: string | null;
  jiraToken: string | null;
  confluenceToken: string | null;
}

const EMPTY_SECRETS: AiAgentSecrets = {
  llmApiKey: null,
  modelProxyApiKey: null,
  oauthClientSecret: null,
  oauthAccessToken: null,
  oauthRefreshToken: null,
  serverSttApiKey: null,
  ttsApiKey: null,
  jiraToken: null,
  confluenceToken: null,
};

export interface OAuthPresetDefinition {
  id: OAuthProviderPreset;
  label: string;
  description: string;
  apiProtocol: OAuthApiProtocol;
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  defaultScopes: string;
  defaultModel: string;
}

export const OAUTH_PROVIDER_PRESETS: OAuthPresetDefinition[] = [
  {
    id: "openai_codex",
    label: "OpenAI / ChatGPT OAuth",
    description: "Подписка OpenAI (OAuth 2.0 + PKCE, OpenAI-совместимый API)",
    apiProtocol: "openai",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    apiBaseUrl: "https://api.openai.com/v1",
    defaultScopes: "openid profile email offline_access",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "anthropic_claude",
    label: "Anthropic Claude OAuth",
    description: "Подписка Claude (OAuth 2.0 + PKCE, Anthropic Messages API)",
    apiProtocol: "anthropic",
    authorizeUrl: "https://claude.ai/oauth/authorize",
    tokenUrl: "https://console.anthropic.com/v1/oauth/token",
    apiBaseUrl: "https://api.anthropic.com/v1",
    defaultScopes: "user:inference org:create_api_key",
    defaultModel: "claude-sonnet-4-20250514",
  },
  {
    id: "google_gemini",
    label: "Google Gemini OAuth",
    description: "Подписка Google / Gemini CLI OAuth 2.0 (Generative Language API)",
    apiProtocol: "gemini",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    apiBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultScopes: "https://www.googleapis.com/auth/cloud-platform openid email",
    defaultModel: "gemini-2.5-flash",
  },
  {
    id: "openrouter_oauth",
    label: "OpenRouter OAuth PKCE",
    description: "Авторизация OpenRouter через OAuth PKCE (OpenAI-compatible)",
    apiProtocol: "openai",
    authorizeUrl: "https://openrouter.ai/auth",
    tokenUrl: "https://openrouter.ai/api/v1/auth/keys",
    apiBaseUrl: "https://openrouter.ai/api/v1",
    defaultScopes: "",
    defaultModel: "openai/gpt-4o-mini",
  },
  {
    id: "custom",
    label: "Произвольный OAuth 2.0 провайдер",
    description: "Корпоративный IdP / Keycloak / внутренний AI Gateway с OAuth 2.0 + PKCE",
    apiProtocol: "openai",
    authorizeUrl: "",
    tokenUrl: "",
    apiBaseUrl: "",
    defaultScopes: "openid profile offline_access",
    defaultModel: "gpt-4o-mini",
  },
];

interface PendingOAuthSession {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  openerOrigin: string;
  createdAt: number;
}

const pendingOAuthSessions = new Map<string, PendingOAuthSession>();

// In-memory latest heartbeat per meeting (kept lightweight for live UI sync)
const latestMeetingHeartbeats = new Map<string, AgentHeartbeatEventDTO>();

export function setLatestMeetingHeartbeat(hb: AgentHeartbeatEventDTO): void {
  latestMeetingHeartbeats.set(hb.meetingId, hb);
  if (latestMeetingHeartbeats.size > 500) {
    const firstKey = latestMeetingHeartbeats.keys().next().value;
    if (firstKey) latestMeetingHeartbeats.delete(firstKey);
  }
}

export function getLatestMeetingHeartbeat(meetingId: string): AgentHeartbeatEventDTO | null {
  return latestMeetingHeartbeats.get(meetingId) ?? null;
}

function getEncryptionKey(): string {
  return env.AI_CONFIG_ENCRYPTION_KEY ?? env.EXCHANGE_ENCRYPTION_KEY ?? env.JWT_SECRET;
}

function defaultNonSecretConfig(): Omit<
  AiAgentPublicConfigDTO,
  | "hasLlmApiKey"
  | "hasModelProxyApiKey"
  | "hasOauthClientSecret"
  | "oauthConnected"
  | "oauthExpiresAt"
  | "hasServerSttApiKey"
  | "hasTtsApiKey"
  | "hasJiraToken"
  | "hasConfluenceToken"
  | "updatedAt"
> {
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

    llmProvider: (process.env.PLUSHKIN_LLM_PROVIDER as AiAgentPublicConfigDTO["llmProvider"]) || "local_heuristic",
    llmBaseUrl: process.env.PLUSHKIN_LLM_BASE_URL || "http://localhost:11434/v1",
    llmModel: process.env.PLUSHKIN_LLM_MODEL || "qwen2.5:7b",
    llmFastModel: process.env.PLUSHKIN_LLM_FAST_MODEL || "",
    llmFallbackModels: [],
    llmTemperature: 0.3,
    llmCustomHeaders: {},

    openRouterSiteUrl: env.WEB_URL,
    openRouterAppName: "LSM.Comms Плюшкин",

    modelProxyUrl: process.env.PLUSHKIN_MODELPROXY_URL || "https://api.modelproxy.org/v1",
    modelProxyProfile: "",
    modelProxyProviderHeader: "",

    oauthPreset: "custom",
    oauthApiProtocol: "openai",
    oauthAuthorizeUrl: "",
    oauthTokenUrl: "",
    oauthApiBaseUrl: "",
    oauthClientId: "",
    oauthScopes: "openid profile offline_access",
    oauthAccountLabel: "",

    clientSttDefault: "auto",
    clientWhisperModel: "gigaam-v3-e2e-ctc",
    serverSttEngine:
      (process.env.PLUSHKIN_SERVER_STT_ENGINE as AiAgentPublicConfigDTO["serverSttEngine"]) || "auto",
    serverSttUrl: process.env.PLUSHKIN_SERVER_STT_URL || "",
    serverSttModel: process.env.PLUSHKIN_SERVER_STT_MODEL || "gigaam-v3-e2e-ctc",
    whisperCppBinPath: process.env.PLUSHKIN_WHISPER_CPP_BIN || "whisper-cli",
    whisperCppModelPath: process.env.PLUSHKIN_WHISPER_CPP_MODEL || "",

    ttsEngine: (process.env.PLUSHKIN_TTS_ENGINE as AiAgentPublicConfigDTO["ttsEngine"]) || "auto",
    piperBinPath: process.env.PLUSHKIN_PIPER_BIN || "piper",
    piperModelPath: process.env.PLUSHKIN_PIPER_MODEL || "",
    ttsApiUrl: process.env.PLUSHKIN_TTS_API_URL || "",
    ttsModel: process.env.PLUSHKIN_TTS_MODEL || "gpt-4o-mini-tts",
    ttsVoice: process.env.PLUSHKIN_TTS_VOICE || "ru_m5",
    ttsSpeed: 1.0,

    jiraEnabled: Boolean(process.env.PLUSHKIN_JIRA_URL),
    jiraDeployment:
      (process.env.PLUSHKIN_JIRA_DEPLOYMENT as AiAgentPublicConfigDTO["jiraDeployment"]) ||
      "server_dc",
    jiraBaseUrl: process.env.PLUSHKIN_JIRA_URL || "",
    jiraAuthType:
      (process.env.PLUSHKIN_JIRA_AUTH_TYPE as AiAgentPublicConfigDTO["jiraAuthType"]) || "pat",
    jiraEmailOrUsername: process.env.PLUSHKIN_JIRA_USER || "",
    jiraDefaultProjectKey: process.env.PLUSHKIN_JIRA_PROJECT || "",
    jiraDefaultIssueType: process.env.PLUSHKIN_JIRA_ISSUE_TYPE || "Task",
    jiraAllowSelfSignedTls: process.env.PLUSHKIN_JIRA_SELF_SIGNED === "true",

    confluenceEnabled: Boolean(process.env.PLUSHKIN_CONFLUENCE_URL),
    confluenceDeployment:
      (process.env.PLUSHKIN_CONFLUENCE_DEPLOYMENT as AiAgentPublicConfigDTO["confluenceDeployment"]) ||
      "server_dc",
    confluenceBaseUrl: process.env.PLUSHKIN_CONFLUENCE_URL || "",
    confluenceAuthType:
      (process.env.PLUSHKIN_CONFLUENCE_AUTH_TYPE as AiAgentPublicConfigDTO["confluenceAuthType"]) ||
      "pat",
    confluenceEmailOrUsername: process.env.PLUSHKIN_CONFLUENCE_USER || "",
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
  };
}

function defaultEnvSecrets(): AiAgentSecrets {
  return {
    llmApiKey: process.env.PLUSHKIN_LLM_API_KEY || null,
    modelProxyApiKey: process.env.PLUSHKIN_MODELPROXY_API_KEY || null,
    oauthClientSecret: null,
    oauthAccessToken: null,
    oauthRefreshToken: null,
    serverSttApiKey: process.env.PLUSHKIN_SERVER_STT_API_KEY || null,
    ttsApiKey: process.env.PLUSHKIN_TTS_API_KEY || null,
    jiraToken: process.env.PLUSHKIN_JIRA_TOKEN || null,
    confluenceToken: process.env.PLUSHKIN_CONFLUENCE_TOKEN || null,
  };
}

function decryptSecretsOrEmpty(encrypted: string | null | undefined): AiAgentSecrets {
  if (!encrypted) return { ...EMPTY_SECRETS };
  try {
    const raw = decryptSecret(encrypted, getEncryptionKey());
    const parsed = JSON.parse(raw) as Partial<AiAgentSecrets>;
    return {
      ...EMPTY_SECRETS,
      ...parsed,
    };
  } catch {
    return { ...EMPTY_SECRETS };
  }
}

export async function getRuntimeAiConfig(): Promise<AiAgentRuntimeConfigDTO> {
  const [row] = await db
    .select()
    .from(aiAgentConfigs)
    .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID))
    .limit(1);

  const defaults = defaultNonSecretConfig();
  const envSecrets = defaultEnvSecrets();
  const storedConfig = (row?.configJson ?? {}) as Partial<typeof defaults>;
  const storedSecrets = decryptSecretsOrEmpty(row?.encryptedSecrets);

  const glossary: GlossaryEntryDTO[] = Array.isArray(row?.glossary)
    ? row.glossary
    : Array.isArray(storedConfig.glossary)
      ? (storedConfig.glossary as GlossaryEntryDTO[])
      : defaults.glossary;

  const merged = {
    ...defaults,
    ...storedConfig,
    glossary,
  };

  const secrets: AiAgentSecrets = {
    llmApiKey: storedSecrets.llmApiKey ?? envSecrets.llmApiKey,
    modelProxyApiKey: storedSecrets.modelProxyApiKey ?? envSecrets.modelProxyApiKey,
    oauthClientSecret: storedSecrets.oauthClientSecret ?? envSecrets.oauthClientSecret,
    oauthAccessToken: storedSecrets.oauthAccessToken ?? envSecrets.oauthAccessToken,
    oauthRefreshToken: storedSecrets.oauthRefreshToken ?? envSecrets.oauthRefreshToken,
    serverSttApiKey: storedSecrets.serverSttApiKey ?? envSecrets.serverSttApiKey,
    ttsApiKey: storedSecrets.ttsApiKey ?? envSecrets.ttsApiKey,
    jiraToken: storedSecrets.jiraToken ?? envSecrets.jiraToken,
    confluenceToken: storedSecrets.confluenceToken ?? envSecrets.confluenceToken,
  };

  return {
    ...merged,
    hasLlmApiKey: Boolean(secrets.llmApiKey),
    hasModelProxyApiKey: Boolean(secrets.modelProxyApiKey),
    hasOauthClientSecret: Boolean(secrets.oauthClientSecret),
    oauthConnected: Boolean(secrets.oauthAccessToken || secrets.oauthRefreshToken),
    oauthExpiresAt: row?.oauthExpiresAt?.toISOString() ?? null,
    hasServerSttApiKey: Boolean(secrets.serverSttApiKey),
    hasTtsApiKey: Boolean(secrets.ttsApiKey),
    hasJiraToken: Boolean(secrets.jiraToken),
    hasConfluenceToken: Boolean(secrets.confluenceToken),
    updatedAt: row?.updatedAt?.toISOString() ?? new Date().toISOString(),
    ...secrets,
  };
}

export async function getPublicAiConfig(): Promise<AiAgentPublicConfigDTO> {
  const runtime = await getRuntimeAiConfig();
  const {
    llmApiKey: _1,
    modelProxyApiKey: _2,
    oauthClientSecret: _3,
    oauthAccessToken: _4,
    oauthRefreshToken: _5,
    serverSttApiKey: _6,
    ttsApiKey: _7,
    jiraToken: _8,
    confluenceToken: _9,
    ...pub
  } = runtime;
  return pub;
}

export async function updateAiConfig(
  patch: UpdateAiAgentConfigInput,
  updatedById?: string | null,
): Promise<AiAgentPublicConfigDTO> {
  const [existingRow] = await db
    .select()
    .from(aiAgentConfigs)
    .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID))
    .limit(1);

  const existingConfig = (existingRow?.configJson ?? {}) as Record<string, unknown>;
  const existingSecrets = decryptSecretsOrEmpty(existingRow?.encryptedSecrets);

  const {
    glossary,
    llmApiKey,
    modelProxyApiKey,
    oauthClientSecret,
    serverSttApiKey,
    ttsApiKey,
    jiraToken,
    confluenceToken,
    ...nonSecretPatch
  } = patch;

  const nextConfig: Record<string, unknown> = {
    ...existingConfig,
    ...Object.fromEntries(
      Object.entries(nonSecretPatch).filter(([, value]) => value !== undefined),
    ),
  };
  delete nextConfig.glossary;

  const nextGlossary: GlossaryEntryDTO[] =
    glossary !== undefined
      ? glossary
      : Array.isArray(existingRow?.glossary)
        ? existingRow.glossary
        : Array.isArray(existingConfig.glossary)
          ? (existingConfig.glossary as GlossaryEntryDTO[])
          : [];

  const applySecret = (
    current: string | null,
    incoming: string | null | undefined,
  ): string | null => {
    if (incoming === undefined) return current;
    if (incoming === null || incoming === "") return null;
    return incoming;
  };

  const nextSecrets: AiAgentSecrets = {
    ...existingSecrets,
    llmApiKey: applySecret(existingSecrets.llmApiKey, llmApiKey),
    modelProxyApiKey: applySecret(existingSecrets.modelProxyApiKey, modelProxyApiKey),
    oauthClientSecret: applySecret(existingSecrets.oauthClientSecret, oauthClientSecret),
    serverSttApiKey: applySecret(existingSecrets.serverSttApiKey, serverSttApiKey),
    ttsApiKey: applySecret(existingSecrets.ttsApiKey, ttsApiKey),
    jiraToken: applySecret(existingSecrets.jiraToken, jiraToken),
    confluenceToken: applySecret(existingSecrets.confluenceToken, confluenceToken),
  };

  const encryptedSecrets = encryptSecret(JSON.stringify(nextSecrets), getEncryptionKey());
  const now = new Date();

  if (existingRow) {
    await db
      .update(aiAgentConfigs)
      .set({
        configJson: nextConfig,
        glossary: nextGlossary,
        encryptedSecrets,
        updatedById: updatedById ?? existingRow.updatedById,
        updatedAt: now,
      })
      .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID));
  } else {
    await db.insert(aiAgentConfigs).values({
      id: CONFIG_ROW_ID,
      configJson: nextConfig,
      glossary: nextGlossary,
      encryptedSecrets,
      updatedById: updatedById ?? null,
      updatedAt: now,
    });
  }

  return getPublicAiConfig();
}

export async function saveOAuthTokens(input: {
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: Date | null;
  accountLabel?: string;
  updatedById?: string | null;
}): Promise<AiAgentPublicConfigDTO> {
  const [existingRow] = await db
    .select()
    .from(aiAgentConfigs)
    .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID))
    .limit(1);

  const existingConfig = (existingRow?.configJson ?? {}) as Record<string, unknown>;
  const existingSecrets = decryptSecretsOrEmpty(existingRow?.encryptedSecrets);

  const nextSecrets: AiAgentSecrets = {
    ...existingSecrets,
    oauthAccessToken: input.accessToken,
    oauthRefreshToken:
      input.refreshToken !== undefined ? input.refreshToken : existingSecrets.oauthRefreshToken,
  };

  const nextConfig = {
    ...existingConfig,
    ...(input.accountLabel ? { oauthAccountLabel: input.accountLabel } : {}),
  };

  const encryptedSecrets = encryptSecret(JSON.stringify(nextSecrets), getEncryptionKey());
  const now = new Date();

  if (existingRow) {
    await db
      .update(aiAgentConfigs)
      .set({
        configJson: nextConfig,
        encryptedSecrets,
        oauthExpiresAt: input.expiresAt ?? null,
        updatedById: input.updatedById ?? existingRow.updatedById,
        updatedAt: now,
      })
      .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID));
  } else {
    await db.insert(aiAgentConfigs).values({
      id: CONFIG_ROW_ID,
      configJson: nextConfig,
      encryptedSecrets,
      oauthExpiresAt: input.expiresAt ?? null,
      updatedById: input.updatedById ?? null,
      updatedAt: now,
    });
  }

  return getPublicAiConfig();
}

export async function clearOAuthTokens(updatedById?: string | null): Promise<AiAgentPublicConfigDTO> {
  const [existingRow] = await db
    .select()
    .from(aiAgentConfigs)
    .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID))
    .limit(1);

  if (!existingRow) {
    return getPublicAiConfig();
  }

  const existingSecrets = decryptSecretsOrEmpty(existingRow.encryptedSecrets);
  const nextSecrets: AiAgentSecrets = {
    ...existingSecrets,
    oauthAccessToken: null,
    oauthRefreshToken: null,
  };
  const encryptedSecrets = encryptSecret(JSON.stringify(nextSecrets), getEncryptionKey());

  await db
    .update(aiAgentConfigs)
    .set({
      encryptedSecrets,
      oauthExpiresAt: null,
      updatedById: updatedById ?? existingRow.updatedById,
      updatedAt: new Date(),
    })
    .where(eq(aiAgentConfigs.id, CONFIG_ROW_ID));

  return getPublicAiConfig();
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createOAuthPkceStart(input: {
  authorizeUrl: string;
  clientId: string;
  scopes: string;
  redirectUri: string;
  preset: OAuthProviderPreset;
  openerOrigin?: string;
}): { authorizeUrl: string; state: string; redirectUri: string } {
  // Prune expired (> 15 min)
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [k, s] of pendingOAuthSessions.entries()) {
    if (s.createdAt < cutoff) pendingOAuthSessions.delete(k);
  }

  const state = base64Url(randomBytes(24));
  const codeVerifier = base64Url(randomBytes(48));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const defaultOpenerOrigin = new URL(env.WEB_URL).origin;

  pendingOAuthSessions.set(state, {
    state,
    codeVerifier,
    redirectUri: input.redirectUri,
    openerOrigin: input.openerOrigin || defaultOpenerOrigin,
    createdAt: Date.now(),
  });

  const url = new URL(input.authorizeUrl);
  if (input.preset === "openrouter_oauth") {
    const callbackWithState = new URL(input.redirectUri);
    callbackWithState.searchParams.set("state", state);
    url.searchParams.set("callback_url", callbackWithState.toString());
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  } else {
    url.searchParams.set("response_type", "code");
    if (input.clientId) url.searchParams.set("client_id", input.clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    if (input.scopes) url.searchParams.set("scope", input.scopes);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }

  return {
    authorizeUrl: url.toString(),
    state,
    redirectUri: input.redirectUri,
  };
}

export function consumeOAuthPkceSession(state: string): PendingOAuthSession | null {
  const session = pendingOAuthSessions.get(state) ?? null;
  if (session) {
    pendingOAuthSessions.delete(state);
  }
  return session;
}
