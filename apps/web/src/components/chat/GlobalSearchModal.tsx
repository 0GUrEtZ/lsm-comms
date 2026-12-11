import { useEffect, useRef, useState } from "react";
import { Hash, Loader2, MessageSquare, Paperclip, Search, Users, Video, X } from "lucide-react";
import { api, type GlobalSearchMessageDTO } from "../../api";
import { formatConversationTime } from "../../lib/uiHelpers";
import { useModalA11y } from "../../lib/useModalA11y";
import { formatMessagePreview } from "./chatUtils";

export interface GlobalSearchModalProps {
  open: boolean;
  onClose: () => void;
  token: string;
  currentConversationId?: string | null;
  initialQuery?: string;
  onSelectResult: (conversationId: string, messageId: string) => void;
}

export function GlobalSearchModal({
  open,
  onClose,
  token,
  currentConversationId,
  initialQuery = "",
  onSelectResult,
}: GlobalSearchModalProps) {
  const [query, setQuery] = useState(initialQuery);
  const [hasAttachmentOnly, setHasAttachmentOnly] = useState(false);
  const [onlyCurrentChat, setOnlyCurrentChat] = useState(false);
  const [results, setResults] = useState<GlobalSearchMessageDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({
    open,
    onClose,
    containerRef: dialogRef,
    initialFocusRef: inputRef,
  });

  useEffect(() => {
    if (!open) {
      setQuery("");
      setHasAttachmentOnly(false);
      setOnlyCurrentChat(false);
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }
    if (initialQuery) {
      setQuery(initialQuery);
    }
  }, [open, initialQuery]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed && !hasAttachmentOnly) {
      setResults([]);
      setLoading(false);
      setError(null);
      return;
    }

    let active = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      api
        .searchGlobalMessages(token, {
          q: trimmed || undefined,
          hasAttachment: hasAttachmentOnly || undefined,
          conversationId: onlyCurrentChat && currentConversationId ? currentConversationId : undefined,
          limit: 30,
        })
        .then((res) => {
          if (active) setResults(res.messages);
        })
        .catch((err) => {
          if (active) {
            setError(err instanceof Error ? err.message : "Ошибка поиска сообщений");
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 250);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, query, hasAttachmentOnly, onlyCurrentChat, currentConversationId, token]);

  if (!open) return null;

  const hasQueryOrFilter = Boolean(query.trim() || hasAttachmentOnly);

  return (
    <div
      data-testid="global-search-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Глобальный поиск сообщений"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[84vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Search className="h-4 w-4 text-sky-400" />
            <span>Поиск по всем сообщениям</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-2.5 border-b border-white/[0.06] bg-[#131c26] px-4 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              ref={inputRef}
              type="text"
              data-testid="global-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Введите текст сообщения или имя файла..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-2 pl-9 pr-9 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Очистить"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="global-search-attachments-filter"
              onClick={() => setHasAttachmentOnly((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                hasAttachmentOnly
                  ? "border-sky-400/70 bg-sky-500/20 text-sky-200"
                  : "border-white/10 bg-[#0e1621] text-slate-300 hover:bg-white/[0.05]"
              }`}
            >
              <Paperclip className="h-3 w-3" />
              Только с вложениями
            </button>

            {currentConversationId && (
              <button
                type="button"
                data-testid="global-search-current-chat-filter"
                onClick={() => setOnlyCurrentChat((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                  onlyCurrentChat
                    ? "border-sky-400/70 bg-sky-500/20 text-sky-200"
                    : "border-white/10 bg-[#0e1621] text-slate-300 hover:bg-white/[0.05]"
                }`}
              >
                Только в текущем чате
              </button>
            )}
          </div>
        </div>

        <div className="lsm-scroll flex-1 overflow-y-auto p-3 space-y-2">
          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}

          {loading ? (
            <div className="flex items-center justify-center py-10 text-xs text-slate-400">
              <Loader2 className="mr-2 h-4 w-4 animate-spin text-sky-400" />
              Поиск сообщений...
            </div>
          ) : !hasQueryOrFilter ? (
            <div className="py-12 text-center text-xs text-slate-500">
              Введите запрос для поиска по всем доступным чатам, группам и каналам
            </div>
          ) : results.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              По вашему запросу ничего не найдено
            </div>
          ) : (
            results.map((msg) => (
              <button
                key={msg.id}
                type="button"
                data-testid={`global-search-result-${msg.id}`}
                onClick={() => {
                  onSelectResult(msg.conversationId, msg.id);
                  onClose();
                }}
                className="w-full rounded-xl border border-white/[0.07] bg-[#0e1621] p-3 text-left transition hover:border-sky-400/50 hover:bg-[#192636]"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-1.5 font-semibold text-sky-300">
                    {msg.conversationType === "channel" ? (
                      <Hash className="h-3.5 w-3.5 shrink-0" />
                    ) : msg.conversationType === "group" ? (
                      <Users className="h-3.5 w-3.5 shrink-0" />
                    ) : msg.conversationType === "meeting" ? (
                      <Video className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span className="truncate">{msg.conversationTitle}</span>
                  </div>
                  <span className="shrink-0 text-[11px] text-slate-500">
                    {formatConversationTime(msg.createdAt)}
                  </span>
                </div>

                <div className="mt-1 text-xs text-slate-200 line-clamp-2 break-words">
                  <span className="font-medium text-slate-400">{msg.senderName}: </span>
                  {formatMessagePreview(msg.type, msg.content)}
                </div>

                {msg.attachments && msg.attachments.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {msg.attachments.map((att) => (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-1.5 py-0.5 text-[10px] text-slate-300"
                      >
                        <Paperclip className="h-2.5 w-2.5 text-sky-400" />
                        <span className="max-w-[160px] truncate">{att.fileName}</span>
                      </span>
                    ))}
                  </div>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
