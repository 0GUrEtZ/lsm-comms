import type { AiAgentRuntimeConfigDTO } from "@lsm/shared";
import { persistRefreshedOAuthTokens } from "../config-client.js";

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmCompletionResult {
  content: string;
  toolCalls: LlmToolCall[];
  providerUsed: string;
  modelUsed: string;
}

async function ensureFreshOAuthAccessToken(
  cfg: AiAgentRuntimeConfigDTO,
): Promise<string | null> {
  const expiresAtMs = cfg.oauthExpiresAt ? Date.parse(cfg.oauthExpiresAt) : null;
  const isNearExpiry = expiresAtMs !== null && Date.now() >= expiresAtMs - 60_000;

  if (cfg.oauthAccessToken && !isNearExpiry) {
    return cfg.oauthAccessToken;
  }

  if (!cfg.oauthRefreshToken || !cfg.oauthTokenUrl) {
    return cfg.oauthAccessToken;
  }

  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cfg.oauthRefreshToken,
    });
    if (cfg.oauthClientId) body.set("client_id", cfg.oauthClientId);
    if (cfg.oauthClientSecret) body.set("client_secret", cfg.oauthClientSecret);

    const res = await fetch(cfg.oauthTokenUrl, {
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
    };
    if (!res.ok || !data.access_token) {
      return cfg.oauthAccessToken;
    }

    const nextExpiresAt =
      typeof data.expires_in === "number"
        ? new Date(Date.now() + data.expires_in * 1000).toISOString()
        : null;

    await persistRefreshedOAuthTokens({
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? cfg.oauthRefreshToken,
      expiresAt: nextExpiresAt,
    });
    return data.access_token;
  } catch {
    return cfg.oauthAccessToken;
  }
}

async function callOpenAiStyle(input: {
  baseUrl: string;
  model: string;
  token: string | null;
  headers: Record<string, string>;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  temperature: number;
  jsonMode?: boolean;
  providerLabel: string;
}): Promise<LlmCompletionResult> {
  const formattedMessages = input.messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool",
        tool_call_id: m.toolCallId || "call_0",
        content: m.content,
      };
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      return {
        role: "assistant",
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    return {
      role: m.role,
      content: m.content,
    };
  });

  const payload: Record<string, unknown> = {
    model: input.model,
    messages: formattedMessages,
    temperature: input.temperature,
  };

  if (input.tools && input.tools.length > 0) {
    payload.tools = input.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    payload.tool_choice = "auto";
  }

  if (input.jsonMode && (!input.tools || input.tools.length === 0)) {
    payload.response_format = { type: "json_object" };
  }

  const reqHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...input.headers,
  };
  if (input.token) {
    reqHeaders.authorization = `Bearer ${input.token}`;
  }

  const res = await fetch(`${input.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`${input.providerLabel} HTTP ${res.status}: ${errText.slice(0, 260)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
  };

  const msg = data.choices?.[0]?.message;
  const toolCalls: LlmToolCall[] = (msg?.tool_calls ?? [])
    .filter((tc) => tc.function?.name)
    .map((tc, idx) => {
      let args: Record<string, unknown> = {};
      try {
        args = tc.function?.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
      } catch {
        args = {};
      }
      return {
        id: tc.id || `call_${idx}`,
        name: tc.function!.name!,
        arguments: args,
      };
    });

  return {
    content: msg?.content?.trim() ?? "",
    toolCalls,
    providerUsed: input.providerLabel,
    modelUsed: input.model,
  };
}

async function callAnthropicStyle(input: {
  baseUrl: string;
  model: string;
  token: string;
  isOAuthBearer: boolean;
  headers: Record<string, string>;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  temperature: number;
}): Promise<LlmCompletionResult> {
  const systemMsg = input.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const nonSystem: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const m of input.messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      const block = {
        type: "tool_result",
        tool_use_id: m.toolCallId || "tool_0",
        content: m.content,
      };
      const prev = nonSystem[nonSystem.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(block);
      } else {
        nonSystem.push({ role: "user", content: [block] });
      }
      continue;
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      nonSystem.push({
        role: "assistant",
        content: [
          ...(m.content ? [{ type: "text", text: m.content }] : []),
          ...m.toolCalls.map((tc) => ({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          })),
        ],
      });
      continue;
    }
    nonSystem.push({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
    });
  }

  const payload: Record<string, unknown> = {
    model: input.model,
    max_tokens: 1500,
    temperature: input.temperature,
    messages: nonSystem,
  };
  if (systemMsg) payload.system = systemMsg;
  if (input.tools && input.tools.length > 0) {
    payload.tools = input.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }

  const reqHeaders: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    ...input.headers,
  };
  if (input.isOAuthBearer) {
    reqHeaders.authorization = `Bearer ${input.token}`;
  } else {
    reqHeaders["x-api-key"] = input.token;
  }

  const res = await fetch(`${input.baseUrl.replace(/\/+$/, "")}/messages`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 260)}`);
  }

  const data = (await res.json()) as {
    content?: Array<
      | { type: "text"; text?: string }
      | { type: "tool_use"; id?: string; name?: string; input?: Record<string, unknown> }
    >;
  };

  let text = "";
  const toolCalls: LlmToolCall[] = [];
  for (const block of data.content ?? []) {
    if (block.type === "text" && block.text) {
      text += (text ? "\n" : "") + block.text;
    } else if (block.type === "tool_use" && block.name) {
      toolCalls.push({
        id: block.id || `tool_${toolCalls.length}`,
        name: block.name,
        arguments: block.input ?? {},
      });
    }
  }

  return {
    content: text.trim(),
    toolCalls,
    providerUsed: input.isOAuthBearer ? "oauth_anthropic" : "anthropic",
    modelUsed: input.model,
  };
}

async function callGeminiStyle(input: {
  baseUrl: string;
  model: string;
  token: string;
  isOAuthBearer: boolean;
  headers: Record<string, string>;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  temperature: number;
}): Promise<LlmCompletionResult> {
  const systemText = input.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");

  const contents: Array<{ role: "user" | "model"; parts: unknown[] }> = [];
  const toolNameByCallId = new Map<string, string>();
  for (const m of input.messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      let parsedResp: unknown = { result: m.content };
      try {
        const obj = JSON.parse(m.content);
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsedResp = obj;
        }
      } catch {
        // keep string wrapper
      }
      const part = {
        functionResponse: {
          name: (m.toolCallId ? toolNameByCallId.get(m.toolCallId) : undefined) || "tool",
          response: parsedResp,
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
      continue;
    }
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
      const parts: unknown[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls) {
        toolNameByCallId.set(tc.id, tc.name);
        parts.push({
          functionCall: {
            name: tc.name,
            args: tc.arguments,
          },
        });
      }
      contents.push({ role: "model", parts });
      continue;
    }
    contents.push({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    });
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig: { temperature: input.temperature },
  };
  if (systemText) {
    payload.systemInstruction = { parts: [{ text: systemText }] };
  }
  if (input.tools && input.tools.length > 0) {
    payload.tools = [
      {
        functionDeclarations: input.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
  }

  const reqHeaders: Record<string, string> = {
    "content-type": "application/json",
    ...input.headers,
  };
  let url = `${input.baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(input.model)}:generateContent`;
  if (input.isOAuthBearer) {
    reqHeaders.authorization = `Bearer ${input.token}`;
  } else {
    url += `?key=${encodeURIComponent(input.token)}`;
  }

  const res = await fetch(url, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 260)}`);
  }

  const data = (await res.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          functionCall?: { name?: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
  };

  let text = "";
  const toolCalls: LlmToolCall[] = [];
  for (const part of data.candidates?.[0]?.content?.parts ?? []) {
    if (part.text) text += (text ? "\n" : "") + part.text;
    if (part.functionCall?.name) {
      toolCalls.push({
        id: `gem_${toolCalls.length}`,
        name: part.functionCall.name,
        arguments: part.functionCall.args ?? {},
      });
    }
  }

  return {
    content: text.trim(),
    toolCalls,
    providerUsed: input.isOAuthBearer ? "oauth_gemini" : "gemini",
    modelUsed: input.model,
  };
}

/**
 * Local deterministic Russian heuristic engine used when llmProvider === "local_heuristic"
 * or as graceful fallback if external LLM is temporarily unavailable.
 */
function runLocalHeuristic(input: {
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  jsonMode?: boolean;
}): LlmCompletionResult {
  const lastUser = [...input.messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const lastTool = [...input.messages].reverse().find((m) => m.role === "tool");
  const lower = lastUser.toLowerCase();

  // If tool just executed, summarize its output concisely in Russian
  if (lastTool) {
    try {
      const parsed = JSON.parse(lastTool.content) as {
        summary?: string;
        url?: string;
        error?: string;
      };
      if (parsed.error) {
        return {
          content: `Попробовал выполнить действие, но возникла ошибка: ${parsed.error}`,
          toolCalls: [],
          providerUsed: "local_heuristic",
          modelUsed: "builtin-ru-v1",
        };
      }
      return {
        content: parsed.url
          ? `Готово! ${parsed.summary ?? "Действие выполнено."} Ссылка: ${parsed.url}`
          : `Готово! ${parsed.summary ?? "Действие выполнено."}`,
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v1",
      };
    } catch {
      return {
        content: `Готово! Результат: ${lastTool.content.slice(0, 300)}`,
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v1",
      };
    }
  }

  // Heartbeat JSON decision mode
  if (input.jsonMode) {
    const lines = lastUser
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("[") || l.includes(":"));
    const recentSnippets = lines.slice(-5).map((l) => `- ${l.slice(0, 140)}`).join("\n");
    const summary =
      recentSnippets || "Обсуждение идёт в штатном режиме, новых явных поручений не зафиксировано.";

    // Check if participants explicitly asked for a doc/ticket/meeting in recent dialog
    const wantsJira = /(заведи|создай|поставь)\s+(задач|тикет|баг).*(jira|джир)/i.test(lastUser);
    const wantsConfluence = /(найди|посмотри|проверь).*(confluence|конфлю|документац|регламент)/i.test(
      lastUser,
    );
    const wantsMeeting = /(назначь|запланируй|поставь)\s+встреч/i.test(lastUser);

    if (wantsJira || wantsConfluence || wantsMeeting) {
      return {
        content: JSON.stringify({
          updatedSummary: summary,
          decision: "speak_and_act",
          confidence: 0.86,
          reason: wantsJira
            ? "Участники договорились создать задачу в Jira"
            : wantsConfluence
              ? "В обсуждении возник вопрос по документации Confluence"
              : "Участники договорились назначить следующую встречу",
          replyText: wantsJira
            ? "Коллеги, я зафиксировал задачу и могу оформить её в Jira."
            : wantsConfluence
              ? "Коллеги, я проверю документацию в Confluence и отправлю ссылку в чат."
              : "Коллеги, я запланирую следующую встречу в LSM.Comms и пришлю ссылку в чат.",
          suggestedAction: wantsJira ? "jira_create" : wantsConfluence ? "confluence_search" : "comms_meeting",
          actionQuery: lines[lines.length - 1] ?? "",
        }),
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v1",
      };
    }

    return {
      content: JSON.stringify({
        updatedSummary: summary,
        decision: "silent",
        confidence: 0.35,
        reason: "Коллеги ведут рабочее обсуждение, вмешательство не требуется.",
        replyText: "",
      }),
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // Direct command with tools — classify ONLY the direct addressee command, not prior context!
  const directMatch = lastUser.match(/К тебе напрямую обратился(?:\(ась\))?[^:]*:\s*"([^"]+)"/i);
  const commandFocus = (directMatch?.[1] ?? lastUser).trim();
  const cmdLower = commandFocus.toLowerCase();
  const availableTools = new Set((input.tools ?? []).map((t) => t.name));

  // 1. Create Jira issue
  if (
    availableTools.has("jira_create_issue") &&
    /(поставь|создай|заведи|оформи).*(задач|тикет|баг|jira|джир)/i.test(cmdLower)
  ) {
    const cleanTitle = commandFocus
      .replace(/^.*?(задачу|тикет|баг|в jira|в джире|в джиру)\s*/i, "")
      .replace(/^[:,-]\s*/, "")
      .trim()
      .slice(0, 120);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_jira_create",
          name: "jira_create_issue",
          arguments: {
            summary: cleanTitle || "Задача по итогам встречи LSM.Comms",
            description: `Создано ИИ-агентом Плюшкин по запросу со встречи:\n${commandFocus}`,
          },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // 2. Search Jira
  if (
    availableTools.has("jira_search_issues") &&
    /(найди|поищи|проверь|статус|какие).*(задач|тикет|jira|джир)/i.test(cmdLower)
  ) {
    const query = commandFocus
      .replace(/^.*?(jira|джир[аеу]?|задач[иу]?|тикет[ы]?)\s*/i, "")
      .trim()
      .slice(0, 100);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_jira_search",
          name: "jira_search_issues",
          arguments: { query: query || "status != Done" },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // 3. Search Confluence
  if (
    availableTools.has("confluence_search") &&
    /(найди|поищи|посмотри|что написано|документац|регламент|инструкц|confluence|конфлю|вики|wiki)/i.test(
      cmdLower,
    )
  ) {
    const query = commandFocus
      .replace(/^.*?(документаци[ию]|регламент[е]?|confluence|конфлю[еэ]?нс[е]?|вики|wiki|по)\s+/i, "")
      .trim()
      .slice(0, 100);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_conf_search",
          name: "confluence_search",
          arguments: { query: query || commandFocus.slice(0, 80) },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // 4. Schedule LSM.Comms meeting
  if (
    availableTools.has("comms_create_meeting") &&
    /(назначь|запланируй|создай|поставь).*(встреч|созвон|синк|митинг)/i.test(cmdLower)
  ) {
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    tomorrow.setMinutes(0, 0, 0);
    const titleMatch = commandFocus.match(/(?:встречу|созвон|синк)\s+(?:по\s+|на тему\s+)?(.{3,80})/i);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_comms_meeting",
          name: "comms_create_meeting",
          arguments: {
            title: titleMatch?.[1]?.trim() || "Следующий синк команды",
            scheduledAt: tomorrow.toISOString(),
            durationMinutes: 30,
          },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // 5. Post-meeting summary prompt detection
  if (lower.includes("итоговое саммари встречи") || lower.includes("сформируй саммари")) {
    const transcriptLines = lastUser
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 8 && !l.startsWith("###") && !l.startsWith("Сформируй"));
    const bullets = transcriptLines.slice(0, 12).map((l) => `- ${l.slice(0, 180)}`).join("\n");
    return {
      content: [
        "### Итоги встречи (Плюшкин)",
        "",
        "**Ключевые тезисы обсуждения:**",
        bullets || "- Зафиксирован транскрипт встречи.",
        "",
        "**Рекомендация:** для глубокого нейро-саммари и свободного анализа подключите LLM-провайдер (Ollama, OpenRouter, ModelProxy или OAuth-подписку) в Админ-панели → «ИИ-агент Плюшкин».",
      ].join("\n"),
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v1",
    };
  }

  // Default helpful conversational response
  return {
    content: `Слушаю вас! Вы сказали: «${commandFocus.slice(0, 160)}». Я могу поставить задачу в Jira, поискать в Confluence, назначить встречу в LSM.Comms или подготовить саммари.`,
    toolCalls: [],
    providerUsed: "local_heuristic",
    modelUsed: "builtin-ru-v1",
  };
}

export async function runLlmCompletion(input: {
  config: AiAgentRuntimeConfigDTO;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  jsonMode?: boolean;
}): Promise<LlmCompletionResult> {
  const { config: cfg, messages, tools, jsonMode } = input;

  if (cfg.llmProvider === "local_heuristic") {
    return runLocalHeuristic({ messages, tools, jsonMode });
  }

  const modelsToTry = [cfg.llmModel || "gpt-4o-mini", ...(cfg.llmFallbackModels ?? [])].filter(
    Boolean,
  );

  let lastError: Error | null = null;

  for (const model of modelsToTry) {
    try {
      if (cfg.llmProvider === "anthropic") {
        if (!cfg.llmApiKey) throw new Error("Anthropic API key is missing");
        return await callAnthropicStyle({
          baseUrl: cfg.llmBaseUrl || "https://api.anthropic.com/v1",
          model,
          token: cfg.llmApiKey,
          isOAuthBearer: false,
          headers: cfg.llmCustomHeaders,
          messages,
          tools,
          temperature: cfg.llmTemperature,
        });
      }

      if (cfg.llmProvider === "gemini") {
        if (!cfg.llmApiKey) throw new Error("Gemini API key is missing");
        return await callGeminiStyle({
          baseUrl: cfg.llmBaseUrl || "https://generativelanguage.googleapis.com/v1beta",
          model,
          token: cfg.llmApiKey,
          isOAuthBearer: false,
          headers: cfg.llmCustomHeaders,
          messages,
          tools,
          temperature: cfg.llmTemperature,
        });
      }

      if (cfg.llmProvider === "oauth_subscription") {
        const oauthToken = await ensureFreshOAuthAccessToken(cfg);
        if (!oauthToken) throw new Error("OAuth subscription token is missing");

        if (cfg.oauthApiProtocol === "anthropic") {
          return await callAnthropicStyle({
            baseUrl: cfg.oauthApiBaseUrl || "https://api.anthropic.com/v1",
            model,
            token: oauthToken,
            isOAuthBearer: true,
            headers: cfg.llmCustomHeaders,
            messages,
            tools,
            temperature: cfg.llmTemperature,
          });
        }
        if (cfg.oauthApiProtocol === "gemini") {
          return await callGeminiStyle({
            baseUrl: cfg.oauthApiBaseUrl || "https://generativelanguage.googleapis.com/v1beta",
            model,
            token: oauthToken,
            isOAuthBearer: true,
            headers: cfg.llmCustomHeaders,
            messages,
            tools,
            temperature: cfg.llmTemperature,
          });
        }
        return await callOpenAiStyle({
          baseUrl: cfg.oauthApiBaseUrl || cfg.llmBaseUrl || "https://api.openai.com/v1",
          model,
          token: oauthToken,
          headers: cfg.llmCustomHeaders,
          messages,
          tools,
          temperature: cfg.llmTemperature,
          jsonMode,
          providerLabel: "oauth_openai",
        });
      }

      if (cfg.llmProvider === "openrouter") {
        const headers: Record<string, string> = { ...cfg.llmCustomHeaders };
        if (cfg.openRouterSiteUrl) headers["HTTP-Referer"] = cfg.openRouterSiteUrl;
        if (cfg.openRouterAppName) headers["X-Title"] = cfg.openRouterAppName;
        return await callOpenAiStyle({
          baseUrl: cfg.llmBaseUrl || "https://openrouter.ai/api/v1",
          model,
          token: cfg.llmApiKey,
          headers,
          messages,
          tools,
          temperature: cfg.llmTemperature,
          jsonMode,
          providerLabel: "openrouter",
        });
      }

      if (cfg.llmProvider === "modelproxy") {
        const headers: Record<string, string> = { ...cfg.llmCustomHeaders };
        const rawUrl = (cfg.modelProxyUrl || "").trim();
        const effectiveUrl =
          !rawUrl || rawUrl === "http://localhost:8090/v1"
            ? "https://api.modelproxy.org/v1"
            : rawUrl;
        return await callOpenAiStyle({
          baseUrl: effectiveUrl,
          model,
          token: cfg.modelProxyApiKey || cfg.llmApiKey,
          headers,
          messages,
          tools,
          temperature: cfg.llmTemperature,
          jsonMode,
          providerLabel: "modelproxy",
        });
      }

      // Default: openai_compatible (Ollama, vLLM, llama.cpp, OpenAI, etc.)
      return await callOpenAiStyle({
        baseUrl: cfg.llmBaseUrl || "http://localhost:11434/v1",
        model,
        token: cfg.llmApiKey,
        headers: cfg.llmCustomHeaders,
        messages,
        tools,
        temperature: cfg.llmTemperature,
        jsonMode,
        providerLabel: "openai_compatible",
      });
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }

  // Graceful fallback to local heuristic if all configured LLM models fail
  console.warn("[plushkin:llm] Falling back to local_heuristic after error:", lastError?.message);
  return runLocalHeuristic({ messages, tools, jsonMode });
}
