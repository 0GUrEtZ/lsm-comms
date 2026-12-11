import { useCallback, useEffect, useState } from "react";
import {
  ArrowUpRight,
  Download,
  ExternalLink,
  FileAudio,
  FileText,
  Film,
  Image as ImageIcon,
  Link2,
  Loader2,
  X,
} from "lucide-react";
import type { AttachmentDTO } from "@lsm/shared";
import {
  api,
  type ConversationAttachmentItemDTO,
  type ConversationLinkItemDTO,
} from "../../api";
import { isSafeHttpUrl } from "../../lib/uiHelpers";
import { formatFileSize, withAuthToken } from "./chatUtils";

type SharedMediaTab = "media" | "files" | "links";

export interface SharedMediaDrawerProps {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  token: string;
  onOpenLightbox: (att: AttachmentDTO) => void;
  onJumpToMessage: (messageId: string) => void;
}

const PAGE_LIMIT = 40;

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function SharedMediaDrawer({
  open,
  onClose,
  conversationId,
  token,
  onOpenLightbox,
  onJumpToMessage,
}: SharedMediaDrawerProps) {
  const [activeTab, setActiveTab] = useState<SharedMediaTab>("media");
  const [mediaItems, setMediaItems] = useState<ConversationAttachmentItemDTO[]>([]);
  const [fileItems, setFileItems] = useState<ConversationAttachmentItemDTO[]>([]);
  const [linkItems, setLinkItems] = useState<ConversationLinkItemDTO[]>([]);
  const [hasMoreByTab, setHasMoreByTab] = useState<Record<SharedMediaTab, boolean>>({
    media: false,
    files: false,
    links: false,
  });
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadTab = useCallback(
    async (tab: SharedMediaTab, beforeCursor?: string) => {
      if (beforeCursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await api.listConversationAttachments(token, conversationId, {
          kind: tab,
          limit: PAGE_LIMIT,
          before: beforeCursor,
        });
        if (res.kind === "links") {
          setLinkItems((prev) => (beforeCursor ? [...prev, ...res.items] : res.items));
          setHasMoreByTab((prev) => ({ ...prev, links: res.items.length >= PAGE_LIMIT }));
        } else if (res.kind === "media") {
          setMediaItems((prev) => (beforeCursor ? [...prev, ...res.items] : res.items));
          setHasMoreByTab((prev) => ({ ...prev, media: res.items.length >= PAGE_LIMIT }));
        } else {
          setFileItems((prev) => (beforeCursor ? [...prev, ...res.items] : res.items));
          setHasMoreByTab((prev) => ({ ...prev, files: res.items.length >= PAGE_LIMIT }));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Не удалось загрузить материалы");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [conversationId, token],
  );

  useEffect(() => {
    if (!open) return;
    setMediaItems([]);
    setFileItems([]);
    setLinkItems([]);
    void loadTab(activeTab);
  }, [open, conversationId, activeTab, loadTab]);

  if (!open) return null;

  function handleLoadMore() {
    if (loadingMore) return;
    if (activeTab === "media" && mediaItems.length > 0) {
      const last = mediaItems[mediaItems.length - 1]!;
      void loadTab("media", `${last.createdAt}|${last.id}`);
    } else if (activeTab === "files" && fileItems.length > 0) {
      const last = fileItems[fileItems.length - 1]!;
      void loadTab("files", `${last.createdAt}|${last.id}`);
    } else if (activeTab === "links" && linkItems.length > 0) {
      const last = linkItems[linkItems.length - 1]!;
      void loadTab("links", `${last.createdAt}|${last.id}`);
    }
  }

  return (
    <aside
      data-testid="shared-media-drawer"
      className="flex h-full w-full sm:w-80 lg:w-96 shrink-0 flex-col border-l border-white/[0.06] bg-[#17212b] text-slate-100"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
        <div className="text-sm font-semibold text-white">Материалы чата</div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть материалы"
          className="rounded-full p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="grid grid-cols-3 gap-1 border-b border-white/[0.06] bg-[#131c26] p-1.5">
        {(
          [
            { id: "media", label: "Медиа", icon: <ImageIcon className="h-3.5 w-3.5" /> },
            { id: "files", label: "Файлы", icon: <FileText className="h-3.5 w-3.5" /> },
            { id: "links", label: "Ссылки", icon: <Link2 className="h-3.5 w-3.5" /> },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            data-testid={`shared-media-tab-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-xl py-1.5 text-xs font-medium transition-colors ${
              activeTab === tab.id
                ? "bg-[#3390ec] text-white shadow-sm"
                : "text-slate-400 hover:bg-white/[0.05] hover:text-slate-100"
            }`}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      <div className="lsm-scroll flex-1 overflow-y-auto p-3">
        {error && (
          <div className="mb-3 rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-200">
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex h-40 items-center justify-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
            <span>Загрузка...</span>
          </div>
        ) : activeTab === "media" ? (
          mediaItems.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              В этом чате пока нет фото и видео
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-1.5">
              {mediaItems.map((item) => (
                <div
                  key={item.id}
                  className="group relative aspect-square overflow-hidden rounded-xl border border-white/10 bg-[#0e1621]"
                >
                  {item.kind === "image" ? (
                    <img
                      src={withAuthToken(item.url, token)}
                      alt={item.fileName}
                      loading="lazy"
                      onClick={() => onOpenLightbox(item)}
                      className="h-full w-full cursor-pointer object-cover transition-transform group-hover:scale-105"
                    />
                  ) : (
                    <a
                      href={withAuthToken(item.url, token)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex h-full w-full flex-col items-center justify-center gap-1 bg-black/50 p-1 text-center text-[10px] text-slate-200 hover:bg-black/70"
                    >
                      <Film className="h-5 w-5 text-sky-400" />
                      <span className="line-clamp-2 break-all">{item.fileName}</span>
                    </a>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onJumpToMessage(item.messageId);
                    }}
                    title="Перейти к сообщению"
                    className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-slate-200 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-[#3390ec] hover:text-white"
                  >
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )
        ) : activeTab === "files" ? (
          fileItems.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500">
              В этом чате пока нет файлов и голосовых
            </div>
          ) : (
            <div className="space-y-2">
              {fileItems.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-white/[0.07] bg-[#0e1621] p-2.5 transition-colors hover:border-white/15"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {item.kind === "audio" ? (
                        <FileAudio className="h-5 w-5 shrink-0 text-emerald-400" />
                      ) : (
                        <FileText className="h-5 w-5 shrink-0 text-sky-400" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-slate-100">
                          {item.fileName}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {formatFileSize(item.sizeBytes)} · {item.senderName}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {formatShortDate(item.createdAt)}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onJumpToMessage(item.messageId)}
                        title="Перейти к сообщению"
                        className="rounded-lg border border-white/10 bg-white/[0.04] p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                      >
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                      <a
                        href={withAuthToken(item.url, token, true)}
                        download={item.fileName}
                        title="Скачать"
                        className="rounded-lg border border-white/10 bg-white/[0.04] p-1.5 text-sky-300 hover:bg-sky-500/20"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : linkItems.length === 0 ? (
          <div className="py-12 text-center text-xs text-slate-500">
            В этом чате пока нет ссылок
          </div>
        ) : (
          <div className="space-y-2">
            {linkItems.map((item) => {
              const safeUrls = item.urls.filter((u) => isSafeHttpUrl(u));
              const previewMap = new Map(item.linkPreviews.map((p) => [p.url, p]));
              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-white/[0.07] bg-[#0e1621] p-2.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span className="truncate font-medium text-sky-300">{item.senderName}</span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span>{formatShortDate(item.createdAt)}</span>
                      <button
                        type="button"
                        onClick={() => onJumpToMessage(item.messageId)}
                        title="Перейти к сообщению"
                        className="rounded-md p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                      >
                        <ArrowUpRight className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="space-y-1">
                    {safeUrls.map((url) => {
                      const lp = previewMap.get(url);
                      return (
                        <a
                          key={url}
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-start justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.03] px-2.5 py-1.5 text-xs hover:bg-white/[0.07]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="truncate font-medium text-slate-100">
                              {lp?.title || url}
                            </div>
                            <div className="truncate text-[11px] text-sky-300">{url}</div>
                          </div>
                          <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                        </a>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {hasMoreByTab[activeTab] && !loading && (
          <div className="mt-3 flex justify-center">
            <button
              type="button"
              disabled={loadingMore}
              onClick={handleLoadMore}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-[#0e1621] px-3 py-1 text-xs font-medium text-sky-300 hover:bg-white/[0.06] disabled:opacity-50"
            >
              {loadingMore && <Loader2 className="h-3 w-3 animate-spin" />}
              Загрузить ещё
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
