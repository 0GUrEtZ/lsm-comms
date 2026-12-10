import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Film, Loader2, Search, Smile, Sticker, Upload, X } from "lucide-react";
import type { MediaLibraryItemDTO } from "@lsm/shared";

export interface EmojiStickerGifPickerProps {
  open: boolean;
  onClose: () => void;
  token: string;
  isEmployee?: boolean;
  onSelectEmoji: (emoji: string) => void;
  onSelectSticker: (item: MediaLibraryItemDTO) => void;
  onSelectGif: (item: MediaLibraryItemDTO) => void;
  loadMediaLibrary: () => Promise<{ stickers: MediaLibraryItemDTO[]; gifs: MediaLibraryItemDTO[] }>;
  onUploadMedia?: (kind: "sticker" | "gif", title: string, file: File) => Promise<MediaLibraryItemDTO>;
}

type PickerTab = "emoji" | "stickers" | "gifs";

interface EmojiCategory {
  id: string;
  label: string;
  emojis: string[];
}

const EMOJI_CATEGORIES: EmojiCategory[] = [
  {
    id: "reactions",
    label: "Реакции",
    emojis: [
      "😀", "😄", "😊", "😉", "😍", "🤩", "😎", "🥳",
      "🤔", "😅", "😂", "😮", "😢", "😤", "🔥", "❤️",
      "💯", "✨", "🎉", "⭐", "⚡", "💥", "❤️‍🔥", "🙏",
    ],
  },
  {
    id: "work",
    label: "Работа",
    emojis: [
      "💻", "📅", "📌", "📎", "📝", "📊", "📈", "📉",
      "🚀", "🛠️", "⚙️", "🧪", "🐛", "✅", "❌", "⚠️",
      "🔔", "📞", "🎥", "🎧", "☕", "💡", "🔒", "📦",
    ],
  },
  {
    id: "gestures",
    label: "Жесты",
    emojis: [
      "👍", "👎", "👏", "🙌", "🤝", "👌", "✌️", "🤞",
      "👋", "💪", "🫶", "🫡", "☝️", "👉", "👈", "👀",
    ],
  },
];

function buildMediaUrl(url: string, token: string): string {
  if (!url.startsWith("/api/") || !token) {
    return url;
  }
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

export function EmojiStickerGifPicker({
  open,
  onClose,
  token,
  isEmployee = false,
  onSelectEmoji,
  onSelectSticker,
  onSelectGif,
  loadMediaLibrary,
  onUploadMedia,
}: EmojiStickerGifPickerProps) {
  const [activeTab, setActiveTab] = useState<PickerTab>("emoji");
  const [search, setSearch] = useState("");
  const [stickers, setStickers] = useState<MediaLibraryItemDTO[]>([]);
  const [gifs, setGifs] = useState<MediaLibraryItemDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchLibrary = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await loadMediaLibrary();
      setStickers(data.stickers);
      setGifs(data.gifs);
      setLoadedOnce(true);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Не удалось загрузить медиатеку");
    } finally {
      setLoading(false);
    }
  }, [loadMediaLibrary]);

  useEffect(() => {
    if (!open) return;
    if (!loadedOnce) {
      void fetchLibrary();
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, loadedOnce, fetchLibrary, onClose]);

  const query = search.trim().toLowerCase();

  const filteredStickers = useMemo(() => {
    if (!query) return stickers;
    return stickers.filter(
      (item) =>
        item.title.toLowerCase().includes(query) ||
        item.packName.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query),
    );
  }, [stickers, query]);

  const filteredGifs = useMemo(() => {
    if (!query) return gifs;
    return gifs.filter(
      (item) =>
        item.title.toLowerCase().includes(query) ||
        item.packName.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query),
    );
  }, [gifs, query]);

  if (!open) return null;

  const canUpload = Boolean(isEmployee && onUploadMedia && (activeTab === "stickers" || activeTab === "gifs"));
  const uploadKind: "sticker" | "gif" = activeTab === "gifs" ? "gif" : "sticker";

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !onUploadMedia) return;

    const derivedTitle = file.name.replace(/\.[^.]+$/, "").trim() || (uploadKind === "gif" ? "GIF" : "Стикер");
    setUploading(true);
    setUploadError(null);
    try {
      const created = await onUploadMedia(uploadKind, derivedTitle.slice(0, 60), file);
      if (created.kind === "sticker") {
        setStickers((prev) => [created, ...prev]);
      } else {
        setGifs((prev) => [created, ...prev]);
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "Ошибка загрузки файла");
    } finally {
      setUploading(false);
    }
  };

  return (
    <div
      data-testid="media-picker-popover"
      role="dialog"
      aria-label="Выбор эмодзи, стикеров и GIF"
      className="w-[min(20rem,calc(100vw-1.5rem))] sm:w-96 max-w-full rounded-2xl border border-zinc-800 bg-zinc-950/95 shadow-2xl backdrop-blur-md text-zinc-100 overflow-hidden flex flex-col"
    >
      {/* Header & Tabs */}
      <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-2 border-b border-zinc-800/80 bg-zinc-900/60">
        <div className="flex items-center gap-1" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "emoji"}
            data-testid="picker-tab-emoji"
            onClick={() => {
              setActiveTab("emoji");
              setUploadError(null);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              activeTab === "emoji"
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80"
            }`}
          >
            <Smile className="w-3.5 h-3.5" />
            Эмодзи
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "stickers"}
            data-testid="picker-tab-stickers"
            onClick={() => {
              setActiveTab("stickers");
              setUploadError(null);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              activeTab === "stickers"
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80"
            }`}
          >
            <Sticker className="w-3.5 h-3.5" />
            Стикеры
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "gifs"}
            data-testid="picker-tab-gifs"
            onClick={() => {
              setActiveTab("gifs");
              setUploadError(null);
            }}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
              activeTab === "gifs"
                ? "bg-indigo-600 text-white shadow-sm"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80"
            }`}
          >
            <Film className="w-3.5 h-3.5" />
            GIF
          </button>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Закрыть"
          className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Search bar for Stickers & GIFs */}
      {activeTab !== "emoji" && (
        <div className="px-3 pt-2.5 pb-1.5 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Поиск..."
              className="w-full rounded-lg bg-zinc-900 border border-zinc-800 pl-8 pr-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-indigo-500"
            />
          </div>
          {canUpload && (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept={uploadKind === "gif" ? "image/gif" : "image/png,image/webp,image/svg+xml"}
                onChange={handleFileChange}
                className="hidden"
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                title={uploadKind === "gif" ? "Загрузить свой GIF" : "Загрузить свой стикер"}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-medium text-zinc-200 transition-colors disabled:opacity-50"
              >
                {uploading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                ) : (
                  <Upload className="w-3.5 h-3.5 text-indigo-400" />
                )}
                <span>Загрузить</span>
              </button>
            </>
          )}
        </div>
      )}

      {uploadError && (
        <div className="mx-3 mt-1 px-2.5 py-1.5 rounded-lg bg-red-950/60 border border-red-900/70 text-[11px] text-red-300">
          {uploadError}
        </div>
      )}

      {/* Tab content */}
      <div className="p-3 h-72 overflow-y-auto">
        {activeTab === "emoji" && (
          <div className="space-y-3">
            {EMOJI_CATEGORIES.map((category) => (
              <div key={category.id}>
                <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500 mb-1.5 px-1">
                  {category.label}
                </div>
                <div className="grid grid-cols-8 gap-1">
                  {category.emojis.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => onSelectEmoji(emoji)}
                      className="h-8 w-8 flex items-center justify-center rounded-lg text-lg hover:bg-zinc-800/90 active:scale-95 transition"
                      title={emoji}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        {activeTab === "stickers" && (
          <>
            {loading ? (
              <div className="h-full flex items-center justify-center text-zinc-400 gap-2 text-xs">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                Загрузка стикеров...
              </div>
            ) : loadError ? (
              <div className="h-full flex flex-col items-center justify-center text-center gap-2 px-4">
                <p className="text-xs text-red-400">{loadError}</p>
                <button
                  type="button"
                  onClick={() => void fetchLibrary()}
                  className="px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
                >
                  Повторить
                </button>
              </div>
            ) : filteredStickers.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                Стикеры не найдены
              </div>
            ) : (
              <div className="grid grid-cols-4 gap-2">
                {filteredStickers.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`sticker-item-${item.id}`}
                    title={item.title}
                    onClick={() => onSelectSticker(item)}
                    className="group relative aspect-square rounded-xl bg-zinc-900/70 hover:bg-zinc-800/90 border border-zinc-800/80 hover:border-indigo-500/60 p-1.5 flex items-center justify-center transition-all active:scale-95"
                  >
                    <img
                      src={buildMediaUrl(item.url, token)}
                      alt={item.title}
                      loading="lazy"
                      className="w-full h-full object-contain drop-shadow-sm group-hover:scale-105 transition-transform"
                    />
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === "gifs" && (
          <>
            {loading ? (
              <div className="h-full flex items-center justify-center text-zinc-400 gap-2 text-xs">
                <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                Загрузка GIF...
              </div>
            ) : loadError ? (
              <div className="h-full flex flex-col items-center justify-center text-center gap-2 px-4">
                <p className="text-xs text-red-400">{loadError}</p>
                <button
                  type="button"
                  onClick={() => void fetchLibrary()}
                  className="px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200"
                >
                  Повторить
                </button>
              </div>
            ) : filteredGifs.length === 0 ? (
              <div className="h-full flex items-center justify-center text-xs text-zinc-500">
                GIF не найдены
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {filteredGifs.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`gif-item-${item.id}`}
                    title={item.title}
                    onClick={() => onSelectGif(item)}
                    className="group relative rounded-xl overflow-hidden bg-zinc-900 border border-zinc-800 hover:border-indigo-500/70 transition-all text-left active:scale-[0.98]"
                  >
                    <div className="relative aspect-[4/3] w-full bg-zinc-950 overflow-hidden">
                      <img
                        src={buildMediaUrl(item.url, token)}
                        alt={item.title}
                        loading="lazy"
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                      />
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-zinc-950/80 border border-zinc-700/80 text-[10px] font-bold tracking-wide text-indigo-300">
                        GIF
                      </span>
                    </div>
                    <div className="px-2 py-1 text-[11px] font-medium text-zinc-300 truncate bg-zinc-900/90">
                      {item.title}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
