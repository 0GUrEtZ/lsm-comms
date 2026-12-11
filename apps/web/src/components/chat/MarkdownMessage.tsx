import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import {
  parseMessageMarkdown,
  type LinkPreviewDTO,
  type MarkdownBlockNode,
  type MarkdownInlineNode,
} from "@lsm/shared";
import { isSafeHttpUrl } from "../../lib/uiHelpers";

function CodeBlockView({ language, code }: { language: string | null; code: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 2000);
    } catch {
      // ignore clipboard restrictions
    }
  }

  return (
    <div
      data-testid="markdown-code-block"
      className="lsm-cinema-dark my-1.5 w-full min-w-0 max-w-full overflow-hidden rounded-xl border border-white/10 bg-[#0b121b] text-slate-100"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.08] bg-white/[0.04] px-3 py-1.5">
        <span className="truncate font-mono text-[10px] font-medium uppercase tracking-wider text-slate-400">
          {language || "code"}
        </span>
        <button
          type="button"
          data-testid="copy-code-btn"
          onClick={() => void handleCopy()}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium text-slate-200 transition-colors hover:bg-white/15 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span>Скопировано</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Копировать код</span>
            </>
          )}
        </button>
      </div>
      <pre className="lsm-scroll max-w-full overflow-x-auto px-3 py-2.5 font-mono text-xs leading-relaxed text-slate-100">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInlineNodes(
  nodes: MarkdownInlineNode[],
  opts: { isOutgoing: boolean; currentUserName?: string },
  keyPrefix: string,
): ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.text}</Fragment>;

      case "code":
        return (
          <code
            key={key}
            className={`rounded-md px-1.5 py-0.5 font-mono text-[0.86em] ${
              opts.isOutgoing
                ? "bg-black/25 text-sky-100"
                : "border border-white/10 bg-black/30 text-sky-200"
            }`}
          >
            {node.code}
          </code>
        );

      case "bold":
        return (
          <strong key={key} className="font-semibold">
            {renderInlineNodes(node.children, opts, key)}
          </strong>
        );

      case "italic":
        return (
          <em key={key} className="italic">
            {renderInlineNodes(node.children, opts, key)}
          </em>
        );

      case "strike":
        return (
          <del key={key} className="line-through opacity-80">
            {renderInlineNodes(node.children, opts, key)}
          </del>
        );

      case "link": {
        if (!isSafeHttpUrl(node.url)) {
          return <Fragment key={key}>{node.label}</Fragment>;
        }
        return (
          <a
            key={key}
            href={node.url}
            target="_blank"
            rel="noopener noreferrer"
            className={`break-all underline underline-offset-2 transition-colors ${
              opts.isOutgoing
                ? "text-sky-100 decoration-sky-200/60 hover:text-white"
                : "text-sky-300 decoration-sky-400/50 hover:text-sky-200"
            }`}
          >
            {node.label}
          </a>
        );
      }

      case "mention": {
        const currentFirst = opts.currentUserName?.trim().split(/\s+/)[0]?.toLowerCase();
        const isSelf = Boolean(
          currentFirst && node.target.toLowerCase() === currentFirst,
        );
        const mentionClass = node.isAi
          ? "bg-indigo-500/25 text-indigo-200 border border-indigo-400/35"
          : node.isAll
            ? "bg-amber-500/20 text-amber-200 border border-amber-400/30"
            : isSelf
              ? "bg-emerald-500/20 text-emerald-200 border border-emerald-400/30"
              : opts.isOutgoing
                ? "bg-white/20 text-white"
                : "bg-sky-500/15 text-sky-300";

        return (
          <span
            key={key}
            className={`inline-block rounded px-1 py-0.25 font-medium ${mentionClass}`}
          >
            {node.raw}
          </span>
        );
      }

      default:
        return null;
    }
  });
}

function renderBlockNodes(
  blocks: MarkdownBlockNode[],
  opts: { isOutgoing: boolean; currentUserName?: string },
  keyPrefix: string,
): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-b${idx}`;
    switch (block.type) {
      case "code_block":
        return <CodeBlockView key={key} language={block.language} code={block.code} />;

      case "blockquote":
        return (
          <blockquote
            key={key}
            className={`my-1.5 space-y-1 rounded-r-lg border-l-2 py-1 pl-2.5 pr-2 ${
              opts.isOutgoing
                ? "border-sky-200/70 bg-black/15 text-sky-50/95"
                : "border-sky-400/70 bg-black/20 text-slate-200/95"
            }`}
          >
            {renderBlockNodes(block.children, opts, key)}
          </blockquote>
        );

      case "paragraph":
        return (
          <p
            key={key}
            className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed"
          >
            {renderInlineNodes(block.children, opts, key)}
          </p>
        );

      default:
        return null;
    }
  });
}

export interface MarkdownMessageProps {
  content: string;
  linkPreviews?: LinkPreviewDTO[];
  isOutgoing?: boolean;
  currentUserName?: string;
  className?: string;
}

export const MarkdownMessage = memo(function MarkdownMessage({
  content,
  linkPreviews,
  isOutgoing = false,
  currentUserName,
  className = "",
}: MarkdownMessageProps) {
  const blocks = useMemo(() => parseMessageMarkdown(content), [content]);
  const safePreviews = useMemo(
    () => (linkPreviews ?? []).filter((lp) => isSafeHttpUrl(lp.url)),
    [linkPreviews],
  );

  return (
    <div className={`min-w-0 max-w-full space-y-1.5 ${className}`}>
      {blocks.length > 0 ? (
        <div className="min-w-0 max-w-full space-y-1">
          {renderBlockNodes(blocks, { isOutgoing, currentUserName }, "md")}
        </div>
      ) : content ? (
        <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] leading-relaxed">
          {content}
        </p>
      ) : null}

      {safePreviews.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {safePreviews.map((preview) => {
            const safeImage = isSafeHttpUrl(preview.imageUrl) ? preview.imageUrl : null;
            return (
              <a
                key={preview.url}
                href={preview.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="link-preview-card"
                className={`block overflow-hidden rounded-xl border border-l-2 p-2.5 transition-colors ${
                  isOutgoing
                    ? "border-white/15 border-l-sky-200 bg-black/20 hover:bg-black/30"
                    : "border-white/10 border-l-sky-400 bg-black/25 hover:bg-black/35"
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <div className="min-w-0 flex-1">
                    {preview.siteName && (
                      <div className="mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-sky-300">
                        <span className="truncate">{preview.siteName}</span>
                        <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-75" />
                      </div>
                    )}
                    <div className="line-clamp-2 text-xs font-semibold text-slate-100">
                      {preview.title || preview.url}
                    </div>
                    {preview.description && (
                      <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-slate-300/90">
                        {preview.description}
                      </div>
                    )}
                  </div>
                  {safeImage && (
                    <img
                      src={safeImage}
                      alt={preview.title || "Предпросмотр"}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-14 w-14 shrink-0 rounded-lg border border-white/10 object-cover bg-black/30"
                    />
                  )}
                </div>
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
});
