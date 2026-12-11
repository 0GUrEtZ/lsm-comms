import {
  estimateLlmCostMicroUsd,
  estimateSttCostMicroUsd,
  estimateTtsCostMicroUsd,
  type AiUsageCostSource,
  type AiUsageOperation,
  type ConnectorReportAiUsageInput,
} from "@lsm/shared";
import { getAgentSecret, getApiBaseUrl } from "./config-client.js";

export interface AiUsageContext {
  operation?: AiUsageOperation;
  callSessionId?: string | null;
  conversationId?: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuid(val?: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

export function reportAiUsage(payload: ConnectorReportAiUsageInput): void {
  if (
    process.env.PLUSHKIN_DISABLE_USAGE_REPORTING === "true" ||
    process.env.NODE_ENV === "test"
  ) {
    return;
  }

  const body: ConnectorReportAiUsageInput = {
    ...payload,
    callSessionId: normalizeUuid(payload.callSessionId),
    conversationId: normalizeUuid(payload.conversationId),
  };

  void fetch(`${getApiBaseUrl()}/api/v1/connector/usage`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-lsm-agent-secret": getAgentSecret(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4_000),
  }).catch(() => {
    // Telemetry is best-effort and must never break meeting/chat flows
  });
}

export function reportLlmUsage(input: {
  provider: string;
  model: string;
  baseUrl?: string | null;
  status: "ok" | "error";
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  totalTokens?: number;
  providerCostUsd?: number | null;
  latencyMs: number;
  errorMessage?: string | null;
  context?: AiUsageContext;
}): void {
  const inTok = Math.max(0, Math.round(input.inputTokens));
  const outTok = Math.max(0, Math.round(input.outputTokens));
  const cachedTok = Math.max(0, Math.round(input.cachedTokens ?? 0));
  const totalTok = Math.max(inTok + outTok, Math.round(input.totalTokens ?? 0));

  const cost =
    input.status === "error" && totalTok === 0
      ? { costMicroUsd: 0, costSource: "estimated" as AiUsageCostSource }
      : estimateLlmCostMicroUsd({
          provider: input.provider,
          model: input.model,
          baseUrl: input.baseUrl,
          inputTokens: inTok,
          outputTokens: outTok,
          cachedTokens: cachedTok,
          providerCostUsd: input.providerCostUsd,
        });

  reportAiUsage({
    serviceType: "llm",
    operation: input.context?.operation ?? "other",
    provider: input.provider,
    model: input.model,
    status: input.status,
    callSessionId: input.context?.callSessionId ?? null,
    conversationId: input.context?.conversationId ?? null,
    inputTokens: inTok,
    outputTokens: outTok,
    cachedTokens: cachedTok,
    totalTokens: totalTok,
    audioDurationMs: 0,
    charactersCount: 0,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    costMicroUsd: cost.costMicroUsd,
    costSource: cost.costSource,
    errorMessage: input.errorMessage ?? null,
  });
}

export function reportSttUsage(input: {
  engine: string;
  model: string;
  baseUrl?: string | null;
  status: "ok" | "error";
  audioDurationMs: number;
  latencyMs: number;
  operation?: "stt_realtime" | "stt_postprocess";
  errorMessage?: string | null;
  context?: AiUsageContext;
}): void {
  const durMs = Math.max(0, Math.round(input.audioDurationMs));
  const cost =
    input.status === "error"
      ? { costMicroUsd: 0, costSource: "estimated" as AiUsageCostSource }
      : estimateSttCostMicroUsd({
          engine: input.engine,
          model: input.model,
          baseUrl: input.baseUrl,
          audioDurationMs: durMs,
        });

  reportAiUsage({
    serviceType: "stt",
    operation: input.operation ?? input.context?.operation ?? "stt_realtime",
    provider: input.engine,
    model: input.model,
    status: input.status,
    callSessionId: input.context?.callSessionId ?? null,
    conversationId: input.context?.conversationId ?? null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    audioDurationMs: durMs,
    charactersCount: 0,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    costMicroUsd: cost.costMicroUsd,
    costSource: cost.costSource,
    errorMessage: input.errorMessage ?? null,
  });
}

export function reportTtsUsage(input: {
  engine: string;
  model: string;
  baseUrl?: string | null;
  status: "ok" | "error";
  charactersCount: number;
  latencyMs: number;
  errorMessage?: string | null;
  context?: AiUsageContext;
}): void {
  const chars = Math.max(0, Math.round(input.charactersCount));
  const cost =
    input.status === "error"
      ? { costMicroUsd: 0, costSource: "estimated" as AiUsageCostSource }
      : estimateTtsCostMicroUsd({
          engine: input.engine,
          model: input.model,
          baseUrl: input.baseUrl,
          charactersCount: chars,
        });

  reportAiUsage({
    serviceType: "tts",
    operation: input.context?.operation ?? "tts_reply",
    provider: input.engine,
    model: input.model,
    status: input.status,
    callSessionId: input.context?.callSessionId ?? null,
    conversationId: input.context?.conversationId ?? null,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    audioDurationMs: 0,
    charactersCount: chars,
    latencyMs: Math.max(0, Math.round(input.latencyMs)),
    costMicroUsd: cost.costMicroUsd,
    costSource: cost.costSource,
    errorMessage: input.errorMessage ?? null,
  });
}
