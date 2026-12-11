/**
 * Zero-XSS structured Markdown parser for chat messages.
 * Produces a typed AST (blocks + inline nodes) and never emits raw HTML strings.
 */

export type MarkdownInlineNode =
  | { type: "text"; text: string }
  | { type: "code"; code: string }
  | { type: "bold"; children: MarkdownInlineNode[] }
  | { type: "italic"; children: MarkdownInlineNode[] }
  | { type: "strike"; children: MarkdownInlineNode[] }
  | { type: "link"; url: string; label: string }
  | {
      type: "mention";
      raw: string;
      target: string;
      isAll: boolean;
      isAi: boolean;
    };

export type MarkdownBlockNode =
  | { type: "paragraph"; children: MarkdownInlineNode[] }
  | { type: "code_block"; language: string | null; code: string }
  | { type: "blockquote"; children: MarkdownBlockNode[] };

const TRAILING_PUNCTUATION_RE = /[.,;:!?'"\u00BB\u201D\u2019\u2026<>]+$/;
const URL_START_RE = /^https?:\/\/[^\s<>"'`]+/i;
const MENTION_BODY_RE = /^@([\p{L}\p{N}_-]{1,64})/u;
const WORD_OR_EMAIL_PREFIX_RE = /[\p{L}\p{N}._%+-]/u;

/**
 * Strips unbalanced closing delimiters and trailing sentence punctuation from a candidate URL.
 * Validates that the resulting URL parses cleanly as HTTP or HTTPS with a non-empty hostname.
 */
export function cleanMatchedUrl(rawCandidate: string): { url: string; trailing: string } | null {
  let candidate = rawCandidate;

  while (candidate.length > 0) {
    const prev = candidate;

    // Strip standard trailing punctuation (periods, commas, exclamation, quotes, etc.)
    candidate = candidate.replace(TRAILING_PUNCTUATION_RE, "");

    // Balance closing parens/brackets/braces: only keep ')' if matching '(' exists inside URL
    const pairs: Array<[string, string]> = [
      ["(", ")"],
      ["[", "]"],
      ["{", "}"],
    ];
    for (const [open, close] of pairs) {
      while (candidate.endsWith(close)) {
        let openCount = 0;
        let closeCount = 0;
        for (let i = 0; i < candidate.length; i += 1) {
          if (candidate[i] === open) openCount += 1;
          else if (candidate[i] === close) closeCount += 1;
        }
        if (closeCount > openCount) {
          candidate = candidate.slice(0, -1);
        } else {
          break;
        }
      }
    }

    if (candidate === prev) {
      break;
    }
  }

  if (!candidate) {
    return null;
  }

  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
  } catch {
    return null;
  }

  return {
    url: candidate,
    trailing: rawCandidate.slice(candidate.length),
  };
}

/**
 * Extracts clean unique HTTP/HTTPS URLs from message text in order of appearance.
 */
export function extractUrlsFromText(text: string): string[] {
  if (!text) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  const re = /https?:\/\/[^\s<>"'`]+/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const cleaned = cleanMatchedUrl(match[0]);
    if (cleaned && !seen.has(cleaned.url)) {
      seen.add(cleaned.url);
      urls.push(cleaned.url);
    }
  }
  return urls;
}

function pushText(nodes: MarkdownInlineNode[], value: string): void {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === "text") {
    last.text += value;
  } else {
    nodes.push({ type: "text", text: value });
  }
}

function findInlineDelimiterClose(
  input: string,
  fromIndex: number,
  delimiter: string,
): number {
  let idx = fromIndex;
  while (idx < input.length) {
    const found = input.indexOf(delimiter, idx);
    if (found === -1) return -1;

    if (delimiter === "**") {
      // If we hit `***` (triple star), close `**` on the trailing two stars so inner `*...*` stays intact
      if (input[found + 2] === "*" && input[found + 3] !== "*") {
        const charBeforeTriple = input[found];
        if (charBeforeTriple && !/\s/.test(input[found - 1] ?? "")) {
          return found + 1;
        }
      }
    }

    // Disallow whitespace immediately before closing delimiter (prevents `2 * 3 * 4`)
    const charBefore = input[found - 1];
    if (charBefore && !/\s/.test(charBefore)) {
      if (delimiter === "*") {
        // When looking for single `*`, avoid prematurely matching the start of `**`
        if (input[found + 1] === "*") {
          if (input[found + 2] === "*") {
            return found;
          }
          idx = found + 2;
          continue;
        }
      }
      return found;
    }

    idx = found + delimiter.length;
  }
  return -1;
}

function parseInlineNodes(text: string, depth = 0): MarkdownInlineNode[] {
  if (!text) return [];
  if (depth > 8) {
    return [{ type: "text", text }];
  }

  const nodes: MarkdownInlineNode[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Inline code (`...` or ``...``)
    if (ch === "`") {
      let tickCount = 1;
      while (text[i + tickCount] === "`") {
        tickCount += 1;
      }
      const closingFence = "`".repeat(tickCount);
      const searchStart = i + tickCount;
      let closeIdx = text.indexOf(closingFence, searchStart);
      // Ensure exact backtick run match on close
      while (closeIdx !== -1) {
        const beforeOk = text[closeIdx - 1] !== "`";
        const afterOk = text[closeIdx + tickCount] !== "`";
        if (beforeOk && afterOk) {
          break;
        }
        closeIdx = text.indexOf(closingFence, closeIdx + 1);
      }

      if (closeIdx !== -1) {
        let code = text.slice(searchStart, closeIdx);
        // CommonMark: strip single leading+trailing space if surrounded by spaces and non-empty
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          /[^ ]/.test(code)
        ) {
          code = code.slice(1, -1);
        }
        if (code.length > 0 && !code.includes("\n")) {
          nodes.push({ type: "code", code });
          i = closeIdx + tickCount;
          continue;
        }
      }

      pushText(nodes, text.slice(i, i + tickCount));
      i += tickCount;
      continue;
    }

    // 2. Auto-linked HTTP/HTTPS URL (matched BEFORE formatting/mentions so URLs with * or _ or @ stay intact)
    if (
      (ch === "h" || ch === "H") &&
      (text.slice(i, i + 7).toLowerCase() === "http://" ||
        text.slice(i, i + 8).toLowerCase() === "https://")
    ) {
      const prevChar = i > 0 ? text[i - 1]! : "";
      if (!prevChar || !/[\p{L}\p{N}]/u.test(prevChar)) {
        const slice = text.slice(i);
        const urlMatch = URL_START_RE.exec(slice);
        if (urlMatch) {
          const cleaned = cleanMatchedUrl(urlMatch[0]);
          if (cleaned) {
            nodes.push({ type: "link", url: cleaned.url, label: cleaned.url });
            i += cleaned.url.length;
            continue;
          }
        }
      }
    }

    // 3. Bold (**...** or ***...***)
    if (ch === "*" && text[i + 1] === "*") {
      const nextChar = text[i + 2];
      const isTripleStart = nextChar === "*" && text[i + 3] && !/\s/.test(text[i + 3]!) && text[i + 3] !== "*";
      if (nextChar && !/\s/.test(nextChar) && (nextChar !== "*" || isTripleStart)) {
        const closeIdx = findInlineDelimiterClose(text, i + 2, "**");
        if (closeIdx > i + 2) {
          const inner = text.slice(i + 2, closeIdx);
          nodes.push({
            type: "bold",
            children: parseInlineNodes(inner, depth + 1),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 4. Italic (*...*) — intentionally does NOT use `_` so snake_case identifiers stay untouched
    if (ch === "*" && text[i + 1] !== "*") {
      const nextChar = text[i + 1];
      if (nextChar && !/\s/.test(nextChar)) {
        const closeIdx = findInlineDelimiterClose(text, i + 1, "*");
        if (closeIdx > i + 1) {
          const inner = text.slice(i + 1, closeIdx);
          nodes.push({
            type: "italic",
            children: parseInlineNodes(inner, depth + 1),
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // 5. Strikethrough (~~...~~)
    if (ch === "~" && text[i + 1] === "~") {
      const nextChar = text[i + 2];
      if (nextChar && !/\s/.test(nextChar) && nextChar !== "~") {
        const closeIdx = findInlineDelimiterClose(text, i + 2, "~~");
        if (closeIdx > i + 2) {
          const inner = text.slice(i + 2, closeIdx);
          nodes.push({
            type: "strike",
            children: parseInlineNodes(inner, depth + 1),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 6. @mentions (@all, @Плюшкин, @Name) — avoid matching emails like user@domain.com
    if (ch === "@") {
      const prevChar = i > 0 ? text[i - 1]! : "";
      if (!prevChar || !WORD_OR_EMAIL_PREFIX_RE.test(prevChar)) {
        const mentionMatch = MENTION_BODY_RE.exec(text.slice(i));
        if (mentionMatch) {
          const raw = mentionMatch[0];
          const target = mentionMatch[1]!;
          const lower = target.toLowerCase();
          nodes.push({
            type: "mention",
            raw,
            target,
            isAll: lower === "all" || lower === "все",
            isAi: lower === "плюшкин" || lower === "plushkin",
          });
          i += raw.length;
          continue;
        }
      }
    }

    // Advance plain text to next special character to avoid O(n^2) concatenation
    let nextSpecial = i + 1;
    while (nextSpecial < text.length) {
      const c = text[nextSpecial]!;
      if (
        c === "`" ||
        c === "*" ||
        c === "~" ||
        c === "@" ||
        c === "h" ||
        c === "H"
      ) {
        break;
      }
      nextSpecial += 1;
    }
    pushText(nodes, text.slice(i, nextSpecial));
    i = nextSpecial;
  }

  return nodes;
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,})([^`]*)$/;
const BLOCKQUOTE_LINE_RE = /^[ \t]{0,3}> ?(.*)$/;

function parseBlockLines(lines: string[], depth = 0): MarkdownBlockNode[] {
  const blocks: MarkdownBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Skip blank lines between blocks
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code block: ```lang\n...\n```
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      const language = fenceMatch[2]!.trim() || null;
      const closeFenceRe = new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`);

      let closeLineIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (closeFenceRe.test(lines[j]!)) {
          closeLineIdx = j;
          break;
        }
      }

      if (closeLineIdx !== -1) {
        const code = lines.slice(i + 1, closeLineIdx).join("\n");
        blocks.push({
          type: "code_block",
          language,
          code,
        });
        i = closeLineIdx + 1;
        continue;
      }
    }

    // 2. Blockquote: > ...
    if (depth < 8 && BLOCKQUOTE_LINE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const qMatch = BLOCKQUOTE_LINE_RE.exec(lines[i]!);
        if (!qMatch) break;
        quoteLines.push(qMatch[1]!);
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        children: parseBlockLines(quoteLines, depth + 1),
      });
      continue;
    }

    // 3. Paragraph: contiguous non-blank lines until another block starter or blank line
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.trim() === "") break;
      if (paraLines.length > 0) {
        if (depth < 8 && BLOCKQUOTE_LINE_RE.test(cur)) break;
        const nextFence = FENCE_OPEN_RE.exec(cur);
        if (nextFence) {
          const fenceLen = nextFence[1]!.length;
          const closeFenceRe = new RegExp(`^[ \\t]{0,3}\`{${fenceLen},}[ \\t]*$`);
          let hasClose = false;
          for (let j = i + 1; j < lines.length; j += 1) {
            if (closeFenceRe.test(lines[j]!)) {
              hasClose = true;
              break;
            }
          }
          if (hasClose) break;
        }
      }
      paraLines.push(cur);
      i += 1;
    }

    if (paraLines.length > 0) {
      blocks.push({
        type: "paragraph",
        children: parseInlineNodes(paraLines.join("\n")),
      });
    }
  }

  return blocks;
}

/**
 * Parses a chat message string into a zero-XSS structured Markdown AST.
 */
export function parseMessageMarkdown(text: string): MarkdownBlockNode[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  return parseBlockLines(normalized.split("\n"));
}
