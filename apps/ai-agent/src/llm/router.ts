import type { AiAgentRuntimeConfigDTO, SpeakerPrivilegeTier } from "@lsm/shared";
import { persistRefreshedOAuthTokens } from "../config-client.js";
import { reportLlmUsage, type AiUsageContext } from "../usage-tracker.js";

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

export interface LlmUsageMeta {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  totalTokens?: number;
  providerCostUsd?: number | null;
}

export interface LlmCompletionResult {
  content: string;
  toolCalls: LlmToolCall[];
  providerUsed: string;
  modelUsed: string;
  usage?: LlmUsageMeta;
}

function estimateMessageTokens(messages: LlmMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += (m.content?.length ?? 0) + 12;
    if (m.toolCalls?.length) {
      chars += JSON.stringify(m.toolCalls).length;
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

function estimateCompletionTokens(content: string, toolCalls: LlmToolCall[]): number {
  let chars = content.length;
  if (toolCalls.length > 0) {
    chars += JSON.stringify(toolCalls).length;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

const DEFAULT_VOICE_TIMEOUT_MS = 16_000;
const RETRYABLE_HTTP_RE = /HTTP (429|500|502|503|504)\b/;

function buildRequestSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([timeoutSignal, externalSignal]);
  }
  return externalSignal;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableLlmError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const msg = err.message;
  return (
    RETRYABLE_HTTP_RE.test(msg) ||
    /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(msg)
  );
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
  maxTokens?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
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
  if (typeof input.maxTokens === "number" && input.maxTokens > 0) {
    payload.max_tokens = input.maxTokens;
  }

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
    signal: buildRequestSignal(input.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS, input.abortSignal),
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
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
      cost?: number;
      total_cost?: number;
    };
  };

  const msg = data.choices?.[0]?.message;
  const toolCalls: LlmToolCall[] = (msg?.tool_calls ?? [])
    .filter((tc) => tc.function?.name)
    .map((tc, idx) => {
      let args: Record<string, unknown> = {};
      try {
        args = tc.function?.arguments
          ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
          : {};
      } catch {
        args = {};
      }
      return {
        id: tc.id || `call_${idx}`,
        name: tc.function!.name!,
        arguments: args,
      };
    });

  const content = msg?.content?.trim() ?? "";
  const rawCost =
    typeof data.usage?.cost === "number"
      ? data.usage.cost
      : typeof data.usage?.total_cost === "number"
        ? data.usage.total_cost
        : null;
  const inputTokens =
    typeof data.usage?.prompt_tokens === "number"
      ? data.usage.prompt_tokens
      : estimateMessageTokens(input.messages);
  const outputTokens =
    typeof data.usage?.completion_tokens === "number"
      ? data.usage.completion_tokens
      : estimateCompletionTokens(content, toolCalls);
  const cachedTokens =
    typeof data.usage?.prompt_tokens_details?.cached_tokens === "number"
      ? data.usage.prompt_tokens_details.cached_tokens
      : 0;
  const totalTokens =
    typeof data.usage?.total_tokens === "number"
      ? data.usage.total_tokens
      : inputTokens + outputTokens;

  return {
    content,
    toolCalls,
    providerUsed: input.providerLabel,
    modelUsed: input.model,
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens,
      providerCostUsd: rawCost,
    },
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
  jsonMode?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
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

  const wantJson = Boolean(input.jsonMode && (!input.tools || input.tools.length === 0));
  const effectiveSystem = wantJson
    ? [
        systemMsg,
        "STRICT OUTPUT FORMAT: Respond ONLY with a single valid raw JSON object. Never include markdown code fences (```) or explanatory text.",
      ]
        .filter(Boolean)
        .join("\n\n")
    : systemMsg;

  const canPrefill =
    wantJson && nonSystem.length > 0 && nonSystem[nonSystem.length - 1]?.role === "user";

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

  const sendAnthropic = async (usePrefill: boolean) => {
    const payload: Record<string, unknown> = {
      model: input.model,
      max_tokens: input.maxTokens ?? 1024,
      temperature: input.temperature,
      messages: usePrefill
        ? [...nonSystem, { role: "assistant" as const, content: "{" }]
        : nonSystem,
    };
    if (effectiveSystem) payload.system = effectiveSystem;
    if (input.tools && input.tools.length > 0) {
      payload.tools = input.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }

    const res = await fetch(`${input.baseUrl.replace(/\/+$/, "")}/messages`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(payload),
      signal: buildRequestSignal(input.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS, input.abortSignal),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (usePrefill && res.status === 400) {
        return null;
      }
      throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 260)}`);
    }

    const data = (await res.json()) as {
      content?: Array<
        | { type: "text"; text?: string }
        | { type: "tool_use"; id?: string; name?: string; input?: Record<string, unknown> }
      >;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };
    return { data, usedPrefill: usePrefill };
  };

  let resp = await sendAnthropic(canPrefill);
  if (resp === null) {
    resp = await sendAnthropic(false);
  }
  if (!resp) {
    throw new Error("Anthropic HTTP 400: request rejected");
  }

  let text = "";
  const toolCalls: LlmToolCall[] = [];
  for (const block of resp.data.content ?? []) {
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

  let finalContent = text.trim();
  if (resp.usedPrefill && finalContent && !finalContent.startsWith("{")) {
    finalContent = `{${finalContent}`;
  }
  if (wantJson) {
    finalContent = finalContent.replace(/^```json\s*|\s*```$/gi, "").trim();
  }

  const inputTokens =
    typeof resp.data.usage?.input_tokens === "number"
      ? resp.data.usage.input_tokens
      : estimateMessageTokens(input.messages);
  const outputTokens =
    typeof resp.data.usage?.output_tokens === "number"
      ? resp.data.usage.output_tokens
      : estimateCompletionTokens(finalContent, toolCalls);
  const cachedTokens =
    typeof resp.data.usage?.cache_read_input_tokens === "number"
      ? resp.data.usage.cache_read_input_tokens
      : 0;

  return {
    content: finalContent,
    toolCalls,
    providerUsed: input.isOAuthBearer ? "oauth_anthropic" : "anthropic",
    modelUsed: input.model,
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
    },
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
  jsonMode?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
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

  const generationConfig: Record<string, unknown> = {
    temperature: input.temperature,
  };
  if (typeof input.maxTokens === "number" && input.maxTokens > 0) {
    generationConfig.maxOutputTokens = input.maxTokens;
  }
  if (input.jsonMode && (!input.tools || input.tools.length === 0)) {
    generationConfig.responseMimeType = "application/json";
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig,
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
    signal: buildRequestSignal(input.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS, input.abortSignal),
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
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
      cachedContentTokenCount?: number;
    };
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

  const finalContent = text.trim();
  const inputTokens =
    typeof data.usageMetadata?.promptTokenCount === "number"
      ? data.usageMetadata.promptTokenCount
      : estimateMessageTokens(input.messages);
  const outputTokens =
    typeof data.usageMetadata?.candidatesTokenCount === "number"
      ? data.usageMetadata.candidatesTokenCount
      : estimateCompletionTokens(finalContent, toolCalls);
  const cachedTokens =
    typeof data.usageMetadata?.cachedContentTokenCount === "number"
      ? data.usageMetadata.cachedContentTokenCount
      : 0;
  const totalTokens =
    typeof data.usageMetadata?.totalTokenCount === "number"
      ? data.usageMetadata.totalTokenCount
      : inputTokens + outputTokens;

  return {
    content: finalContent,
    toolCalls,
    providerUsed: input.isOAuthBearer ? "oauth_gemini" : "gemini",
    modelUsed: input.model,
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens,
    },
  };
}

function extractTargetNameFromCommand(command: string, triggerPattern: RegExp): string {
  const after = command.replace(triggerPattern, "").trim();
  const cleaned = after
    .replace(/^(участника|пользователя|человека|гостя|коллегу|для|у|по|пожалуйста)\s+/i, "")
    .replace(/\s+(из комнаты|со встречи|из созвона|пожалуйста|микрофон|камеру|звук).*$/i, "")
    .replace(/[.!?,;:]+$/g, "")
    .trim();
  return cleaned.slice(0, 80);
}

function extractHeuristicInsights(rawLines: string[]): {
  summary: string;
  decisions: string[];
  actionItems: Array<{ text: string; assigneeName: string | null; dueDate: string | null }>;
  openQuestions: string[];
} {
  const cleanLines = rawLines
    .map((l) => l.trim())
    .filter((l) => l.length > 3 && !l.startsWith("===") && !l.startsWith("###"));

  const decisions: string[] = [];
  const actionItems: Array<{ text: string; assigneeName: string | null; dueDate: string | null }> = [];
  const openQuestions: string[] = [];

  for (const line of cleanLines) {
    const match = line.match(/^(?:\[[^\]]+\]\s*)?([^:]{1,60}):\s*(.+)$/);
    const speaker = match?.[1]?.trim() || null;
    const body = (match?.[2] ?? line).trim();
    if (body.length < 4) continue;

    if (
      /(решили|договорились|согласовали|утвердили|приняли решение|будем использовать|остановились на)/i.test(
        body,
      ) &&
      decisions.length < 10
    ) {
      decisions.push(body.slice(0, 260));
    }

    if (
      /(нужно|надо|задача|экшен|action|сдела[тьй]|подготов[иь]|провер[иь]|завед[иь]|отправ[иь]|напиш[иь]|назнач[иь]|постав[иь]|обнов[иь])/i.test(
        body,
      ) &&
      actionItems.length < 15
    ) {
      const dueMatch = body.match(
        /\b(до\s+(?:завтра|понедельника|вторника|среды|четверга|пятницы|субботы|воскресенья|конца\s+(?:дня|недели)|\d{1,2}[./]\d{1,2}))\b/i,
      );
      actionItems.push({
        text: body.slice(0, 280),
        assigneeName: speaker,
        dueDate: dueMatch?.[1] ?? null,
      });
    }

    if (
      body.endsWith("?") &&
      !/(ты\s+тут|ты\s+здесь|слышишь|как\s+дела)\??$/i.test(body) &&
      openQuestions.length < 10
    ) {
      openQuestions.push((speaker ? `${speaker}: ${body}` : body).slice(0, 260));
    }
  }

  const recentSnippets = cleanLines.slice(-6).map((l) => `- ${l.slice(0, 160)}`).join("\n");
  const summary =
    recentSnippets || "Обсуждение идёт в штатном режиме, явных поручений пока не было.";

  return { summary, decisions, actionItems, openQuestions };
}

/**
 * Local deterministic Russian heuristic engine used when llmProvider === "local_heuristic"
 * or as graceful fallback if all configured external LLM models fail.
 */
function runLocalHeuristic(input: {
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  jsonMode?: boolean;
  speakerTier?: SpeakerPrivilegeTier;
  isExternalFallback?: boolean;
}): LlmCompletionResult {
  const lastUser = [...input.messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const lastTool = [...input.messages].reverse().find((m) => m.role === "tool");
  const lower = lastUser.toLowerCase();

  // Summarize tool execution concisely in natural Russian without repetitive templates
  if (lastTool) {
    try {
      const parsed = JSON.parse(lastTool.content) as {
        ok?: boolean;
        summary?: string;
        url?: string;
        error?: string;
      };
      if (parsed.ok === false || parsed.error) {
        return {
          content: parsed.summary || `Не получилось выполнить запрос: ${parsed.error}.`,
          toolCalls: [],
          providerUsed: "local_heuristic",
          modelUsed: "builtin-ru-v2",
        };
      }
      return {
        content: parsed.url
          ? `${parsed.summary ?? "Готово."} Ссылку отправил в чат.`
          : `${parsed.summary ?? "Готово."}`,
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    } catch {
      return {
        content: `Готово, выполнил.`,
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
  }

  // JSON decision / structured insights / catch-up modes
  if (input.jsonMode) {
    const rawLines = lastUser.split("\n").map((l) => l.trim());
    const speakerLines = rawLines.filter((l) => l.startsWith("[") || l.includes(":"));
    const extracted = extractHeuristicInsights(
      speakerLines.length > 0 ? speakerLines : rawLines,
    );

    if (lower.includes("catch-up") || lower.includes("что я пропустил")) {
      const keyPoints = speakerLines.slice(-5).map((l) => l.slice(0, 180));
      return {
        content: JSON.stringify({
          summary: extracted.summary,
          keyPoints,
          decisions: extracted.decisions,
          actionItems: extracted.actionItems,
        }),
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }

    if (lower.includes("итоговое саммари") || lower.includes("структурированное саммари")) {
      return {
        content: JSON.stringify({
          summary: extracted.summary,
          decisions: extracted.decisions,
          actionItems: extracted.actionItems,
          openQuestions: extracted.openQuestions,
        }),
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }

    // Heartbeat JSON decision mode — external speakers NEVER trigger corporate tool actions
    const canProactivelyAct = input.speakerTier !== "external";
    const wantsJira =
      canProactivelyAct &&
      /(заведи|завести|завед[ёе]м|создай|создать|создадим|поставь|поставить|поставим)\s+(задач|тикет|баг).*(jira|джир)/i.test(
        lastUser,
      );
    const wantsConfluence =
      canProactivelyAct &&
      /(найди|найти|посмотри|посмотреть|проверь|проверить).*(confluence|конфлю|документац|регламент)/i.test(
        lastUser,
      );
    const wantsMeeting =
      canProactivelyAct &&
      /(назначь|назначить|назначим|запланируй|запланировать|запланируем|поставь|поставить)\s+встреч/i.test(
        lastUser,
      );

    if (wantsJira || wantsConfluence || wantsMeeting) {
      return {
        content: JSON.stringify({
          updatedSummary: extracted.summary,
          decisions: extracted.decisions,
          actionItems: extracted.actionItems,
          openQuestions: extracted.openQuestions,
          decision: "speak_and_act",
          confidence: 0.86,
          reason: wantsJira
            ? "Участники договорились создать задачу в Jira"
            : wantsConfluence
              ? "В обсуждении возник вопрос по документации Confluence"
              : "Участники договорились назначить следующую встречу",
          replyText: wantsJira
            ? "Коллеги, я зафиксировал задачу и завёл её в Джира."
            : wantsConfluence
              ? "Коллеги, сейчас проверю документацию в Конфлюенс и пришлю ссылку в чат."
              : "Коллеги, запланирую следующую встречу и отправлю ссылку в чат.",
          suggestedAction: wantsJira ? "jira_create" : wantsConfluence ? "confluence_search" : "comms_meeting",
          actionQuery: speakerLines[speakerLines.length - 1] ?? "",
        }),
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }

    return {
      content: JSON.stringify({
        updatedSummary: extracted.summary,
        decisions: extracted.decisions,
        actionItems: extracted.actionItems,
        openQuestions: extracted.openQuestions,
        decision: "silent",
        confidence: 0.35,
        reason: "Идёт рабочее обсуждение, вмешательство не требуется.",
        replyText: "",
      }),
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  const directMatch = lastUser.match(/К тебе напрямую обратился(?:\(ась\))?[^:]*:\s*"([^"]+)"/i);
  const commandFocus = (directMatch?.[1] ?? lastUser).trim();
  const cmdLower = commandFocus.toLowerCase();
  const availableTools = new Set((input.tools ?? []).map((t) => t.name));

  // If external guest asked for restricted room/corporate actions, politely refuse
  if (
    input.speakerTier === "external" &&
    /(запис|замьют|заглуш|микрофон|кик|удали|выгони|впусти|лобби|заверши\s+встреч|jira|джир|confluence|конфлю|позови|сотрудник|назначь\s+встреч|календар|занятост|расписан|опрос|истори[юя]\s+чат|транскрипт)/i.test(
      cmdLower,
    )
  ) {
    return {
      content: "Извините, внешним гостям управление комнатой и корпоративными сервисами недоступно.",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Room Control Commands (deterministic tool dispatch for local_heuristic / fallback)
  if (
    availableTools.has("room_recording") &&
    /(включи|запусти|поставь|начни|стартуй).*запис/i.test(cmdLower)
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_room_rec_start",
          name: "room_recording",
          arguments: { action: "start", reason: `Запрос участника: ${commandFocus}` },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("room_recording") &&
    /(останови|выключи|прекрати|стоп).*запис/i.test(cmdLower)
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_room_rec_stop",
          name: "room_recording",
          arguments: { action: "stop", reason: `Запрос участника: ${commandFocus}` },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("room_mute_all") &&
    /(замьют|выключи\s+микрофон|отключи\s+звук|заглуши).*(всем|всех|остальн)/i.test(cmdLower)
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_room_mute_all",
          name: "room_mute_all",
          arguments: { reason: `Запрос участника: ${commandFocus}` },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("room_kick_participant") &&
    /(кик|удали|выгони|исключи|отключи\s+от\s+встреч)/i.test(cmdLower)
  ) {
    const targetName = extractTargetNameFromCommand(
      commandFocus,
      /^.*?(?:кикни|кик|удали|выгони|исключи|отключи\s+от\s+встречи)\s+/i,
    );
    if (targetName) {
      return {
        content: "",
        toolCalls: [
          {
            id: "heur_room_kick",
            name: "room_kick_participant",
            arguments: { targetName, reason: `Запрос участника: ${commandFocus}` },
          },
        ],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
  }

  if (
    availableTools.has("room_mute_participant") &&
    /(замьют|выключи\s+микрофон|отключи\s+микрофон|заглуши|выключи\s+звук)/i.test(cmdLower)
  ) {
    const targetName = extractTargetNameFromCommand(
      commandFocus,
      /^.*?(?:замьють|замьют|выключи\s+микрофон|отключи\s+микрофон|заглуши|выключи\s+звук)\s+/i,
    );
    if (targetName) {
      return {
        content: "",
        toolCalls: [
          {
            id: "heur_room_mute",
            name: "room_mute_participant",
            arguments: {
              targetName,
              kind: "audio",
              reason: `Запрос участника: ${commandFocus}`,
            },
          },
        ],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
  }

  if (
    availableTools.has("room_lobby_action") &&
    /(впусти|пусти|прими|отклони|кто\s+в\s+ожидании|лобби|комнат[аеу]\s+ожидания)/i.test(cmdLower)
  ) {
    const isReject = /отклони|не\s+пускай/i.test(cmdLower);
    const isList = /кто\s+в\s+ожидании|покажи|список/i.test(cmdLower);
    const isAll = /всех|всю/i.test(cmdLower);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_room_lobby",
          name: "room_lobby_action",
          arguments: {
            action: isList ? "list" : isReject ? "reject" : isAll ? "admit_all" : "admit",
            reason: `Запрос участника: ${commandFocus}`,
          },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("room_get_state") &&
    /(кто\s+в\s+комнате|кто\s+на\s+встрече|список\s+участников|статус\s+комнаты)/i.test(cmdLower)
  ) {
    return {
      content: "",
      toolCalls: [{ id: "heur_room_state", name: "room_get_state", arguments: {} }],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (/(заверши|закрой|закончи)\s+встреч/i.test(cmdLower)) {
    if (availableTools.has("room_end_meeting")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "heur_room_end",
            name: "room_end_meeting",
            arguments: { reason: `Команда организатора: ${commandFocus}` },
          },
        ],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
    return {
      content: "Завершить встречу для всех может только её организатор.",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Jira create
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
            summary: cleanTitle || "Задача по итогам встречи",
            description: `Создано Плюшкиным по запросу со встречи:\n${commandFocus}`,
          },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Jira search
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
      modelUsed: "builtin-ru-v2",
    };
  }

  // Confluence search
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
      modelUsed: "builtin-ru-v2",
    };
  }

  // Schedule LSM.Comms meeting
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
      modelUsed: "builtin-ru-v2",
    };
  }

  // Poll creation
  if (
    availableTools.has("room_create_poll") &&
    /(создай|запусти|сделай|проведи).*(опрос|голосование)/i.test(cmdLower)
  ) {
    const cleanQ = commandFocus
      .replace(/^.*?(?:опрос|голосование)\s*(?:на тему|по вопросу|про|о)?\s*/i, "")
      .trim();
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_room_poll",
          name: "room_create_poll",
          arguments: {
            question: cleanQ || "Согласны с предложением?",
            options: ["Да", "Нет", "Нужно обсудить"],
          },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Calendar availability / schedule
  if (
    availableTools.has("calendar_check_availability") &&
    /(когда\s+свобод|проверь\s+занятост|подбери\s+слот|свободное\s+окно|свободен\s+ли)/i.test(
      cmdLower,
    )
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_cal_avail",
          name: "calendar_check_availability",
          arguments: { durationMinutes: 30 },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("calendar_list_schedule") &&
    /(мо[ёе]\s+расписани|что\s+в\s+календаре|какие\s+встречи\s+сегодня|расписание\s+на)/i.test(
      cmdLower,
    )
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_cal_sched",
          name: "calendar_list_schedule",
          arguments: {},
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Transcript / chat history search
  if (
    availableTools.has("meeting_search_transcript") &&
    /(что\s+говорил|найди\s+в\s+транскрипте|напомни\s+что\s+обсуждали|поищи\s+в\s+записи|кто\s+сказал)/i.test(
      cmdLower,
    )
  ) {
    const q = commandFocus
      .replace(/^.*?(?:говорил[аи]?|сказал[аи]?|обсуждали|транскрипте)\s*(?:про|о|об)?\s*/i, "")
      .trim()
      .slice(0, 100);
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_search_transcript",
          name: "meeting_search_transcript",
          arguments: { query: q || "" },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (
    availableTools.has("comms_read_chat_history") &&
    /(что\s+писали\s+в\s+чате|прочитай\s+чат|истори[яю]\s+чата|последние\s+сообщения)/i.test(
      cmdLower,
    )
  ) {
    return {
      content: "",
      toolCalls: [
        {
          id: "heur_read_chat",
          name: "comms_read_chat_history",
          arguments: { limit: 15 },
        },
      ],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Chat send
  if (
    availableTools.has("comms_send_chat_message") &&
    /(напиши|отправь|скинь).*(чат|сообщен)/i.test(cmdLower)
  ) {
    const msg = commandFocus
      .replace(/^.*?(?:в\s+чат|чат|сообщение)\s*/i, "")
      .trim();
    if (msg) {
      return {
        content: "",
        toolCalls: [
          {
            id: "heur_comms_chat",
            name: "comms_send_chat_message",
            arguments: { content: msg },
          },
        ],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
  }

  // Post-meeting summary prompt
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
      ].join("\n"),
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  // Repeat / resume interrupted speech memory (handles "повтори", "что ты хотел сказать?", "договори")
  if (
    /(повтори|что\s+(ты\s+)?хотел\s+сказать|что\s+(ты\s+)?говорил|договори|скажи\s+ещ[её]\s+раз|ещ[её]\s+раз\s+повтори|продолжи|теперь\s+говори)/i.test(
      cmdLower,
    )
  ) {
    const interruptedMatch = lastUser.match(
      /ВАЖНО\s+[—-]\s+твоя\s+последняя\s+недосказанная\/перебитая\s+реплика[^:]*:\s*\n"([^"]+)"/i,
    );
    const lastSpokenMatch = lastUser.match(
      /Твоя\s+последняя\s+сказанная\s+реплика:\s*\n"([^"]+)"/i,
    );
    const remembered = interruptedMatch?.[1]?.trim() || lastSpokenMatch?.[1]?.trim();
    if (remembered) {
      return {
        content: interruptedMatch?.[1]
          ? `Я хотел сказать следующее: ${remembered}`
          : `Повторяю: ${remembered}`,
        toolCalls: [],
        providerUsed: "local_heuristic",
        modelUsed: "builtin-ru-v2",
      };
    }
  }

  // Conversational human responses (no robotic capability list spam!)
  if (/^(привет|здравствуй|добрый\s+(день|вечер|утро)|хай)/i.test(cmdLower)) {
    return {
      content: "Привет! Я на связи, чем помочь?",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (/(как\s+(твои\s+)?дела|как\s+ты|как\s+жизнь|как\s+настроение)/i.test(cmdLower)) {
    return {
      content: "Всё отлично, слушаю встречу и готов помочь. Что нужно сделать?",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (/^(спасибо|благодарю|круто|молодец|супер|отлично)/i.test(cmdLower)) {
    return {
      content: "Пожалуйста! Если понадоблюсь, просто позови.",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (/(что\s+(ты\s+)?умеешь|какие\s+функции|чем\s+(можешь\s+)?помочь|расскажи\s+о\s+себе)/i.test(cmdLower)) {
    return {
      content:
        input.speakerTier === "external"
          ? "Могу ответить на вопросы по встрече и написать сообщение в общий чат."
          : "Могу включать запись, управлять микрофонами, впускать гостей, звать коллег, заводить задачи в Джира, искать в Конфлюенс и подводить итоги.",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (/(скажи\s+что|ты\s+тут|ты\s+здесь|слышишь\s+меня|проверка)/i.test(cmdLower)) {
    return {
      content: "Да, я здесь и всё слышу. Чем помочь?",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  if (input.isExternalFallback) {
    return {
      content: "Извини, языковая модель сейчас подвисла и не ответила. Повтори, пожалуйста, через пару секунд.",
      toolCalls: [],
      providerUsed: "local_heuristic",
      modelUsed: "builtin-ru-v2",
    };
  }

  return {
    content: "Я здесь и слушаю. Уточни, пожалуйста, что именно нужно сделать.",
    toolCalls: [],
    providerUsed: "local_heuristic",
    modelUsed: "builtin-ru-v2",
  };
}

export async function runLlmCompletion(input: {
  config: AiAgentRuntimeConfigDTO;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  jsonMode?: boolean;
  maxTokens?: number;
  timeoutMs?: number;
  abortSignal?: AbortSignal;
  preferFastModel?: boolean;
  speakerTier?: SpeakerPrivilegeTier;
  usageContext?: AiUsageContext;
}): Promise<LlmCompletionResult> {
  const { config: cfg, messages, tools, jsonMode } = input;

  if (input.abortSignal?.aborted) {
    const abortErr = new Error("LLM request aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  if (cfg.llmProvider === "local_heuristic") {
    const startedAt = Date.now();
    const res = runLocalHeuristic({
      messages,
      tools,
      jsonMode,
      speakerTier: input.speakerTier,
      isExternalFallback: false,
    });
    reportLlmUsage({
      provider: res.providerUsed,
      model: res.modelUsed,
      status: "ok",
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: Date.now() - startedAt,
      context: input.usageContext,
    });
    return res;
  }

  const rawModels: string[] = [];
  if (input.preferFastModel && cfg.llmFastModel?.trim()) {
    rawModels.push(cfg.llmFastModel.trim());
  }
  rawModels.push(cfg.llmModel || "gpt-4o-mini");
  for (const fb of cfg.llmFallbackModels ?? []) {
    if (fb.trim()) rawModels.push(fb.trim());
  }
  // Auto-add a fast ModelProxy backup if user didn't configure fallback models manually
  if (cfg.llmProvider === "modelproxy" && (cfg.llmFallbackModels ?? []).length === 0) {
    rawModels.push(cfg.llmModel === "gpt-5.6-luna" ? "claude-haiku-4-5" : "gpt-5.6-luna");
  }

  const modelsToTry = Array.from(new Set(rawModels.filter(Boolean)));
  let lastError: Error | null = null;

  const invokeModel = async (model: string): Promise<LlmCompletionResult> => {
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
        jsonMode,
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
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
        jsonMode,
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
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
          jsonMode,
          maxTokens: input.maxTokens,
          timeoutMs: input.timeoutMs,
          abortSignal: input.abortSignal,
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
          jsonMode,
          maxTokens: input.maxTokens,
          timeoutMs: input.timeoutMs,
          abortSignal: input.abortSignal,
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
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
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
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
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
        maxTokens: input.maxTokens,
        timeoutMs: input.timeoutMs,
        abortSignal: input.abortSignal,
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
      maxTokens: input.maxTokens,
      timeoutMs: input.timeoutMs,
      abortSignal: input.abortSignal,
      providerLabel: "openai_compatible",
    });
  };

  const resolveEffectiveBaseUrl = (): string | null => {
    if (cfg.llmProvider === "modelproxy") return cfg.modelProxyUrl || "https://api.modelproxy.org/v1";
    if (cfg.llmProvider === "oauth_subscription") return cfg.oauthApiBaseUrl || cfg.llmBaseUrl || null;
    return cfg.llmBaseUrl || null;
  };

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i]!;
    const attemptStart = Date.now();
    try {
      const result = await invokeModel(model);
      reportLlmUsage({
        provider: result.providerUsed,
        model: result.modelUsed,
        baseUrl: resolveEffectiveBaseUrl(),
        status: "ok",
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: result.usage?.outputTokens ?? 0,
        cachedTokens: result.usage?.cachedTokens ?? 0,
        totalTokens: result.usage?.totalTokens ?? 0,
        providerCostUsd: result.usage?.providerCostUsd ?? null,
        latencyMs: Date.now() - attemptStart,
        context: input.usageContext,
      });
      return result;
    } catch (err) {
      if (input.abortSignal?.aborted) {
        const abortErr = new Error("LLM request aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      const elapsed = Date.now() - attemptStart;
      reportLlmUsage({
        provider: cfg.llmProvider,
        model,
        baseUrl: resolveEffectiveBaseUrl(),
        status: "error",
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: elapsed,
        errorMessage: lastError.message,
        context: input.usageContext,
      });
      const isLastModel = i === modelsToTry.length - 1;
      // Do one quick retry on the same model only if it failed fast (< 2.5s) or has no fallback models left
      if (isRetryableLlmError(err) && !input.abortSignal?.aborted && (isLastModel || elapsed < 2_500)) {
        await sleep(250);
        if (input.abortSignal?.aborted) {
          const abortErr = new Error("LLM request aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        const retryStart = Date.now();
        try {
          const retryResult = await invokeModel(model);
          reportLlmUsage({
            provider: retryResult.providerUsed,
            model: retryResult.modelUsed,
            baseUrl: resolveEffectiveBaseUrl(),
            status: "ok",
            inputTokens: retryResult.usage?.inputTokens ?? 0,
            outputTokens: retryResult.usage?.outputTokens ?? 0,
            cachedTokens: retryResult.usage?.cachedTokens ?? 0,
            totalTokens: retryResult.usage?.totalTokens ?? 0,
            providerCostUsd: retryResult.usage?.providerCostUsd ?? null,
            latencyMs: Date.now() - retryStart,
            context: input.usageContext,
          });
          return retryResult;
        } catch (retryErr) {
          if (input.abortSignal?.aborted) {
            const abortErr = new Error("LLM request aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          lastError = retryErr instanceof Error ? retryErr : new Error(String(retryErr));
          reportLlmUsage({
            provider: cfg.llmProvider,
            model,
            baseUrl: resolveEffectiveBaseUrl(),
            status: "error",
            inputTokens: 0,
            outputTokens: 0,
            latencyMs: Date.now() - retryStart,
            errorMessage: lastError.message,
            context: input.usageContext,
          });
        }
      }
    }
  }

  console.warn("[plushkin:llm] Falling back to local_heuristic after error:", lastError?.message);
  return runLocalHeuristic({
    messages,
    tools,
    jsonMode,
    speakerTier: input.speakerTier,
    isExternalFallback: true,
  });
}
