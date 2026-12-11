const TECH_PRONUNCIATION_MAP: ReadonlyArray<[RegExp, string]> = [
  [/\bLSM\.Comms\b/gi, "ЛСМ Комс"],
  [/\bConfluence\b/gi, "Конфлюенс"],
  [/\bJira\b/gi, "Джира"],
  [/\bLiveKit\b/gi, "ЛайвКит"],
  [/\bAI\b/g, "ИИ"],
];

export interface SpeechGlossaryEntry {
  term: string;
  aliases?: string[];
  spokenForm?: string;
}

export interface TranscriptGlossaryEntry {
  term: string;
  aliases?: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeGlossaryKey(value: string): string {
  return value.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");
}

function buildPhrasePattern(candidate: string): string {
  const collapsed = candidate.trim().replace(/\s+/g, " ");
  const escaped = escapeRegExp(collapsed);
  return escaped.replace(/[её]/gi, "[её]").replace(/ /g, "\\s+");
}

function applyGlossaryReplacements(
  text: string,
  pairs: ReadonlyArray<{ match: string; replacement: string }>,
): string {
  if (!text || pairs.length === 0) return text;

  const map = new Map<string, string>();
  const uniqueCandidates: string[] = [];

  for (const pair of pairs) {
    const cleanMatch = pair.match.trim();
    const cleanReplacement = pair.replacement.trim();
    if (!cleanMatch || !cleanReplacement) continue;
    const key = normalizeGlossaryKey(cleanMatch);
    if (!key || map.has(key)) continue;
    map.set(key, cleanReplacement);
    uniqueCandidates.push(cleanMatch);
  }

  if (uniqueCandidates.length === 0) return text;

  uniqueCandidates.sort((a, b) => b.length - a.length);
  const pattern = uniqueCandidates.map(buildPhrasePattern).join("|");
  const regex = new RegExp(`(^|[^\\p{L}\\p{N}_])(${pattern})(?=$|[^\\p{L}\\p{N}_])`, "giu");

  return text.replace(regex, (full, prefix: string, matched: string) => {
    const replacement = map.get(normalizeGlossaryKey(matched));
    return replacement ? `${prefix}${replacement}` : full;
  });
}

/**
 * Post-corrects recognized STT text by replacing glossary aliases (and case-variant term forms)
 * with canonical glossary terms using case-insensitive word/phrase boundaries.
 */
export function applyGlossaryToTranscript(
  text: string,
  glossary?: ReadonlyArray<TranscriptGlossaryEntry>,
): string {
  if (!text || !glossary || glossary.length === 0) return text;

  const pairs: Array<{ match: string; replacement: string }> = [];
  for (const entry of glossary) {
    const canonical = entry.term?.trim();
    if (!canonical) continue;
    for (const alias of entry.aliases ?? []) {
      const cleanAlias = alias?.trim();
      if (cleanAlias) {
        pairs.push({ match: cleanAlias, replacement: canonical });
      }
    }
    pairs.push({ match: canonical, replacement: canonical });
  }

  return applyGlossaryReplacements(text, pairs);
}

/**
 * Strips markdown, URLs, UUIDs, emojis, brackets and punctuation noise
 * so TTS engines read natural Russian speech instead of pronouncing symbols.
 * Optionally applies custom glossary `spokenForm` replacements before synthesis.
 */
export function sanitizeTextForSpeech(
  raw: string,
  glossary?: ReadonlyArray<SpeechGlossaryEntry>,
  maxLength?: number,
): string;
export function sanitizeTextForSpeech(
  raw: string,
  maxLength?: number,
  glossary?: ReadonlyArray<SpeechGlossaryEntry>,
): string;
export function sanitizeTextForSpeech(
  raw: string,
  glossaryOrMaxLength?: ReadonlyArray<SpeechGlossaryEntry> | number,
  maybeMaxLengthOrGlossary?: number | ReadonlyArray<SpeechGlossaryEntry>,
): string {
  const glossary = Array.isArray(glossaryOrMaxLength)
    ? glossaryOrMaxLength
    : Array.isArray(maybeMaxLengthOrGlossary)
      ? maybeMaxLengthOrGlossary
      : undefined;
  const maxLength =
    typeof glossaryOrMaxLength === "number"
      ? glossaryOrMaxLength
      : typeof maybeMaxLengthOrGlossary === "number"
        ? maybeMaxLengthOrGlossary
        : 550;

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

  if (glossary && glossary.length > 0) {
    const pairs: Array<{ match: string; replacement: string }> = [];
    for (const entry of glossary) {
      const spoken = entry.spokenForm?.trim();
      if (!spoken) continue;
      if (entry.term?.trim()) {
        pairs.push({ match: entry.term.trim(), replacement: spoken });
      }
      for (const alias of entry.aliases ?? []) {
        if (alias?.trim()) {
          pairs.push({ match: alias.trim(), replacement: spoken });
        }
      }
    }
    text = applyGlossaryReplacements(text, pairs);
  }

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
