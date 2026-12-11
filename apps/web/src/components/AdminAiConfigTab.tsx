import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getDesktopBridge } from "../lib/desktopBridge";
import { isSafeHttpUrl } from "../lib/uiHelpers";
import {
  Activity,
  BookOpen,
  Bot,
  CheckCircle2,
  Cpu,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Mic,
  Minus,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Unlink,
  Volume2,
  Wrench,
} from "lucide-react";
import {
  findTtsVoicePreset,
  getDefaultVoiceForEngine,
  inferTtsEngineFromVoice,
  TTS_VOICE_CATALOG,
  type AgentPoolMode,
  type AgentPoolStatusDTO,
  type AgentToolExecutionDTO,
  type AiAgentPublicConfigDTO,
  type AtlassianAuthType,
  type AtlassianDeployment,
  type ClientSttMode,
  type GlossaryEntryDTO,
  type LlmProviderType,
  type OAuthApiProtocol,
  type OAuthProviderPreset,
  type ServerSttEngine,
  type TtsEngine,
  type UpdateAiAgentConfigInput,
} from "@lsm/shared";
import { api, type OAuthPresetDTO } from "../api";
import { AdminAiUsageSection } from "./AdminAiUsageSection";

interface AdminAiConfigTabProps {
  token: string;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}

const LLM_PROVIDER_OPTIONS: Array<{ value: LlmProviderType; label: string; hint: string }> = [
  {
    value: "openai_compatible",
    label: "Universal OpenAI-compatible (Ollama / vLLM / llama.cpp / OpenAI)",
    hint: "Любой локальный или облачный сервер с /v1/chat/completions",
  },
  {
    value: "openrouter",
    label: "OpenRouter",
    hint: "Единый шлюз OpenRouter с поддержкой цепочки fallback-моделей",
  },
  {
    value: "modelproxy",
    label: "ModelProxy (modelproxy.org — GPT, Claude, GLM)",
    hint: "Один API-ключ ModelProxy (mp-...) и выбор модели — без лишних настроек",
  },
  {
    value: "oauth_subscription",
    label: "OAuth 2.0 подписка (OpenAI / Claude / Gemini / Custom)",
    hint: "Подключение по OAuth 2.0 + PKCE с автообновлением refresh_token",
  },
  {
    value: "anthropic",
    label: "Anthropic Claude (нативный API)",
    hint: "Прямой Anthropic Messages API с tool calling",
  },
  {
    value: "gemini",
    label: "Google Gemini (нативный API)",
    hint: "Прямой Generative Language API с function calling",
  },
  {
    value: "local_heuristic",
    label: "Локальный эвристический (без внешнего LLM)",
    hint: "Встроенный оффлайн-движок для тестов и стендов без API-ключа",
  },
];

interface ModelProxyModelOption {
  id: string;
  name: string;
  provider: string;
}

const DEFAULT_MODELPROXY_MODELS: ModelProxyModelOption[] = [
  // OpenAI
  { id: "gpt-5.6-luna", name: "GPT-5.6-Luna (быстрая, рекомендуемая)", provider: "OpenAI" },
  { id: "gpt-5.6-sol", name: "GPT-5.6-Sol", provider: "OpenAI" },
  { id: "gpt-5.6-terra", name: "GPT-5.6-Terra", provider: "OpenAI" },
  { id: "gpt-6-luna", name: "GPT-6-Luna", provider: "OpenAI" },
  { id: "gpt-6-sol", name: "GPT-6-Sol", provider: "OpenAI" },
  { id: "gpt-6-astra", name: "GPT-6-Astra", provider: "OpenAI" },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", provider: "OpenAI" },
  { id: "gpt-6.1-sol", name: "GPT-6.1-Sol", provider: "OpenAI" },
  { id: "gpt-6.2-sol", name: "GPT-6.2-Sol", provider: "OpenAI" },
  { id: "gpt-6.2-astra", name: "GPT-6.2-Astra", provider: "OpenAI" },
  // Anthropic
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "Anthropic" },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", provider: "Anthropic" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "Anthropic" },
  { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "Anthropic" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "Anthropic" },
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "Anthropic" },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", provider: "Anthropic" },
  { id: "claude-opus-5", name: "Claude Opus 5", provider: "Anthropic" },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", provider: "Anthropic" },
  { id: "claude-fable-5", name: "Claude Fable 5", provider: "Anthropic" },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "Anthropic" },
  // Z.AI
  { id: "glm-5", name: "GLM-5", provider: "Z.AI" },
  { id: "glm-5-turbo", name: "GLM-5 Turbo", provider: "Z.AI" },
  { id: "glm-5.3-flash", name: "GLM-5.3 Flash", provider: "Z.AI" },
  { id: "glm-5.4", name: "GLM-5.4", provider: "Z.AI" },
];

const STT_MODEL_PRESETS: Array<{ id: string; label: string }> = [
  { id: "gigaam-v3-e2e-ctc", label: "GigaAM v3 E2E (CPU, RU · рекомендуемый)" },
  { id: "gigaam-v2-ctc", label: "GigaAM v2 CTC (CPU, RU)" },
  { id: "Systran/faster-whisper-small", label: "faster-whisper small (API)" },
  { id: "whisper-large-v3-turbo", label: "whisper-large-v3-turbo (API / GPU)" },
];

const CONTROL_BASE =
  "h-9 w-full min-w-0 rounded-xl border border-white/10 bg-slate-900/90 px-3 text-xs text-white placeholder:text-slate-500 transition focus:border-violet-400/60 focus:outline-none focus:ring-1 focus:ring-violet-400/30";

const TEXTAREA_BASE =
  "w-full min-w-0 rounded-xl border border-white/10 bg-slate-900/90 px-3 py-2 text-xs text-white placeholder:text-slate-500 transition focus:border-violet-400/60 focus:outline-none focus:ring-1 focus:ring-violet-400/30";

function SavedBadge({ saved, optional = false }: { saved: boolean; optional?: boolean }) {
  if (saved) {
    return (
      <span className="inline-flex items-center rounded-md border border-emerald-400/25 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-200">
        Сохранён
      </span>
    );
  }
  if (optional) {
    return <span className="text-[10px] text-slate-500">опц.</span>;
  }
  return null;
}

function Field({
  label,
  badge,
  action,
  className = "",
  children,
}: {
  label: string;
  badge?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const header = (
    <span className="flex items-center justify-between gap-2 min-w-0 leading-snug text-slate-300">
      <span className="min-w-0 break-words">{label}</span>
      {badge && <span className="shrink-0">{badge}</span>}
      {action && <span className="shrink-0">{action}</span>}
    </span>
  );

  if (action) {
    return (
      <div className={`flex flex-col justify-end gap-1.5 min-w-0 text-xs ${className}`}>
        {header}
        {children}
      </div>
    );
  }

  return (
    <label className={`flex flex-col justify-end gap-1.5 min-w-0 text-xs ${className}`}>
      {header}
      {children}
    </label>
  );
}

interface GlossaryDraftRow {
  id: string;
  term: string;
  aliasesText: string;
  spokenForm: string;
  description: string;
}

function glossaryEntriesToDrafts(entries?: GlossaryEntryDTO[]): GlossaryDraftRow[] {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry, idx) => ({
    id: `glossary-${idx}-${entry.term}`,
    term: entry.term ?? "",
    aliasesText: Array.isArray(entry.aliases) ? entry.aliases.join(", ") : "",
    spokenForm: entry.spokenForm ?? "",
    description: entry.description ?? "",
  }));
}

function glossaryDraftsToEntries(drafts: GlossaryDraftRow[]): GlossaryEntryDTO[] {
  return drafts
    .map((row): GlossaryEntryDTO | null => {
      const term = row.term.trim();
      if (!term) return null;
      const aliases = row.aliasesText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30);
      const spokenForm = row.spokenForm.trim();
      const description = row.description.trim();
      return {
        term,
        aliases,
        ...(spokenForm ? { spokenForm } : {}),
        ...(description ? { description } : {}),
      };
    })
    .filter((item): item is GlossaryEntryDTO => item !== null)
    .slice(0, 100);
}

function tryExtractOrigin(rawUrl?: string | null): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl.trim(), window.location.origin).origin;
  } catch {
    return null;
  }
}

export function AdminAiConfigTab({ token, onNotice, onError }: AdminAiConfigTabProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [config, setConfig] = useState<AiAgentPublicConfigDTO | null>(null);
  const [presets, setPresets] = useState<OAuthPresetDTO[]>([]);
  const [toolLogs, setToolLogs] = useState<AgentToolExecutionDTO[]>([]);
  const [pool, setPool] = useState<AgentPoolStatusDTO | null>(null);
  const [poolScaling, setPoolScaling] = useState(false);
  const [usageRefreshKey, setUsageRefreshKey] = useState(0);
  const [modelProxyModels, setModelProxyModels] =
    useState<ModelProxyModelOption[]>(DEFAULT_MODELPROXY_MODELS);
  const [loadingMpModels, setLoadingMpModels] = useState(false);
  const [ttsPreviewInfo, setTtsPreviewInfo] = useState<{
    engine: string;
    voice: string;
    latencyMs: number;
  } | null>(null);
  const [sttTestInfo, setSttTestInfo] = useState<{
    engine: string;
    model: string;
    latencyMs: number;
  } | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // Secret fields (empty = keep existing)
  const [llmApiKey, setLlmApiKey] = useState("");
  const [modelProxyApiKey, setModelProxyApiKey] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [serverSttApiKey, setServerSttApiKey] = useState("");
  const [ttsApiKey, setTtsApiKey] = useState("");
  const [jiraToken, setJiraToken] = useState("");
  const [confluenceToken, setConfluenceToken] = useState("");

  // Comma-separated inputs & glossary drafts
  const [wakeWordsText, setWakeWordsText] = useState("");
  const [fallbackModelsText, setFallbackModelsText] = useState("");
  const [glossaryDrafts, setGlossaryDrafts] = useState<GlossaryDraftRow[]>([]);

  // OAuth manual paste / token exchange & safe cross-origin popup tracking
  const [directOAuthToken, setDirectOAuthToken] = useState("");
  const [directOAuthRefresh, setDirectOAuthRefresh] = useState("");
  const [oauthLabel, setOauthLabel] = useState("");
  const [savedSnapshot, setSavedSnapshot] = useState<string>("");
  const oauthExpectedOriginRef = useRef<string | null>(null);
  const desktopServerOriginRef = useRef<string | null>(null);

  const serializeDraft = useCallback(
    (
      cfg: AiAgentPublicConfigDTO | null,
      wakeText: string,
      fbText: string,
      glossaryRows: GlossaryDraftRow[],
    ) =>
      cfg
        ? JSON.stringify({
            cfg,
            wakeText,
            fbText,
            glossaryRows: glossaryRows.map(({ term, aliasesText, spokenForm, description }) => ({
              term,
              aliasesText,
              spokenForm,
              description,
            })),
          })
        : "",
    [],
  );

  const refreshPool = useCallback(async () => {
    try {
      const res = await api.getAdminAiPool(token);
      setPool(res.pool);
    } catch {
      // Ignore transient poll errors
    }
  }, [token]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [cfgRes, logsRes, poolRes] = await Promise.all([
        api.getAdminAiConfig(token),
        api.getAdminAiToolLogs(token),
        api.getAdminAiPool(token).catch(() => ({ pool: null })),
      ]);
      const nextWake = cfgRes.config.wakeWords.join(", ");
      const nextFb = cfgRes.config.llmFallbackModels.join(", ");
      const nextGlossaryDrafts = glossaryEntriesToDrafts(cfgRes.config.glossary);
      setConfig(cfgRes.config);
      setPresets(cfgRes.oauthPresets);
      setWakeWordsText(nextWake);
      setFallbackModelsText(nextFb);
      setGlossaryDrafts(nextGlossaryDrafts);
      setOauthLabel(cfgRes.config.oauthAccountLabel || "");
      setSavedSnapshot(serializeDraft(cfgRes.config, nextWake, nextFb, nextGlossaryDrafts));
      setToolLogs(logsRes.logs);
      setPool(poolRes.pool);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось загрузить настройки ИИ-агента");
    } finally {
      setLoading(false);
    }
  }, [onError, serializeDraft, token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    const id = window.setInterval(() => {
      void refreshPool();
    }, 5_000);
    return () => window.clearInterval(id);
  }, [refreshPool]);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.getInfo) return;
    void bridge
      .getInfo()
      .then((info) => {
        desktopServerOriginRef.current = tryExtractOrigin(info?.serverUrl);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const allowedOrigins = new Set<string>([window.location.origin]);
      if (oauthExpectedOriginRef.current) {
        allowedOrigins.add(oauthExpectedOriginRef.current);
      }
      if (desktopServerOriginRef.current) {
        allowedOrigins.add(desktopServerOriginRef.current);
      }
      const envApiOrigin = tryExtractOrigin(
        (import.meta.env.VITE_API_PUBLIC_URL as string | undefined) ||
          (import.meta.env.VITE_API_URL as string | undefined),
      );
      if (envApiOrigin) {
        allowedOrigins.add(envApiOrigin);
      }
      if (!allowedOrigins.has(ev.origin)) return;
      if (ev.data && typeof ev.data === "object" && ev.data.type === "lsm:ai-oauth-connected") {
        onNotice("OAuth-подписка успешно подключена!");
        void loadAll();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [loadAll, onNotice]);

  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        try {
          previewAudioRef.current.pause();
          previewAudioRef.current.removeAttribute("src");
        } catch {
          // ignore
        }
        previewAudioRef.current = null;
      }
    };
  }, []);

  const isDirty = useMemo(() => {
    if (!config || !savedSnapshot) return false;
    const hasSecretEdits = Boolean(
      llmApiKey.trim() ||
        modelProxyApiKey.trim() ||
        oauthClientSecret.trim() ||
        serverSttApiKey.trim() ||
        ttsApiKey.trim() ||
        jiraToken.trim() ||
        confluenceToken.trim(),
    );
    if (hasSecretEdits) return true;
    return (
      serializeDraft(config, wakeWordsText, fallbackModelsText, glossaryDrafts) !== savedSnapshot
    );
  }, [
    config,
    confluenceToken,
    fallbackModelsText,
    glossaryDrafts,
    jiraToken,
    llmApiKey,
    modelProxyApiKey,
    oauthClientSecret,
    savedSnapshot,
    serializeDraft,
    serverSttApiKey,
    ttsApiKey,
    wakeWordsText,
  ]);

  if (loading || !config) {
    return (
      <div className="flex items-center justify-center py-12 text-slate-400">
        <Loader2 className="h-5 w-5 animate-spin mr-2" />
        Загрузка настроек ИИ-агента «Плюшкин»...
      </div>
    );
  }

  const patchLocal = <K extends keyof AiAgentPublicConfigDTO>(
    key: K,
    value: AiAgentPublicConfigDTO[K],
  ) => {
    setConfig((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const handleSelectOAuthPreset = (presetId: OAuthProviderPreset) => {
    const p = presets.find((item) => item.id === presetId);
    setConfig((prev) =>
      prev
        ? {
            ...prev,
            oauthPreset: presetId,
            ...(p && presetId !== "custom"
              ? {
                  oauthApiProtocol: p.apiProtocol,
                  oauthAuthorizeUrl: p.authorizeUrl,
                  oauthTokenUrl: p.tokenUrl,
                  oauthApiBaseUrl: p.apiBaseUrl,
                  oauthScopes: p.defaultScopes,
                  llmModel: p.defaultModel || prev.llmModel,
                }
              : {}),
          }
        : prev,
    );
  };

  const handleSave = async () => {
    const incompleteGlossary = glossaryDrafts.some(
      (row) =>
        !row.term.trim() &&
        Boolean(row.aliasesText.trim() || row.spokenForm.trim() || row.description.trim()),
    );
    if (incompleteGlossary) {
      onError("Укажите основной термин для всех заполненных строк корпоративного глоссария");
      return;
    }

    setSaving(true);
    try {
      const wakeWords = wakeWordsText
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length >= 2);
      const llmFallbackModels = fallbackModelsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const glossary = glossaryDraftsToEntries(glossaryDrafts);

      const payload: UpdateAiAgentConfigInput = {
        agentName: config.agentName,
        wakeWords: wakeWords.length > 0 ? wakeWords : ["плюшкин"],
        heartbeatIntervalSec: Number(config.heartbeatIntervalSec),
        proactiveConfidenceThreshold: Number(config.proactiveConfidenceThreshold),
        silenceWaitMs: Number(config.silenceWaitMs),
        maxSilenceWaitMs: Number(config.maxSilenceWaitMs),
        postProcessOnlyIfRecorded: config.postProcessOnlyIfRecorded,
        systemPromptExtra: config.systemPromptExtra,
        glossary,

        llmProvider: config.llmProvider,
        llmBaseUrl: config.llmBaseUrl,
        llmModel: config.llmModel,
        llmFastModel: config.llmFastModel.trim(),
        llmFallbackModels,
        llmTemperature: Number(config.llmTemperature),
        openRouterSiteUrl: config.openRouterSiteUrl,
        openRouterAppName: config.openRouterAppName,

        modelProxyUrl: config.modelProxyUrl,
        modelProxyProfile: config.modelProxyProfile,
        modelProxyProviderHeader: config.modelProxyProviderHeader,

        oauthPreset: config.oauthPreset,
        oauthApiProtocol: config.oauthApiProtocol,
        oauthAuthorizeUrl: config.oauthAuthorizeUrl,
        oauthTokenUrl: config.oauthTokenUrl,
        oauthApiBaseUrl: config.oauthApiBaseUrl,
        oauthClientId: config.oauthClientId,
        oauthScopes: config.oauthScopes,
        oauthAccountLabel: config.oauthAccountLabel,

        clientSttDefault: config.clientSttDefault,
        clientWhisperModel: config.clientWhisperModel,
        serverSttEngine: config.serverSttEngine,
        serverSttUrl: config.serverSttUrl,
        serverSttModel: config.serverSttModel,
        whisperCppBinPath: config.whisperCppBinPath,
        whisperCppModelPath: config.whisperCppModelPath,

        ttsEngine: config.ttsEngine,
        piperBinPath: config.piperBinPath,
        piperModelPath: config.piperModelPath,
        ttsApiUrl: config.ttsApiUrl,
        ttsModel: config.ttsModel.trim(),
        ttsVoice: config.ttsVoice,
        ttsSpeed: Number(config.ttsSpeed),

        jiraEnabled: config.jiraEnabled,
        jiraDeployment: config.jiraDeployment,
        jiraBaseUrl: config.jiraBaseUrl,
        jiraAuthType: config.jiraAuthType,
        jiraEmailOrUsername: config.jiraEmailOrUsername,
        jiraDefaultProjectKey: config.jiraDefaultProjectKey,
        jiraDefaultIssueType: config.jiraDefaultIssueType,
        jiraAllowSelfSignedTls: config.jiraAllowSelfSignedTls,

        confluenceEnabled: config.confluenceEnabled,
        confluenceDeployment: config.confluenceDeployment,
        confluenceBaseUrl: config.confluenceBaseUrl,
        confluenceAuthType: config.confluenceAuthType,
        confluenceEmailOrUsername: config.confluenceEmailOrUsername,
        confluenceDefaultSpaceKey: config.confluenceDefaultSpaceKey,
        confluenceAllowSelfSignedTls: config.confluenceAllowSelfSignedTls,

        poolMode: config.poolMode,
        poolMinWorkers: Number(config.poolMinWorkers),
        poolMaxWorkers: Number(config.poolMaxWorkers),
        poolDesiredWorkers: Number(config.poolDesiredWorkers),
        poolMaxSessionsPerWorker: Number(config.poolMaxSessionsPerWorker),
        poolScaleUpUtilizationPct: Number(config.poolScaleUpUtilizationPct),
        poolScaleDownIdleSec: Number(config.poolScaleDownIdleSec),
        poolMaxConcurrentPostProcess: Number(config.poolMaxConcurrentPostProcess),

        ...(llmApiKey.trim() ? { llmApiKey: llmApiKey.trim() } : {}),
        ...(modelProxyApiKey.trim() ? { modelProxyApiKey: modelProxyApiKey.trim() } : {}),
        ...(oauthClientSecret.trim() ? { oauthClientSecret: oauthClientSecret.trim() } : {}),
        ...(serverSttApiKey.trim() ? { serverSttApiKey: serverSttApiKey.trim() } : {}),
        ...(ttsApiKey.trim() ? { ttsApiKey: ttsApiKey.trim() } : {}),
        ...(jiraToken.trim() ? { jiraToken: jiraToken.trim() } : {}),
        ...(confluenceToken.trim() ? { confluenceToken: confluenceToken.trim() } : {}),
      };

      const res = await api.updateAdminAiConfig(token, payload);
      const nextWake = res.config.wakeWords.join(", ");
      const nextFb = res.config.llmFallbackModels.join(", ");
      const nextGlossaryDrafts = glossaryEntriesToDrafts(res.config.glossary);
      setConfig(res.config);
      setWakeWordsText(nextWake);
      setFallbackModelsText(nextFb);
      setGlossaryDrafts(nextGlossaryDrafts);
      setSavedSnapshot(serializeDraft(res.config, nextWake, nextFb, nextGlossaryDrafts));
      setLlmApiKey("");
      setModelProxyApiKey("");
      setOauthClientSecret("");
      setServerSttApiKey("");
      setTtsApiKey("");
      setJiraToken("");
      setConfluenceToken("");
      onNotice("Настройки ИИ-агента «Плюшкин» сохранены (секреты зашифрованы AES-256-GCM)");
      window.setTimeout(() => void refreshPool(), 500);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ошибка сохранения конфигурации ИИ");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (kind: "llm" | "jira" | "confluence") => {
    setTesting(kind);
    try {
      const res =
        kind === "llm"
          ? await api.testAdminAiLlm(token, {
              llmProvider: config.llmProvider,
              llmBaseUrl: config.llmBaseUrl,
              llmModel: config.llmModel,
              apiKey:
                config.llmProvider === "modelproxy"
                  ? modelProxyApiKey.trim() || undefined
                  : llmApiKey.trim() || undefined,
              llmApiKey: llmApiKey.trim() || undefined,
              llmCustomHeaders: config.llmCustomHeaders,
              openRouterSiteUrl: config.openRouterSiteUrl,
              openRouterAppName: config.openRouterAppName,
              modelProxyUrl: config.modelProxyUrl,
              modelProxyApiKey: modelProxyApiKey.trim() || undefined,
              oauthPreset: config.oauthPreset,
              oauthApiProtocol: config.oauthApiProtocol,
              oauthApiBaseUrl: config.oauthApiBaseUrl,
            })
          : kind === "jira"
            ? await api.testAdminAiJira(token, {
                jiraDeployment: config.jiraDeployment,
                jiraBaseUrl: config.jiraBaseUrl,
                jiraAuthType: config.jiraAuthType,
                jiraEmailOrUsername: config.jiraEmailOrUsername,
                jiraToken: jiraToken.trim() || undefined,
                jiraAllowSelfSignedTls: config.jiraAllowSelfSignedTls,
              })
            : await api.testAdminAiConfluence(token, {
                confluenceDeployment: config.confluenceDeployment,
                confluenceBaseUrl: config.confluenceBaseUrl,
                confluenceAuthType: config.confluenceAuthType,
                confluenceEmailOrUsername: config.confluenceEmailOrUsername,
                confluenceToken: confluenceToken.trim() || undefined,
                confluenceAllowSelfSignedTls: config.confluenceAllowSelfSignedTls,
              });
      if (res.ok) {
        onNotice(res.detail || "Проверка соединения успешна");
      } else {
        onError(res.error || "Проверка соединения не пройдена");
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ошибка проверки соединения");
    } finally {
      setTesting(null);
    }
  };

  const handleTestTts = async () => {
    setTesting("tts");
    if (previewAudioRef.current) {
      try {
        previewAudioRef.current.pause();
        previewAudioRef.current.removeAttribute("src");
      } catch {
        // ignore
      }
      previewAudioRef.current = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }

    try {
      const res = await api.testAdminAiTts(token, {
        ttsEngine: config.ttsEngine,
        ttsVoice: config.ttsVoice,
        ttsSpeed: Number(config.ttsSpeed),
        ttsApiUrl: config.ttsApiUrl,
        ttsApiKey: ttsApiKey.trim() || undefined,
        ttsModel: config.ttsModel,
        piperModelPath: config.piperModelPath,
      });
      if (!res.ok) {
        onError(res.error || "Ошибка синтеза тестовой фразы TTS");
        return;
      }

      const engineUsed = res.ttsEngine || config.ttsEngine;
      const voiceUsed =
        res.voiceUsed || (res as { voice?: string }).voice || config.ttsVoice;
      const latencyMs = res.latencyMs ?? 0;
      setTtsPreviewInfo({ engine: engineUsed, voice: voiceUsed, latencyMs });

      if (res.audioBase64 && res.audioMimeType) {
        const audio = new Audio(`data:${res.audioMimeType};base64,${res.audioBase64}`);
        previewAudioRef.current = audio;
        await audio.play().catch(() => {});
      } else if (typeof window !== "undefined" && "speechSynthesis" in window) {
        const utter = new SpeechSynthesisUtterance(
          res.spokenText || "Привет! Я Плюшкин. Голос настроен и работает без задержек.",
        );
        utter.lang = "ru-RU";
        utter.rate = Math.min(2, Math.max(0.5, Number(config.ttsSpeed) || 1));
        window.speechSynthesis.speak(utter);
      }

      onNotice(`TTS готов (${engineUsed}, ${voiceUsed}, ${latencyMs} мс)`);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось проверить синтез речи TTS");
    } finally {
      setTesting(null);
    }
  };

  const handleTestStt = async () => {
    if (!config) return;
    setTesting("stt");
    setSttTestInfo(null);
    try {
      const res = await api.testAdminAiStt(token, {
        serverSttEngine: config.serverSttEngine,
        serverSttUrl: config.serverSttUrl,
        serverSttApiKey: serverSttApiKey.trim() || undefined,
        serverSttModel: config.serverSttModel,
        whisperCppModelPath: config.whisperCppModelPath,
      });
      if (!res.ok) {
        onError(res.error || res.detail || "Серверный STT не прошёл проверку");
        return;
      }
      const engineUsed = res.engine || config.serverSttEngine;
      const modelUsed = res.model || config.serverSttModel;
      const latencyMs = res.latencyMs ?? 0;
      setSttTestInfo({ engine: engineUsed, model: modelUsed, latencyMs });
      onNotice(res.detail || `Серверный STT готов (${engineUsed}, ${modelUsed}, ${latencyMs} мс)`);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось проверить серверный STT");
    } finally {
      setTesting(null);
    }
  };

  const handleLoadModelProxyModels = async () => {
    setLoadingMpModels(true);
    try {
      const res = await api.fetchModelProxyModels(token, modelProxyApiKey.trim() || undefined);
      if (res.models.length > 0) {
        setModelProxyModels(res.models);
        onNotice(`Загружено моделей из ModelProxy API: ${res.models.length}`);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось загрузить список моделей ModelProxy");
    } finally {
      setLoadingMpModels(false);
    }
  };

  const handleStartOAuth = async () => {
    try {
      const res = await api.startAdminAiOAuth(token);
      oauthExpectedOriginRef.current = tryExtractOrigin(res.redirectUri);
      window.open(res.authorizeUrl, "lsm-ai-oauth", "width=640,height=740");
      onNotice("Открыто окно OAuth-авторизации. Завершите вход у провайдера.");
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось запустить OAuth-поток");
    }
  };

  const handleSaveDirectOAuth = async () => {
    if (!directOAuthToken.trim()) return;
    try {
      const res = await api.exchangeAdminAiOAuth(token, {
        directAccessToken: directOAuthToken.trim(),
        directRefreshToken: directOAuthRefresh.trim() || undefined,
        accountLabel: oauthLabel.trim() || undefined,
      });
      setConfig(res.config);
      setDirectOAuthToken("");
      setDirectOAuthRefresh("");
      onNotice("OAuth-токен подписки сохранён и зашифрован");
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ошибка сохранения OAuth-токена");
    }
  };

  const handleDisconnectOAuth = async () => {
    try {
      const res = await api.disconnectAdminAiOAuth(token);
      setConfig(res.config);
      onNotice("OAuth-подписка отключена");
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ошибка отключения OAuth");
    }
  };

  const handleScalePool = async (
    action: "scale_up" | "scale_down" | "set_desired" | "drain_worker",
    extra?: { desiredWorkers?: number; workerId?: string },
  ) => {
    setPoolScaling(true);
    try {
      const res = await api.scaleAdminAiPool(token, { action, ...extra });
      setPool(res.pool);
      setConfig((prev) => (prev ? { ...prev, poolDesiredWorkers: res.pool.desiredWorkers } : prev));
      onNotice(`Пул «Плюшкин» обновлён: активных воркеров ${res.pool.activeWorkers}`);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Ошибка масштабирования пула");
    } finally {
      setPoolScaling(false);
    }
  };

  const activeProviderMeta = LLM_PROVIDER_OPTIONS.find((opt) => opt.value === config.llmProvider);
  const selectedTtsPreset = findTtsVoicePreset(config.ttsVoice);
  const wakeWordsCount = wakeWordsText
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length >= 2).length;
  const scrollToSection = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <div data-testid="admin-ai-config-tab" className="space-y-5 min-w-0">
      {/* Header action bar */}
      <div className="rounded-2xl border border-violet-500/25 bg-[#121a27]/95 p-3.5 sm:p-4 shadow-lg shadow-black/25 space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-[220px] flex-1">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/25 text-violet-200 ring-1 ring-violet-400/25">
              <Bot className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h3 className="truncate text-sm font-semibold text-white">
                  ИИ-агент «{config.agentName.trim() || "Плюшкин"}»
                </h3>
                <span
                  data-testid="admin-ai-dirty-badge"
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    isDirty
                      ? "border border-amber-400/35 bg-amber-500/15 text-amber-200"
                      : "border border-white/10 bg-white/5 text-slate-400"
                  }`}
                >
                  {isDirty ? "Есть изменения" : "Сохранено"}
                </span>
              </div>
              <p className="truncate text-xs text-slate-400">
                LLM-роутер, поведение, синтез/распознавание речи, пул воркеров и интеграции
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setUsageRefreshKey((k) => k + 1);
                void loadAll();
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 text-xs text-slate-200 hover:bg-white/10 transition cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Обновить
            </button>
            <button
              type="button"
              data-testid="admin-ai-save-btn"
              disabled={saving}
              onClick={() => void handleSave()}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-4 text-xs font-medium text-white transition disabled:opacity-50 cursor-pointer ${
                isDirty
                  ? "bg-violet-600 hover:bg-violet-500 ring-2 ring-violet-400/40"
                  : "bg-violet-600/90 hover:bg-violet-500"
              }`}
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              Сохранить настройки
            </button>
          </div>
        </div>

        {/* Section quick jump bar */}
        <div className="hidden sm:flex items-center gap-1.5 overflow-x-auto pt-2 border-t border-white/[0.07]">
          {[
            { id: "ai-sec-pool", label: "Пул" },
            { id: "ai-sec-usage", label: "Затраты" },
            { id: "ai-sec-llm", label: "1. LLM" },
            { id: "ai-sec-behavior", label: "2. Поведение" },
            { id: "ai-sec-speech", label: "3. Речь" },
            { id: "ai-sec-glossary", label: `Глоссарий (${glossaryDrafts.length})` },
            { id: "ai-sec-integrations", label: "4. Интеграции" },
            { id: "ai-sec-logs", label: `Журнал (${toolLogs.length})` },
          ].map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => scrollToSection(item.id)}
              className="shrink-0 whitespace-nowrap rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-slate-300 hover:border-violet-400/35 hover:bg-violet-500/15 hover:text-white transition cursor-pointer"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {/* Section 0: Dynamic Worker Pool & Autoscaling */}
      <section
        id="ai-sec-pool"
        data-testid="admin-ai-pool-section"
        className="scroll-mt-32 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.04] p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Server className="h-4 w-4 shrink-0 text-emerald-300" />
            <h4 className="text-sm font-semibold text-white">
              Пул воркеров «Плюшкина» и масштабирование
            </h4>
            {pool?.available ? (
              <span className="rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-medium text-emerald-200">
                Онлайн · {pool.activeWorkers} ворк. · {pool.totalMemoryRssMb} МБ RAM
              </span>
            ) : (
              <span className="max-w-full truncate rounded-full bg-rose-500/20 px-2.5 py-0.5 text-[10px] font-medium text-rose-200">
                Оффлайн{pool?.error ? ` · ${pool.error}` : ""}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="admin-ai-pool-scale-down"
              disabled={poolScaling || !pool?.available || pool.activeWorkers <= pool.minWorkers}
              onClick={() => void handleScalePool("scale_down")}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
              -1 воркер
            </button>
            <button
              type="button"
              data-testid="admin-ai-pool-scale-up"
              disabled={poolScaling || !pool?.available || pool.activeWorkers >= pool.maxWorkers}
              onClick={() => void handleScalePool("scale_up")}
              className="inline-flex h-8 items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/20 px-2.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-40 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              +1 Плюшкин
            </button>
          </div>
        </div>

        {/* Live metrics strip */}
        {pool?.available && (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            <div className="rounded-xl border border-white/10 bg-black/25 p-3 min-w-0">
              <div className="text-[11px] text-slate-400">Активных воркеров</div>
              <div data-testid="admin-ai-pool-workers-count" className="mt-1 text-lg font-bold text-white">
                {pool.activeWorkers}{" "}
                <span className="text-xs font-normal text-slate-400">/ {pool.maxWorkers} макс</span>
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-black/25 p-3 min-w-0">
              <div className="text-[11px] text-slate-400">Параллельных встреч</div>
              <div data-testid="admin-ai-pool-sessions-count" className="mt-1 text-lg font-bold text-violet-200">
                {pool.totalActiveSessions}{" "}
                <span className="text-xs font-normal text-slate-400">/ {pool.totalCapacity} слотов</span>
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-black/25 p-3 min-w-0">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Загрузка пула</span>
                <span>{pool.utilizationPct}%</span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className={`h-full transition-all ${
                    pool.utilizationPct >= pool.scaleUpUtilizationPct
                      ? "bg-amber-400"
                      : "bg-emerald-400"
                  }`}
                  style={{ width: `${Math.min(100, pool.utilizationPct)}%` }}
                />
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-black/25 p-3 min-w-0">
              <div className="text-[11px] text-slate-400">Память / Постобработка</div>
              <div className="mt-1 text-sm font-semibold text-sky-200 flex items-center gap-1.5">
                <Cpu className="h-4 w-4 shrink-0" />
                <span className="truncate">
                  {pool.totalMemoryRssMb} МБ · {pool.activePostProcessJobs} STT
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Autoscaling policy settings */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
          <Field label="Режим масштабирования">
            <select
              data-testid="admin-ai-pool-mode"
              value={config.poolMode}
              onChange={(e) => patchLocal("poolMode", e.target.value as AgentPoolMode)}
              className={CONTROL_BASE}
            >
              <option value="auto">Авто под загрузку (Autoscaling)</option>
              <option value="manual">Ручное (фиксированное число)</option>
            </select>
          </Field>
          <Field label="Мин. воркеров (1–16)">
            <input
              type="number"
              min={1}
              max={16}
              value={config.poolMinWorkers}
              onChange={(e) => patchLocal("poolMinWorkers", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Макс. воркеров (1–32)">
            <input
              type="number"
              min={1}
              max={32}
              value={config.poolMaxWorkers}
              onChange={(e) => patchLocal("poolMaxWorkers", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Встреч на 1 воркера">
            <input
              type="number"
              min={1}
              max={20}
              value={config.poolMaxSessionsPerWorker}
              onChange={(e) => patchLocal("poolMaxSessionsPerWorker", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Порог авто-роста (%)">
            <input
              type="number"
              min={30}
              max={100}
              value={config.poolScaleUpUtilizationPct}
              onChange={(e) => patchLocal("poolScaleUpUtilizationPct", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Простой до сжатия (сек)">
            <input
              type="number"
              min={15}
              max={3600}
              value={config.poolScaleDownIdleSec}
              onChange={(e) => patchLocal("poolScaleDownIdleSec", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field
            label="Целевое число воркеров"
            badge={
              <span className="text-[10px] text-slate-500">
                {config.poolMode === "manual" ? "manual" : "авто"}
              </span>
            }
          >
            <input
              type="number"
              min={1}
              max={32}
              value={config.poolDesiredWorkers}
              onChange={(e) => patchLocal("poolDesiredWorkers", Number(e.target.value))}
              className={`${CONTROL_BASE} ${config.poolMode === "auto" ? "opacity-65" : ""}`}
            />
          </Field>
          <Field label="Лимит STT-записей">
            <input
              type="number"
              min={1}
              max={8}
              value={config.poolMaxConcurrentPostProcess}
              onChange={(e) => patchLocal("poolMaxConcurrentPostProcess", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
        </div>

        {/* Live Workers Table */}
        {pool?.workers && pool.workers.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-300">
              Запущенные экземпляры «Плюшкина» ({pool.workers.length})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5">
              {pool.workers.map((w) => (
                <div
                  key={w.workerId}
                  data-testid={`admin-ai-worker-${w.workerId}`}
                  className="rounded-xl border border-white/10 bg-slate-900/70 p-3 text-xs space-y-1.5 min-w-0"
                >
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <span className="truncate font-mono font-semibold text-white">{w.workerId}</span>
                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        w.status === "ready"
                          ? "bg-emerald-500/20 text-emerald-200"
                          : w.status === "busy"
                            ? "bg-amber-500/20 text-amber-200"
                            : "bg-slate-600/30 text-slate-300"
                      }`}
                    >
                      {w.status} · PID {w.pid ?? "—"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span>
                      Встреч: <strong className="text-slate-200">{w.activeSessions}/{w.maxSessions}</strong>
                    </span>
                    <span>{w.memoryRssMb} МБ RAM</span>
                    <span>простой {w.idleSec}с</span>
                  </div>
                  {w.meetings.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-1">
                      {w.meetings.map((m) => (
                        <span
                          key={m.sessionId}
                          className="rounded-md bg-violet-500/20 px-1.5 py-0.5 text-[10px] text-violet-200"
                        >
                          {m.mode === "active_voice" ? "Актив" : "Пост"} · {m.meetingId.slice(0, 6)} ({m.status})
                        </span>
                      ))}
                    </div>
                  )}
                  {w.status !== "draining" && pool.activeWorkers > pool.minWorkers && (
                    <div className="pt-1">
                      <button
                        type="button"
                        disabled={poolScaling}
                        onClick={() => void handleScalePool("drain_worker", { workerId: w.workerId })}
                        className="text-[10px] text-rose-300 hover:underline cursor-pointer"
                      >
                        Мягко вывести (Drain)
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Recent autoscaling events */}
        {pool?.recentEvents && pool.recentEvents.length > 0 && (
          <div className="space-y-1 pt-2 border-t border-white/10">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400">
              <Activity className="h-3.5 w-3.5" />
              События масштабирования
            </div>
            <div className="space-y-1 max-h-28 overflow-y-auto text-[11px]">
              {pool.recentEvents.slice(0, 6).map((ev, idx) => (
                <div key={`${ev.timestamp}-${idx}`} className="flex items-center gap-2 text-slate-300 min-w-0">
                  <span className="shrink-0 font-mono text-[10px] text-slate-500">
                    {new Date(ev.timestamp).toLocaleTimeString("ru-RU")}
                  </span>
                  <span className="shrink-0 rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-mono text-emerald-200">
                    {ev.fromWorkers}→{ev.toWorkers}
                  </span>
                  <span className="truncate">{ev.reason}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Section 0.5: Cost & Token Usage Analytics */}
      <AdminAiUsageSection
        token={token}
        refreshKey={usageRefreshKey}
        onNotice={onNotice}
        onError={onError}
      />

      {/* Section 1: LLM Router */}
      <section
        id="ai-sec-llm"
        className="scroll-mt-32 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="h-4 w-4 shrink-0 text-violet-300" />
            <h4 className="text-sm font-semibold text-white">1. LLM-провайдер и маршрутизация</h4>
          </div>
          <button
            type="button"
            data-testid="admin-ai-test-llm-btn"
            disabled={testing !== null}
            onClick={() => void handleTest("llm")}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-violet-400/30 bg-violet-500/15 px-3 text-xs text-violet-100 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer shrink-0"
          >
            {testing === "llm" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            Проверить LLM
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          <Field label="Провайдер LLM">
            <select
              data-testid="admin-ai-llm-provider"
              value={config.llmProvider}
              onChange={(e) => {
                const next = e.target.value as LlmProviderType;
                setConfig((prev) => {
                  if (!prev) return prev;
                  if (next === "modelproxy") {
                    const known = modelProxyModels.some((m) => m.id === prev.llmModel);
                    return {
                      ...prev,
                      llmProvider: next,
                      llmModel: known ? prev.llmModel : "gpt-5.6-luna",
                      modelProxyUrl:
                        !prev.modelProxyUrl || prev.modelProxyUrl === "http://localhost:8090/v1"
                          ? "https://api.modelproxy.org/v1"
                          : prev.modelProxyUrl,
                    };
                  }
                  return { ...prev, llmProvider: next };
                });
              }}
              className={CONTROL_BASE}
            >
              {LLM_PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </Field>

          {config.llmProvider === "modelproxy" ? (
            <Field
              label="Модель ModelProxy"
              action={
                <button
                  type="button"
                  data-testid="admin-ai-modelproxy-refresh-models"
                  disabled={loadingMpModels || (!modelProxyApiKey.trim() && !config.hasModelProxyApiKey)}
                  onClick={() => void handleLoadModelProxyModels()}
                  className="inline-flex items-center gap-1 text-[11px] text-sky-300 hover:text-sky-200 disabled:opacity-40 cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingMpModels ? "animate-spin" : ""}`} />
                  Обновить по ключу
                </button>
              }
            >
              <select
                data-testid="admin-ai-llm-model"
                value={config.llmModel}
                onChange={(e) => patchLocal("llmModel", e.target.value)}
                className={CONTROL_BASE}
              >
                {!modelProxyModels.some((m) => m.id === config.llmModel) && config.llmModel && (
                  <option value={config.llmModel}>{config.llmModel}</option>
                )}
                {Array.from(new Set(modelProxyModels.map((m) => m.provider))).map((provider) => (
                  <optgroup key={provider} label={provider}>
                    {modelProxyModels
                      .filter((m) => m.provider === provider)
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name} ({m.id})
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </Field>
          ) : (
            <Field label="Основная модель">
              <input
                type="text"
                data-testid="admin-ai-llm-model"
                value={config.llmModel}
                onChange={(e) => patchLocal("llmModel", e.target.value)}
                placeholder="qwen2.5:7b / openai/gpt-4o-mini / claude-sonnet-4-20250514"
                className={CONTROL_BASE}
              />
            </Field>
          )}
        </div>

        {/* Fixed-height provider description strip */}
        <p className="min-h-[18px] text-[11px] text-slate-400">
          {activeProviderMeta?.hint || "Выберите провайдера LLM для ответов и анализа встреч."}
          {config.llmProvider === "modelproxy" && (
            <>
              {" · Endpoint: "}
              <code className="text-slate-300">https://api.modelproxy.org/v1</code>
            </>
          )}
        </p>

        {config.llmProvider === "modelproxy" && (
          <Field
            label="API-ключ ModelProxy"
            badge={<SavedBadge saved={config.hasModelProxyApiKey} />}
          >
            <input
              type="password"
              data-testid="admin-ai-modelproxy-key"
              value={modelProxyApiKey}
              onChange={(e) => setModelProxyApiKey(e.target.value)}
              placeholder={
                config.hasModelProxyApiKey
                  ? "•••••••••••• (оставьте пустым, чтобы не менять)"
                  : "mp-..."
              }
              className={CONTROL_BASE}
            />
          </Field>
        )}

        {config.llmProvider !== "modelproxy" &&
          config.llmProvider !== "oauth_subscription" &&
          config.llmProvider !== "local_heuristic" && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
              <Field label="Base URL">
                <input
                  type="text"
                  value={config.llmBaseUrl}
                  onChange={(e) => patchLocal("llmBaseUrl", e.target.value)}
                  placeholder="http://localhost:11434/v1 или https://openrouter.ai/api/v1"
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="API Key" badge={<SavedBadge saved={config.hasLlmApiKey} />}>
                <input
                  type="password"
                  value={llmApiKey}
                  onChange={(e) => setLlmApiKey(e.target.value)}
                  placeholder={
                    config.hasLlmApiKey
                      ? "•••••••••••• (оставьте пустым, чтобы не менять)"
                      : "sk-... / or-..."
                  }
                  className={CONTROL_BASE}
                />
              </Field>
            </div>
          )}

        {config.llmProvider === "openrouter" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
            <Field label="OpenRouter Site URL (HTTP-Referer)">
              <input
                type="text"
                value={config.openRouterSiteUrl}
                onChange={(e) => patchLocal("openRouterSiteUrl", e.target.value)}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="OpenRouter App Name (X-Title)">
              <input
                type="text"
                value={config.openRouterAppName}
                onChange={(e) => patchLocal("openRouterAppName", e.target.value)}
                className={CONTROL_BASE}
              />
            </Field>
          </div>
        )}

        {config.llmProvider !== "local_heuristic" && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
            <Field
              label="Быстрая модель (голос и Heartbeat)"
              badge={<SavedBadge saved={false} optional />}
            >
              <input
                type="text"
                list="lsm-fast-models-list"
                data-testid="admin-ai-llm-fast-model"
                value={config.llmFastModel}
                onChange={(e) => patchLocal("llmFastModel", e.target.value)}
                placeholder="gpt-5.6-luna / claude-haiku-4-5 (пусто = основная)"
                className={CONTROL_BASE}
              />
              <datalist id="lsm-fast-models-list">
                <option value="gpt-5.6-luna" />
                <option value="claude-haiku-4-5" />
                <option value="gpt-4o-mini" />
                <option value="qwen2.5:7b" />
                <option value="gemini-2.5-flash" />
              </datalist>
            </Field>
            <Field label="Fallback-модели (через запятую)">
              <input
                type="text"
                data-testid="admin-ai-llm-fallback-models"
                value={fallbackModelsText}
                onChange={(e) => setFallbackModelsText(e.target.value)}
                placeholder="gpt-5.6-luna, claude-haiku-4-5, gpt-4o-mini"
                className={CONTROL_BASE}
              />
            </Field>
          </div>
        )}

        {/* OAuth 2.0 Subscription Block */}
        {config.llmProvider === "oauth_subscription" && (
          <div className="rounded-xl border border-sky-400/25 bg-sky-500/[0.06] p-3.5 space-y-3.5 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-sky-200 min-w-0">
                <KeyRound className="h-4 w-4 shrink-0" />
                <span>OAuth 2.0 подписка провайдера</span>
                {config.oauthConnected ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] text-emerald-200">
                    <CheckCircle2 className="h-3 w-3" />
                    Подключено {config.oauthAccountLabel ? `(${config.oauthAccountLabel})` : ""}
                  </span>
                ) : (
                  <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] text-amber-200">
                    Не подключено
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleStartOAuth()}
                  className="inline-flex h-8 items-center gap-1 rounded-lg bg-sky-600 px-3 text-xs text-white hover:bg-sky-500 cursor-pointer"
                >
                  <Link2 className="h-3.5 w-3.5" />
                  Войти через OAuth (PKCE)
                </button>
                {config.oauthConnected && (
                  <button
                    type="button"
                    onClick={() => void handleDisconnectOAuth()}
                    className="inline-flex h-8 items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/15 px-2.5 text-xs text-rose-200 hover:bg-rose-500/25 cursor-pointer"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                    Отключить
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <Field label="Пресет OAuth-провайдера">
                <select
                  value={config.oauthPreset}
                  onChange={(e) => handleSelectOAuthPreset(e.target.value as OAuthProviderPreset)}
                  className={CONTROL_BASE}
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Протокол API после OAuth">
                <select
                  value={config.oauthApiProtocol}
                  onChange={(e) => patchLocal("oauthApiProtocol", e.target.value as OAuthApiProtocol)}
                  className={CONTROL_BASE}
                >
                  <option value="openai">OpenAI-compatible (/chat/completions)</option>
                  <option value="anthropic">Anthropic (/messages)</option>
                  <option value="gemini">Google Gemini (:generateContent)</option>
                </select>
              </Field>
              <Field label="Authorize URL">
                <input
                  type="text"
                  value={config.oauthAuthorizeUrl}
                  onChange={(e) => patchLocal("oauthAuthorizeUrl", e.target.value)}
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="Token URL">
                <input
                  type="text"
                  value={config.oauthTokenUrl}
                  onChange={(e) => patchLocal("oauthTokenUrl", e.target.value)}
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="API Base URL">
                <input
                  type="text"
                  value={config.oauthApiBaseUrl}
                  onChange={(e) => patchLocal("oauthApiBaseUrl", e.target.value)}
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="Client ID">
                <input
                  type="text"
                  value={config.oauthClientId}
                  onChange={(e) => patchLocal("oauthClientId", e.target.value)}
                  className={CONTROL_BASE}
                />
              </Field>
              <Field
                label="Client Secret"
                badge={<SavedBadge saved={config.hasOauthClientSecret} optional />}
              >
                <input
                  type="password"
                  value={oauthClientSecret}
                  onChange={(e) => setOauthClientSecret(e.target.value)}
                  placeholder={config.hasOauthClientSecret ? "••••••••••••" : "опционально для PKCE"}
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="Scopes">
                <input
                  type="text"
                  value={config.oauthScopes}
                  onChange={(e) => patchLocal("oauthScopes", e.target.value)}
                  className={CONTROL_BASE}
                />
              </Field>
            </div>

            {/* Direct OAuth Token Paste */}
            <div className="border-t border-white/10 pt-3 grid grid-cols-1 lg:grid-cols-3 gap-3 items-end">
              <Field label="OAuth Access Token (вручную)">
                <input
                  type="password"
                  value={directOAuthToken}
                  onChange={(e) => setDirectOAuthToken(e.target.value)}
                  placeholder="eyJ... / oauth_token"
                  className={CONTROL_BASE}
                />
              </Field>
              <Field label="Refresh Token" badge={<SavedBadge saved={false} optional />}>
                <input
                  type="password"
                  value={directOAuthRefresh}
                  onChange={(e) => setDirectOAuthRefresh(e.target.value)}
                  placeholder="refresh_token"
                  className={CONTROL_BASE}
                />
              </Field>
              <button
                type="button"
                disabled={!directOAuthToken.trim()}
                onClick={() => void handleSaveDirectOAuth()}
                className="h-9 rounded-xl border border-sky-400/35 bg-sky-500/20 px-3 text-xs font-medium text-sky-100 hover:bg-sky-500/30 disabled:opacity-40 cursor-pointer"
              >
                Сохранить OAuth-токен
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Behavior, Wake-Words & Prompt */}
      <section
        id="ai-sec-behavior"
        className="scroll-mt-32 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex items-center gap-2">
          <Sliders className="h-4 w-4 shrink-0 text-sky-300" />
          <h4 className="text-sm font-semibold text-white">
            2. Поведение, активация и Heartbeat
          </h4>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
          <Field label="Имя бота">
            <input
              type="text"
              data-testid="admin-ai-agent-name"
              value={config.agentName}
              onChange={(e) => patchLocal("agentName", e.target.value)}
              placeholder="Плюшкин"
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Интервал Heartbeat (сек, 10–120)">
            <input
              type="number"
              min={10}
              max={120}
              value={config.heartbeatIntervalSec}
              onChange={(e) => patchLocal("heartbeatIntervalSec", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Порог проактивности (0.3–1.0)">
            <input
              type="number"
              step={0.05}
              min={0.3}
              max={1}
              value={config.proactiveConfidenceThreshold}
              onChange={(e) => patchLocal("proactiveConfidenceThreshold", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
          <Field label="Пауза тишины до речи (мс)">
            <input
              type="number"
              min={400}
              max={10000}
              value={config.silenceWaitMs}
              onChange={(e) => patchLocal("silenceWaitMs", Number(e.target.value))}
              className={CONTROL_BASE}
            />
          </Field>
        </div>

        <Field
          label="Ключевые слова активации (Wake-Words, через запятую)"
          badge={
            <span className="rounded-md bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-mono text-slate-300">
              {wakeWordsCount} сл.
            </span>
          }
        >
          <textarea
            rows={2}
            data-testid="admin-ai-wake-words"
            value={wakeWordsText}
            onChange={(e) => setWakeWordsText(e.target.value)}
            placeholder="плюшкин, плюшкина, плюшкину..."
            className={`${TEXTAREA_BASE} resize-none leading-relaxed`}
          />
        </Field>

        <Field
          label="Дополнительные инструкции (System Prompt)"
          badge={<SavedBadge saved={false} optional />}
        >
          <textarea
            rows={2}
            data-testid="admin-ai-system-prompt"
            value={config.systemPromptExtra}
            onChange={(e) => patchLocal("systemPromptExtra", e.target.value)}
            placeholder="Например: Отвечай кратко, фиксируй ответственных и сроки в задачах Jira..."
            className={`${TEXTAREA_BASE} resize-y min-h-[60px] leading-relaxed`}
          />
        </Field>

        <label className="flex items-start gap-2.5 text-xs text-slate-300 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={config.postProcessOnlyIfRecorded}
            onChange={(e) => patchLocal("postProcessOnlyIfRecorded", e.target.checked)}
            className="mt-0.5 rounded border-white/20 bg-slate-900"
          />
          <span className="leading-snug">
            В режиме «Постобработка» формировать нейро-саммари только если была включена запись встречи
          </span>
        </label>
      </section>

      {/* Section 3: Speech (TTS & STT separated cleanly) */}
      <section
        id="ai-sec-speech"
        className="scroll-mt-32 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex items-center gap-2">
          <Mic className="h-4 w-4 shrink-0 text-emerald-300" />
          <h4 className="text-sm font-semibold text-white">
            3. Речь — синтез голоса (TTS) и распознавание речи (STT)
          </h4>
        </div>

        {/* Sub-card 3A: TTS */}
        <div
          data-ux-card="tts"
          className="rounded-xl border border-violet-400/20 bg-violet-500/[0.03] p-4 space-y-3.5 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Volume2 className="h-4 w-4 text-violet-300" />
              <h5 className="text-xs font-semibold uppercase tracking-wider text-violet-200">
                Синтез голоса (TTS)
              </h5>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {ttsPreviewInfo && (
                <span
                  data-testid="admin-ai-test-tts-result"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-200"
                >
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  {ttsPreviewInfo.engine} · {ttsPreviewInfo.voice} · {ttsPreviewInfo.latencyMs} мс
                </span>
              )}
              <button
                type="button"
                data-testid="admin-ai-test-tts-btn"
                disabled={testing !== null}
                onClick={() => void handleTestTts()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-violet-400/35 bg-violet-500/15 px-3 text-xs font-medium text-violet-100 hover:bg-violet-500/25 disabled:opacity-40 cursor-pointer"
              >
                {testing === "tts" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Volume2 className="h-3.5 w-3.5" />
                )}
                <span>{testing === "tts" ? "Синтез..." : "Прослушать голос"}</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            <Field label="Синтезатор голоса (TTS)">
              <select
                data-testid="admin-ai-tts-engine"
                value={config.ttsEngine}
                onChange={(e) => {
                  const nextEngine = e.target.value as TtsEngine;
                  const inferred = inferTtsEngineFromVoice(config.ttsVoice);
                  setConfig((prev) => {
                    if (!prev) return prev;
                    const shouldResetVoice =
                      (nextEngine === "teratts_v2" ||
                        nextEngine === "silero_v5" ||
                        nextEngine === "piper" ||
                        nextEngine === "edge_neural") &&
                      inferred !== nextEngine;
                    return {
                      ...prev,
                      ttsEngine: nextEngine,
                      ttsVoice: shouldResetVoice ? getDefaultVoiceForEngine(nextEngine) : prev.ttsVoice,
                    };
                  });
                }}
                className={CONTROL_BASE}
              >
                <option value="auto">Авто (TeraTTSv2 / Silero v5 → Piper → Edge → Браузер)</option>
                <option value="teratts_v2">TeraTTSv2 (44.1 кГц, ONNX CPU, Open RAIL-M)</option>
                <option value="silero_v5">Silero TTS v5 (48 кГц, ~100 мс CPU, CC-BY-NC)</option>
                <option value="piper">Piper TTS (22 кГц, локальный ONNX, MIT)</option>
                <option value="edge_neural">Edge Neural TTS (облако Microsoft)</option>
                <option value="openai_compatible">OpenAI-compatible / Внешний TTS API</option>
                <option value="system_os">Системный TTS хоста (say / espeak-ng)</option>
                <option value="client_browser">Клиентский TTS (SpeechSynthesis)</option>
              </select>
            </Field>

            <Field label="Пресет голоса (быстрый выбор)">
              <select
                data-testid="admin-ai-tts-voice-preset"
                aria-label="Быстрый выбор русского голоса"
                value={selectedTtsPreset?.id ?? ""}
                onChange={(e) => {
                  const preset = findTtsVoicePreset(e.target.value);
                  if (!preset) return;
                  setConfig((prev) =>
                    prev
                      ? {
                          ...prev,
                          ttsVoice: preset.id,
                          ttsEngine:
                            prev.ttsEngine !== "auto" && prev.ttsEngine !== preset.engine
                              ? preset.engine
                              : prev.ttsEngine,
                        }
                      : prev,
                  );
                }}
                className={CONTROL_BASE}
              >
                <option value="">Пользовательский ID / не из пресетов</option>
                <optgroup label="TeraTTSv2 (44.1 кГц · Open RAIL-M)">
                  {TTS_VOICE_CATALOG.filter((v) => v.engine === "teratts_v2").map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Silero TTS v5 (48 кГц · ~100 мс · CC-BY-NC)">
                  {TTS_VOICE_CATALOG.filter((v) => v.engine === "silero_v5").map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Piper TTS (22 кГц · MIT)">
                  {TTS_VOICE_CATALOG.filter((v) => v.engine === "piper").map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Edge Neural (облако)">
                  {TTS_VOICE_CATALOG.filter((v) => v.engine === "edge_neural").map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
              </select>
            </Field>

            <Field label="ID голоса Плюшкина" className="md:col-span-2 xl:col-span-1">
              <input
                type="text"
                data-testid="admin-ai-tts-voice"
                value={config.ttsVoice}
                onChange={(e) => patchLocal("ttsVoice", e.target.value)}
                placeholder="ru_m5"
                className={CONTROL_BASE}
              />
            </Field>
          </div>

          {/* Fixed-height voice preset info strip — never shifts layout on text edits */}
          <div className="flex h-5 items-center text-[11px] text-slate-400 truncate">
            {selectedTtsPreset ? (
              <span className="truncate">
                Пресет: <strong className="font-medium text-slate-200">{selectedTtsPreset.shortLabel}</strong> ·{" "}
                {Math.round(selectedTtsPreset.sampleRateHz / 100) / 10} кГц · {selectedTtsPreset.licenseNote}
              </span>
            ) : (
              <span className="truncate">
                Пользовательский идентификатор голоса: <code className="text-slate-300">{config.ttsVoice.trim() || "не задан"}</code>
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
            <Field label="Скорость речи (0.6–1.6)">
              <input
                type="number"
                step={0.05}
                min={0.6}
                max={1.6}
                value={config.ttsSpeed}
                onChange={(e) => patchLocal("ttsSpeed", Number(e.target.value))}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Модель TTS API (OpenAI / Kokoro)">
              <input
                type="text"
                data-testid="admin-ai-tts-model"
                value={config.ttsModel}
                onChange={(e) => patchLocal("ttsModel", e.target.value)}
                placeholder="gpt-4o-mini-tts / kokoro"
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="URL TTS API" badge={<SavedBadge saved={false} optional />}>
              <input
                type="text"
                value={config.ttsApiUrl}
                onChange={(e) => patchLocal("ttsApiUrl", e.target.value)}
                placeholder="http://tts:8880/v1/audio/speech"
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="API Key TTS" badge={<SavedBadge saved={config.hasTtsApiKey} optional />}>
              <input
                type="password"
                value={ttsApiKey}
                onChange={(e) => setTtsApiKey(e.target.value)}
                placeholder={config.hasTtsApiKey ? "••••••••••••" : "sk-..."}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Путь к модели Piper (.onnx)" className="sm:col-span-2">
              <input
                type="text"
                value={config.piperModelPath}
                onChange={(e) => patchLocal("piperModelPath", e.target.value)}
                placeholder="/opt/piper-models/ru_RU-dmitri-medium.onnx"
                className={CONTROL_BASE}
              />
            </Field>
          </div>
        </div>

        {/* Sub-card 3B: STT */}
        <div
          data-ux-card="stt"
          className="rounded-xl border border-emerald-400/20 bg-emerald-500/[0.03] p-4 space-y-3.5 min-w-0"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Mic className="h-4 w-4 text-emerald-300" />
              <h5 className="text-xs font-semibold uppercase tracking-wider text-emerald-200">
                Распознавание речи (STT)
              </h5>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {sttTestInfo && (
                <span
                  data-testid="admin-ai-test-stt-result"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-200"
                >
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  {sttTestInfo.engine} · {sttTestInfo.model} · {sttTestInfo.latencyMs} мс
                </span>
              )}
              <button
                type="button"
                data-testid="admin-ai-test-stt-btn"
                disabled={testing !== null}
                onClick={() => void handleTestStt()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-3 text-xs font-medium text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-40 cursor-pointer"
              >
                {testing === "stt" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Mic className="h-3.5 w-3.5" />
                )}
                <span>{testing === "stt" ? "Проверка STT..." : "Проверить серверный STT"}</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <Field label="Режим STT на клиентах по умолчанию">
              <select
                data-testid="admin-ai-client-stt-default"
                value={config.clientSttDefault === "whisper_local" ? "server_vad" : config.clientSttDefault}
                onChange={(e) => patchLocal("clientSttDefault", e.target.value as ClientSttMode)}
                className={CONTROL_BASE}
              >
                <option value="auto">Авто (Клиентский VAD → Серверный STT)</option>
                <option value="server_vad">Серверный STT (VAD · Web / Desktop / Mobile)</option>
                <option value="web_speech">Браузерный SpeechRecognition (только Web)</option>
                <option value="off">Выключен по умолчанию</option>
              </select>
            </Field>

            <Field label="Серверный STT (риалтайм-фразы и записи)">
              <select
                data-testid="admin-ai-server-stt-engine"
                value={config.serverSttEngine}
                onChange={(e) => patchLocal("serverSttEngine", e.target.value as ServerSttEngine)}
                className={CONTROL_BASE}
              >
                <option value="auto">Авто (STT API если задан URL → GigaAM ONNX → whisper.cpp)</option>
                <option value="gigaam_onnx">GigaAM v3/v2 ONNX int8 (локальный CPU, RU)</option>
                <option value="openai_compatible">OpenAI-compatible STT API (faster-whisper / speaches / GPU)</option>
                <option value="whisper_cpp">Локальный whisper.cpp CLI</option>
                <option value="none">Отключён (только браузерный STT / текст)</option>
              </select>
            </Field>

            <Field label="Пресет модели STT">
              <select
                aria-label="Пресеты модели серверного STT"
                value={
                  STT_MODEL_PRESETS.some((p) => p.id === config.serverSttModel)
                    ? config.serverSttModel
                    : ""
                }
                onChange={(e) => {
                  if (e.target.value) patchLocal("serverSttModel", e.target.value);
                }}
                className={CONTROL_BASE}
              >
                <option value="">Пользовательская модель / не из пресетов</option>
                {STT_MODEL_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </Field>

            <Field label="ID модели серверного STT">
              <input
                type="text"
                data-testid="admin-ai-server-stt-model"
                value={config.serverSttModel}
                onChange={(e) => patchLocal("serverSttModel", e.target.value)}
                placeholder="gigaam-v3-e2e-ctc"
                className={CONTROL_BASE}
              />
            </Field>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            <Field label="URL STT API (OpenAI-compatible)" badge={<SavedBadge saved={false} optional />}>
              <input
                type="text"
                data-testid="admin-ai-server-stt-url"
                value={config.serverSttUrl}
                onChange={(e) => patchLocal("serverSttUrl", e.target.value)}
                placeholder="http://speaches:8000/v1"
                className={CONTROL_BASE}
              />
            </Field>

            <Field
              label="API Key STT"
              badge={<SavedBadge saved={config.hasServerSttApiKey} optional />}
            >
              <input
                type="password"
                value={serverSttApiKey}
                onChange={(e) => setServerSttApiKey(e.target.value)}
                placeholder={config.hasServerSttApiKey ? "••••••••••••" : "sk-..."}
                className={CONTROL_BASE}
              />
            </Field>

            <Field
              label="Путь к модели whisper.cpp (.bin)"
              badge={<SavedBadge saved={false} optional />}
            >
              <input
                type="text"
                value={config.whisperCppModelPath}
                onChange={(e) => patchLocal("whisperCppModelPath", e.target.value)}
                placeholder="/models/whisper/ggml-small-q5_1.bin"
                className={CONTROL_BASE}
              />
            </Field>
          </div>
        </div>
      </section>

      {/* Section 3C: Corporate Glossary (STT / TTS / LLM) */}
      <section
        id="ai-sec-glossary"
        data-testid="admin-ai-glossary-section"
        className="scroll-mt-32 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-4 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <BookOpen className="h-4 w-4 shrink-0 text-amber-300" />
              <h4 className="truncate text-sm font-semibold text-white">
                Корпоративный глоссарий (STT / TTS / LLM)
              </h4>
              <span className="shrink-0 rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] font-mono text-slate-300">
                {glossaryDrafts.length}
              </span>
            </div>
            <p className="text-[11px] leading-snug text-slate-400">
              Исправляет опечатки STT (синонимы → термин), подсказывает произношение TTS и добавляет
              контекст для LLM.
            </p>
          </div>
          <button
            type="button"
            data-testid="admin-ai-glossary-add-btn"
            disabled={glossaryDrafts.length >= 100}
            onClick={() =>
              setGlossaryDrafts((prev) => [
                ...prev,
                {
                  id: `glossary-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  term: "",
                  aliasesText: "",
                  spokenForm: "",
                  description: "",
                },
              ])
            }
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-amber-400/35 bg-amber-500/15 px-3 text-xs font-medium text-amber-100 hover:bg-amber-500/25 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5" />
            Добавить термин
          </button>
        </div>

        {glossaryDrafts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-400">
            Глоссарий пока пуст. Добавьте корпоративные аббревиатуры, имена продуктов или жаргон
            (например: <code className="text-slate-200">LSM.Comms</code> ←{" "}
            <code className="text-slate-300">лсэм комс, элэсэм</code>).
          </div>
        ) : (
          <div className="space-y-3 min-w-0">
            {glossaryDrafts.map((row, idx) => (
              <div
                key={row.id}
                data-testid={`admin-ai-glossary-row-${idx}`}
                className="rounded-xl border border-white/10 bg-black/25 p-3.5 space-y-3 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Термин #{idx + 1}
                  </span>
                  <button
                    type="button"
                    data-testid={`admin-ai-glossary-remove-${idx}`}
                    onClick={() =>
                      setGlossaryDrafts((prev) => prev.filter((item) => item.id !== row.id))
                    }
                    aria-label={`Удалить термин #${idx + 1}`}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-500/10 px-2 text-[11px] text-rose-200 hover:bg-rose-500/20 cursor-pointer"
                  >
                    <Trash2 className="h-3 w-3" />
                    Удалить
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 min-w-0">
                  <Field label="Термин (канонический)">
                    <input
                      type="text"
                      maxLength={100}
                      data-testid={`admin-ai-glossary-term-${idx}`}
                      value={row.term}
                      onChange={(e) =>
                        setGlossaryDrafts((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, term: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="LSM.Comms"
                      className={CONTROL_BASE}
                    />
                  </Field>
                  <Field
                    label="Синонимы для STT (через запятую)"
                    badge={<SavedBadge saved={false} optional />}
                  >
                    <input
                      type="text"
                      data-testid={`admin-ai-glossary-aliases-${idx}`}
                      value={row.aliasesText}
                      onChange={(e) =>
                        setGlossaryDrafts((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, aliasesText: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="лсэм комс, элэсэм, lsm"
                      className={CONTROL_BASE}
                    />
                  </Field>
                  <Field
                    label="Произношение для TTS"
                    badge={<SavedBadge saved={false} optional />}
                  >
                    <input
                      type="text"
                      maxLength={160}
                      data-testid={`admin-ai-glossary-spoken-${idx}`}
                      value={row.spokenForm}
                      onChange={(e) =>
                        setGlossaryDrafts((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, spokenForm: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="ЛСМ Комс"
                      className={CONTROL_BASE}
                    />
                  </Field>
                  <Field
                    label="Пояснение для LLM"
                    badge={<SavedBadge saved={false} optional />}
                  >
                    <input
                      type="text"
                      maxLength={400}
                      data-testid={`admin-ai-glossary-desc-${idx}`}
                      value={row.description}
                      onChange={(e) =>
                        setGlossaryDrafts((prev) =>
                          prev.map((item) =>
                            item.id === row.id ? { ...item, description: e.target.value } : item,
                          ),
                        )
                      }
                      placeholder="Корпоративная система ВКС и мессенджер"
                      className={CONTROL_BASE}
                    />
                  </Field>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Section 4: Jira & Confluence */}
      <div id="ai-sec-integrations" className="scroll-mt-32 grid grid-cols-1 xl:grid-cols-2 gap-4 min-w-0">
        {/* Jira */}
        <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2 min-h-[34px]">
            <label className="flex items-center gap-2 text-sm font-semibold text-white cursor-pointer min-w-0">
              <input
                type="checkbox"
                data-testid="admin-ai-jira-enabled"
                checked={config.jiraEnabled}
                onChange={(e) => patchLocal("jiraEnabled", e.target.checked)}
                className="shrink-0 rounded border-white/20 bg-slate-900"
              />
              <Plug className="h-4 w-4 shrink-0 text-blue-300" />
              <span className="truncate">4. Jira</span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  config.jiraEnabled
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "bg-white/[0.06] text-slate-400"
                }`}
              >
                {config.jiraEnabled ? "Вкл" : "Выкл"}
              </span>
            </label>
            <button
              type="button"
              aria-label="Проверить Jira"
              disabled={testing !== null || !config.jiraBaseUrl.trim()}
              onClick={() => void handleTest("jira")}
              className="h-8 rounded-lg border border-blue-400/30 bg-blue-500/15 px-3 text-xs text-blue-200 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer shrink-0 whitespace-nowrap"
            >
              {testing === "jira" ? "Проверка..." : "Проверить"}
            </button>
          </div>

          <div
            className={`grid grid-cols-1 sm:grid-cols-2 gap-3 transition-opacity ${
              config.jiraEnabled ? "opacity-100" : "opacity-65 hover:opacity-100"
            }`}
          >
            <Field label="Тип инстанса">
              <select
                value={config.jiraDeployment}
                onChange={(e) => patchLocal("jiraDeployment", e.target.value as AtlassianDeployment)}
                className={CONTROL_BASE}
              >
                <option value="server_dc">On-Premise Server / Data Center</option>
                <option value="cloud">Atlassian Cloud</option>
              </select>
            </Field>
            <Field label="Авторизация">
              <select
                value={config.jiraAuthType}
                onChange={(e) => patchLocal("jiraAuthType", e.target.value as AtlassianAuthType)}
                className={CONTROL_BASE}
              >
                <option value="pat">Personal Access Token (PAT)</option>
                <option value="basic">Basic (Логин + Пароль)</option>
                <option value="cloud_api_token">Cloud API Token (Email + Token)</option>
              </select>
            </Field>
            <Field label="Jira Base URL" className="sm:col-span-2">
              <input
                type="text"
                data-testid="admin-ai-jira-url"
                value={config.jiraBaseUrl}
                onChange={(e) => patchLocal("jiraBaseUrl", e.target.value)}
                placeholder="https://jira.company.local или https://company.atlassian.net"
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Email / Логин">
              <input
                type="text"
                value={config.jiraEmailOrUsername}
                onChange={(e) => patchLocal("jiraEmailOrUsername", e.target.value)}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="PAT / API Token" badge={<SavedBadge saved={config.hasJiraToken} />}>
              <input
                type="password"
                value={jiraToken}
                onChange={(e) => setJiraToken(e.target.value)}
                placeholder={config.hasJiraToken ? "••••••••" : "Токен"}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Проект по умолчанию">
              <input
                type="text"
                value={config.jiraDefaultProjectKey}
                onChange={(e) => patchLocal("jiraDefaultProjectKey", e.target.value)}
                placeholder="DEV / OPS"
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Тип задачи">
              <input
                type="text"
                value={config.jiraDefaultIssueType}
                onChange={(e) => patchLocal("jiraDefaultIssueType", e.target.value)}
                placeholder="Task"
                className={CONTROL_BASE}
              />
            </Field>
          </div>

          <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={config.jiraAllowSelfSignedTls}
              onChange={(e) => patchLocal("jiraAllowSelfSignedTls", e.target.checked)}
              className="mt-0.5 rounded border-white/20 bg-slate-900"
            />
            <span className="leading-snug">Разрешить самоподписанный TLS (корпоративный контур)</span>
          </label>
        </section>

        {/* Confluence */}
        <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2 min-h-[34px]">
            <label className="flex items-center gap-2 text-sm font-semibold text-white cursor-pointer min-w-0">
              <input
                type="checkbox"
                data-testid="admin-ai-confluence-enabled"
                checked={config.confluenceEnabled}
                onChange={(e) => patchLocal("confluenceEnabled", e.target.checked)}
                className="shrink-0 rounded border-white/20 bg-slate-900"
              />
              <Plug className="h-4 w-4 shrink-0 text-cyan-300" />
              <span className="truncate">5. Confluence</span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  config.confluenceEnabled
                    ? "bg-emerald-500/20 text-emerald-200"
                    : "bg-white/[0.06] text-slate-400"
                }`}
              >
                {config.confluenceEnabled ? "Вкл" : "Выкл"}
              </span>
            </label>
            <button
              type="button"
              aria-label="Проверить Confluence"
              disabled={testing !== null || !config.confluenceBaseUrl.trim()}
              onClick={() => void handleTest("confluence")}
              className="h-8 rounded-lg border border-cyan-400/30 bg-cyan-500/15 px-3 text-xs text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40 cursor-pointer shrink-0 whitespace-nowrap"
            >
              {testing === "confluence" ? "Проверка..." : "Проверить"}
            </button>
          </div>

          <div
            className={`grid grid-cols-1 sm:grid-cols-2 gap-3 transition-opacity ${
              config.confluenceEnabled ? "opacity-100" : "opacity-65 hover:opacity-100"
            }`}
          >
            <Field label="Тип инстанса">
              <select
                value={config.confluenceDeployment}
                onChange={(e) =>
                  patchLocal("confluenceDeployment", e.target.value as AtlassianDeployment)
                }
                className={CONTROL_BASE}
              >
                <option value="server_dc">On-Premise Server / Data Center</option>
                <option value="cloud">Atlassian Cloud</option>
              </select>
            </Field>
            <Field label="Авторизация">
              <select
                value={config.confluenceAuthType}
                onChange={(e) =>
                  patchLocal("confluenceAuthType", e.target.value as AtlassianAuthType)
                }
                className={CONTROL_BASE}
              >
                <option value="pat">Personal Access Token (PAT)</option>
                <option value="basic">Basic (Логин + Пароль)</option>
                <option value="cloud_api_token">Cloud API Token (Email + Token)</option>
              </select>
            </Field>
            <Field label="Confluence Base URL" className="sm:col-span-2">
              <input
                type="text"
                data-testid="admin-ai-confluence-url"
                value={config.confluenceBaseUrl}
                onChange={(e) => patchLocal("confluenceBaseUrl", e.target.value)}
                placeholder="https://confluence.company.local или https://company.atlassian.net/wiki"
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Email / Логин">
              <input
                type="text"
                value={config.confluenceEmailOrUsername}
                onChange={(e) => patchLocal("confluenceEmailOrUsername", e.target.value)}
                className={CONTROL_BASE}
              />
            </Field>
            <Field
              label="PAT / API Token"
              badge={<SavedBadge saved={config.hasConfluenceToken} />}
            >
              <input
                type="password"
                value={confluenceToken}
                onChange={(e) => setConfluenceToken(e.target.value)}
                placeholder={config.hasConfluenceToken ? "••••••••" : "Токен"}
                className={CONTROL_BASE}
              />
            </Field>
            <Field label="Пространство по умолчанию (Space Key)" className="sm:col-span-2">
              <input
                type="text"
                value={config.confluenceDefaultSpaceKey}
                onChange={(e) => patchLocal("confluenceDefaultSpaceKey", e.target.value)}
                placeholder="ENG / DOCS"
                className={CONTROL_BASE}
              />
            </Field>
          </div>

          <label className="flex items-start gap-2 text-xs text-slate-300 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={config.confluenceAllowSelfSignedTls}
              onChange={(e) => patchLocal("confluenceAllowSelfSignedTls", e.target.checked)}
              className="mt-0.5 rounded border-white/20 bg-slate-900"
            />
            <span className="leading-snug">Разрешить самоподписанный TLS (корпоративный контур)</span>
          </label>
        </section>
      </div>

      {/* Section 5: Recent Tool Logs */}
      <section
        id="ai-sec-logs"
        className="scroll-mt-32 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-5 space-y-3 min-w-0"
      >
        <div className="flex items-center gap-2">
          <Wrench className="h-4 w-4 shrink-0 text-amber-300" />
          <h4 className="text-sm font-semibold text-white">
            Последние действия «Плюшкина» ({toolLogs.length})
          </h4>
        </div>
        {toolLogs.length === 0 ? (
          <p className="text-xs text-slate-400">
            Пока не было выполненных действий в Jira, Confluence или LSM.Comms.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2 pr-3">Время</th>
                  <th className="py-2 pr-3">Сервис</th>
                  <th className="py-2 pr-3">Инструмент</th>
                  <th className="py-2 pr-3">Результат</th>
                  <th className="py-2">Ссылка</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {toolLogs.slice(0, 20).map((log) => (
                  <tr key={log.id}>
                    <td className="py-2 pr-3 whitespace-nowrap text-slate-400">
                      {new Date(log.createdAt).toLocaleString("ru-RU")}
                    </td>
                    <td className="py-2 pr-3 uppercase font-medium text-slate-200 whitespace-nowrap">
                      {log.provider}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-slate-300 whitespace-nowrap">
                      {log.toolName}
                    </td>
                    <td className="py-2 pr-3 text-slate-200 break-words">
                      <span
                        className={`mr-1.5 inline-block h-2 w-2 rounded-full ${
                          log.status === "ok" ? "bg-emerald-400" : "bg-rose-400"
                        }`}
                      />
                      {log.summary}
                    </td>
                    <td className="py-2 whitespace-nowrap">
                      {isSafeHttpUrl(log.url) ? (
                        <a
                          href={log.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-sky-300 hover:underline"
                        >
                          Открыть
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ) : (
                        <span className="text-slate-500">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
