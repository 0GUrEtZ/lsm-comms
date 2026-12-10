const TECH_PRONUNCIATION_MAP: ReadonlyArray<[RegExp, string]> = [
  [/\bLSM\.Comms\b/gi, "ЛСМ Комс"],
  [/\bConfluence\b/gi, "Конфлюенс"],
  [/\bJira\b/gi, "Джира"],
  [/\bLiveKit\b/gi, "ЛайвКит"],
  [/\bAI\b/g, "ИИ"],
];

/**
 * Strips markdown, URLs, UUIDs, emojis, brackets and punctuation noise
 * so TTS engines read natural Russian speech instead of pronouncing symbols.
 */
export function sanitizeTextForSpeech(raw: string, maxLength = 550): string {
  if (!raw || !raw.trim()) return "";

  const hadCodeBlock = /```[\s\S]*?```/.test(raw);
  const hadUrl = /https?:\/\/\S+/i.test(raw);

  let text = raw
    // Replace code blocks cleanly
    .replace(/```[\s\S]*?```/g, ", код отправил в чат, ")
    // Unwrap inline code
    .replace(/`([^`]+)`/g, "$1")
    // Convert markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|\/)[^)]*\)/gi, "$1")
    // Remove raw URLs
    .replace(/https?:\/\/\S+/gi, "")
    // Remove UUIDs (e.g. session/meeting IDs)
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    // Strip markdown heading prefixes and quote markers
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    // Convert bullet/numbered list items into natural pauses
    .replace(/(?:^|\n)\s*(?:[-*•]+|\d+[.)])\s+/g, ". ")
    // Remove emojis and variation selectors
    .replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, " ")
    // Convert line breaks into pauses
    .replace(/\r?\n+/g, ". ");

  for (const [pattern, spoken] of TECH_PRONUNCIATION_MAP) {
    text = text.replace(pattern, spoken);
  }

  text = text
    // Replace standalone dashes / em-dashes with commas for natural breathing
    .replace(/\s+[—–-]+\s+/g, ", ")
    // Strip markdown formatting and special symbols that TTS often reads aloud or stumbles on
    .replace(/[«»""''„“”()[\]{}<>\\/|_*#~^@&=+]/g, " ")
    // Remove orphaned colons before end of sentence/string (e.g. after stripping URL)
    .replace(/:\s*(?=[.!?]|$)/g, "")
    // Normalize whitespace before punctuation
    .replace(/\s+([,.!?;:])/g, "$1")
    // Collapse repeated punctuation
    .replace(/([,;:])(?:\s*[,;:])+/g, "$1")
    .replace(/([.!?])(?:\s*[.!?])+/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([.!?])\s*,+/g, "$1 ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,.:;!?-]+/, "")
    .trim();

  if (!text) {
    if (hadCodeBlock) return "Код отправил в чат.";
    if (hadUrl) return "Ссылку отправил в чат.";
    return "";
  }

  if (text.length <= maxLength) {
    return text;
  }

  const sliced = text.slice(0, maxLength);
  const lastSentenceEnd = Math.max(
    sliced.lastIndexOf(". "),
    sliced.lastIndexOf("! "),
    sliced.lastIndexOf("? "),
  );
  if (lastSentenceEnd >= Math.floor(maxLength * 0.45)) {
    return sliced.slice(0, lastSentenceEnd + 1).trim();
  }
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLength * 0.6)) {
    return `${sliced.slice(0, lastSpace).replace(/[,:;—-]+$/, "").trim()}.`;
  }
  return sliced.trim();
}

function tokenizeNormalized(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

/**
 * Computes token containment similarity (0..1) of `candidate` inside `reference`.
 * Useful on the client to detect when the mic picks up Plushkin's own TTS audio.
 */
export function computeTextSimilarity(reference: string, candidate: string): number {
  const refTokens = tokenizeNormalized(reference);
  const candTokens = tokenizeNormalized(candidate);
  if (refTokens.length === 0 || candTokens.length === 0) return 0;

  const refSet = new Set(refTokens);
  let matches = 0;
  for (const tok of candTokens) {
    if (refSet.has(tok)) matches++;
  }
  return matches / candTokens.length;
}
