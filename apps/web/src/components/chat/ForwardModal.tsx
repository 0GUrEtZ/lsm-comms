import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Forward, Hash, Loader2, Megaphone, Search, Users, X } from "lucide-react";
import type { ChatMessageDTO, ConversationSummaryDTO } from "@lsm/shared";
import { api } from "../../api";
import { getAvatarGradient, getInitials } from "../../lib/uiHelpers";
import { useModalA11y } from "../../lib/useModalA11y";
import { formatMessagePreview } from "./chatUtils";

export interface ForwardModalProps {
  open: boolean;
  onClose: () => void;
  token: string;
  sourceConversationId: string;
  messagesToForward: ChatMessageDTO[];
  conversations?: ConversationSummaryDTO[];
  currentUserRole?: string;
  onForwarded?: (targetConversationIds: string[]) => void;
}

export function ForwardModal({
  open,
  onClose,
  token,
  sourceConversationId,
  messagesToForward,
  conversations: propConversations,
  currentUserRole,
  onForwarded,
}: ForwardModalProps) {
  const [loadedConversations, setLoadedConversations] = useState<ConversationSummaryDTO[]>([]);
  const [loadingConvs, setLoadingConvs] = useState(false);
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({
    open: open && messagesToForward.length > 0,
    onClose: () => {
      if (!submitting) onClose();
    },
    containerRef: dialogRef,
  });

  useEffect(() => {
    if (!open) {
      setSearch("");
      setSelectedIds([]);
      setError(null);
      setSubmitting(false);
      return;
    }
    if (!propConversations) {
      setLoadingConvs(true);
      api
        .listConversations(token)
        .then((res) => setLoadedConversations(res.conversations))
        .catch(() => setLoadedConversations([]))
        .finally(() => setLoadingConvs(false));
    }
  }, [open, propConversations, token]);

  const rawConversations = propConversations ?? loadedConversations;

  const targetConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rawConversations
      .filter((c) => {
        if (c.type === "meeting") return false;
        if (c.myRole === "readonly") return false;
        if (
          c.type === "channel" &&
          c.isBroadcast &&
          c.myRole !== "owner" &&
          c.myRole !== "admin" &&
          currentUserRole !== "admin"
        ) {
          return false;
        }
        return true;
      })
      .filter((c) => !q || c.title.toLowerCase().includes(q));
  }, [rawConversations, currentUserRole, search]);

  if (!open || messagesToForward.length === 0) return null;

  function toggleTarget(convId: string) {
    setSelectedIds((prev) => {
      if (prev.includes(convId)) return prev.filter((id) => id !== convId);
      if (prev.length >= 10) return prev;
      return [...prev, convId];
    });
  }

  async function handleSubmit() {
    if (selectedIds.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.forwardMessages(token, sourceConversationId, {
        messageIds: messagesToForward.map((m) => m.id),
        targetConversationIds: selectedIds,
      });
      onForwarded?.(selectedIds);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось переслать сообщение");
    } finally {
      setSubmitting(false);
    }
  }

  const firstMsg = messagesToForward[0]!;

  return (
    <div
      data-testid="forward-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Переслать сообщение"
      onClick={() => {
        if (!submitting) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[84vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Forward className="h-4 w-4 text-sky-400" />
            <span>
              Переслать{" "}
              {messagesToForward.length > 1
                ? `(${messagesToForward.length})`
                : "сообщение"}
            </span>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4 overflow-hidden flex flex-col flex-1 min-h-0">
          <div className="rounded-xl border border-white/[0.06] bg-[#0e1621] px-3 py-2 text-xs">
            <div className="font-medium text-sky-300">{firstMsg.senderName}</div>
            <div className="mt-0.5 line-clamp-2 text-slate-300">
              {formatMessagePreview(firstMsg.type, firstMsg.content)}
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Найти чат, группу или канал..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-2 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div className="lsm-scroll flex-1 min-h-0 space-y-1.5 overflow-y-auto pr-1">
            {loadingConvs ? (
              <div className="flex items-center justify-center py-8 text-xs text-slate-400">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-sky-400" />
                Загрузка чатов...
              </div>
            ) : targetConversations.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">
                Подходящие чаты не найдены
              </div>
            ) : (
              targetConversations.map((c) => {
                const selected = selectedIds.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    data-testid={`forward-target-${c.id}`}
                    onClick={() => toggleTarget(c.id)}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left transition ${
                      selected
                        ? "border-sky-400/70 bg-sky-500/15 text-white"
                        : "border-white/[0.06] bg-[#0e1621]/75 text-slate-200 hover:bg-[#202d3b]"
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      <div
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(c.title)}`}
                      >
                        {c.type === "channel" ? (
                          c.isBroadcast ? (
                            <Megaphone className="h-4 w-4" />
                          ) : (
                            <Hash className="h-4 w-4" />
                          )
                        ) : c.type === "group" ? (
                          <Users className="h-4 w-4" />
                        ) : (
                          getInitials(c.title)
                        )}
                      </div>
                      <span className="truncate text-xs font-medium">{c.title}</span>
                    </div>
                    <span
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${
                        selected
                          ? "border-sky-400 bg-[#3390ec] text-white"
                          : "border-white/25 bg-transparent"
                      }`}
                    >
                      {selected && <Check className="h-3 w-3" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-slate-400">
              Выбрано: {selectedIds.length}/10
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="rounded-xl border border-white/10 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition hover:bg-white/[0.06] disabled:opacity-40"
              >
                Отмена
              </button>
              <button
                type="button"
                data-testid="forward-submit-btn"
                disabled={submitting || selectedIds.length === 0}
                onClick={() => void handleSubmit()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-1.5 text-xs font-semibold text-white shadow-md shadow-sky-500/20 transition hover:bg-[#2b7fd4] disabled:opacity-40"
              >
                {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Переслать
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
