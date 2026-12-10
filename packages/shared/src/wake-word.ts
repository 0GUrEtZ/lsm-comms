export const DEFAULT_WAKE_WORDS = [
  "плюшкин",
  "плюшкина",
  "плюшкину",
  "плюшкиным",
  "плюшкине",
  "плюшка",
  "plushkin",
] as const;

export interface WakeWordMatchResult {
  matched: boolean;
  matchedWord: string | null;
  command: string;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Detects if a transcript utterance mentions the wake word (default: "Плюшкин" and Russian inflections)
 * and extracts the phrase that follows it.
 */
export function detectWakeWord(
  text: string,
  wakeWords: readonly string[] = DEFAULT_WAKE_WORDS,
): WakeWordMatchResult {
  const cleaned = text.trim();
  if (!cleaned) {
    return { matched: false, matchedWord: null, command: "" };
  }

  const normalizedWords = wakeWords
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length >= 2);
  if (normalizedWords.length === 0) {
    return { matched: false, matchedWord: null, command: "" };
  }

  // Sort longest first so "плюшкина" matches before "плюшка"
  const sorted = [...new Set(normalizedWords)].sort((a, b) => b.length - a.length);
  const pattern = sorted.map(escapeRegExp).join("|");
  // Unicode-aware boundary for Cyrillic & Latin letters/digits
  const regex = new RegExp(`(^|[^\\p{L}\\p{N}_])(${pattern})(?=$|[^\\p{L}\\p{N}_])`, "iu");
  const match = regex.exec(cleaned);

  if (!match || match.index === undefined) {
    return { matched: false, matchedWord: null, command: "" };
  }

  const prefixLen = match[1]?.length ?? 0;
  const matchedWord = match[2] ?? "";
  const afterIndex = match.index + prefixLen + matchedWord.length;
  const trailing = cleaned
    .slice(afterIndex)
    .replace(/^[\s,.:;!?—–-]+/, "")
    .trim();

  // If user said e.g. "поставь задачу, Плюшкин" (wake word at end), fall back to leading phrase
  const leading = cleaned
    .slice(0, match.index + prefixLen)
    .replace(/[\s,.:;!?—–-]+$/, "")
    .trim();

  const command = trailing.length >= 2 ? trailing : leading || cleaned;

  return {
    matched: true,
    matchedWord,
    command,
  };
}
