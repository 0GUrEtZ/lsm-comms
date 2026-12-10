export const DEFAULT_WAKE_WORDS = [
  "плюшкин",
  "плюшкина",
  "плюшкину",
  "плюшкиным",
  "плюшкине",
  "плюшка",
  "плюшки",
  "плюшке",
  "пюшкин",
  "клюшкин",
  "люшкин",
  "блюшкин",
  "плюшкен",
  "плюшкинг",
  "plushkin",
  "plyushkin",
] as const;

const PLUSHKIN_PHONETIC_ALIASES = [
  "плюшкин",
  "плюшкина",
  "плюшкину",
  "плюшкиным",
  "плюшкине",
  "плюшка",
  "плюшки",
  "плюшке",
  "пюшкин",
  "клюшкин",
  "люшкин",
  "блюшкин",
  "плюшкен",
  "плюшкинг",
  "plushkin",
  "plyushkin",
] as const;

const POLITE_PREFIX_WORDS = new Set([
  "эй",
  "ну",
  "слушай",
  "слушайте",
  "мистер",
  "смистер",
  "господин",
  "товарищ",
  "бот",
  "ассистент",
  "помощник",
  "привет",
  "здравствуй",
  "здравствуйте",
  "алло",
  "ало",
  "окей",
  "ок",
  "скажи",
  "пожалуйста",
  "так",
  "hey",
  "hi",
  "ok",
]);

export interface WakeWordMatchResult {
  matched: boolean;
  matchedWord: string | null;
  command: string;
  isBareWakeWord: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRussian(str: string): string {
  return str.toLowerCase().replace(/ё/g, "е");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;

  const m = a.length;
  const n = b.length;
  const dp = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(
        dp[j]! + 1,
        dp[j - 1]! + 1,
        prev + cost,
      );
      prev = temp;
    }
  }
  return dp[n]!;
}

function stripLeadingPoliteWords(phrase: string): string {
  const words = phrase
    .replace(/^[\s,.:;!?—–-]+/, "")
    .replace(/[\s,.:;!?—–-]+$/, "")
    .split(/\s+/)
    .filter(Boolean);

  let idx = 0;
  while (idx < words.length) {
    const cleanWord = normalizeRussian(words[idx]!.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    if (!cleanWord || POLITE_PREFIX_WORDS.has(cleanWord)) {
      idx++;
    } else {
      break;
    }
  }
  return words.slice(idx).join(" ").trim();
}

function buildResult(
  originalText: string,
  matchedWord: string,
  matchStart: number,
  matchLength: number,
): WakeWordMatchResult {
  const afterIndex = matchStart + matchLength;
  const trailing = originalText
    .slice(afterIndex)
    .replace(/^[\s,.:;!?—–-]+/, "")
    .trim();

  const rawLeading = originalText
    .slice(0, matchStart)
    .replace(/[\s,.:;!?—–-]+$/, "")
    .trim();
  const meaningfulLeading = stripLeadingPoliteWords(rawLeading);

  if (trailing.length >= 2) {
    return {
      matched: true,
      matchedWord,
      command: trailing,
      isBareWakeWord: false,
    };
  }

  if (meaningfulLeading.length >= 2) {
    return {
      matched: true,
      matchedWord,
      command: meaningfulLeading,
      isBareWakeWord: false,
    };
  }

  return {
    matched: true,
    matchedWord,
    command: "",
    isBareWakeWord: true,
  };
}

/**
 * Detects if a transcript utterance mentions the wake word (default: "Плюшкин" and Russian inflections,
 * plus phonetic ASR variants and Levenshtein<=1 fuzzy matching) and extracts the command phrase.
 */
export function detectWakeWord(
  text: string,
  wakeWords: readonly string[] = DEFAULT_WAKE_WORDS,
): WakeWordMatchResult {
  const cleaned = text.trim();
  if (!cleaned) {
    return { matched: false, matchedWord: null, command: "", isBareWakeWord: false };
  }

  const baseWords = wakeWords
    .map((w) => normalizeRussian(w.trim()))
    .filter((w) => w.length >= 2);

  if (baseWords.length === 0) {
    return { matched: false, matchedWord: null, command: "", isBareWakeWord: false };
  }

  const expandedSet = new Set<string>(baseWords);
  if (baseWords.some((w) => w.startsWith("плюшк") || w === "plushkin")) {
    for (const alias of PLUSHKIN_PHONETIC_ALIASES) {
      expandedSet.add(alias);
    }
  }

  // 1. Exact regex pass (longest first so "плюшкина" matches before "плюшка")
  const normalizedText = normalizeRussian(cleaned);
  const sorted = [...expandedSet].sort((a, b) => b.length - a.length);
  const pattern = sorted.map(escapeRegExp).join("|");
  const regex = new RegExp(`(^|[^\\p{L}\\p{N}_])(${pattern})(?=$|[^\\p{L}\\p{N}_])`, "iu");
  const match = regex.exec(normalizedText);

  if (match && match.index !== undefined) {
    const prefixLen = match[1]?.length ?? 0;
    const matchedLen = match[2]?.length ?? 0;
    const start = match.index + prefixLen;
    const originalMatchedWord = cleaned.slice(start, start + matchedLen);
    return buildResult(cleaned, originalMatchedWord, start, matchedLen);
  }

  // 2. Fuzzy pass (Levenshtein <= 1) for >=6-char wake words to catch ASR slips like "пюшкин", "пушкин", "плюшкен"
  const fuzzyTargets = sorted.filter((w) => w.length >= 6);
  if (fuzzyTargets.length === 0) {
    return { matched: false, matchedWord: null, command: "", isBareWakeWord: false };
  }

  const tokenRegex = /[\p{L}\p{N}_]+/gu;
  const tokens: Array<{ raw: string; norm: string; start: number; end: number }> = [];
  let tokMatch: RegExpExecArray | null;
  while ((tokMatch = tokenRegex.exec(cleaned)) !== null) {
    tokens.push({
      raw: tokMatch[0],
      norm: normalizeRussian(tokMatch[0]),
      start: tokMatch.index,
      end: tokMatch.index + tokMatch[0].length,
    });
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.norm.length < 5) continue;

    const matchedTarget = fuzzyTargets.find((target) => {
      if (Math.abs(target.length - tok.norm.length) > 1) return false;
      return levenshtein(tok.norm, target) <= 1;
    });
    if (!matchedTarget) continue;

    // Guard against common dictionary surname "Пушкин" inside non-address sentences (e.g. "читал стихи Пушкина")
    if (tok.norm.startsWith("пушкин")) {
      const beforeText = cleaned.slice(0, tok.start);
      const afterText = cleaned.slice(tok.end);
      const onlyPoliteBefore = stripLeadingPoliteWords(beforeText).length === 0;
      const isLastToken = i === tokens.length - 1;
      const hasCommaOrPunctAround =
        /[,!?:;—–-]\s*$/.test(beforeText) || /^\s*[,!?:;—–-]/.test(afterText);
      if (!onlyPoliteBefore && !isLastToken && !hasCommaOrPunctAround) {
        continue;
      }
    }

    return buildResult(cleaned, tok.raw, tok.start, tok.raw.length);
  }

  return { matched: false, matchedWord: null, command: "", isBareWakeWord: false };
}
