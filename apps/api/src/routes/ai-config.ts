import https from "node:https";
import type { FastifyInstance } from "fastify";
import { desc, eq } from "drizzle-orm";
import {
  aiUsageRangeSchema,
  atlassianAuthTypeSchema,
  atlassianDeploymentSchema,
  llmProviderTypeSchema,
  oauthApiProtocolSchema,
  oauthExchangeSchema,
  oauthProviderPresetSchema,
  scaleAgentPoolSchema,
  updateAiAgentConfigSchema,
  type AgentPoolStatusDTO,
  type AgentToolExecutionDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { aiAgents, aiAgentToolLogs } from "../db/schema.js";
import { env } from "../env.js";
import {
  OAUTH_PROVIDER_PRESETS,
  clearOAuthTokens,
  consumeOAuthPkceSession,
  createOAuthPkceStart,
  getPublicAiConfig,
  getRuntimeAiConfig,
  saveOAuthTokens,
  updateAiConfig,
} from "../services/ai-config.js";
import { clearAiUsageStats, getAiUsageStats } from "../services/ai-usage.js";
import { recordAuditLog } from "../services/audit.js";
import { validateOutboundUrl } from "../services/url-guard.js";
import { requireUser } from "./auth.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isMaskedSecret(val: string | null | undefined): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return /^[•*]+$/.test(trimmed);
}

function pickSecretOverride(
  incoming: string | null | undefined,
  saved: string | null,
): string | null {
  if (incoming === undefined || incoming === null || isMaskedSecret(incoming)) {
    return saved;
  }
  return incoming.trim();
}

function pickStringOverride(incoming: string | null | undefined, saved: string): string {
  if (incoming === undefined || incoming === null) return saved;
  const trimmed = incoming.trim();
  return trimmed.length > 0 ? trimmed : saved;
}

function buildAtlassianAuthHeaders(
  authType: string,
  emailOrUsername: string,
  token: string | null,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (authType === "pat" && token) {
    headers.authorization = `Bearer ${token}`;
  } else if (emailOrUsername && token) {
    headers.authorization = `Basic ${Buffer.from(`${emailOrUsername}:${token}`).toString("base64")}`;
  }
  return headers;
}

function resolveAllowedOpenerOrigin(rawOrigin: string | undefined): string {
  const webOrigin = new URL(env.WEB_URL).origin;
  if (!rawOrigin) return webOrigin;
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.origin === webOrigin) return parsed.origin;
    if (
      process.env.NODE_ENV !== "production" &&
      /^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?$/i.test(parsed.origin)
    ) {
      return parsed.origin;
    }
  } catch {
    // Fallback to configured WEB_URL
  }
  return webOrigin;
}

async function fetchWithOptionalInsecureTls(
  url: string,
  init: RequestInit,
  allowSelfSignedTls: boolean,
): Promise<Response> {
  if (!allowSelfSignedTls || !url.startsWith("https://")) {
    return fetch(url, init);
  }
  if (init.signal?.aborted) {
    throw init.signal.reason instanceof Error
      ? init.signal.reason
      : new Error("Request aborted");
  }
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(url);
    const reqHeaders: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        reqHeaders[k] = v;
      });
    }
    const req = https.request(
      parsed,
      {
        method: init.method ?? "GET",
        headers: reqHeaders,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else if (typeof v === "string") {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 500;
          const isNullBodyStatus = status === 204 || status === 205 || status === 304;
          resolve(
            new Response(isNullBodyStatus ? null : Buffer.concat(chunks), {
              status,
              statusText: res.statusMessage ?? "",
              headers: responseHeaders,
            }),
          );
        });
        res.on("error", reject);
      },
    );

    req.on("error", reject);

    const onAbort = () => {
      req.destroy(init.signal?.reason instanceof Error ? init.signal.reason : new Error("Request aborted"));
    };
    if (init.signal) {
      init.signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => init.signal?.removeEventListener("abort", onAbort));
    }

    if (typeof init.body === "string" || init.body instanceof Uint8Array) {
      req.write(init.body);
    }
    req.end();
  });
}

export async function resolvePlushkinControl(): Promise<{ baseUrl: string; secret: string } | null> {
  const [agent] = await db
    .select({
      webhookUrl: aiAgents.webhookUrl,
      webhookSecret: aiAgents.webhookSecret,
      enabled: aiAgents.enabled,
    })
    .from(aiAgents)
    .where(eq(aiAgents.slug, "plushkin"))
    .limit(1);

  if (agent && agent.enabled) {
    const baseUrl = agent.webhookUrl.replace(/\/v1\/lsm-hook\/?$/, "").replace(/\/+$/, "");
    return { baseUrl, secret: agent.webhookSecret };
  }

  if (env.PLUSHKIN_WEBHOOK_URL && env.PLUSHKIN_WEBHOOK_SECRET) {
    return {
      baseUrl: env.PLUSHKIN_WEBHOOK_URL.replace(/\/v1\/lsm-hook\/?$/, "").replace(/\/+$/, ""),
      secret: env.PLUSHKIN_WEBHOOK_SECRET,
    };
  }
  return null;
}

async function notifyPlushkinReloadConfig(): Promise<void> {
  const ctrl = await resolvePlushkinControl();
  if (!ctrl) return;
  try {
    await fetch(`${ctrl.baseUrl}/pool/reload-config`, {
      method: "POST",
      headers: { "x-lsm-agent-secret": ctrl.secret },
      signal: AbortSignal.timeout(4_000),
    });
  } catch {
    // Non-fatal if ai-agent is temporarily offline
  }
}

export async function registerAiConfigRoutes(app: FastifyInstance): Promise<void> {
  // Публичные несекретные настройки клиентского STT и wake-word для участников встреч
  app.get("/api/v1/ai/client-settings", async (_request, reply) => {
    const cfg = await getPublicAiConfig();
    return reply.send({
      agentName: cfg.agentName,
      wakeWords: cfg.wakeWords,
      clientSttDefault:
        cfg.clientSttDefault === "whisper_local" ? "server_vad" : cfg.clientSttDefault,
      clientWhisperModel: cfg.clientWhisperModel,
      serverSttEngine: cfg.serverSttEngine,
      serverSttAvailable: cfg.serverSttEngine !== "none",
      heartbeatIntervalSec: cfg.heartbeatIntervalSec,
      silenceWaitMs: cfg.silenceWaitMs,
      ttsEngine: cfg.ttsEngine,
      ttsVoice: cfg.ttsVoice,
    });
  });

  // --- Администрирование конфигурации ИИ-агента «Плюшкин» ---

  app.get("/api/v1/admin/ai-config", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const config = await getPublicAiConfig();
    return reply.send({
      config,
      oauthPresets: OAUTH_PROVIDER_PRESETS,
    });
  });

  app.put("/api/v1/admin/ai-config", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const parsed = updateAiAgentConfigSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Некорректные параметры конфигурации ИИ-агента",
        details: parsed.error.flatten(),
      });
    }

    const urlFields = [
      ["llmBaseUrl", parsed.data.llmBaseUrl],
      ["modelProxyUrl", parsed.data.modelProxyUrl],
      ["oauthAuthorizeUrl", parsed.data.oauthAuthorizeUrl],
      ["oauthTokenUrl", parsed.data.oauthTokenUrl],
      ["oauthApiBaseUrl", parsed.data.oauthApiBaseUrl],
      ["serverSttUrl", parsed.data.serverSttUrl],
      ["ttsApiUrl", parsed.data.ttsApiUrl],
      ["jiraBaseUrl", parsed.data.jiraBaseUrl],
      ["confluenceBaseUrl", parsed.data.confluenceBaseUrl],
    ] as const;

    for (const [label, value] of urlFields) {
      if (value && value.trim().length > 0) {
        const check = await validateOutboundUrl(value.trim(), {
          requireHttps: false,
          allowPrivateNetwork: true,
        });
        if (!check.ok) {
          return reply.code(400).send({ error: `Недопустимый URL (${label}): ${check.error}` });
        }
      }
    }

    const updated = await updateAiConfig(parsed.data, auth.sub);
    void notifyPlushkinReloadConfig();

    void recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.ai_config_updated",
      targetType: "ai_agent_config",
      targetId: "default",
      summary: `Обновлены настройки ИИ-агента «${updated.agentName}» (LLM: ${updated.llmProvider}/${updated.llmModel})`,
      metadata: {
        llmProvider: updated.llmProvider,
        llmModel: updated.llmModel,
        jiraEnabled: updated.jiraEnabled,
        confluenceEnabled: updated.confluenceEnabled,
        ttsEngine: updated.ttsEngine,
        ttsVoice: updated.ttsVoice,
        clientSttDefault: updated.clientSttDefault,
      },
      ipAddress: request.ip,
    });

    return reply.send({ config: updated });
  });

  // OAuth 2.0 + PKCE старт для подписки любого LLM-провайдера
  app.post("/api/v1/admin/ai-config/oauth/start", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const runtime = await getRuntimeAiConfig();
    const preset = OAUTH_PROVIDER_PRESETS.find((p) => p.id === runtime.oauthPreset);
    const authorizeUrl = runtime.oauthAuthorizeUrl || preset?.authorizeUrl || "";
    if (!authorizeUrl) {
      return reply.code(400).send({
        error: "Сначала укажите OAuth Authorize URL или выберите пресет провайдера",
      });
    }

    const redirectUri = `${env.API_PUBLIC_URL.replace(/\/+$/, "")}/api/v1/admin/ai-config/oauth/callback`;
    const openerOrigin = resolveAllowedOpenerOrigin(request.headers.origin);
    const started = createOAuthPkceStart({
      authorizeUrl,
      clientId: runtime.oauthClientId,
      scopes: runtime.oauthScopes || preset?.defaultScopes || "",
      redirectUri,
      preset: runtime.oauthPreset,
      openerOrigin,
    });

    return reply.send(started);
  });

  // OAuth 2.0 callback (обменивает code на access/refresh token)
  app.get<{ Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    "/api/v1/admin/ai-config/oauth/callback",
    async (request, reply) => {
      const { code, state, error, error_description } = request.query;
      if (error) {
        return reply
          .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
          .type("text/html; charset=utf-8")
          .code(400)
          .send(
            `<!doctype html><html><body style="font-family:sans-serif;background:#0e1621;color:#fff;padding:24px"><h2>Ошибка OAuth авторизации</h2><p>${escapeHtml(String(error))}: ${escapeHtml(String(error_description ?? ""))}</p></body></html>`,
          );
      }
      if (!code || !state) {
        return reply
          .type("text/html; charset=utf-8")
          .code(400)
          .send(
            `<!doctype html><html><body style="font-family:sans-serif;background:#0e1621;color:#fff;padding:24px"><h2>Отсутствует code или state</h2></body></html>`,
          );
      }

      const pkce = consumeOAuthPkceSession(state);
      if (!pkce) {
        return reply
          .type("text/html; charset=utf-8")
          .code(400)
          .send(
            `<!doctype html><html><body style="font-family:sans-serif;background:#0e1621;color:#fff;padding:24px"><h2>Сессия OAuth истекла</h2><p>Запустите подключение OAuth повторно из Админ-панели.</p></body></html>`,
          );
      }

      const runtime = await getRuntimeAiConfig();
      const preset = OAUTH_PROVIDER_PRESETS.find((p) => p.id === runtime.oauthPreset);
      const tokenUrl = runtime.oauthTokenUrl || preset?.tokenUrl || "";
      if (!tokenUrl) {
        return reply.code(400).send({ error: "Не указан OAuth Token URL" });
      }

      try {
        let accessToken = "";
        let refreshToken: string | null = null;
        let expiresAt: Date | null = null;

        if (runtime.oauthPreset === "openrouter_oauth") {
          const res = await fetch(tokenUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              code,
              code_verifier: pkce.codeVerifier,
              code_challenge_method: "S256",
            }),
            signal: AbortSignal.timeout(15_000),
          });
          const data = (await res.json()) as { key?: string; error?: string };
          if (!res.ok || !data.key) {
            throw new Error(data.error || `HTTP ${res.status}`);
          }
          accessToken = data.key;
        } else {
          const body = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: pkce.redirectUri,
            code_verifier: pkce.codeVerifier,
          });
          if (runtime.oauthClientId) body.set("client_id", runtime.oauthClientId);
          if (runtime.oauthClientSecret) body.set("client_secret", runtime.oauthClientSecret);

          const res = await fetch(tokenUrl, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
            },
            body: body.toString(),
            signal: AbortSignal.timeout(15_000),
          });
          const data = (await res.json()) as {
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
            error_description?: string;
            error?: string;
          };
          if (!res.ok || !data.access_token) {
            throw new Error(data.error_description || data.error || `HTTP ${res.status}`);
          }
          accessToken = data.access_token;
          refreshToken = data.refresh_token ?? null;
          if (typeof data.expires_in === "number" && data.expires_in > 0) {
            expiresAt = new Date(Date.now() + data.expires_in * 1000);
          }
        }

        await saveOAuthTokens({
          accessToken,
          refreshToken,
          expiresAt,
        });

        const targetOrigin = pkce.openerOrigin || new URL(env.WEB_URL).origin;
        const safeTargetOriginJson = JSON.stringify(targetOrigin).replace(/</g, "\\u003c");
        return reply.type("text/html; charset=utf-8").send(
          `<!doctype html><html><body style="font-family:sans-serif;background:#0e1621;color:#e2e8f0;padding:32px;text-align:center">
            <h2 style="color:#34d399">OAuth подписка успешно подключена!</h2>
            <p>Токен зашифрован (AES-256-GCM) и сохранён в LSM.Comms. Это окно можно закрыть.</p>
            <script>
              (function () {
                var targetOrigin = ${safeTargetOriginJson};
                var payload = { type: "lsm:ai-oauth-connected", origin: window.location.origin };
                try {
                  if (window.opener) {
                    window.opener.postMessage(payload, targetOrigin);
                  }
                } catch {}
                setTimeout(function () { window.close(); }, 1200);
              })();
            </script>
          </body></html>`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "OAuth exchange failed";
        return reply
          .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
          .type("text/html; charset=utf-8")
          .code(502)
          .send(
            `<!doctype html><html><body style="font-family:sans-serif;background:#0e1621;color:#fda4af;padding:24px"><h2>Не удалось обменять OAuth-код</h2><p>${escapeHtml(msg)}</p></body></html>`,
          );
      }
    },
  );

  // Ручной обмен кода или прямая вставка OAuth-токена подписки (для CLI / headless / air-gap)
  app.post("/api/v1/admin/ai-config/oauth/exchange", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const parsed = oauthExchangeSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Некорректные данные OAuth", details: parsed.error.flatten() });
    }

    if (parsed.data.directAccessToken) {
      const expiresAt = parsed.data.expiresInSec
        ? new Date(Date.now() + parsed.data.expiresInSec * 1000)
        : null;
      const updated = await saveOAuthTokens({
        accessToken: parsed.data.directAccessToken,
        refreshToken: parsed.data.directRefreshToken ?? null,
        expiresAt,
        accountLabel: parsed.data.accountLabel,
        updatedById: auth.sub,
      });
      return reply.send({ ok: true, config: updated });
    }

    if (!parsed.data.code || !parsed.data.state) {
      return reply
        .code(400)
        .send({ error: "Укажите либо directAccessToken, либо пару code + state" });
    }

    const pkce = consumeOAuthPkceSession(parsed.data.state);
    if (!pkce) {
      return reply.code(400).send({ error: "PKCE state не найден или истёк" });
    }

    const runtime = await getRuntimeAiConfig();
    const preset = OAUTH_PROVIDER_PRESETS.find((p) => p.id === runtime.oauthPreset);
    const tokenUrl = runtime.oauthTokenUrl || preset?.tokenUrl || "";
    if (!tokenUrl) {
      return reply.code(400).send({ error: "Не указан OAuth Token URL" });
    }

    let accessToken = "";
    let refreshToken: string | null = null;
    let expiresAt: Date | null = null;

    if (runtime.oauthPreset === "openrouter_oauth") {
      const res = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          code: parsed.data.code,
          code_verifier: pkce.codeVerifier,
          code_challenge_method: "S256",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { key?: string; error?: string };
      if (!res.ok || !data.key) {
        return reply.code(502).send({
          error: data.error || `OpenRouter OAuth HTTP ${res.status}`,
        });
      }
      accessToken = data.key;
    } else {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: parsed.data.code,
        redirect_uri: pkce.redirectUri,
        code_verifier: pkce.codeVerifier,
      });
      if (runtime.oauthClientId) body.set("client_id", runtime.oauthClientId);
      if (runtime.oauthClientSecret) body.set("client_secret", runtime.oauthClientSecret);

      const res = await fetch(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !data.access_token) {
        return reply.code(502).send({
          error: data.error_description || data.error || `OAuth token endpoint HTTP ${res.status}`,
        });
      }
      accessToken = data.access_token;
      refreshToken = data.refresh_token ?? null;
      if (typeof data.expires_in === "number" && data.expires_in > 0) {
        expiresAt = new Date(Date.now() + data.expires_in * 1000);
      }
    }

    const updated = await saveOAuthTokens({
      accessToken,
      refreshToken,
      expiresAt,
      accountLabel: parsed.data.accountLabel,
      updatedById: auth.sub,
    });
    return reply.send({ ok: true, config: updated });
  });

  app.post("/api/v1/admin/ai-config/oauth/disconnect", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }
    const updated = await clearOAuthTokens(auth.sub);
    return reply.send({ ok: true, config: updated });
  });

  // Получение каталога моделей ModelProxy (живой GET /v1/models по ключу + актуальный встроенный список)
  app.post("/api/v1/admin/ai-config/modelproxy/models", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const body = (request.body ?? {}) as { apiKey?: string };
    const cfg = await getRuntimeAiConfig();
    const apiKey = body.apiKey?.trim() || cfg.modelProxyApiKey || cfg.llmApiKey;
    const rawUrl = (cfg.modelProxyUrl || "").trim();
    const baseUrl = (
      !rawUrl || rawUrl === "http://localhost:8090/v1"
        ? "https://api.modelproxy.org/v1"
        : rawUrl
    ).replace(/\/+$/, "");

    if (!apiKey) {
      return reply.code(400).send({
        ok: false,
        error: "Введите API-ключ ModelProxy (mp-...), чтобы загрузить список доступных моделей",
      });
    }

    try {
      const res = await fetch(`${baseUrl}/models`, {
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return reply.code(502).send({
          ok: false,
          error: `ModelProxy HTTP ${res.status}: ${text.slice(0, 200)}`,
        });
      }
      const data = (await res.json()) as {
        data?: Array<{ id?: string; owned_by?: string }>;
      };
      const models = (data.data ?? [])
        .filter((m) => typeof m.id === "string" && m.id.trim().length > 0)
        .map((m) => ({
          id: m.id!.trim(),
          name: m.id!.trim(),
          provider: m.owned_by || (m.id!.startsWith("claude") ? "Anthropic" : m.id!.startsWith("glm") ? "Z.AI" : "OpenAI"),
        }))
        .sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));

      return reply.send({ ok: true, models, source: "live" });
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "Не удалось загрузить модели ModelProxy",
      });
    }
  });

  // Проверка подключения LLM (поддерживает все 7 режимов: OpenAI-compat, OpenRouter, ModelProxy, OAuth, Anthropic, Gemini, local_heuristic)
  app.post("/api/v1/admin/ai-config/test-llm", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const body = (request.body ?? {}) as {
      llmProvider?: string;
      llmBaseUrl?: string;
      llmModel?: string;
      apiKey?: string;
      llmApiKey?: string;
      llmCustomHeaders?: Record<string, string>;
      openRouterSiteUrl?: string;
      openRouterAppName?: string;
      modelProxyUrl?: string;
      modelProxyApiKey?: string;
      oauthPreset?: string;
      oauthApiProtocol?: string;
      oauthApiBaseUrl?: string;
    };
    const cfg = await getRuntimeAiConfig();
    const parsedProvider = body.llmProvider
      ? llmProviderTypeSchema.safeParse(body.llmProvider)
      : null;
    const effectiveProvider = parsedProvider?.success ? parsedProvider.data : cfg.llmProvider;
    const effectiveModel = pickStringOverride(body.llmModel, cfg.llmModel);
    const effectiveLlmBaseUrl = pickStringOverride(body.llmBaseUrl, cfg.llmBaseUrl);
    const effectiveModelProxyUrl = pickStringOverride(body.modelProxyUrl, cfg.modelProxyUrl);
    const effectiveOAuthBaseUrl = pickStringOverride(body.oauthApiBaseUrl, cfg.oauthApiBaseUrl);
    const parsedOAuthPreset = body.oauthPreset
      ? oauthProviderPresetSchema.safeParse(body.oauthPreset)
      : null;
    const effectiveOAuthPreset = parsedOAuthPreset?.success
      ? parsedOAuthPreset.data
      : cfg.oauthPreset;
    const parsedOAuthProtocol = body.oauthApiProtocol
      ? oauthApiProtocolSchema.safeParse(body.oauthApiProtocol)
      : null;
    const effectiveOAuthProtocol = parsedOAuthProtocol?.success
      ? parsedOAuthProtocol.data
      : cfg.oauthApiProtocol;
    const effectiveHeaders =
      body.llmCustomHeaders && typeof body.llmCustomHeaders === "object"
        ? { ...cfg.llmCustomHeaders, ...body.llmCustomHeaders }
        : cfg.llmCustomHeaders;
    const effectiveOpenRouterSite = pickStringOverride(
      body.openRouterSiteUrl,
      cfg.openRouterSiteUrl,
    );
    const effectiveOpenRouterApp = pickStringOverride(
      body.openRouterAppName,
      cfg.openRouterAppName,
    );
    const incomingApiKey = body.apiKey !== undefined ? body.apiKey : body.llmApiKey;

    if (effectiveProvider === "local_heuristic") {
      return reply.send({
        ok: true,
        provider: "local_heuristic",
        model: "builtin-russian-heuristic-v1",
        detail: "Локальный эвристический режим активен (внешний LLM не требуется).",
      });
    }

    const validateUrlOrReply = async (rawUrl: string): Promise<boolean> => {
      const check = await validateOutboundUrl(rawUrl, {
        requireHttps: false,
        allowPrivateNetwork: true,
      });
      if (!check.ok) {
        await reply.code(400).send({ ok: false, error: `Недопустимый URL: ${check.error}` });
        return false;
      }
      return true;
    };

    try {
      if (effectiveProvider === "anthropic") {
        const key = pickSecretOverride(incomingApiKey, cfg.llmApiKey);
        if (!key) {
          return reply.code(400).send({ ok: false, error: "Не задан API-ключ Anthropic" });
        }
        const base = (effectiveLlmBaseUrl || "https://api.anthropic.com/v1").replace(/\/+$/, "");
        if (!(await validateUrlOrReply(base))) return;
        const res = await fetch(`${base}/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": key,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: effectiveModel || "claude-sonnet-4-20250514",
            max_tokens: 16,
            messages: [{ role: "user", content: "Ответь словом OK" }],
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return reply.code(502).send({ ok: false, error: `Anthropic HTTP ${res.status}: ${text.slice(0, 200)}` });
        }
        return reply.send({ ok: true, provider: "anthropic", model: effectiveModel, detail: "Anthropic API доступен" });
      }

      if (effectiveProvider === "gemini") {
        const key = pickSecretOverride(incomingApiKey, cfg.llmApiKey);
        if (!key) {
          return reply.code(400).send({ ok: false, error: "Не задан API-ключ Google Gemini" });
        }
        const base = (
          effectiveLlmBaseUrl || "https://generativelanguage.googleapis.com/v1beta"
        ).replace(/\/+$/, "");
        if (!(await validateUrlOrReply(base))) return;
        const model = effectiveModel || "gemini-2.5-flash";
        const res = await fetch(
          `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "OK" }] }],
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          return reply.code(502).send({ ok: false, error: `Gemini HTTP ${res.status}: ${text.slice(0, 200)}` });
        }
        return reply.send({ ok: true, provider: "gemini", model, detail: "Gemini API доступен" });
      }

      // OpenAI-compatible / OpenRouter / ModelProxy / OAuth Subscription
      let baseUrl = effectiveLlmBaseUrl;
      let token = pickSecretOverride(incomingApiKey, cfg.llmApiKey);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...effectiveHeaders,
      };

      if (effectiveProvider === "openrouter") {
        baseUrl = effectiveLlmBaseUrl || "https://openrouter.ai/api/v1";
        if (effectiveOpenRouterSite) headers["HTTP-Referer"] = effectiveOpenRouterSite;
        if (effectiveOpenRouterApp) headers["X-Title"] = effectiveOpenRouterApp;
      } else if (effectiveProvider === "modelproxy") {
        const rawMpUrl = effectiveModelProxyUrl.trim();
        baseUrl =
          !rawMpUrl || rawMpUrl === "http://localhost:8090/v1"
            ? "https://api.modelproxy.org/v1"
            : rawMpUrl;
        const incomingMpKey = body.modelProxyApiKey !== undefined ? body.modelProxyApiKey : incomingApiKey;
        token = pickSecretOverride(incomingMpKey, cfg.modelProxyApiKey) ?? cfg.llmApiKey;
        if (!token) {
          return reply.code(400).send({
            ok: false,
            error: "Укажите API-ключ ModelProxy (mp-...)",
          });
        }
      } else if (effectiveProvider === "oauth_subscription") {
        const preset = OAUTH_PROVIDER_PRESETS.find((p) => p.id === effectiveOAuthPreset);
        baseUrl = effectiveOAuthBaseUrl || preset?.apiBaseUrl || effectiveLlmBaseUrl;
        token = cfg.oauthAccessToken;
        if (!token) {
          return reply.code(400).send({
            ok: false,
            error: "OAuth-подписка не подключена (выполните авторизацию OAuth или вставьте токен)",
          });
        }
      }

      if (token) {
        headers.authorization = `Bearer ${token}`;
      }

      const normalizedBase = baseUrl.replace(/\/+$/, "");
      if (!(await validateUrlOrReply(normalizedBase))) return;
      const modelToSend =
        effectiveModel || (effectiveProvider === "modelproxy" ? "gpt-5.6-luna" : "gpt-4o-mini");
      const protocol =
        effectiveProvider === "oauth_subscription" ? effectiveOAuthProtocol : "openai";

      let res: Response;
      if (protocol === "anthropic") {
        const anthropicHeaders: Record<string, string> = {
          ...headers,
          "anthropic-version": "2023-06-01",
        };
        if (token && !anthropicHeaders["x-api-key"]) {
          anthropicHeaders["x-api-key"] = token;
        }
        res = await fetch(`${normalizedBase}/messages`, {
          method: "POST",
          headers: anthropicHeaders,
          body: JSON.stringify({
            model: modelToSend,
            max_tokens: 16,
            messages: [{ role: "user", content: "Reply with OK" }],
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } else if (protocol === "gemini") {
        res = await fetch(
          `${normalizedBase}/models/${encodeURIComponent(modelToSend)}:generateContent`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "Reply with OK" }] }],
              generationConfig: { maxOutputTokens: 16, temperature: 0 },
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );
      } else {
        res = await fetch(`${normalizedBase}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelToSend,
            max_tokens: 16,
            temperature: 0,
            messages: [{ role: "user", content: "Reply with OK" }],
          }),
          signal: AbortSignal.timeout(15_000),
        });
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return reply.code(502).send({
          ok: false,
          error: `${effectiveProvider} HTTP ${res.status}: ${text.slice(0, 240)}`,
        });
      }

      return reply.send({
        ok: true,
        provider: effectiveProvider,
        model: modelToSend,
        detail: `Успешный ответ от ${effectiveProvider} (${modelToSend})`,
      });
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "Ошибка соединения с LLM",
      });
    }
  });

  // Проверка подключения TTS (синтез тестовой фразы через локальный движок Плюшкина)
  app.post("/api/v1/admin/ai-config/test-tts", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const ctrl = await resolvePlushkinControl();
    if (!ctrl) {
      return reply.code(502).send({
        ok: false,
        error: "Сервис агента «Плюшкин» не зарегистрирован",
      });
    }

    const cfg = await getRuntimeAiConfig();
    const body = (request.body ?? {}) as {
      ttsEngine?: string;
      ttsVoice?: string;
      ttsSpeed?: number;
      ttsApiUrl?: string;
      ttsApiKey?: string;
      ttsModel?: string;
      piperModelPath?: string;
      text?: string;
    };

    try {
      const res = await fetch(`${ctrl.baseUrl}/tts/preview`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lsm-agent-secret": ctrl.secret,
        },
        body: JSON.stringify({
          ttsEngine: body.ttsEngine || cfg.ttsEngine,
          ttsVoice: body.ttsVoice || cfg.ttsVoice,
          ttsSpeed: typeof body.ttsSpeed === "number" ? body.ttsSpeed : cfg.ttsSpeed,
          ttsApiUrl: body.ttsApiUrl !== undefined ? body.ttsApiUrl : cfg.ttsApiUrl,
          ttsApiKey: body.ttsApiKey?.trim() || cfg.ttsApiKey,
          ttsModel: body.ttsModel || cfg.ttsModel,
          piperModelPath:
            body.piperModelPath !== undefined ? body.piperModelPath : cfg.piperModelPath,
          text:
            body.text?.trim() ||
            "Привет! Я Плюшкин. Голос настроен, задержки снижены, готов помочь на встрече.",
        }),
        signal: AbortSignal.timeout(45_000),
      });

      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        return reply.code(502).send({
          ok: false,
          error: (data.error as string) || `TTS preview HTTP ${res.status}`,
        });
      }
      return reply.send({
        ...data,
        voiceUsed: (data.voiceUsed as string | undefined) ?? (data.voice as string | undefined),
        spokenText: (data.spokenText as string | undefined) ?? (data.text as string | undefined),
      });
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "Сервис Плюшкина недоступен для проверки голоса",
      });
    }
  });

  // Проверка подключения серверного STT (GigaAM ONNX / OpenAI-compatible Whisper API / whisper.cpp)
  app.post("/api/v1/admin/ai-config/test-stt", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const ctrl = await resolvePlushkinControl();
    if (!ctrl) {
      return reply.code(502).send({
        ok: false,
        error: "Сервис агента «Плюшкин» не зарегистрирован",
      });
    }

    const cfg = await getRuntimeAiConfig();
    const body = (request.body ?? {}) as {
      serverSttEngine?: string;
      serverSttUrl?: string;
      serverSttApiKey?: string;
      serverSttModel?: string;
      whisperCppBinPath?: string;
      whisperCppModelPath?: string;
    };

    try {
      const res = await fetch(`${ctrl.baseUrl}/stt/test`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lsm-agent-secret": ctrl.secret,
        },
        body: JSON.stringify({
          serverSttEngine: body.serverSttEngine || cfg.serverSttEngine,
          serverSttUrl: body.serverSttUrl !== undefined ? body.serverSttUrl : cfg.serverSttUrl,
          serverSttApiKey: body.serverSttApiKey?.trim() || cfg.serverSttApiKey,
          serverSttModel: body.serverSttModel || cfg.serverSttModel,
          whisperCppBinPath:
            body.whisperCppBinPath !== undefined ? body.whisperCppBinPath : cfg.whisperCppBinPath,
          whisperCppModelPath:
            body.whisperCppModelPath !== undefined
              ? body.whisperCppModelPath
              : cfg.whisperCppModelPath,
        }),
        signal: AbortSignal.timeout(95_000),
      });

      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        return reply.code(502).send({
          ok: false,
          ...data,
          error: (data.error as string) || `STT test HTTP ${res.status}`,
        });
      }
      return reply.send(data);
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "Сервис Плюшкина недоступен для проверки серверного STT",
      });
    }
  });

  // Проверка подключения Jira (Server/DC и Cloud)
  app.post("/api/v1/admin/ai-config/test-jira", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const cfg = await getRuntimeAiConfig();
    const body = (request.body ?? {}) as {
      jiraDeployment?: string;
      jiraBaseUrl?: string;
      jiraAuthType?: string;
      jiraEmailOrUsername?: string;
      jiraToken?: string | null;
      jiraAllowSelfSignedTls?: boolean;
    };

    const parsedDeployment = body.jiraDeployment
      ? atlassianDeploymentSchema.safeParse(body.jiraDeployment)
      : null;
    const parsedAuthType = body.jiraAuthType
      ? atlassianAuthTypeSchema.safeParse(body.jiraAuthType)
      : null;

    const jiraBaseUrl = pickStringOverride(body.jiraBaseUrl, cfg.jiraBaseUrl);
    const jiraDeployment = parsedDeployment?.success ? parsedDeployment.data : cfg.jiraDeployment;
    const jiraAuthType = parsedAuthType?.success ? parsedAuthType.data : cfg.jiraAuthType;
    const jiraEmailOrUsername = pickStringOverride(
      body.jiraEmailOrUsername,
      cfg.jiraEmailOrUsername,
    );
    const jiraToken = pickSecretOverride(body.jiraToken, cfg.jiraToken);
    const jiraAllowSelfSignedTls =
      typeof body.jiraAllowSelfSignedTls === "boolean"
        ? body.jiraAllowSelfSignedTls
        : cfg.jiraAllowSelfSignedTls;

    if (!jiraBaseUrl) {
      return reply.code(400).send({ ok: false, error: "Не указан Jira Base URL" });
    }

    const urlCheck = await validateOutboundUrl(jiraBaseUrl, {
      requireHttps: false,
      allowPrivateNetwork: true,
    });
    if (!urlCheck.ok) {
      return reply.code(400).send({ ok: false, error: `Недопустимый Jira URL: ${urlCheck.error}` });
    }

    const base = jiraBaseUrl.replace(/\/+$/, "");
    const apiVersion = jiraDeployment === "cloud" ? "3" : "2";
    const headers = buildAtlassianAuthHeaders(jiraAuthType, jiraEmailOrUsername, jiraToken);

    try {
      const res = await fetchWithOptionalInsecureTls(
        `${base}/rest/api/${apiVersion}/myself`,
        { headers, signal: AbortSignal.timeout(12_000) },
        jiraAllowSelfSignedTls,
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return reply.code(502).send({ ok: false, error: `Jira HTTP ${res.status}: ${text.slice(0, 200)}` });
      }
      const data = (await res.json()) as { displayName?: string; name?: string; emailAddress?: string };
      return reply.send({
        ok: true,
        deployment: jiraDeployment,
        account: data.displayName || data.name || data.emailAddress || "Jira User",
        detail: `Подключено к Jira (${jiraDeployment}) как ${data.displayName || data.name || "OK"}`,
      });
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "Не удалось подключиться к Jira",
      });
    }
  });

  // Проверка подключения Confluence (Server/DC и Cloud)
  app.post("/api/v1/admin/ai-config/test-confluence", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const cfg = await getRuntimeAiConfig();
    const body = (request.body ?? {}) as {
      confluenceDeployment?: string;
      confluenceBaseUrl?: string;
      confluenceAuthType?: string;
      confluenceEmailOrUsername?: string;
      confluenceToken?: string | null;
      confluenceAllowSelfSignedTls?: boolean;
    };

    const parsedDeployment = body.confluenceDeployment
      ? atlassianDeploymentSchema.safeParse(body.confluenceDeployment)
      : null;
    const parsedAuthType = body.confluenceAuthType
      ? atlassianAuthTypeSchema.safeParse(body.confluenceAuthType)
      : null;

    const confluenceBaseUrl = pickStringOverride(body.confluenceBaseUrl, cfg.confluenceBaseUrl);
    const confluenceDeployment = parsedDeployment?.success
      ? parsedDeployment.data
      : cfg.confluenceDeployment;
    const confluenceAuthType = parsedAuthType?.success
      ? parsedAuthType.data
      : cfg.confluenceAuthType;
    const confluenceEmailOrUsername = pickStringOverride(
      body.confluenceEmailOrUsername,
      cfg.confluenceEmailOrUsername,
    );
    const confluenceToken = pickSecretOverride(body.confluenceToken, cfg.confluenceToken);
    const confluenceAllowSelfSignedTls =
      typeof body.confluenceAllowSelfSignedTls === "boolean"
        ? body.confluenceAllowSelfSignedTls
        : cfg.confluenceAllowSelfSignedTls;

    if (!confluenceBaseUrl) {
      return reply.code(400).send({ ok: false, error: "Не указан Confluence Base URL" });
    }

    const urlCheck = await validateOutboundUrl(confluenceBaseUrl, {
      requireHttps: false,
      allowPrivateNetwork: true,
    });
    if (!urlCheck.ok) {
      return reply
        .code(400)
        .send({ ok: false, error: `Недопустимый Confluence URL: ${urlCheck.error}` });
    }

    const base = confluenceBaseUrl.replace(/\/+$/, "");
    const apiPrefix =
      confluenceDeployment === "cloud" && !base.endsWith("/wiki") ? "/wiki/rest/api" : "/rest/api";
    const headers = buildAtlassianAuthHeaders(
      confluenceAuthType,
      confluenceEmailOrUsername,
      confluenceToken,
    );

    try {
      const res = await fetchWithOptionalInsecureTls(
        `${base}${apiPrefix}/space?limit=1`,
        { headers, signal: AbortSignal.timeout(12_000) },
        confluenceAllowSelfSignedTls,
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return reply
          .code(502)
          .send({ ok: false, error: `Confluence HTTP ${res.status}: ${text.slice(0, 200)}` });
      }
      return reply.send({
        ok: true,
        deployment: confluenceDeployment,
        detail: `Подключено к Confluence (${confluenceDeployment})`,
      });
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "Не удалось подключиться к Confluence",
      });
    }
  });

  // Журнал действий Плюшкина (Jira / Confluence / Comms)
  app.get("/api/v1/admin/ai-config/tool-logs", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const rows = await db
      .select()
      .from(aiAgentToolLogs)
      .orderBy(desc(aiAgentToolLogs.createdAt))
      .limit(100);

    const logs: AgentToolExecutionDTO[] = rows.map((r) => ({
      id: r.id,
      meetingId: r.callSessionId,
      sessionId: r.agentSessionId,
      toolName: r.toolName,
      provider: r.provider,
      status: r.status,
      summary: r.summary,
      url: r.url,
      createdAt: r.createdAt.toISOString(),
    }));

    return reply.send({ logs });
  });

  // Статистика затрат ИИ-агента «Плюшкин» (LLM / STT / TTS)
  app.get<{ Querystring: { range?: string } }>(
    "/api/v1/admin/ai-config/usage-stats",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;
      if (auth.role !== "admin") {
        return reply.code(403).send({ error: "Доступ только для администраторов" });
      }

      const parsedRange = aiUsageRangeSchema.safeParse(request.query.range ?? "7d");
      const range = parsedRange.success ? parsedRange.data : "7d";
      const stats = await getAiUsageStats(range);
      return reply.send({ stats });
    },
  );

  app.delete("/api/v1/admin/ai-config/usage-stats", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const deletedCount = await clearAiUsageStats();

    void recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.ai_usage_cleared",
      targetType: "ai_agent_usage",
      targetId: "plushkin",
      summary: `Очищена статистика затрат ИИ-агента «Плюшкин» (удалено записей: ${deletedCount})`,
      metadata: { deletedCount },
      ipAddress: request.ip,
    });

    return reply.send({ ok: true, deletedCount });
  });

  // --- Динамический пул воркеров «Плюшкина» и масштабирование ---

  app.get("/api/v1/admin/ai-config/pool", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const cfg = await getPublicAiConfig();
    const ctrl = await resolvePlushkinControl();

    const makeOfflineStatus = (error: string): AgentPoolStatusDTO => ({
      available: false,
      service: "lsm-plushkin-pool-supervisor",
      poolMode: cfg.poolMode,
      minWorkers: cfg.poolMinWorkers,
      maxWorkers: cfg.poolMaxWorkers,
      desiredWorkers: cfg.poolDesiredWorkers,
      maxSessionsPerWorker: cfg.poolMaxSessionsPerWorker,
      scaleUpUtilizationPct: cfg.poolScaleUpUtilizationPct,
      scaleDownIdleSec: cfg.poolScaleDownIdleSec,
      maxConcurrentPostProcess: cfg.poolMaxConcurrentPostProcess,
      activeWorkers: 0,
      totalActiveSessions: 0,
      totalCapacity: 0,
      utilizationPct: 0,
      totalMemoryRssMb: 0,
      activePostProcessJobs: 0,
      workers: [],
      recentEvents: [],
      error,
    });

    if (!ctrl) {
      return reply.send({ pool: makeOfflineStatus("Агент «Плюшкин» не зарегистрирован") });
    }

    try {
      const res = await fetch(`${ctrl.baseUrl}/pool/status`, {
        headers: { "x-lsm-agent-secret": ctrl.secret },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        return reply.send({
          pool: makeOfflineStatus(`Супервизор пула вернул HTTP ${res.status}`),
        });
      }
      const data = (await res.json()) as { pool: AgentPoolStatusDTO };
      return reply.send({ pool: data.pool });
    } catch (err) {
      return reply.send({
        pool: makeOfflineStatus(
          err instanceof Error ? `Сервис ai-agent недоступен: ${err.message}` : "Сервис ai-agent недоступен",
        ),
      });
    }
  });

  app.post("/api/v1/admin/ai-config/pool/scale", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Доступ только для администраторов" });
    }

    const parsed = scaleAgentPoolSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Некорректные параметры масштабирования" });
    }

    const ctrl = await resolvePlushkinControl();
    if (!ctrl) {
      return reply.code(404).send({ error: "Сервис агента «Плюшкин» не зарегистрирован" });
    }

    try {
      const res = await fetch(`${ctrl.baseUrl}/pool/scale`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-lsm-agent-secret": ctrl.secret,
        },
        body: JSON.stringify(parsed.data),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return reply.code(502).send({ error: `Ошибка масштабирования HTTP ${res.status}: ${text.slice(0, 180)}` });
      }
      const data = (await res.json()) as { ok: boolean; pool: AgentPoolStatusDTO };

      if (parsed.data.action === "set_desired" && typeof parsed.data.desiredWorkers === "number") {
        await updateAiConfig({ poolDesiredWorkers: parsed.data.desiredWorkers }, auth.sub);
      } else if (parsed.data.action === "scale_up" || parsed.data.action === "scale_down") {
        await updateAiConfig({ poolDesiredWorkers: Math.max(1, data.pool.activeWorkers) }, auth.sub);
      }

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "admin.ai_pool_scaled",
        targetType: "ai_agent_pool",
        targetId: "plushkin",
        summary: `Масштабирование пула «Плюшкин» (${parsed.data.action}) → активных воркеров: ${data.pool.activeWorkers}`,
        metadata: {
          action: parsed.data.action,
          desiredWorkers: parsed.data.desiredWorkers ?? null,
          workerId: parsed.data.workerId ?? null,
          activeWorkers: data.pool.activeWorkers,
        },
        ipAddress: request.ip,
      });

      return reply.send({ ok: true, pool: data.pool });
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : "Не удалось выполнить масштабирование пула",
      });
    }
  });
}
