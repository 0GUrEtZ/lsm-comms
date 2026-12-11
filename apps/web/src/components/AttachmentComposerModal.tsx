import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Film, Image as ImageIcon, Loader2, Plus, Send, Sparkles, X, Zap } from "lucide-react";
import {
  getImageDimensions,
  isCompressibleImage,
  isPreviewableImage,
  type PhotoUploadQuality,
} from "../lib/imageUpload";
import { useModalA11y } from "../lib/useModalA11y";

export interface PendingAttachmentItem {
  id: string;
  file: File;
  previewUrl: string | null;
  isImage: boolean;
  isVideo: boolean;
  compressible: boolean;
  dimensions: { width: number; height: number } | null;
}

interface AttachmentComposerModalProps {
  files: File[];
  initialCaption: string;
  submitting: boolean;
  onAddFiles: (newFiles: File[]) => void;
  onRemoveFile: (index: number) => void;
  onClose: () => void;
  onSend: (options: { caption: string; photoQuality: PhotoUploadQuality }) => void;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentComposerModal({
  files,
  initialCaption,
  submitting,
  onAddFiles,
  onRemoveFile,
  onClose,
  onSend,
}: AttachmentComposerModalProps) {
  const [caption, setCaption] = useState(initialCaption);
  const [photoQuality, setPhotoQuality] = useState<PhotoUploadQuality>("fast");
  const [dimensionsMap, setDimensionsMap] = useState<Record<string, { width: number; height: number }>>({});
  const addMoreInputRef = useRef<HTMLInputElement>(null);
  const captionInputRef = useRef<HTMLTextAreaElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y({
    open: true,
    onClose: () => {
      if (!submitting) onClose();
    },
    containerRef: dialogRef,
    initialFocusRef: captionInputRef,
  });

  const [previewUrls, setPreviewUrls] = useState<Array<string | null>>([]);

  useEffect(() => {
    const urls = files.map((file) => (isPreviewableImage(file) ? URL.createObjectURL(file) : null));
    setPreviewUrls(urls);
    return () => {
      for (const url of urls) {
        if (url) {
          URL.revokeObjectURL(url);
        }
      }
    };
  }, [files]);

  const items = useMemo<PendingAttachmentItem[]>(() => {
    return files.map((file, idx) => {
      const dimsKey = `${file.name}-${file.size}-${file.lastModified}`;
      const isImg = isPreviewableImage(file);
      const isVid = file.type.startsWith("video/");
      return {
        id: `${dimsKey}-${idx}`,
        file,
        previewUrl: previewUrls[idx] ?? null,
        isImage: isImg,
        isVideo: isVid,
        compressible: isCompressibleImage(file),
        dimensions: dimensionsMap[dimsKey] ?? null,
      };
    });
  }, [files, previewUrls, dimensionsMap]);

  const decodedKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    for (const file of files) {
      const dimsKey = `${file.name}-${file.size}-${file.lastModified}`;
      if (!isPreviewableImage(file) || decodedKeysRef.current.has(dimsKey)) continue;
      decodedKeysRef.current.add(dimsKey);
      void getImageDimensions(file).then((dims) => {
        if (cancelled || !dims) return;
        setDimensionsMap((prev) => (prev[dimsKey] ? prev : { ...prev, [dimsKey]: dims }));
      });
    }
    return () => {
      cancelled = true;
    };
  }, [files]);

  const hasCompressibleImage = items.some((i) => i.compressible);
  const allImages = items.length > 0 && items.every((i) => i.isImage);
  const totalBytes = items.reduce((acc, item) => acc + item.file.size, 0);

  const modalTitle =
    items.length === 1
      ? allImages
        ? "Отправить фото"
        : "Отправить файл"
      : allImages
        ? `Отправить фото (${items.length})`
        : `Отправить файлы (${items.length})`;

  function handleSubmit() {
    if (submitting || items.length === 0) return;
    onSend({ caption: caption.trim(), photoQuality });
  }

  function handleCaptionKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div
      data-testid="attachment-composer-modal"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onClick={() => {
        if (!submitting) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="animate-lsm-pop flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-slate-100">{modalTitle}</h3>
            <p className="text-[11px] text-slate-400">
              Общий размер: {formatFileSize(totalBytes)} {items.length < 10 ? "· до 10 файлов" : "· максимум 10 файлов"}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {items.length < 10 && (
              <>
                <input
                  ref={addMoreInputRef}
                  type="file"
                  multiple
                  accept="*/*"
                  data-testid="attachment-add-more-input"
                  onChange={(e) => {
                    const extra = e.target.files ? Array.from(e.target.files) : [];
                    e.target.value = "";
                    if (extra.length > 0) onAddFiles(extra);
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => addMoreInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/[0.05] px-2.5 py-1 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.1] disabled:opacity-40"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Добавить
                </button>
              </>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              aria-label="Закрыть"
              className="inline-flex items-center justify-center rounded-full p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white disabled:opacity-40"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Preview list */}
        <div className="lsm-scroll flex-1 space-y-3 overflow-y-auto p-4">
          <div
            className={
              items.length === 1 && items[0]?.isImage
                ? "flex justify-center"
                : allImages
                  ? "grid grid-cols-2 gap-2.5"
                  : "space-y-2"
            }
          >
            {items.map((item, idx) => {
              if (item.isImage && item.previewUrl) {
                return (
                  <div
                    key={item.id}
                    data-testid="attachment-preview-item"
                    className={`group relative overflow-hidden rounded-xl border border-white/10 bg-[#0e1621] ${
                      items.length === 1 ? "w-full" : ""
                    }`}
                  >
                    <img
                      src={item.previewUrl}
                      alt={item.file.name}
                      className={
                        items.length === 1
                          ? "max-h-72 w-full object-contain bg-black/30"
                          : "h-36 w-full object-cover"
                      }
                    />
                    <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-2.5 py-1.5 text-[11px] text-slate-100">
                      <span className="truncate font-medium">{item.file.name}</span>
                      <span className="shrink-0 text-slate-300">
                        {item.dimensions ? `${item.dimensions.width}×${item.dimensions.height} · ` : ""}
                        {formatFileSize(item.file.size)}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => onRemoveFile(idx)}
                      title="Убрать файл"
                      className="absolute right-2 top-2 inline-flex h-6 w-6 items-center justify-center rounded-full bg-black/65 text-slate-200 transition-colors hover:bg-red-500/80 hover:text-white disabled:opacity-40"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={item.id}
                  data-testid="attachment-preview-item"
                  className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1621] px-3 py-2.5"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {item.isVideo ? (
                      <Film className="h-5 w-5 shrink-0 text-sky-400" />
                    ) : (
                      <FileText className="h-5 w-5 shrink-0 text-sky-400" />
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-slate-100">
                        {item.file.name}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        {formatFileSize(item.file.size)}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => onRemoveFile(idx)}
                    title="Убрать файл"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-slate-400 transition-colors hover:bg-white/10 hover:text-red-300 disabled:opacity-40"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>

          {/* Photo Quality Selector (Fast compressed vs Full Resolution) */}
          {hasCompressibleImage && (
            <div
              data-testid="photo-quality-selector"
              className="rounded-xl border border-white/[0.08] bg-[#0e1621]/90 p-2.5"
            >
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
                <ImageIcon className="h-3.5 w-3.5 text-sky-400" />
                <span>Качество загрузки фото</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  data-testid="photo-quality-fast"
                  onClick={() => setPhotoQuality("fast")}
                  className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors ${
                    photoQuality === "fast"
                      ? "border-sky-400/70 bg-sky-500/15 text-sky-100"
                      : "border-white/[0.08] bg-white/[0.02] text-slate-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Zap className="h-3.5 w-3.5 text-sky-400" />
                    <span>Быстро (сжатие)</span>
                  </div>
                  <span className="mt-0.5 text-[10px] text-slate-400">
                    До 1600px, быстрая отправка
                  </span>
                </button>

                <button
                  type="button"
                  disabled={submitting}
                  data-testid="photo-quality-full"
                  onClick={() => setPhotoQuality("full")}
                  className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors ${
                    photoQuality === "full"
                      ? "border-emerald-400/70 bg-emerald-500/15 text-emerald-100"
                      : "border-white/[0.08] bg-white/[0.02] text-slate-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                    <span>Полное разрешение</span>
                  </div>
                  <span className="mt-0.5 text-[10px] text-slate-400">
                    Оригинал без потери качества
                  </span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Caption & Actions */}
        <div className="border-t border-white/[0.07] bg-[#131c26] px-4 py-3">
          <textarea
            ref={captionInputRef}
            rows={2}
            value={caption}
            disabled={submitting}
            data-testid="attachment-caption-input"
            onChange={(e) => setCaption(e.target.value)}
            onKeyDown={handleCaptionKeyDown}
            placeholder="Добавить подпись к вложению..."
            className="w-full resize-none rounded-xl border border-white/10 bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder-slate-400 focus:border-sky-500/60 focus:outline-none disabled:opacity-50"
          />
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">Enter — отправить · Shift+Enter — перенос</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="rounded-xl border border-white/10 px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] disabled:opacity-40"
              >
                Отмена
              </button>
              <button
                type="button"
                disabled={submitting || items.length === 0}
                data-testid="attachment-send-btn"
                onClick={handleSubmit}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-1.5 text-xs font-semibold text-white shadow-md shadow-sky-500/20 transition-colors hover:bg-[#2b7fd4] disabled:opacity-40"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Отправка...
                  </>
                ) : (
                  <>
                    <Send className="h-3.5 w-3.5" />
                    Отправить
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
