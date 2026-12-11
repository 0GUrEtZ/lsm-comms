import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Clipboard,
  Image,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useAppTheme, type ThemePalette } from "../theme";
import type { LinkPreviewDTO } from "../types";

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
const MARKDOWN_LINK_RE = /^\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)<>"]+)\)/i;
const MENTION_BODY_RE = /^@([\p{L}\p{N}_-]{1,64})/u;
const WORD_OR_EMAIL_PREFIX_RE = /[\p{L}\p{N}._%+-]/u;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,})([^`]*)$/;
const BLOCKQUOTE_LINE_RE = /^[ \t]{0,3}> ?(.*)$/;

function cleanMatchedUrl(rawCandidate: string): { url: string; trailing: string } | null {
  let candidate = rawCandidate;

  while (candidate.length > 0) {
    const prev = candidate;
    candidate = candidate.replace(TRAILING_PUNCTUATION_RE, "");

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

    if (candidate === prev) break;
  }

  if (!candidate) return null;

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
      if (input[found + 2] === "*" && input[found + 3] !== "*") {
        const charBeforeTriple = input[found];
        if (charBeforeTriple && !/\s/.test(input[found - 1] ?? "")) {
          return found + 1;
        }
      }
    }

    const charBefore = input[found - 1];
    if (charBefore && !/\s/.test(charBefore)) {
      if (delimiter === "*") {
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
  if (depth > 8) return [{ type: "text", text }];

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
      while (closeIdx !== -1) {
        const beforeOk = text[closeIdx - 1] !== "`";
        const afterOk = text[closeIdx + tickCount] !== "`";
        if (beforeOk && afterOk) break;
        closeIdx = text.indexOf(closingFence, closeIdx + 1);
      }

      if (closeIdx !== -1) {
        let code = text.slice(searchStart, closeIdx);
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

    // 2. Markdown link [label](https://...)
    if (ch === "[") {
      const mdMatch = MARKDOWN_LINK_RE.exec(text.slice(i));
      if (mdMatch) {
        const label = mdMatch[1]!;
        const cleaned = cleanMatchedUrl(mdMatch[2]!);
        if (cleaned) {
          nodes.push({ type: "link", url: cleaned.url, label });
          i += mdMatch[0].length;
          continue;
        }
      }
    }

    // 3. Auto-linked HTTP/HTTPS URL
    if (
      (ch === "h" || ch === "H") &&
      (text.slice(i, i + 7).toLowerCase() === "http://" ||
        text.slice(i, i + 8).toLowerCase() === "https://")
    ) {
      const prevChar = i > 0 ? text[i - 1]! : "";
      if (!prevChar || !/[\p{L}\p{N}]/u.test(prevChar)) {
        const urlMatch = URL_START_RE.exec(text.slice(i));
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

    // 4. Bold (**...** or ***...***)
    if (ch === "*" && text[i + 1] === "*") {
      const nextChar = text[i + 2];
      const isTripleStart =
        nextChar === "*" &&
        Boolean(text[i + 3]) &&
        !/\s/.test(text[i + 3]!) &&
        text[i + 3] !== "*";
      if (nextChar && !/\s/.test(nextChar) && (nextChar !== "*" || isTripleStart)) {
        const closeIdx = findInlineDelimiterClose(text, i + 2, "**");
        if (closeIdx > i + 2) {
          nodes.push({
            type: "bold",
            children: parseInlineNodes(text.slice(i + 2, closeIdx), depth + 1),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 5. Italic (*...*)
    if (ch === "*" && text[i + 1] !== "*") {
      const nextChar = text[i + 1];
      if (nextChar && !/\s/.test(nextChar)) {
        const closeIdx = findInlineDelimiterClose(text, i + 1, "*");
        if (closeIdx > i + 1) {
          nodes.push({
            type: "italic",
            children: parseInlineNodes(text.slice(i + 1, closeIdx), depth + 1),
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    // 6. Strikethrough (~~...~~)
    if (ch === "~" && text[i + 1] === "~") {
      const nextChar = text[i + 2];
      if (nextChar && !/\s/.test(nextChar) && nextChar !== "~") {
        const closeIdx = findInlineDelimiterClose(text, i + 2, "~~");
        if (closeIdx > i + 2) {
          nodes.push({
            type: "strike",
            children: parseInlineNodes(text.slice(i + 2, closeIdx), depth + 1),
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 7. @mentions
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

    let nextSpecial = i + 1;
    while (nextSpecial < text.length) {
      const c = text[nextSpecial]!;
      if (
        c === "`" ||
        c === "*" ||
        c === "~" ||
        c === "@" ||
        c === "[" ||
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

function parseBlockLines(lines: string[], depth = 0): MarkdownBlockNode[] {
  const blocks: MarkdownBlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i += 1;
      continue;
    }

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
        blocks.push({
          type: "code_block",
          language,
          code: lines.slice(i + 1, closeLineIdx).join("\n"),
        });
        i = closeLineIdx + 1;
        continue;
      }
    }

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

export function parseMobileMarkdown(text: string): MarkdownBlockNode[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) return [];
  return parseBlockLines(normalized.split("\n"));
}

function openExternalUrlSafe(rawUrl: string): void {
  if (!/^https?:\/\//i.test(rawUrl)) return;
  void Linking.openURL(rawUrl).catch(() => {});
}

function CodeBlockCard({
  language,
  code,
  styles,
  colors,
}: {
  language: string | null;
  code: string;
  styles: ReturnType<typeof createStyles>;
  colors: ThemePalette;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    if (typeof Clipboard?.setString === "function") {
      Clipboard.setString(code);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <View style={styles.codeBlock}>
      <View style={styles.codeBlockHeader}>
        <Text style={styles.codeLang}>{language || "code"}</Text>
        <Pressable
          hitSlop={8}
          style={({ pressed }) => [styles.copyBtn, pressed && { opacity: 0.72 }]}
          onPress={handleCopy}
        >
          <Ionicons
            name={copied ? "checkmark" : "copy-outline"}
            size={12}
            color={copied ? colors.success : colors.textMuted}
          />
          <Text style={[styles.copyText, copied && { color: colors.success }]}>
            {copied ? "Скопировано" : "Копировать"}
          </Text>
        </Pressable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator>
        <Text selectable style={styles.codeBlockBody}>
          {code}
        </Text>
      </ScrollView>
    </View>
  );
}

function renderInlineNodes(
  nodes: MarkdownInlineNode[],
  isOutgoing: boolean,
  keyPrefix: string,
  styles: ReturnType<typeof createStyles>,
): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <Text key={key}>{node.text}</Text>;
      case "code":
        return (
          <Text key={key} style={styles.inlineCode}>
            {` ${node.code} `}
          </Text>
        );
      case "bold":
        return (
          <Text key={key} style={styles.bold}>
            {renderInlineNodes(node.children, isOutgoing, key, styles)}
          </Text>
        );
      case "italic":
        return (
          <Text key={key} style={styles.italic}>
            {renderInlineNodes(node.children, isOutgoing, key, styles)}
          </Text>
        );
      case "strike":
        return (
          <Text key={key} style={styles.strike}>
            {renderInlineNodes(node.children, isOutgoing, key, styles)}
          </Text>
        );
      case "link":
        return (
          <Text
            key={key}
            style={[styles.link, isOutgoing && styles.linkOutgoing]}
            onPress={() => openExternalUrlSafe(node.url)}
          >
            {node.label}
          </Text>
        );
      case "mention":
        return (
          <Text
            key={key}
            style={[
              styles.mention,
              node.isAi && styles.mentionAi,
              node.isAll && styles.mentionAll,
            ]}
          >
            {node.raw}
          </Text>
        );
      default:
        return null;
    }
  });
}

function renderBlocks(
  blocks: MarkdownBlockNode[],
  isOutgoing: boolean,
  keyPrefix: string,
  styles: ReturnType<typeof createStyles>,
  colors: ThemePalette,
): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b-${idx}`;
    if (block.type === "code_block") {
      return (
        <CodeBlockCard
          key={key}
          language={block.language}
          code={block.code}
          styles={styles}
          colors={colors}
        />
      );
    }
    if (block.type === "blockquote") {
      return (
        <View key={key} style={styles.blockquote}>
          {renderBlocks(block.children, isOutgoing, key, styles, colors)}
        </View>
      );
    }
    return (
      <Text key={key} selectable style={styles.paragraph}>
        {renderInlineNodes(block.children, isOutgoing, key, styles)}
      </Text>
    );
  });
}

export function MobileMarkdownText({
  content,
  isOutgoing = false,
}: {
  content: string;
  isOutgoing?: boolean;
}) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isOutgoing), [colors, isOutgoing]);
  const blocks = parseMobileMarkdown(content);
  if (blocks.length === 0) {
    return (
      <Text selectable style={styles.paragraph}>
        {content}
      </Text>
    );
  }
  return (
    <View style={styles.blocksWrap}>
      {renderBlocks(blocks, isOutgoing, "md", styles, colors)}
    </View>
  );
}

export function MobileLinkPreviews({
  previews,
  isOutgoing = false,
}: {
  previews?: LinkPreviewDTO[];
  isOutgoing?: boolean;
}) {
  const { colors } = useAppTheme();
  const styles = useMemo(() => createStyles(colors, isOutgoing), [colors, isOutgoing]);
  if (!previews || previews.length === 0) return null;
  const safePreviews = previews.filter((p) => /^https?:\/\//i.test(p.url)).slice(0, 3);
  if (safePreviews.length === 0) return null;

  return (
    <View style={styles.previewsWrap}>
      {safePreviews.map((p, idx) => (
        <Pressable
          key={`${p.url}-${idx}`}
          style={({ pressed }) => [styles.previewCard, pressed && { opacity: 0.72 }]}
          onPress={() => openExternalUrlSafe(p.url)}
        >
          <View style={styles.previewTextCol}>
            {Boolean(p.siteName) && (
              <Text style={styles.previewSite} numberOfLines={1}>
                {p.siteName}
              </Text>
            )}
            <Text style={styles.previewTitle} numberOfLines={2}>
              {p.title || p.url}
            </Text>
            {Boolean(p.description) && (
              <Text style={styles.previewDesc} numberOfLines={2}>
                {p.description}
              </Text>
            )}
          </View>
          {Boolean(p.imageUrl && /^https?:\/\//i.test(p.imageUrl)) && (
            <Image
              source={{ uri: p.imageUrl! }}
              style={styles.previewThumb}
              resizeMode="cover"
            />
          )}
        </Pressable>
      ))}
    </View>
  );
}

const MONO_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

const createStyles = (colors: ThemePalette, isOutgoing: boolean) =>
  StyleSheet.create({
    blocksWrap: {
      gap: 6,
    },
    paragraph: {
      color: isOutgoing ? colors.outgoingText : colors.text,
      fontSize: 14,
      lineHeight: 20,
    },
    bold: {
      fontWeight: "700",
    },
    italic: {
      fontStyle: "italic",
    },
    strike: {
      textDecorationLine: "line-through",
      opacity: 0.85,
    },
    inlineCode: {
      fontFamily: MONO_FONT,
      fontSize: 12.5,
      backgroundColor: isOutgoing ? "rgba(0,0,0,0.24)" : colors.codeBg,
      color: isOutgoing ? "#ffffff" : colors.codeText,
    },
    link: {
      color: colors.primary,
      textDecorationLine: "underline",
    },
    linkOutgoing: {
      color: "#bae6fd",
    },
    mention: {
      color: isOutgoing ? "#e0f2fe" : colors.infoText,
      fontWeight: "600",
      backgroundColor: isOutgoing ? "rgba(255,255,255,0.18)" : colors.infoSurface,
    },
    mentionAi: {
      color: isOutgoing ? "#ede9fe" : colors.violetText,
      backgroundColor: isOutgoing ? "rgba(139,92,246,0.34)" : colors.violetSurface,
    },
    mentionAll: {
      color: isOutgoing ? "#fef3c7" : colors.warningText,
      backgroundColor: isOutgoing ? "rgba(245,158,11,0.34)" : colors.warningSurface,
    },
    blockquote: {
      borderLeftWidth: 3,
      borderLeftColor: isOutgoing ? "rgba(255,255,255,0.75)" : colors.primary,
      paddingLeft: 8,
      paddingVertical: 2,
      backgroundColor: isOutgoing ? "rgba(0,0,0,0.16)" : colors.chipBg,
      borderRadius: 4,
      gap: 4,
    },
    codeBlock: {
      backgroundColor: colors.codeBg,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.surfaceBorder,
      overflow: "hidden",
      marginVertical: 2,
    },
    codeBlockHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 10,
      paddingVertical: 5,
      backgroundColor: colors.codeHeaderBg,
      borderBottomWidth: 1,
      borderBottomColor: colors.surfaceBorder,
    },
    codeLang: {
      color: colors.textMuted,
      fontSize: 11,
      fontWeight: "600",
    },
    copyBtn: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
    },
    copyText: {
      color: colors.textMuted,
      fontSize: 11,
      fontWeight: "500",
    },
    codeBlockBody: {
      fontFamily: MONO_FONT,
      fontSize: 12,
      lineHeight: 17,
      color: colors.codeText,
      padding: 10,
    },
    previewsWrap: {
      marginTop: 6,
      gap: 6,
    },
    previewCard: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      borderLeftWidth: 3,
      borderLeftColor: isOutgoing ? "rgba(255,255,255,0.75)" : colors.primary,
      backgroundColor: isOutgoing ? "rgba(0,0,0,0.2)" : colors.chipBg,
      borderRadius: 8,
      padding: 8,
    },
    previewTextCol: {
      flex: 1,
      minWidth: 0,
      gap: 2,
    },
    previewSite: {
      color: isOutgoing ? "#bae6fd" : colors.primary,
      fontSize: 10,
      fontWeight: "700",
    },
    previewTitle: {
      color: isOutgoing ? colors.outgoingText : colors.text,
      fontSize: 12.5,
      fontWeight: "600",
    },
    previewDesc: {
      color: isOutgoing ? colors.outgoingTextMuted : colors.textMuted,
      fontSize: 11,
    },
    previewThumb: {
      width: 48,
      height: 48,
      borderRadius: 6,
      backgroundColor: colors.surfaceAlt,
    },
  });
