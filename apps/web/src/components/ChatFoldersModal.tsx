import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Bookmark,
  Briefcase,
  Check,
  Code2,
  Flame,
  Folder,
  FolderPlus,
  Hash,
  Loader2,
  Megaphone,
  MessageSquare,
  Search,
  Star,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type {
  ChatFolderConversationType,
  ChatFolderDTO,
  ChatFolderIcon,
  ConversationSummaryDTO,
} from "@lsm/shared";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";

export const FOLDER_ICON_OPTIONS: Array<{
  id: ChatFolderIcon;
  label: string;
}> = [
  { id: "folder", label: "Папка" },
  { id: "briefcase", label: "Работа" },
  { id: "megaphone", label: "Каналы" },
  { id: "users", label: "Команды" },
  { id: "star", label: "Важное" },
  { id: "bookmark", label: "Закладки" },
  { id: "code", label: "Разработка" },
  { id: "flame", label: "Срочное" },
];

export function FolderIconGlyph({
  icon,
  className = "h-3.5 w-3.5",
}: {
  icon: ChatFolderIcon;
  className?: string;
}) {
  switch (icon) {
    case "briefcase":
      return <Briefcase className={className} />;
    case "megaphone":
      return <Megaphone className={className} />;
    case "users":
      return <Users className={className} />;
    case "star":
      return <Star className={className} />;
    case "bookmark":
      return <Bookmark className={className} />;
    case "code":
      return <Code2 className={className} />;
    case "flame":
      return <Flame className={className} />;
    case "folder":
    default:
      return <Folder className={className} />;
  }
}

export function doesConversationMatchFolder(
  conv: ConversationSummaryDTO,
  folder: ChatFolderDTO,
): boolean {
  if (conv.type === "meeting") return false;
  if (folder.includeTypes.includes(conv.type)) return true;
  return folder.conversationIds.includes(conv.id);
}

const TYPE_OPTIONS: Array<{
  type: ChatFolderConversationType;
  label: string;
}> = [
  { type: "dm", label: "Личные чаты" },
  { type: "group", label: "Группы" },
  { type: "channel", label: "Каналы" },
];

// ---------------------------------------------------------------------------
// 1. ChatFolderModal (Create / Edit / Delete folder)
// ---------------------------------------------------------------------------

export interface ChatFolderModalProps {
  open: boolean;
  onClose: () => void;
  initialFolder: ChatFolderDTO | null;
  conversations: ConversationSummaryDTO[];
  isExternalUser?: boolean;
  busy?: boolean;
  onSave: (payload: {
    folderId?: string;
    name: string;
    icon: ChatFolderIcon;
    includeTypes: ChatFolderConversationType[];
    conversationIds: string[];
  }) => Promise<void> | void;
  onDelete?: (folderId: string) => Promise<void> | void;
}

export function ChatFolderModal({
  open,
  onClose,
  initialFolder,
  conversations,
  isExternalUser = false,
  busy = false,
  onSave,
  onDelete,
}: ChatFolderModalProps) {
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<ChatFolderIcon>("folder");
  const [includeTypes, setIncludeTypes] = useState<ChatFolderConversationType[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (initialFolder) {
      setName(initialFolder.name);
      setIcon(initialFolder.icon);
      setIncludeTypes(initialFolder.includeTypes);
      setSelectedIds(new Set(initialFolder.conversationIds));
    } else {
      setName("");
      setIcon("folder");
      setIncludeTypes([]);
      setSelectedIds(new Set());
    }
    setSearch("");
    setConfirmDelete(false);
  }, [open, initialFolder]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const availableTypeOptions = useMemo(
    () => (isExternalUser ? TYPE_OPTIONS.filter((t) => t.type !== "channel") : TYPE_OPTIONS),
    [isExternalUser],
  );

  const filteredConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = conversations.filter((c) => c.type !== "meeting");
    if (!q) return list;
    return list.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        (c.description?.toLowerCase().includes(q) ?? false),
    );
  }, [conversations, search]);

  if (!open) return null;

  const toggleType = (type: ChatFolderConversationType) => {
    setIncludeTypes((prev) =>
      prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type],
    );
  };

  const toggleConversation = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    await onSave({
      folderId: initialFolder?.id,
      name: trimmed,
      icon,
      includeTypes,
      conversationIds: Array.from(selectedIds),
    });
  };

  return (
    <div
      data-testid="chat-folder-modal"
      role="dialog"
      aria-modal="true"
      aria-label={initialFolder ? "Редактировать папку" : "Новая папка"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/75 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] text-slate-100 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] bg-[#131c26] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/15 text-sky-400">
              <FolderIconGlyph icon={icon} className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-slate-100">
                {initialFolder ? "Редактировать папку" : "Новая папка"}
              </h2>
              <p className="mt-0.5 truncate text-xs text-slate-400">
                Группируйте чаты и каналы в удобные вкладки
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="lsm-scroll flex-1 space-y-4 overflow-y-auto p-5">
            {/* Название папки */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Название папки
              </label>
              <input
                type="text"
                data-testid="folder-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={40}
                required
                placeholder="Например: Работа, Проекты, Каналы..."
                className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            {/* Иконка */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">Иконка</label>
              <div className="grid grid-cols-4 gap-1.5">
                {FOLDER_ICON_OPTIONS.map((opt) => {
                  const active = icon === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`folder-icon-${opt.id}`}
                      onClick={() => setIcon(opt.id)}
                      className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-medium transition ${
                        active
                          ? "border-sky-500/60 bg-sky-500/15 text-sky-300"
                          : "border-white/[0.06] bg-[#0e1621]/75 text-slate-300 hover:bg-[#202d3b]"
                      }`}
                    >
                      <FolderIconGlyph icon={opt.id} className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Автоматическое включение по типам */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-300">
                Автоматически включать типы (необязательно)
              </label>
              <div className="flex flex-wrap gap-2">
                {availableTypeOptions.map((opt) => {
                  const checked = includeTypes.includes(opt.type);
                  return (
                    <button
                      key={opt.type}
                      type="button"
                      data-testid={`folder-type-${opt.type}`}
                      onClick={() => toggleType(opt.type)}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition ${
                        checked
                          ? "border-sky-500/60 bg-sky-500/20 text-sky-200"
                          : "border-white/[0.08] bg-[#0e1621] text-slate-300 hover:bg-[#202d3b]"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Выбор конкретных чатов и каналов */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label className="text-xs font-medium text-slate-300">
                  Чаты и каналы в папке
                </label>
                <span className="text-[11px] text-slate-400">
                  Выбрано вручную: {selectedIds.size}
                </span>
              </div>

              <div className="relative mb-2">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск чата или канала..."
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
              </div>

              <div className="lsm-scroll max-h-56 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-1.5">
                {filteredConversations.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-500">
                    Нет доступных чатов или каналов
                  </div>
                ) : (
                  filteredConversations.map((c) => {
                    const includedByType =
                      c.type !== "meeting" && includeTypes.includes(c.type);
                    const checked = selectedIds.has(c.id);
                    return (
                      <button
                        key={c.id}
                        type="button"
                        data-testid={`folder-conv-option-${c.id}`}
                        onClick={() => toggleConversation(c.id)}
                        className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                          checked || includedByType
                            ? "bg-sky-500/12 text-slate-100"
                            : "text-slate-300 hover:bg-[#202b36]"
                        }`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <div
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(c.title)}`}
                          >
                            {c.type === "channel" ? (
                              c.isBroadcast ? (
                                <Megaphone className="h-3.5 w-3.5" />
                              ) : (
                                <Hash className="h-3.5 w-3.5" />
                              )
                            ) : c.type === "group" ? (
                              <Users className="h-3.5 w-3.5" />
                            ) : (
                              getInitials(c.title)
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-medium text-slate-100">
                              {c.title}
                            </div>
                            <div className="text-[10px] text-slate-400">
                              {c.type === "channel"
                                ? c.isBroadcast
                                  ? "Канал (трансляция)"
                                  : "Канал"
                                : c.type === "group"
                                  ? `Группа · ${c.memberCount} уч.`
                                  : "Личный чат"}
                              {includedByType && !checked ? " · включён по типу" : ""}
                            </div>
                          </div>
                        </div>
                        <div
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition ${
                            checked
                              ? "border-sky-400 bg-sky-500 text-white"
                              : includedByType
                                ? "border-sky-500/50 bg-sky-500/25 text-sky-300"
                                : "border-white/20 bg-transparent"
                          }`}
                        >
                          {(checked || includedByType) && <Check className="h-3.5 w-3.5" />}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Footer actions */}
          <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-[#131c26] px-5 py-3.5">
            {initialFolder && onDelete ? (
              confirmDelete ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="confirm-delete-folder-btn"
                    disabled={busy}
                    onClick={() => void onDelete(initialFolder.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Удалить навсегда
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-xl px-2.5 py-1.5 text-xs text-slate-400 hover:text-slate-200"
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="delete-folder-btn"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Удалить папку
                </button>
              )
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-white/[0.08] bg-[#242f3d] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
              >
                Отмена
              </button>
              <button
                type="submit"
                data-testid="save-folder-btn"
                disabled={busy || !name.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-medium text-white hover:bg-[#2b82da] disabled:opacity-50"
              >
                {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {initialFolder ? "Сохранить" : "Создать папку"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. AssignConversationFoldersModal (Quick add/remove conversation to folders)
// ---------------------------------------------------------------------------

export interface AssignConversationFoldersModalProps {
  open: boolean;
  onClose: () => void;
  conversation: ConversationSummaryDTO | null;
  folders: ChatFolderDTO[];
  busy?: boolean;
  onSave: (conversationId: string, folderIds: string[]) => Promise<void> | void;
  onCreateNewFolder: () => void;
}

export function AssignConversationFoldersModal({
  open,
  onClose,
  conversation,
  folders,
  busy = false,
  onSave,
  onCreateNewFolder,
}: AssignConversationFoldersModalProps) {
  const [selectedFolderIds, setSelectedFolderIds] = useState<Set<string>>(new Set());
  const foldersRef = useRef(folders);
  foldersRef.current = folders;

  useEffect(() => {
    if (!open || !conversation) return;
    const initial = foldersRef.current
      .filter((f) => f.conversationIds.includes(conversation.id))
      .map((f) => f.id);
    setSelectedFolderIds(new Set(initial));
  }, [open, conversation?.id]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !conversation) return null;

  const toggleFolder = (folderId: string) => {
    setSelectedFolderIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  };

  return (
    <div
      data-testid="assign-folders-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Добавить в папки"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/75 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] text-slate-100 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] bg-[#131c26] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/15 text-sky-400">
              <FolderPlus className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-slate-100">Папки для чата</h2>
              <p className="mt-0.5 truncate text-xs text-slate-400">{conversation.title}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-full p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="lsm-scroll flex-1 space-y-2 overflow-y-auto p-5">
          {folders.length === 0 ? (
            <div className="rounded-xl border border-dashed border-white/[0.1] bg-[#0e1621]/60 px-4 py-8 text-center">
              <MessageSquare className="mx-auto mb-2 h-6 w-6 text-slate-500" />
              <p className="text-xs text-slate-400">У вас пока нет папок.</p>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onCreateNewFolder();
                }}
                className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[#3390ec] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#2b82da]"
              >
                <FolderPlus className="h-3.5 w-3.5" />
                Создать первую папку
              </button>
            </div>
          ) : (
            folders.map((folder) => {
              const autoIncluded =
                conversation.type !== "meeting" &&
                folder.includeTypes.includes(conversation.type);
              const checked = selectedFolderIds.has(folder.id);
              return (
                <button
                  key={folder.id}
                  type="button"
                  data-testid={`assign-folder-item-${folder.id}`}
                  onClick={() => toggleFolder(folder.id)}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl border px-3 py-2.5 text-left transition ${
                    checked || autoIncluded
                      ? "border-sky-500/40 bg-sky-500/12 text-slate-100"
                      : "border-white/[0.06] bg-[#0e1621]/75 text-slate-300 hover:bg-[#202d3b]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <FolderIconGlyph icon={folder.icon} className="h-4 w-4 shrink-0 text-sky-400" />
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{folder.name}</div>
                      {autoIncluded && !checked && (
                        <div className="text-[10px] text-sky-300/80">
                          Автоматически включён по типу
                        </div>
                      )}
                    </div>
                  </div>
                  <div
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                      checked
                        ? "border-sky-400 bg-sky-500 text-white"
                        : autoIncluded
                          ? "border-sky-500/50 bg-sky-500/25 text-sky-300"
                          : "border-white/20 bg-transparent"
                    }`}
                  >
                    {(checked || autoIncluded) && <Check className="h-3.5 w-3.5" />}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-white/[0.06] bg-[#131c26] px-5 py-3.5">
          <button
            type="button"
            onClick={() => {
              onClose();
              onCreateNewFolder();
            }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            Новая папка
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-white/[0.08] bg-[#242f3d] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
            >
              Отмена
            </button>
            <button
              type="button"
              data-testid="save-assign-folders-btn"
              disabled={busy || folders.length === 0}
              onClick={() => void onSave(conversation.id, Array.from(selectedFolderIds))}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-medium text-white hover:bg-[#2b82da] disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Готово
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
