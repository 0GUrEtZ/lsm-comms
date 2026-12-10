import { useCallback, useEffect, useState } from "react";
import { isSafeHttpUrl } from "../lib/uiHelpers";
import {
  Activity,
  Bot,
  CheckCircle2,
  Cpu,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  Mic,
  Minus,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Sparkles,
  Unlink,
  Wrench,
} from "lucide-react";
import type {
  AgentPoolMode,
  AgentPoolStatusDTO,
  AgentToolExecutionDTO,
  AiAgentPublicConfigDTO,
  AtlassianAuthType,
  AtlassianDeployment,
  ClientSttMode,
  LlmProviderType,
  OAuthApiProtocol,
  OAuthProviderPreset,
  ServerSttEngine,
  TtsEngine,
  UpdateAiAgentConfigInput,
} from "@lsm/shared";
import { api, type OAuthPresetDTO } from "../api";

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

export function AdminAiConfigTab({ token, onNotice, onError }: AdminAiConfigTabProps) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [config, setConfig] = useState<AiAgentPublicConfigDTO | null>(null);
  const [presets, setPresets] = useState<OAuthPresetDTO[]>([]);
  const [toolLogs, setToolLogs] = useState<AgentToolExecutionDTO[]>([]);
  const [pool, setPool] = useState<AgentPoolStatusDTO | null>(null);
  const [poolScaling, setPoolScaling] = useState(false);
  const [modelProxyModels, setModelProxyModels] =
    useState<ModelProxyModelOption[]>(DEFAULT_MODELPROXY_MODELS);
  const [loadingMpModels, setLoadingMpModels] = useState(false);

  // Secret fields (empty = keep existing)
  const [llmApiKey, setLlmApiKey] = useState("");
  const [modelProxyApiKey, setModelProxyApiKey] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [serverSttApiKey, setServerSttApiKey] = useState("");
  const [ttsApiKey, setTtsApiKey] = useState("");
  const [jiraToken, setJiraToken] = useState("");
  const [confluenceToken, setConfluenceToken] = useState("");

  // Comma-separated inputs
  const [wakeWordsText, setWakeWordsText] = useState("");
  const [fallbackModelsText, setFallbackModelsText] = useState("");

  // OAuth manual paste / token exchange
  const [directOAuthToken, setDirectOAuthToken] = useState("");
  const [directOAuthRefresh, setDirectOAuthRefresh] = useState("");
  const [oauthLabel, setOauthLabel] = useState("");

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
      setConfig(cfgRes.config);
      setPresets(cfgRes.oauthPresets);
      setWakeWordsText(cfgRes.config.wakeWords.join(", "));
      setFallbackModelsText(cfgRes.config.llmFallbackModels.join(", "));
      setOauthLabel(cfgRes.config.oauthAccountLabel || "");
      setToolLogs(logsRes.logs);
      setPool(poolRes.pool);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Не удалось загрузить настройки ИИ-агента");
    } finally {
      setLoading(false);
    }
  }, [onError, token]);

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
    const onMessage = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      if (ev.data && typeof ev.data === "object" && ev.data.type === "lsm:ai-oauth-connected") {
        onNotice("OAuth-подписка успешно подключена!");
        void loadAll();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [loadAll, onNotice]);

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

      const payload: UpdateAiAgentConfigInput = {
        agentName: config.agentName,
        wakeWords: wakeWords.length > 0 ? wakeWords : ["плюшкин"],
        heartbeatIntervalSec: Number(config.heartbeatIntervalSec),
        proactiveConfidenceThreshold: Number(config.proactiveConfidenceThreshold),
        silenceWaitMs: Number(config.silenceWaitMs),
        maxSilenceWaitMs: Number(config.maxSilenceWaitMs),
        postProcessOnlyIfRecorded: config.postProcessOnlyIfRecorded,
        systemPromptExtra: config.systemPromptExtra,

        llmProvider: config.llmProvider,
        llmBaseUrl: config.llmBaseUrl,
        llmModel: config.llmModel,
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
      setConfig(res.config);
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
              llmModel: config.llmModel,
              apiKey:
                config.llmProvider === "modelproxy"
                  ? modelProxyApiKey.trim() || undefined
                  : llmApiKey.trim() || undefined,
            })
          : kind === "jira"
            ? await api.testAdminAiJira(token)
            : await api.testAdminAiConfluence(token);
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

  return (
    <div data-testid="admin-ai-config-tab" className="space-y-6">
      {/* Header action bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-violet-500/25 bg-violet-500/[0.06] p-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-violet-500/25 text-violet-200">
            <Bot className="h-5 w-5" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-white">
              ИИ-агент «{config.agentName}» — LLM-роутер, речь и инструменты
            </h3>
            <p className="text-xs text-slate-400">
              Универсальный API, OpenRouter, ModelProxy, OAuth-подписки, локальные STT/TTS, Jira &amp; Confluence
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-200 hover:bg-white/10 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Обновить
          </button>
          <button
            type="button"
            data-testid="admin-ai-save-btn"
            disabled={saving}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            Сохранить настройки
          </button>
        </div>
      </div>

      {/* Section 0: Dynamic Worker Pool & Autoscaling */}
      <section
        data-testid="admin-ai-pool-section"
        className="rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.04] p-4 space-y-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-emerald-300" />
            <h4 className="text-sm font-semibold text-white">
              Пул воркеров «Плюшкина» и динамическое масштабирование
            </h4>
            {pool?.available ? (
              <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-medium text-emerald-200">
                Онлайн · {pool.activeWorkers} ворк. · {pool.totalMemoryRssMb} МБ RAM
              </span>
            ) : (
              <span className="rounded-full bg-rose-500/20 px-2 py-0.5 text-[10px] font-medium text-rose-200">
                Оффлайн {pool?.error ? `(${pool.error})` : ""}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="admin-ai-pool-scale-down"
              disabled={poolScaling || !pool?.available || pool.activeWorkers <= pool.minWorkers}
              onClick={() => void handleScalePool("scale_down")}
              className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40 cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
              -1 воркер
            </button>
            <button
              type="button"
              data-testid="admin-ai-pool-scale-up"
              disabled={poolScaling || !pool?.available || pool.activeWorkers >= pool.maxWorkers}
              onClick={() => void handleScalePool("scale_up")}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-400/35 bg-emerald-500/20 px-2.5 py-1.5 text-xs font-medium text-emerald-100 hover:bg-emerald-500/30 disabled:opacity-40 cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              +1 Плюшкин
            </button>
          </div>
        </div>

        {/* Live metrics strip */}
        {pool?.available && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div className="rounded-xl border border-white/10 bg-black/25 p-3">
              <div className="text-[11px] text-slate-400">Активных воркеров</div>
              <div data-testid="admin-ai-pool-workers-count" className="mt-1 text-lg font-bold text-white">
                {pool.activeWorkers}{" "}
                <span className="text-xs font-normal text-slate-400">/ {pool.maxWorkers} макс</span>
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-black/25 p-3">
              <div className="text-[11px] text-slate-400">Параллельных встреч</div>
              <div data-testid="admin-ai-pool-sessions-count" className="mt-1 text-lg font-bold text-violet-200">
                {pool.totalActiveSessions}{" "}
                <span className="text-xs font-normal text-slate-400">/ {pool.totalCapacity} слотов</span>
              </div>
            </div>
            <div className="rounded-xl border border-white/10 bg-black/25 p-3">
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
            <div className="rounded-xl border border-white/10 bg-black/25 p-3">
              <div className="text-[11px] text-slate-400">Память / Постобработка</div>
              <div className="mt-1 text-sm font-semibold text-sky-200 flex items-center gap-1.5">
                <Cpu className="h-4 w-4" />
                {pool.totalMemoryRssMb} МБ · {pool.activePostProcessJobs} STT
              </div>
            </div>
          </div>
        )}

        {/* Autoscaling policy settings */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Режим масштабирования</span>
            <select
              data-testid="admin-ai-pool-mode"
              value={config.poolMode}
              onChange={(e) => patchLocal("poolMode", e.target.value as AgentPoolMode)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            >
              <option value="auto">Авто под загрузку (Autoscaling)</option>
              <option value="manual">Ручное (фиксированное число)</option>
            </select>
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Мин. воркеров (1–16)</span>
            <input
              type="number"
              min={1}
              max={16}
              value={config.poolMinWorkers}
              onChange={(e) => patchLocal("poolMinWorkers", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Макс. воркеров (1–32)</span>
            <input
              type="number"
              min={1}
              max={32}
              value={config.poolMaxWorkers}
              onChange={(e) => patchLocal("poolMaxWorkers", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Встреч на 1 воркера</span>
            <input
              type="number"
              min={1}
              max={20}
              value={config.poolMaxSessionsPerWorker}
              onChange={(e) => patchLocal("poolMaxSessionsPerWorker", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Порог авто-роста (%)</span>
            <input
              type="number"
              min={30}
              max={100}
              value={config.poolScaleUpUtilizationPct}
              onChange={(e) => patchLocal("poolScaleUpUtilizationPct", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Простой до сжатия (сек)</span>
            <input
              type="number"
              min={15}
              max={3600}
              value={config.poolScaleDownIdleSec}
              onChange={(e) => patchLocal("poolScaleDownIdleSec", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Целевое число (manual)</span>
            <input
              type="number"
              min={1}
              max={32}
              value={config.poolDesiredWorkers}
              onChange={(e) => patchLocal("poolDesiredWorkers", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Лимит параллельных STT-записей</span>
            <input
              type="number"
              min={1}
              max={8}
              value={config.poolMaxConcurrentPostProcess}
              onChange={(e) => patchLocal("poolMaxConcurrentPostProcess", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
        </div>

        {/* Live Workers Table */}
        {pool?.workers && pool.workers.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-slate-300">
              Запущенные экземпляры «Плюшкина» ({pool.workers.length})
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {pool.workers.map((w) => (
                <div
                  key={w.workerId}
                  data-testid={`admin-ai-worker-${w.workerId}`}
                  className="rounded-xl border border-white/10 bg-slate-900/70 p-3 text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-white">{w.workerId}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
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
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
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
          <div className="space-y-1 pt-1 border-t border-white/10">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400">
              <Activity className="h-3.5 w-3.5" />
              События масштабирования
            </div>
            <div className="space-y-1 max-h-28 overflow-y-auto text-[11px]">
              {pool.recentEvents.slice(0, 6).map((ev, idx) => (
                <div key={`${ev.timestamp}-${idx}`} className="flex items-center gap-2 text-slate-300">
                  <span className="font-mono text-[10px] text-slate-500">
                    {new Date(ev.timestamp).toLocaleTimeString("ru-RU")}
                  </span>
                  <span className="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-mono text-emerald-200">
                    {ev.fromWorkers}→{ev.toWorkers}
                  </span>
                  <span className="truncate">{ev.reason}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Section 1: LLM Router */}
      <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-violet-300" />
            <h4 className="text-sm font-semibold text-white">1. LLM-провайдер и маршрутизация</h4>
          </div>
          <button
            type="button"
            data-testid="admin-ai-test-llm-btn"
            disabled={testing !== null}
            onClick={() => void handleTest("llm")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-400/30 bg-violet-500/15 px-3 py-1.5 text-xs text-violet-100 hover:bg-violet-500/25 disabled:opacity-50 cursor-pointer"
          >
            {testing === "llm" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
            Проверить LLM
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Провайдер LLM</span>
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
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            >
              {LLM_PROVIDER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {config.llmProvider === "modelproxy" ? (
            <>
              <div className="space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-slate-300">Модель ModelProxy</span>
                  <button
                    type="button"
                    data-testid="admin-ai-modelproxy-refresh-models"
                    disabled={loadingMpModels || (!modelProxyApiKey.trim() && !config.hasModelProxyApiKey)}
                    onClick={() => void handleLoadModelProxyModels()}
                    className="inline-flex items-center gap-1 text-[11px] text-sky-300 hover:text-sky-200 disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${loadingMpModels ? "animate-spin" : ""}`} />
                    Обновить список по ключу
                  </button>
                </div>
                <select
                  data-testid="admin-ai-llm-model"
                  value={config.llmModel}
                  onChange={(e) => patchLocal("llmModel", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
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
              </div>

              <label className="space-y-1 text-xs md:col-span-2">
                <span className="text-slate-300">
                  API-ключ ModelProxy{" "}
                  {config.hasModelProxyApiKey
                    ? "(сохранён в БД, оставьте пустым чтобы не менять)"
                    : "(получить на modelproxy.org)"}
                </span>
                <input
                  type="password"
                  data-testid="admin-ai-modelproxy-key"
                  value={modelProxyApiKey}
                  onChange={(e) => setModelProxyApiKey(e.target.value)}
                  placeholder={config.hasModelProxyApiKey ? "••••••••••••" : "mp-..."}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
                <span className="block text-[11px] text-slate-400">
                  Endpoint настроен автоматически по гайду ModelProxy: <code>https://api.modelproxy.org/v1</code>
                </span>
              </label>
            </>
          ) : (
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Основная модель</span>
              <input
                type="text"
                data-testid="admin-ai-llm-model"
                value={config.llmModel}
                onChange={(e) => patchLocal("llmModel", e.target.value)}
                placeholder="qwen2.5:7b / openai/gpt-4o-mini / claude-sonnet-4-20250514"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
          )}

          {config.llmProvider !== "modelproxy" &&
            config.llmProvider !== "oauth_subscription" &&
            config.llmProvider !== "local_heuristic" && (
              <>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300">Base URL</span>
                  <input
                    type="text"
                    value={config.llmBaseUrl}
                    onChange={(e) => patchLocal("llmBaseUrl", e.target.value)}
                    placeholder="http://localhost:11434/v1 или https://openrouter.ai/api/v1"
                    className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                  />
                </label>
                <label className="space-y-1 text-xs">
                  <span className="text-slate-300">
                    API Key {config.hasLlmApiKey ? "(сохранён, оставьте пустым чтобы не менять)" : ""}
                  </span>
                  <input
                    type="password"
                    value={llmApiKey}
                    onChange={(e) => setLlmApiKey(e.target.value)}
                    placeholder={config.hasLlmApiKey ? "••••••••••••" : "sk-... / or-..."}
                    className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                  />
                </label>
              </>
            )}

          {config.llmProvider === "openrouter" && (
            <>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">OpenRouter Site URL (HTTP-Referer)</span>
                <input
                  type="text"
                  value={config.openRouterSiteUrl}
                  onChange={(e) => patchLocal("openRouterSiteUrl", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">OpenRouter App Name (X-Title)</span>
                <input
                  type="text"
                  value={config.openRouterAppName}
                  onChange={(e) => patchLocal("openRouterAppName", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
            </>
          )}

          {config.llmProvider !== "modelproxy" && (
            <label className="space-y-1 text-xs md:col-span-2">
              <span className="text-slate-300">Fallback-модели (через запятую, при сбое основной)</span>
              <input
                type="text"
                value={fallbackModelsText}
                onChange={(e) => setFallbackModelsText(e.target.value)}
                placeholder="gpt-4o-mini, anthropic/claude-3.5-haiku, qwen2.5:7b"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
          )}
        </div>

        {/* OAuth 2.0 Subscription Block */}
        {config.llmProvider === "oauth_subscription" && (
          <div className="rounded-xl border border-sky-400/25 bg-sky-500/[0.06] p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-sky-200">
                <KeyRound className="h-4 w-4" />
                OAuth 2.0 подписка провайдера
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
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleStartOAuth()}
                  className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs text-white hover:bg-sky-500 cursor-pointer"
                >
                  <Link2 className="h-3.5 w-3.5" />
                  Войти через OAuth (PKCE)
                </button>
                {config.oauthConnected && (
                  <button
                    type="button"
                    onClick={() => void handleDisconnectOAuth()}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-400/30 bg-rose-500/15 px-2.5 py-1.5 text-xs text-rose-200 hover:bg-rose-500/25 cursor-pointer"
                  >
                    <Unlink className="h-3.5 w-3.5" />
                    Отключить
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Пресет OAuth-провайдера</span>
                <select
                  value={config.oauthPreset}
                  onChange={(e) => handleSelectOAuthPreset(e.target.value as OAuthProviderPreset)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Протокол API после OAuth</span>
                <select
                  value={config.oauthApiProtocol}
                  onChange={(e) => patchLocal("oauthApiProtocol", e.target.value as OAuthApiProtocol)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                >
                  <option value="openai">OpenAI-compatible (/chat/completions)</option>
                  <option value="anthropic">Anthropic (/messages)</option>
                  <option value="gemini">Google Gemini (:generateContent)</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Authorize URL</span>
                <input
                  type="text"
                  value={config.oauthAuthorizeUrl}
                  onChange={(e) => patchLocal("oauthAuthorizeUrl", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Token URL</span>
                <input
                  type="text"
                  value={config.oauthTokenUrl}
                  onChange={(e) => patchLocal("oauthTokenUrl", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">API Base URL</span>
                <input
                  type="text"
                  value={config.oauthApiBaseUrl}
                  onChange={(e) => patchLocal("oauthApiBaseUrl", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Client ID</span>
                <input
                  type="text"
                  value={config.oauthClientId}
                  onChange={(e) => patchLocal("oauthClientId", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">
                  Client Secret {config.hasOauthClientSecret ? "(сохранён)" : "(опционально для PKCE)"}
                </span>
                <input
                  type="password"
                  value={oauthClientSecret}
                  onChange={(e) => setOauthClientSecret(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Scopes</span>
                <input
                  type="text"
                  value={config.oauthScopes}
                  onChange={(e) => patchLocal("oauthScopes", e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
            </div>

            {/* Direct OAuth Token Paste (CLI / headless / air-gap support) */}
            <div className="border-t border-white/10 pt-3 grid grid-cols-1 md:grid-cols-3 gap-2 items-end">
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Или вставить OAuth Access Token вручную</span>
                <input
                  type="password"
                  value={directOAuthToken}
                  onChange={(e) => setDirectOAuthToken(e.target.value)}
                  placeholder="eyJ... / oauth_token"
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="text-slate-300">Refresh Token (опционально)</span>
                <input
                  type="password"
                  value={directOAuthRefresh}
                  onChange={(e) => setDirectOAuthRefresh(e.target.value)}
                  placeholder="refresh_token"
                  className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
                />
              </label>
              <button
                type="button"
                disabled={!directOAuthToken.trim()}
                onClick={() => void handleSaveDirectOAuth()}
                className="rounded-xl border border-sky-400/35 bg-sky-500/20 px-3 py-2 text-xs font-medium text-sky-100 hover:bg-sky-500/30 disabled:opacity-40 cursor-pointer"
              >
                Сохранить OAuth-токен
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Section 2: Behavior, Wake-Word, Heartbeat, STT & Local TTS */}
      <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 space-y-4">
        <div className="flex items-center gap-2">
          <Mic className="h-4 w-4 text-emerald-300" />
          <h4 className="text-sm font-semibold text-white">
            2. Поведение «Плюшкина», локализация STT, Heartbeat и локальный TTS
          </h4>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Имя бота</span>
            <input
              type="text"
              value={config.agentName}
              onChange={(e) => patchLocal("agentName", e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs md:col-span-2">
            <span className="text-slate-300">Ключевые слова активации (Wake-Words, через запятую)</span>
            <input
              type="text"
              value={wakeWordsText}
              onChange={(e) => setWakeWordsText(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Интервал Heartbeat (сек, 10–120)</span>
            <input
              type="number"
              min={10}
              max={120}
              value={config.heartbeatIntervalSec}
              onChange={(e) => patchLocal("heartbeatIntervalSec", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Порог проактивности (0.3–1.0)</span>
            <input
              type="number"
              step={0.05}
              min={0.3}
              max={1}
              value={config.proactiveConfidenceThreshold}
              onChange={(e) => patchLocal("proactiveConfidenceThreshold", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Пауза тишины до речи (мс)</span>
            <input
              type="number"
              min={400}
              max={10000}
              value={config.silenceWaitMs}
              onChange={(e) => patchLocal("silenceWaitMs", Number(e.target.value))}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Клиентский STT по умолчанию</span>
            <select
              value={config.clientSttDefault}
              onChange={(e) => patchLocal("clientSttDefault", e.target.value as ClientSttMode)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            >
              <option value="auto">Авто (разгрузка бэкенда)</option>
              <option value="web_speech">Браузерный SpeechRecognition</option>
              <option value="whisper_local">Локальный Whisper ONNX (браузер)</option>
              <option value="off">Выключен по умолчанию</option>
            </select>
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Серверный STT (для постобработки записей)</span>
            <select
              value={config.serverSttEngine}
              onChange={(e) => patchLocal("serverSttEngine", e.target.value as ServerSttEngine)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            >
              <option value="auto">Авто (whisper.cpp → Whisper API)</option>
              <option value="whisper_cpp">Локальный whisper.cpp CLI</option>
              <option value="openai_compatible">Локальный Whisper API (faster-whisper / speaches)</option>
              <option value="none">Отключён (только клиентский транскрипт)</option>
            </select>
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Локальный синтезатор голоса (TTS)</span>
            <select
              value={config.ttsEngine}
              onChange={(e) => patchLocal("ttsEngine", e.target.value as TtsEngine)}
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            >
              <option value="auto">Авто (Piper → Local TTS API → Браузер)</option>
              <option value="piper">Piper TTS (локальный ONNX, ~60 МБ RAM)</option>
              <option value="openai_compatible">Локальный TTS API (Kokoro / Silero)</option>
              <option value="system_os">Системный TTS хоста (say / espeak-ng)</option>
              <option value="client_browser">Клиентский TTS (SpeechSynthesis)</option>
            </select>
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Путь к модели Piper (.onnx)</span>
            <input
              type="text"
              value={config.piperModelPath}
              onChange={(e) => patchLocal("piperModelPath", e.target.value)}
              placeholder="/models/piper/ru_RU-dmitri-medium.onnx"
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">URL локального Whisper API (опц.)</span>
            <input
              type="text"
              value={config.serverSttUrl}
              onChange={(e) => patchLocal("serverSttUrl", e.target.value)}
              placeholder="http://whisper:8000/v1"
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>

          <label className="space-y-1 text-xs">
            <span className="text-slate-300">Путь к модели whisper.cpp (.bin)</span>
            <input
              type="text"
              value={config.whisperCppModelPath}
              onChange={(e) => patchLocal("whisperCppModelPath", e.target.value)}
              placeholder="/models/whisper/ggml-base.bin"
              className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
          <input
            type="checkbox"
            checked={config.postProcessOnlyIfRecorded}
            onChange={(e) => patchLocal("postProcessOnlyIfRecorded", e.target.checked)}
            className="rounded border-white/20 bg-slate-900"
          />
          <span>
            В режиме «Постобработка» формировать нейро-саммари только если была включена запись встречи
          </span>
        </label>
      </section>

      {/* Section 3: Jira & Confluence */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Jira */}
        <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-sm font-semibold text-white cursor-pointer">
              <input
                type="checkbox"
                data-testid="admin-ai-jira-enabled"
                checked={config.jiraEnabled}
                onChange={(e) => patchLocal("jiraEnabled", e.target.checked)}
              />
              <span>3. Интеграция Jira</span>
            </label>
            <button
              type="button"
              disabled={testing !== null || !config.jiraBaseUrl}
              onClick={() => void handleTest("jira")}
              className="rounded-lg border border-blue-400/30 bg-blue-500/15 px-2.5 py-1 text-xs text-blue-200 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer"
            >
              {testing === "jira" ? "Проверка..." : "Проверить Jira"}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Тип инстанса</span>
              <select
                value={config.jiraDeployment}
                onChange={(e) => patchLocal("jiraDeployment", e.target.value as AtlassianDeployment)}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-2.5 py-2 text-xs text-white"
              >
                <option value="server_dc">On-Premise Server / Data Center</option>
                <option value="cloud">Atlassian Cloud</option>
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Авторизация</span>
              <select
                value={config.jiraAuthType}
                onChange={(e) => patchLocal("jiraAuthType", e.target.value as AtlassianAuthType)}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-2.5 py-2 text-xs text-white"
              >
                <option value="pat">Personal Access Token (PAT)</option>
                <option value="basic">Basic (Логин + Пароль)</option>
                <option value="cloud_api_token">Cloud API Token (Email + Token)</option>
              </select>
            </label>
            <label className="space-y-1 text-xs col-span-2">
              <span className="text-slate-300">Jira Base URL</span>
              <input
                type="text"
                data-testid="admin-ai-jira-url"
                value={config.jiraBaseUrl}
                onChange={(e) => patchLocal("jiraBaseUrl", e.target.value)}
                placeholder="https://jira.company.local или https://company.atlassian.net"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Email / Логин</span>
              <input
                type="text"
                value={config.jiraEmailOrUsername}
                onChange={(e) => patchLocal("jiraEmailOrUsername", e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">
                PAT / API Token {config.hasJiraToken ? "(сохранён)" : ""}
              </span>
              <input
                type="password"
                value={jiraToken}
                onChange={(e) => setJiraToken(e.target.value)}
                placeholder={config.hasJiraToken ? "••••••••" : "Токен"}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Проект по умолчанию</span>
              <input
                type="text"
                value={config.jiraDefaultProjectKey}
                onChange={(e) => patchLocal("jiraDefaultProjectKey", e.target.value)}
                placeholder="DEV / OPS"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Тип задачи</span>
              <input
                type="text"
                value={config.jiraDefaultIssueType}
                onChange={(e) => patchLocal("jiraDefaultIssueType", e.target.value)}
                placeholder="Task"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={config.jiraAllowSelfSignedTls}
              onChange={(e) => patchLocal("jiraAllowSelfSignedTls", e.target.checked)}
            />
            <span>Разрешить самоподписанный TLS (корпоративный контур)</span>
          </label>
        </section>

        {/* Confluence */}
        <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-2 text-sm font-semibold text-white cursor-pointer">
              <input
                type="checkbox"
                data-testid="admin-ai-confluence-enabled"
                checked={config.confluenceEnabled}
                onChange={(e) => patchLocal("confluenceEnabled", e.target.checked)}
              />
              <span>4. Интеграция Confluence</span>
            </label>
            <button
              type="button"
              disabled={testing !== null || !config.confluenceBaseUrl}
              onClick={() => void handleTest("confluence")}
              className="rounded-lg border border-cyan-400/30 bg-cyan-500/15 px-2.5 py-1 text-xs text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-40 cursor-pointer"
            >
              {testing === "confluence" ? "Проверка..." : "Проверить Confluence"}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Тип инстанса</span>
              <select
                value={config.confluenceDeployment}
                onChange={(e) =>
                  patchLocal("confluenceDeployment", e.target.value as AtlassianDeployment)
                }
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-2.5 py-2 text-xs text-white"
              >
                <option value="server_dc">On-Premise Server / Data Center</option>
                <option value="cloud">Atlassian Cloud</option>
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Авторизация</span>
              <select
                value={config.confluenceAuthType}
                onChange={(e) =>
                  patchLocal("confluenceAuthType", e.target.value as AtlassianAuthType)
                }
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-2.5 py-2 text-xs text-white"
              >
                <option value="pat">Personal Access Token (PAT)</option>
                <option value="basic">Basic (Логин + Пароль)</option>
                <option value="cloud_api_token">Cloud API Token (Email + Token)</option>
              </select>
            </label>
            <label className="space-y-1 text-xs col-span-2">
              <span className="text-slate-300">Confluence Base URL</span>
              <input
                type="text"
                data-testid="admin-ai-confluence-url"
                value={config.confluenceBaseUrl}
                onChange={(e) => patchLocal("confluenceBaseUrl", e.target.value)}
                placeholder="https://confluence.company.local или https://company.atlassian.net/wiki"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">Email / Логин</span>
              <input
                type="text"
                value={config.confluenceEmailOrUsername}
                onChange={(e) => patchLocal("confluenceEmailOrUsername", e.target.value)}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-slate-300">
                PAT / API Token {config.hasConfluenceToken ? "(сохранён)" : ""}
              </span>
              <input
                type="password"
                value={confluenceToken}
                onChange={(e) => setConfluenceToken(e.target.value)}
                placeholder={config.hasConfluenceToken ? "••••••••" : "Токен"}
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
            <label className="space-y-1 text-xs col-span-2">
              <span className="text-slate-300">Пространство по умолчанию (Space Key)</span>
              <input
                type="text"
                value={config.confluenceDefaultSpaceKey}
                onChange={(e) => patchLocal("confluenceDefaultSpaceKey", e.target.value)}
                placeholder="ENG / DOCS"
                className="w-full rounded-xl border border-white/10 bg-slate-900 px-3 py-2 text-xs text-white"
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={config.confluenceAllowSelfSignedTls}
              onChange={(e) => patchLocal("confluenceAllowSelfSignedTls", e.target.checked)}
            />
            <span>Разрешить самоподписанный TLS (корпоративный контур)</span>
          </label>
        </section>
      </div>

      {/* Section 4: Recent Tool Logs */}
      <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Wrench className="h-4 w-4 text-amber-300" />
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
                    <td className="py-2 pr-3 uppercase font-medium text-slate-200">{log.provider}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-slate-300">{log.toolName}</td>
                    <td className="py-2 pr-3 text-slate-200">
                      <span
                        className={`mr-1.5 inline-block h-2 w-2 rounded-full ${
                          log.status === "ok" ? "bg-emerald-400" : "bg-rose-400"
                        }`}
                      />
                      {log.summary}
                    </td>
                    <td className="py-2">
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
