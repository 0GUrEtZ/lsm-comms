export type AiUsageCostSource = "provider" | "estimated" | "free";

export interface LlmModelPricing {
  /** USD per 1,000,000 input tokens */
  inputPerMillionUsd: number;
  /** USD per 1,000,000 output tokens */
  outputPerMillionUsd: number;
  /** Optional USD per 1,000,000 cached input tokens (defaults to 25% of input rate) */
  cachedInputPerMillionUsd?: number;
}

const FREE_LLM_PROVIDERS = new Set(["local_heuristic", "heuristic"]);
const FREE_STT_ENGINES = new Set([
  "gigaam_onnx",
  "whisper_cpp",
  "client_webspeech",
  "disabled",
  "none",
  "none_configured",
]);
const FREE_TTS_ENGINES = new Set([
  "teratts_v2",
  "silero_v5",
  "piper",
  "edge_neural",
  "system_os",
  "client_browser",
]);

/**
 * Checks whether an API base URL points to a local / self-hosted / private-network service
 * (localhost, loopback, RFC1918, .local, or single-label Docker service hostname).
 */
export function isLocalOrPrivateEndpoint(rawUrl?: string | null): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".lan") ||
      !host.includes(".")
    ) {
      return true;
    }
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    return false;
  } catch {
    return false;
  }
}

interface PricingPattern {
  match: RegExp;
  pricing: LlmModelPricing;
}

// Reference USD pricing per 1M tokens (used when provider doesn't return exact billing cost)
const LLM_PRICING_PATTERNS: PricingPattern[] = [
  // OpenAI / ModelProxy GPT-5 / GPT-6 family
  { match: /\bgpt-6(\.\d+)?-astra\b/i, pricing: { inputPerMillionUsd: 5.0, outputPerMillionUsd: 15.0 } },
  { match: /\bgpt-6(\.\d+)?-terra\b/i, pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 } },
  { match: /\bgpt-6(\.\d+)?-sol\b/i, pricing: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 6.0 } },
  { match: /\bgpt-6(\.\d+)?-luna\b/i, pricing: { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 } },
  { match: /\bgpt-5(\.\d+)?-terra\b/i, pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 } },
  { match: /\bgpt-5(\.\d+)?-sol\b/i, pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 5.0 } },
  { match: /\bgpt-5(\.\d+)?-luna\b/i, pricing: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 1.0 } },
  { match: /\bgpt-5(\.\d+)?-mini\b/i, pricing: { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2.0 } },
  { match: /\bgpt-5(\.\d+)?-nano\b/i, pricing: { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4 } },
  { match: /\bgpt-5\b/i, pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 } },

  // OpenAI GPT-4.x & reasoning models
  { match: /\bgpt-4\.1-nano\b/i, pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 } },
  { match: /\bgpt-4\.1-mini\b/i, pricing: { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 } },
  { match: /\bgpt-4\.1\b/i, pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 } },
  { match: /\bgpt-4o-mini\b/i, pricing: { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 } },
  { match: /\bgpt-4o\b/i, pricing: { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 } },
  { match: /\bo4-mini\b/i, pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 } },
  { match: /\bo3-mini\b/i, pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 } },
  { match: /\bo3\b/i, pricing: { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 } },
  { match: /\bo1-mini\b/i, pricing: { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 } },
  { match: /\bo1\b/i, pricing: { inputPerMillionUsd: 15.0, outputPerMillionUsd: 60.0 } },

  // Anthropic Claude
  { match: /\bclaude[-_/]?opus\b/i, pricing: { inputPerMillionUsd: 15.0, outputPerMillionUsd: 75.0 } },
  { match: /\bclaude[-_/]?fable\b/i, pricing: { inputPerMillionUsd: 6.0, outputPerMillionUsd: 30.0 } },
  { match: /\bclaude[-_/]?sonnet\b/i, pricing: { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 } },
  { match: /\bclaude[-_/]?haiku\b/i, pricing: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4.0 } },
  { match: /\bclaude\b/i, pricing: { inputPerMillionUsd: 3.0, outputPerMillionUsd: 15.0 } },

  // Google Gemini
  { match: /\bgemini[-_/]?2\.5[-_/]?pro\b/i, pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0 } },
  { match: /\bgemini[-_/]?2\.5[-_/]?flash[-_/]?lite\b/i, pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 } },
  { match: /\bgemini[-_/]?2\.5[-_/]?flash\b/i, pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 } },
  { match: /\bgemini[-_/]?2\.0[-_/]?flash\b/i, pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 } },
  { match: /\bgemini[-_/]?1\.5[-_/]?pro\b/i, pricing: { inputPerMillionUsd: 1.25, outputPerMillionUsd: 5.0 } },
  { match: /\bgemini\b/i, pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.5 } },

  // Z.AI GLM
  { match: /\bglm[-_/]?5(\.\d+)?[-_/]?flash\b/i, pricing: { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 } },
  { match: /\bglm[-_/]?5(\.\d+)?[-_/]?turbo\b/i, pricing: { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 } },
  { match: /\bglm[-_/]?5\b/i, pricing: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 2.5 } },

  // DeepSeek / Qwen / Llama / Mistral (hosted APIs)
  { match: /\bdeepseek[-_/]?r1\b/i, pricing: { inputPerMillionUsd: 0.55, outputPerMillionUsd: 2.19 } },
  { match: /\bdeepseek\b/i, pricing: { inputPerMillionUsd: 0.27, outputPerMillionUsd: 1.1 } },
  { match: /\bqwen\b/i, pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 1.2 } },
  { match: /\bllama\b/i, pricing: { inputPerMillionUsd: 0.2, outputPerMillionUsd: 0.8 } },
  { match: /\bmistral\b/i, pricing: { inputPerMillionUsd: 0.3, outputPerMillionUsd: 0.9 } },
];

const DEFAULT_CLOUD_LLM_PRICING: LlmModelPricing = {
  inputPerMillionUsd: 0.5,
  outputPerMillionUsd: 1.5,
};

export function lookupLlmModelPricing(model: string): LlmModelPricing {
  const normalized = (model || "").trim();
  for (const entry of LLM_PRICING_PATTERNS) {
    if (entry.match.test(normalized)) {
      return entry.pricing;
    }
  }
  return DEFAULT_CLOUD_LLM_PRICING;
}

export function usdToMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.round(usd * 1_000_000);
}

export function microUsdToUsd(microUsd: number): number {
  if (!Number.isFinite(microUsd) || microUsd <= 0) return 0;
  return Number((microUsd / 1_000_000).toFixed(6));
}

export function estimateLlmCostMicroUsd(input: {
  provider: string;
  model: string;
  baseUrl?: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  providerCostUsd?: number | null;
}): { costMicroUsd: number; costSource: AiUsageCostSource } {
  if (
    typeof input.providerCostUsd === "number" &&
    Number.isFinite(input.providerCostUsd) &&
    input.providerCostUsd >= 0
  ) {
    return {
      costMicroUsd: usdToMicroUsd(input.providerCostUsd),
      costSource: "provider",
    };
  }

  const providerLower = (input.provider || "").toLowerCase();
  if (FREE_LLM_PROVIDERS.has(providerLower)) {
    return { costMicroUsd: 0, costSource: "free" };
  }

  if (
    providerLower === "openai_compatible" &&
    isLocalOrPrivateEndpoint(input.baseUrl)
  ) {
    return { costMicroUsd: 0, costSource: "free" };
  }

  const inTok = Math.max(0, Number(input.inputTokens) || 0);
  const outTok = Math.max(0, Number(input.outputTokens) || 0);
  const cachedTok = Math.min(inTok, Math.max(0, Number(input.cachedTokens) || 0));
  const billableInTok = Math.max(0, inTok - cachedTok);

  if (inTok === 0 && outTok === 0) {
    return { costMicroUsd: 0, costSource: "estimated" };
  }

  const pricing = lookupLlmModelPricing(input.model);
  const cachedRate = pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd * 0.25;
  const usd =
    (billableInTok * pricing.inputPerMillionUsd +
      cachedTok * cachedRate +
      outTok * pricing.outputPerMillionUsd) /
    1_000_000;

  return {
    costMicroUsd: usdToMicroUsd(usd),
    costSource: "estimated",
  };
}

export function estimateSttCostMicroUsd(input: {
  engine: string;
  model: string;
  baseUrl?: string | null;
  audioDurationMs: number;
}): { costMicroUsd: number; costSource: AiUsageCostSource } {
  const engineLower = (input.engine || "").toLowerCase();
  if (FREE_STT_ENGINES.has(engineLower) || isLocalOrPrivateEndpoint(input.baseUrl)) {
    return { costMicroUsd: 0, costSource: "free" };
  }

  const minutes = Math.max(0, Number(input.audioDurationMs) || 0) / 60_000;
  if (minutes <= 0) {
    return { costMicroUsd: 0, costSource: "estimated" };
  }

  const modelLower = (input.model || "").toLowerCase();
  let usdPerMinute = 0.006; // OpenAI whisper-1 default ($0.006/min)
  if (modelLower.includes("gpt-4o-mini-transcribe")) {
    usdPerMinute = 0.003;
  } else if (modelLower.includes("turbo") && (input.baseUrl || "").toLowerCase().includes("groq")) {
    usdPerMinute = 0.00067; // Groq whisper-large-v3-turbo ($0.04/hr)
  }

  return {
    costMicroUsd: usdToMicroUsd(minutes * usdPerMinute),
    costSource: "estimated",
  };
}

export function estimateTtsCostMicroUsd(input: {
  engine: string;
  model: string;
  baseUrl?: string | null;
  charactersCount: number;
}): { costMicroUsd: number; costSource: AiUsageCostSource } {
  const engineLower = (input.engine || "").toLowerCase();
  if (FREE_TTS_ENGINES.has(engineLower) || isLocalOrPrivateEndpoint(input.baseUrl)) {
    return { costMicroUsd: 0, costSource: "free" };
  }

  const chars = Math.max(0, Number(input.charactersCount) || 0);
  if (chars <= 0) {
    return { costMicroUsd: 0, costSource: "estimated" };
  }

  const modelLower = (input.model || "").toLowerCase();
  let usdPerMillionChars = 15.0; // OpenAI tts-1 ($15 / 1M chars)
  if (modelLower.includes("tts-1-hd")) {
    usdPerMillionChars = 30.0;
  } else if (modelLower.includes("gpt-4o-mini-tts")) {
    usdPerMillionChars = 12.0;
  }

  return {
    costMicroUsd: usdToMicroUsd((chars * usdPerMillionChars) / 1_000_000),
    costSource: "estimated",
  };
}
