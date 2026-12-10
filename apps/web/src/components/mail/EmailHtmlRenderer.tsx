import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  FileText,
  Image as ImageIcon,
  Moon,
  Paperclip,
  Sun,
} from "lucide-react";
import type { ExchangeMailAttachmentDTO } from "@lsm/shared";

export interface EmailHtmlRendererProps {
  bodyHtml: string | null;
  bodyText: string | null;
  bodyPreview: string | null;
  attachments?: ExchangeMailAttachmentDTO[];
  hasAttachments?: boolean;
  defaultTheme?: "light" | "dark";
  autoLoadExternalImages?: boolean;
  collapseQuotedText?: boolean;
  messageId: string;
}

interface SanitizedResult {
  html: string;
  blockedExternalImages: number;
  hasQuotedBlock: boolean;
}

const DANGEROUS_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "base",
  "noscript",
  "link",
]);

function isExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  return /^(?:https?:)?\/\//i.test(trimmed);
}

function isDangerousHref(url: string, isMediaSrc = false): boolean {
  const cleaned = url.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  if (cleaned.startsWith("javascript:") || cleaned.startsWith("vbscript:")) {
    return true;
  }
  if (cleaned.startsWith("data:")) {
    if (!isMediaSrc) return true;
    return !/^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,/i.test(cleaned);
  }
  return false;
}

function escapeFallbackHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripExternalCssUrls(css: string, onBlocked: () => void): string {
  return css.replace(/url\s*\(\s*([^)]+)\)/gi, (full, inner: string) => {
    const unquoted = inner.trim().replace(/^['"]|['"]$/g, "");
    const decoded = unquoted.replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
      const cp = parseInt(hex, 16);
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
    if (/^(?:data:image\/(png|jpe?g|gif|webp);base64,|cid:)/i.test(decoded)) {
      return full;
    }
    onBlocked();
    return "none";
  });
}

export function sanitizeEmailHtml(
  rawHtml: string,
  allowExternalImages: boolean,
  collapseQuotes: boolean,
): SanitizedResult {
  let blockedExternalImages = 0;
  let hasQuotedBlock = false;

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, "text/html");

    // Strip dangerous meta refreshes and tags
    doc.querySelectorAll("meta").forEach((meta) => {
      const httpEquiv = meta.getAttribute("http-equiv")?.toLowerCase();
      if (httpEquiv === "refresh" || httpEquiv === "content-security-policy") {
        meta.remove();
      }
    });

    // Clean style tags (remove @import / expression / external url if images blocked)
    doc.querySelectorAll("style").forEach((styleEl) => {
      let css = styleEl.textContent || "";
      css = css.replace(/@import[^;]*;?/gi, "");
      css = css.replace(/expression\s*\([^)]*\)/gi, "");
      if (!allowExternalImages) {
        css = stripExternalCssUrls(css, () => {
          blockedExternalImages += 1;
        });
      }
      styleEl.textContent = css;
    });

    // Walk all elements
    const allElements = Array.from(doc.body.querySelectorAll("*"));
    for (const el of allElements) {
      const tag = el.tagName.toLowerCase();
      if (DANGEROUS_TAGS.has(tag)) {
        el.remove();
        continue;
      }

      // Remove event handlers & sanitize URLs
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value;
        if (name.startsWith("on") || name === "srcdoc" || name === "formaction") {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === "href" || name === "xlink:href" || name === "action") {
          if (isDangerousHref(val, false)) {
            el.removeAttribute(attr.name);
            continue;
          }
        }
        if (name === "src" || name === "poster" || name === "background") {
          if (isDangerousHref(val, true)) {
            el.removeAttribute(attr.name);
            continue;
          }
        }
        if (name === "style" && !allowExternalImages && /url\s*\(/i.test(val)) {
          el.setAttribute(
            "style",
            stripExternalCssUrls(val, () => {
              blockedExternalImages += 1;
            }),
          );
        }
      }

      if (tag === "a" || tag === "area") {
        el.setAttribute("target", "_blank");
        el.setAttribute("rel", "noopener noreferrer");
      }

      if (tag === "img") {
        const src = el.getAttribute("src") || "";
        if (!allowExternalImages && isExternalUrl(src)) {
          blockedExternalImages += 1;
          el.setAttribute("data-blocked-src", src);
          el.removeAttribute("src");
          const alt = el.getAttribute("alt") || "Изображение скрыто";
          el.setAttribute("alt", alt);
          el.classList.add("lsm-blocked-img");
        }
      }

      // Detect quoted reply blocks
      const isQuoteEl =
        el.classList.contains("gmail_quote") ||
        el.classList.contains("yahoo_quoted") ||
        el.id === "divRplyFwdMsg" ||
        el.id === "appendonsend" ||
        (tag === "blockquote" &&
          (el.getAttribute("type") === "cite" || el.classList.contains("gmail_quote")));

      if (isQuoteEl) {
        hasQuotedBlock = true;
        if (collapseQuotes) {
          el.classList.add("lsm-quoted-hidden");
        }
      }
    }

    const styles = Array.from(doc.head.querySelectorAll("style"))
      .map((s) => `<style>${s.textContent || ""}</style>`)
      .join("\n");

    return {
      html: `${styles}${doc.body.innerHTML}`,
      blockedExternalImages,
      hasQuotedBlock,
    };
  } catch {
    return {
      html: `<pre style="white-space:pre-wrap;font-family:inherit;margin:0">${escapeFallbackHtml(rawHtml)}</pre>`,
      blockedExternalImages: 0,
      hasQuotedBlock: false,
    };
  }
}

function buildIframeSrcDoc(
  sanitizedInnerHtml: string,
  theme: "light" | "dark",
  allowExternalImages: boolean,
): string {
  const imgSrcPolicy = allowExternalImages ? "data: cid: blob: https: http:" : "data: cid: blob:";
  const fontSrcPolicy = allowExternalImages ? "data: https: http:" : "data:";
  const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrcPolicy}; font-src ${fontSrcPolicy};`;

  const themeCss =
    theme === "dark"
      ? `
    html, body {
      background-color: #131c26 !important;
      color: #e2e8f0 !important;
    }
    a { color: #60a5fa !important; }
    blockquote {
      border-left: 3px solid #3390ec !important;
      margin: 10px 0 !important;
      padding: 6px 12px !important;
      color: #94a3b8 !important;
      background: rgba(255,255,255,0.03) !important;
    }
    hr { border: none; border-top: 1px solid rgba(255,255,255,0.12); }
    table { border-color: rgba(255,255,255,0.14) !important; }
    pre, code { background: rgba(255,255,255,0.06) !important; color: #e2e8f0 !important; }
  `
      : `
    html, body {
      background-color: #ffffff;
      color: #1e293b;
    }
    a { color: #2563eb; }
    blockquote {
      border-left: 3px solid #cbd5e1;
      margin: 10px 0;
      padding: 6px 12px;
      color: #475569;
    }
    hr { border: none; border-top: 1px solid #e2e8f0; }
    pre, code { background: #f1f5f9; color: #0f172a; }
  `;

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: auto;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
      font-size: 14px;
      line-height: 1.6;
      overflow-wrap: break-word;
      word-wrap: break-word;
      overflow-x: auto;
    }
    body {
      padding: 18px 20px;
      overflow-y: visible;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    img.lsm-blocked-img {
      display: inline-block;
      padding: 4px 8px;
      border: 1px dashed #94a3b8;
      border-radius: 6px;
      font-size: 11px;
      color: #64748b;
      background: rgba(148,163,184,0.12);
    }
    table {
      max-width: 100%;
      border-collapse: collapse;
    }
    pre {
      white-space: pre-wrap;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 12.5px;
    }
    .lsm-quoted-hidden {
      display: none !important;
    }
    ${themeCss}
  </style>
</head>
<body>${sanitizedInnerHtml}</body>
</html>`;
}

function splitPlainTextQuote(text: string): { main: string; quoted: string | null } {
  const markers = [
    /\n-{2,}\s*(?:Исходное сообщение|Original Message|Пересылаемое сообщение|Forwarded message)[\s\S]*$/i,
    /\n(?:From|От):\s+.+\n(?:Sent|Date|Отправлено|Дата):\s+[\s\S]*$/i,
    /\nOn .+ wrote:\s*\n[\s\S]*$/i,
    /\n\d{1,2}[./-]\d{1,2}[./-]\d{2,4}.+написал\(а\):[\s\S]*$/i,
  ];
  for (const re of markers) {
    const match = re.exec(text);
    if (match && match.index > 0) {
      return {
        main: text.slice(0, match.index).trimEnd(),
        quoted: text.slice(match.index).trimStart(),
      };
    }
  }
  return { main: text, quoted: null };
}

function renderLinkifiedText(text: string) {
  const tokenRe = /(https?:\/\/[^\s<>()]+|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g;
  const lines = text.split("\n");

  return lines.map((line, lineIdx) => {
    const quoteMatch = /^(>+)\s?(.*)$/.exec(line);
    const content = quoteMatch ? quoteMatch[2] ?? "" : line;
    const depth = quoteMatch ? Math.min(3, quoteMatch[1]?.length ?? 1) : 0;

    const parts = content.split(tokenRe);
    const renderedParts = parts.map((part, i) => {
      if (/^https?:\/\//i.test(part)) {
        return (
          <a
            key={i}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sky-400 underline decoration-sky-400/40 hover:text-sky-300 break-all"
          >
            {part}
          </a>
        );
      }
      if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(part)) {
        return (
          <a
            key={i}
            href={`mailto:${part}`}
            className="text-sky-400 underline decoration-sky-400/40 hover:text-sky-300"
          >
            {part}
          </a>
        );
      }
      return <span key={i}>{part}</span>;
    });

    if (depth > 0) {
      return (
        <div
          key={lineIdx}
          style={{ marginLeft: `${(depth - 1) * 10}px` }}
          className="border-l-2 border-sky-500/40 pl-3 text-slate-400"
        >
          {renderedParts.length > 0 ? renderedParts : "\u00A0"}
        </div>
      );
    }

    return (
      <div key={lineIdx} className="min-h-[1.25em]">
        {renderedParts.length > 0 ? renderedParts : "\u00A0"}
      </div>
    );
  });
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

export function EmailHtmlRenderer({
  bodyHtml,
  bodyText,
  bodyPreview,
  attachments = [],
  hasAttachments = false,
  defaultTheme = "light",
  autoLoadExternalImages = false,
  collapseQuotedText = true,
  messageId,
}: EmailHtmlRendererProps) {
  const hasHtml = Boolean(bodyHtml && bodyHtml.trim().length > 0);
  const [viewMode, setViewMode] = useState<"html" | "text">(hasHtml ? "html" : "text");
  const [theme, setTheme] = useState<"light" | "dark">(defaultTheme);
  const [imagesAllowed, setImagesAllowed] = useState<boolean>(autoLoadExternalImages);
  const [showQuoted, setShowQuoted] = useState<boolean>(!collapseQuotedText);
  const [iframeHeight, setIframeHeight] = useState<number>(180);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    setTheme(defaultTheme);
  }, [defaultTheme]);

  useEffect(() => {
    setImagesAllowed(autoLoadExternalImages);
  }, [autoLoadExternalImages, messageId]);

  useEffect(() => {
    setShowQuoted(!collapseQuotedText);
  }, [collapseQuotedText, messageId]);

  useEffect(() => {
    setViewMode(hasHtml ? "html" : "text");
  }, [hasHtml, messageId]);

  const sanitized = useMemo(() => {
    if (!bodyHtml) {
      return { html: "", blockedExternalImages: 0, hasQuotedBlock: false };
    }
    return sanitizeEmailHtml(bodyHtml, imagesAllowed, !showQuoted);
  }, [bodyHtml, imagesAllowed, showQuoted]);

  const srcDoc = useMemo(() => {
    if (!hasHtml || viewMode !== "html") return "";
    return buildIframeSrcDoc(sanitized.html, theme, imagesAllowed);
  }, [hasHtml, viewMode, sanitized.html, theme, imagesAllowed]);

  function measureIframe() {
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (!doc || !doc.body) return;
      const bodyRectHeight = Math.ceil(doc.body.getBoundingClientRect().height);
      const measured = Math.max(doc.body.scrollHeight, bodyRectHeight, 80);
      setIframeHeight(Math.min(Math.max(measured + 16, 80), 20000));
    } catch {
      // Ignore cross-origin measurement error
    }
  }

  const resizeObserverRef = useRef<ResizeObserver | null>(null);

  function attachIframeResizeObserver() {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    const iframe = iframeRef.current;
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      if (!doc?.body) return;
      if (typeof ResizeObserver !== "undefined") {
        const ro = new ResizeObserver(() => measureIframe());
        ro.observe(doc.body);
        resizeObserverRef.current = ro;
      }
      doc.querySelectorAll("img").forEach((img) => {
        if (!img.complete) {
          img.addEventListener("load", measureIframe, { once: true });
          img.addEventListener("error", measureIframe, { once: true });
        }
      });
    } catch {
      // ignore cross-origin
    }
  }

  useEffect(() => {
    if (viewMode !== "html" || !hasHtml) return;
    const t = window.setTimeout(() => {
      measureIframe();
      attachIframeResizeObserver();
    }, 120);
    return () => {
      window.clearTimeout(t);
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
    };
  }, [srcDoc, viewMode, hasHtml]);

  const plainSource = bodyText || bodyPreview || "";
  const plainSplit = useMemo(() => splitPlainTextQuote(plainSource), [plainSource]);

  const visibleAttachments = attachments.filter((a) => !a.isInline);

  return (
    <div data-testid={`email-renderer-${messageId}`} className="space-y-2.5">
      {/* Renderer Controls Bar */}
      {hasHtml && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex items-center gap-1.5">
            {sanitized.blockedExternalImages > 0 && !imagesAllowed && viewMode === "html" && (
              <div
                data-testid="email-blocked-images-banner"
                className="inline-flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-200"
              >
                <ImageIcon className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>Внешние изображения скрыты ({sanitized.blockedExternalImages})</span>
                <button
                  type="button"
                  data-testid="email-load-images-btn"
                  onClick={() => setImagesAllowed(true)}
                  className="rounded bg-amber-500/25 px-2 py-0.5 font-medium text-amber-100 hover:bg-amber-500/40 transition"
                >
                  Показать
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 ml-auto">
            {viewMode === "html" && (
              <button
                type="button"
                data-testid="email-theme-toggle-btn"
                onClick={() => setTheme((prev) => (prev === "light" ? "dark" : "light"))}
                title={theme === "light" ? "Переключить лист на тёмную тему" : "Переключить лист на светлую тему"}
                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1 text-slate-300 hover:bg-[#2c394a] hover:text-white transition"
              >
                {theme === "light" ? <Moon className="h-3 w-3" /> : <Sun className="h-3 w-3" />}
                <span>{theme === "light" ? "Тёмный фон" : "Светлый лист"}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="email-mode-toggle-btn"
              onClick={() => setViewMode((m) => (m === "html" ? "text" : "html"))}
              className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1 text-slate-300 hover:bg-[#2c394a] hover:text-white transition"
            >
              {viewMode === "html" ? (
                <>
                  <FileText className="h-3 w-3" />
                  <span>Только текст</span>
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" />
                  <span>HTML-версия</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* HTML Iframe or Rich Plain Text Body */}
      {hasHtml && viewMode === "html" ? (
        <div
          className={`overflow-hidden rounded-xl border ${
            theme === "light"
              ? "border-white/15 bg-white shadow-sm"
              : "border-white/[0.08] bg-[#131c26]"
          }`}
        >
          <iframe
            ref={iframeRef}
            data-testid={`email-html-iframe-${messageId}`}
            title={`Письмо ${messageId}`}
            sandbox="allow-same-origin allow-popups"
            srcDoc={srcDoc}
            onLoad={() => {
              measureIframe();
              attachIframeResizeObserver();
            }}
            style={{ height: `${iframeHeight}px` }}
            className="block w-full border-0"
          />
          {sanitized.hasQuotedBlock && (
            <div
              className={`border-t px-4 py-1.5 ${
                theme === "light"
                  ? "border-slate-200 bg-slate-50"
                  : "border-white/[0.06] bg-[#17212b]"
              }`}
            >
              <button
                type="button"
                data-testid="email-toggle-quote-btn"
                onClick={() => setShowQuoted((s) => !s)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                  theme === "light"
                    ? "bg-slate-200/80 text-slate-700 hover:bg-slate-300/80"
                    : "bg-white/10 text-slate-300 hover:bg-white/15"
                }`}
              >
                {showQuoted ? (
                  <>
                    <ChevronUp className="h-3 w-3" />
                    Скрыть цитируемый текст
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3 w-3" />
                    ••• Показать цитируемый текст
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          data-testid={`email-text-body-${messageId}`}
          className="rounded-xl border border-white/[0.06] bg-[#131c26]/90 p-4 text-sm leading-relaxed text-slate-200 break-words"
        >
          {plainSplit.main ? (
            <div className="space-y-0.5">{renderLinkifiedText(plainSplit.main)}</div>
          ) : (
            <span className="text-slate-500">(Пустое сообщение)</span>
          )}

          {plainSplit.quoted && (
            <div className="mt-3 pt-2 border-t border-white/[0.06]">
              <button
                type="button"
                data-testid="email-toggle-quote-btn"
                onClick={() => setShowQuoted((s) => !s)}
                className="inline-flex items-center gap-1 rounded-lg bg-white/[0.07] px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:bg-white/[0.12] transition"
              >
                {showQuoted ? (
                  <>
                    <ChevronUp className="h-3 w-3" />
                    Скрыть цитируемый текст
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3 w-3" />
                    ••• Показать цитируемый текст
                  </>
                )}
              </button>
              {showQuoted && (
                <div className="mt-2.5 rounded-lg border-l-2 border-sky-500/40 bg-white/[0.02] p-3 text-xs text-slate-400 space-y-0.5">
                  {renderLinkifiedText(plainSplit.quoted)}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Attachments Strip */}
      {(visibleAttachments.length > 0 || hasAttachments) && (
        <div
          data-testid="email-attachments-bar"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.06] bg-[#141e29] px-3 py-2"
        >
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400">
            <Paperclip className="h-3.5 w-3.5 text-sky-400" />
            Вложения:
          </span>
          {visibleAttachments.length > 0 ? (
            visibleAttachments.map((att) => (
              <span
                key={att.attachmentId}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#1e2c3a] px-2.5 py-1 text-xs text-slate-200"
              >
                <span className="max-w-[200px] truncate font-medium">{att.name}</span>
                {att.size > 0 && (
                  <span className="text-[10px] text-slate-400">{formatBytes(att.size)}</span>
                )}
              </span>
            ))
          ) : (
            <span className="text-xs text-slate-400">Есть вложения на сервере Exchange</span>
          )}
        </div>
      )}
    </div>
  );
}
