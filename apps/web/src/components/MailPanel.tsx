import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Archive,
  Bold,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileEdit,
  Folder,
  FolderInput,
  FolderPlus,
  Forward,
  Inbox,
  Italic,
  Layers,
  List,
  Loader2,
  Mail,
  MailOpen,
  Paperclip,
  Pencil,
  PenSquare,
  Quote,
  RefreshCw,
  Reply,
  ReplyAll,
  Save,
  Search,
  Send,
  Server,
  Settings,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Underline,
  X,
} from "lucide-react";
import {
  DEFAULT_EXCHANGE_MAIL_SETTINGS,
  type ExchangeAccountDTO,
  type ExchangeEmailAddressDTO,
  type ExchangeMailFolder,
  type ExchangeMailFolderDTO,
  type ExchangeMailImportance,
  type ExchangeMailMessageDTO,
  type ExchangeMailSettingsDTO,
  type PublicUser,
  type SendExchangeMailInput,
} from "@lsm/shared";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { getOpenModalCount } from "../lib/useModalA11y";
import { EmptyState } from "./EmptyState";
import { MailListSkeleton } from "./Skeletons";
import { EmailHtmlRenderer, sanitizeEmailHtml } from "./mail/EmailHtmlRenderer";
import { MailSettingsModal } from "./mail/MailSettingsModal";
import { ContactPickerModal, RecipientPickerInput } from "./mail/RecipientPickerInput";
import { RecipientsViewer } from "./mail/RecipientsViewer";

export interface MailComposeInitial {
  mode?: "new" | "reply" | "reply_all" | "forward";
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  quotedHtml?: string | null;
  quotedText?: string | null;
  replyToMessageId?: string;
}

export interface MailThreadGroup {
  threadKey: string;
  messages: ExchangeMailMessageDTO[];
  latest: ExchangeMailMessageDTO;
  unreadCount: number;
  hasAttachments: boolean;
  participants: string[];
}

export function groupMailMessagesIntoThreads(
  messages: ExchangeMailMessageDTO[],
): MailThreadGroup[] {
  const byKey = new Map<string, ExchangeMailMessageDTO[]>();
  for (const m of messages) {
    const key = m.threadKey || `msg:${m.id}`;
    const arr = byKey.get(key) ?? [];
    arr.push(m);
    byKey.set(key, arr);
  }

  const groups: MailThreadGroup[] = [];
  for (const [threadKey, list] of byKey.entries()) {
    const sorted = [...list].sort(
      (a, b) => new Date(a.receivedAt).getTime() - new Date(b.receivedAt).getTime(),
    );
    const latest = sorted[sorted.length - 1]!;
    const unreadCount = sorted.filter((m) => !m.isRead).length;
    const hasAttachments = sorted.some((m) => m.hasAttachments);
    const seenNames = new Set<string>();
    const participants: string[] = [];
    for (const m of sorted) {
      const label = m.fromName || m.fromEmail || "Отправитель";
      if (!seenNames.has(label.toLowerCase())) {
        seenNames.add(label.toLowerCase());
        participants.push(label);
      }
    }
    groups.push({
      threadKey,
      messages: sorted,
      latest,
      unreadCount,
      hasAttachments,
      participants,
    });
  }

  return groups.sort(
    (a, b) => new Date(b.latest.receivedAt).getTime() - new Date(a.latest.receivedAt).getTime(),
  );
}

function getFolderIcon(folder: ExchangeMailFolderDTO) {
  switch (folder.systemType) {
    case "inbox":
      return <Inbox className="h-3.5 w-3.5 shrink-0" />;
    case "sentitems":
      return <Send className="h-3.5 w-3.5 shrink-0" />;
    case "drafts":
      return <FileEdit className="h-3.5 w-3.5 shrink-0" />;
    case "archive":
      return <Archive className="h-3.5 w-3.5 shrink-0" />;
    case "junkemail":
      return <ShieldAlert className="h-3.5 w-3.5 shrink-0" />;
    case "deleteditems":
      return <Trash2 className="h-3.5 w-3.5 shrink-0" />;
    default:
      return <Folder className="h-3.5 w-3.5 shrink-0" />;
  }
}

export interface MailSidebarProps {
  account: ExchangeAccountDTO | null;
  folder: ExchangeMailFolder;
  folders: ExchangeMailFolderDTO[];
  onFolderChange: (folder: ExchangeMailFolder) => void;
  onCreateFolder: (name: string) => Promise<void>;
  onRenameFolder: (folderKey: string, name: string) => Promise<void>;
  onDeleteFolder: (folderKey: string) => Promise<void>;
  unreadInboxCount: number;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  messages: ExchangeMailMessageDTO[];
  selectedMessageId: string | null;
  selectedThreadKey: string | null;
  loading: boolean;
  syncing: boolean;
  mailSettings: ExchangeMailSettingsDTO;
  onToggleGroupByConversation: () => void;
  onSelectMessage: (msg: ExchangeMailMessageDTO) => void;
  onSyncMail: () => void;
  onOpenCompose: () => void;
  onOpenExchangeSettings: () => void;
  onOpenMailSettings: () => void;
}

export function MailSidebar({
  account,
  folder,
  folders,
  onFolderChange,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  unreadInboxCount,
  searchQuery,
  onSearchChange,
  messages,
  selectedMessageId,
  selectedThreadKey,
  loading,
  syncing,
  mailSettings,
  onToggleGroupByConversation,
  onSelectMessage,
  onSyncMail,
  onOpenCompose,
  onOpenExchangeSettings,
  onOpenMailSettings,
}: MailSidebarProps) {
  const [foldersExpanded, setFoldersExpanded] = useState(true);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingFolderKey, setRenamingFolderKey] = useState<string | null>(null);
  const [renameFolderValue, setRenameFolderValue] = useState("");
  const [folderBusy, setFolderBusy] = useState(false);

  const effectiveFolders = useMemo<ExchangeMailFolderDTO[]>(() => {
    if (folders.length > 0) return folders;
    return [
      {
        id: "inbox",
        ewsFolderId: null,
        name: "Входящие",
        kind: "system",
        systemType: "inbox",
        unreadCount: unreadInboxCount,
        totalCount: 0,
      },
      {
        id: "sentitems",
        ewsFolderId: null,
        name: "Отправленные",
        kind: "system",
        systemType: "sentitems",
        unreadCount: 0,
        totalCount: 0,
      },
    ];
  }, [folders, unreadInboxCount]);

  const threadGroups = useMemo(() => groupMailMessagesIntoThreads(messages), [messages]);

  async function handleCreateFolderSubmit(e: FormEvent) {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name || folderBusy) return;
    setFolderBusy(true);
    try {
      await onCreateFolder(name);
      setNewFolderName("");
      setCreatingFolder(false);
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRenameFolderSubmit(folderKey: string) {
    const name = renameFolderValue.trim();
    if (!name || folderBusy) return;
    setFolderBusy(true);
    try {
      await onRenameFolder(folderKey, name);
      setRenamingFolderKey(null);
      setRenameFolderValue("");
    } finally {
      setFolderBusy(false);
    }
  }

  if (!account || account.status === "disconnected") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-5 text-center space-y-3">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-cyan-500/30 bg-cyan-500/15 text-cyan-400">
          <Mail className="h-6 w-6" />
        </div>
        <div className="space-y-1">
          <div className="text-sm font-semibold text-white">Почта Exchange не подключена</div>
          <p className="text-xs text-slate-400">
            Подключите свой корпоративный аккаунт Exchange (EWS), чтобы читать и отправлять письма
            прямо в LSM.Comms.
          </p>
        </div>
        <button
          type="button"
          data-testid="mail-connect-exchange-btn"
          onClick={onOpenExchangeSettings}
          className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
        >
          <Server className="h-3.5 w-3.5" />
          Подключить Exchange
        </button>
      </div>
    );
  }

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      {/* Compose & sync bar */}
      <div className="shrink-0 border-b border-white/[0.06] p-3 space-y-2.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="mail-compose-btn"
            onClick={onOpenCompose}
            className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
          >
            <PenSquare className="h-3.5 w-3.5" />
            Написать
          </button>
          <button
            type="button"
            data-testid="mail-sync-btn"
            disabled={syncing}
            onClick={onSyncMail}
            title="Синхронизировать почту Exchange"
            className="rounded-xl border border-white/10 bg-[#242f3d] p-2 text-slate-200 hover:bg-[#2c394a] disabled:opacity-50 transition"
          >
            <RefreshCw className={`h-4 w-4 ${syncing ? "animate-spin text-sky-400" : ""}`} />
          </button>
          <button
            type="button"
            data-testid="mail-settings-btn"
            onClick={onOpenMailSettings}
            title="Настройки почты и ответов"
            className="rounded-xl border border-white/10 bg-[#242f3d] p-2 text-slate-300 hover:bg-[#2c394a] hover:text-sky-300 transition"
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>
          <button
            type="button"
            data-testid="mail-ews-settings-btn"
            onClick={onOpenExchangeSettings}
            title="Подключение Exchange (EWS)"
            className="rounded-xl border border-white/10 bg-[#242f3d] p-2 text-slate-300 hover:bg-[#2c394a] transition"
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>

        {/* Folders panel */}
        <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/90 p-1.5">
          <div className="flex items-center justify-between px-1.5 pb-1">
            <button
              type="button"
              onClick={() => setFoldersExpanded((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-400 hover:text-slate-200 transition"
            >
              {foldersExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              <span>Папки ({effectiveFolders.length})</span>
            </button>
            <button
              type="button"
              data-testid="mail-create-folder-btn"
              onClick={() => {
                setFoldersExpanded(true);
                setCreatingFolder((v) => !v);
              }}
              title="Создать папку"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-sky-400 hover:bg-sky-500/15 transition"
            >
              <FolderPlus className="h-3 w-3" />
              <span>Новая</span>
            </button>
          </div>

          {foldersExpanded && (
            <div className="lsm-scroll max-h-44 overflow-y-auto space-y-0.5">
              {creatingFolder && (
                <form
                  data-testid="mail-create-folder-form"
                  onSubmit={handleCreateFolderSubmit}
                  className="flex items-center gap-1 px-1 py-1"
                >
                  <input
                    type="text"
                    autoFocus
                    data-testid="mail-new-folder-input"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="Название папки..."
                    className="min-w-0 flex-1 rounded-lg border border-sky-500/50 bg-[#17212b] px-2 py-1 text-xs text-white placeholder-slate-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    data-testid="mail-new-folder-submit"
                    disabled={folderBusy || !newFolderName.trim()}
                    className="rounded-lg bg-[#3390ec] p-1 text-white hover:bg-[#2b82da] disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatingFolder(false);
                      setNewFolderName("");
                    }}
                    className="rounded-lg p-1 text-slate-400 hover:bg-white/10"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </form>
              )}

              {effectiveFolders.map((f) => {
                const isActive = folder === f.id;
                const isRenaming = renamingFolderKey === f.id;

                if (isRenaming) {
                  return (
                    <div key={f.id} className="flex items-center gap-1 px-1 py-0.5">
                      <input
                        type="text"
                        autoFocus
                        value={renameFolderValue}
                        onChange={(e) => setRenameFolderValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleRenameFolderSubmit(f.id);
                          } else if (e.key === "Escape") {
                            setRenamingFolderKey(null);
                          }
                        }}
                        className="min-w-0 flex-1 rounded-lg border border-sky-500/50 bg-[#17212b] px-2 py-1 text-xs text-white focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void handleRenameFolderSubmit(f.id)}
                        className="rounded bg-[#3390ec] p-1 text-white"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenamingFolderKey(null)}
                        className="rounded p-1 text-slate-400 hover:bg-white/10"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                }

                return (
                  <div
                    key={f.id}
                    className={`group flex items-center justify-between rounded-lg transition ${
                      isActive
                        ? "bg-[#2b5278] text-white"
                        : "text-slate-300 hover:bg-white/[0.05] hover:text-white"
                    }`}
                  >
                    <button
                      type="button"
                      data-testid={`mail-folder-${f.id}`}
                      onClick={() => onFolderChange(f.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs font-medium"
                    >
                      {getFolderIcon(f)}
                      <span className="truncate">{f.name}</span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1 pr-1.5">
                      {f.kind === "custom" && (
                        <div className="hidden group-hover:flex items-center gap-0.5">
                          <button
                            type="button"
                            title="Переименовать папку"
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenamingFolderKey(f.id);
                              setRenameFolderValue(f.name);
                            }}
                            className="rounded p-0.5 text-slate-300 hover:bg-white/15"
                          >
                            <Pencil className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            title="Удалить папку"
                            onClick={(e) => {
                              e.stopPropagation();
                              void onDeleteFolder(f.id);
                            }}
                            className="rounded p-0.5 text-rose-300 hover:bg-rose-500/20"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      )}
                      {f.unreadCount > 0 ? (
                        <span className="rounded-full bg-sky-500 px-1.5 py-0.2 text-[10px] font-semibold text-white">
                          {f.unreadCount}
                        </span>
                      ) : f.totalCount > 0 ? (
                        <span className="text-[10px] text-slate-400 tabular-nums">
                          {f.totalCount}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Search + Group by conversation toggle */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Поиск по письмам..."
              className="w-full rounded-full bg-[#242f3d] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder-slate-400 outline-none focus:ring-1 focus:ring-sky-500/50"
            />
          </div>
          <button
            type="button"
            data-testid="mail-group-toggle-btn"
            onClick={onToggleGroupByConversation}
            title={
              mailSettings.groupByConversation
                ? "Группировка по перепискам включена (нажмите для плоского списка)"
                : "Плоский список (нажмите для группировки по перепискам)"
            }
            className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1.5 text-[11px] font-medium transition ${
              mailSettings.groupByConversation
                ? "border-sky-500/40 bg-sky-500/15 text-sky-300"
                : "border-white/10 bg-[#242f3d] text-slate-400 hover:text-slate-200"
            }`}
          >
            <Layers className="h-3 w-3" />
            <span>Цепочки</span>
          </button>
        </div>
      </div>

      {/* Messages / Threads list */}
      <div
        data-testid="mail-sidebar-list"
        className="lsm-scroll flex-1 min-h-0 overflow-y-auto p-1.5 space-y-1"
      >
        {loading && messages.length === 0 ? (
          <MailListSkeleton />
        ) : messages.length === 0 ? (
          <EmptyState
            compact
            tone={searchQuery ? "slate" : "sky"}
            icon={searchQuery ? <Search className="h-5 w-5" /> : <MailOpen className="h-5 w-5" />}
            title={searchQuery ? "Письма не найдены" : "Папка пуста"}
            description={
              searchQuery
                ? "Письма по запросу не найдены. Попробуйте изменить фильтры."
                : "В этой папке пока нет писем."
            }
            primaryAction={
              !searchQuery
                ? {
                    label: "Написать письмо",
                    icon: <PenSquare className="h-3.5 w-3.5" />,
                    onClick: onOpenCompose,
                  }
                : undefined
            }
          />
        ) : mailSettings.groupByConversation ? (
          threadGroups.map((group) => {
            const latest = group.latest;
            const isSelected =
              selectedThreadKey === group.threadKey ||
              group.messages.some((m) => m.id === selectedMessageId);
            const hasUnread = group.unreadCount > 0;
            const counterpart =
              folder === "sentitems"
                ? latest.toRecipients.map((r) => r.name || r.email).join(", ") || "Получатель"
                : group.participants.slice(0, 2).join(", ");

            return (
              <button
                key={group.threadKey}
                type="button"
                data-testid={`mail-item-${latest.id}`}
                data-thread-key={group.threadKey}
                onClick={() => onSelectMessage(latest)}
                className={`w-full rounded-xl border p-2.5 text-left transition ${
                  isSelected
                    ? "border-sky-400/50 bg-[#2b5278]/90 text-white"
                    : "border-white/[0.04] bg-[#1b2733]/65 text-slate-200 hover:bg-[#202b36]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {hasUnread && (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-sky-400" />
                    )}
                    <span
                      className={`truncate text-xs ${
                        hasUnread ? "font-semibold text-white" : "font-medium text-slate-200"
                      }`}
                    >
                      {counterpart}
                    </span>
                    {group.messages.length > 1 && (
                      <span
                        data-testid="mail-thread-count"
                        className="shrink-0 rounded-full bg-white/15 px-1.5 py-0.2 text-[10px] font-semibold text-sky-200"
                      >
                        {group.messages.length}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1 text-[10px] text-slate-400 tabular-nums">
                    {latest.importance === "high" && (
                      <AlertCircle className="h-3 w-3 text-rose-400" />
                    )}
                    {group.hasAttachments && <Paperclip className="h-3 w-3 text-slate-400" />}
                    <span>
                      {new Date(latest.receivedAt).toLocaleDateString("ru-RU", {
                        day: "2-digit",
                        month: "2-digit",
                      })}
                    </span>
                  </div>
                </div>
                <div
                  className={`mt-0.5 truncate text-xs ${
                    hasUnread ? "font-semibold text-sky-100" : "text-slate-300"
                  }`}
                >
                  {latest.subject}
                </div>
                {latest.bodyPreview && (
                  <div className="mt-0.5 line-clamp-1 text-[11px] text-slate-400">
                    {latest.bodyPreview}
                  </div>
                )}
              </button>
            );
          })
        ) : (
          messages.map((m) => {
            const isSelected = selectedMessageId === m.id;
            const counterpart =
              folder === "sentitems"
                ? m.toRecipients.map((r) => r.name || r.email).join(", ") || "Получатель"
                : m.fromName || m.fromEmail || "Отправитель";

            return (
              <button
                key={m.id}
                type="button"
                data-testid={`mail-item-${m.id}`}
                onClick={() => onSelectMessage(m)}
                className={`w-full rounded-xl border p-2.5 text-left transition ${
                  isSelected
                    ? "border-sky-400/50 bg-[#2b5278]/90 text-white"
                    : "border-white/[0.04] bg-[#1b2733]/65 text-slate-200 hover:bg-[#202b36]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {!m.isRead && (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-sky-400" />
                    )}
                    <span
                      className={`truncate text-xs ${
                        !m.isRead ? "font-semibold text-white" : "font-medium text-slate-200"
                      }`}
                    >
                      {counterpart}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 text-[10px] text-slate-400 tabular-nums">
                    {m.importance === "high" && <AlertCircle className="h-3 w-3 text-rose-400" />}
                    {m.hasAttachments && <Paperclip className="h-3 w-3 text-slate-400" />}
                    <span>
                      {new Date(m.receivedAt).toLocaleDateString("ru-RU", {
                        day: "2-digit",
                        month: "2-digit",
                      })}
                    </span>
                  </div>
                </div>
                <div
                  className={`mt-0.5 truncate text-xs ${
                    !m.isRead ? "font-semibold text-sky-100" : "text-slate-300"
                  }`}
                >
                  {m.subject}
                </div>
                {m.bodyPreview && (
                  <div className="mt-0.5 line-clamp-1 text-[11px] text-slate-400">
                    {m.bodyPreview}
                  </div>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export interface MailPanelProps {
  account: ExchangeAccountDTO | null;
  selectedMessage: ExchangeMailMessageDTO | null;
  threadMessages: ExchangeMailMessageDTO[];
  threadLoading?: boolean;
  folders: ExchangeMailFolderDTO[];
  contacts: PublicUser[];
  recentMessages?: ExchangeMailMessageDTO[];
  mailSettings: ExchangeMailSettingsDTO;
  mailSettingsOpen: boolean;
  mailSettingsSaving?: boolean;
  onCloseMailSettings: () => void;
  onSaveMailSettings: (next: ExchangeMailSettingsDTO) => Promise<void>;
  composeOpen: boolean;
  composeInitial?: MailComposeInitial | null;
  sending: boolean;
  onCloseCompose: () => void;
  onSendMail: (payload: SendExchangeMailInput) => Promise<void>;
  onReply: (msg: ExchangeMailMessageDTO, mode: "reply" | "reply_all" | "forward") => void;
  onComposeToEmail: (email: string) => void;
  onToggleRead: (msg: ExchangeMailMessageDTO) => void;
  onMoveMessage: (msg: ExchangeMailMessageDTO, targetFolder: ExchangeMailFolder) => Promise<void>;
  onDeleteMessage: (msg: ExchangeMailMessageDTO) => Promise<void>;
  onScheduleMeetingFromMail: (msg: ExchangeMailMessageDTO) => void;
  onOpenExchangeSettings: () => void;
  onOpenCompose?: () => void;
}

function escapeHtmlBasic(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function textToHtmlParagraphs(text: string): string {
  return escapeHtmlBasic(text).replace(/\n/g, "<br/>");
}

export function MailPanel({
  account,
  selectedMessage,
  threadMessages,
  threadLoading = false,
  folders,
  contacts,
  recentMessages = [],
  mailSettings = DEFAULT_EXCHANGE_MAIL_SETTINGS,
  mailSettingsOpen,
  mailSettingsSaving = false,
  onCloseMailSettings,
  onSaveMailSettings,
  composeOpen,
  composeInitial,
  sending,
  onCloseCompose,
  onSendMail,
  onReply,
  onComposeToEmail,
  onToggleRead,
  onMoveMessage,
  onDeleteMessage,
  onScheduleMeetingFromMail,
  onOpenExchangeSettings,
  onOpenCompose,
}: MailPanelProps) {
  const [toList, setToList] = useState<string[]>([]);
  const [ccList, setCcList] = useState<string[]>([]);
  const [bccList, setBccList] = useState<string[]>([]);
  const [showCc, setShowCc] = useState(false);
  const [showBcc, setShowBcc] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [composeFormat, setComposeFormat] = useState<"html" | "text">(
    mailSettings.defaultComposeFormat,
  );
  const [importance, setImportance] = useState<ExchangeMailImportance>("normal");
  const [includeQuote, setIncludeQuote] = useState<boolean>(mailSettings.includeQuoteOnReply);
  const [composeError, setComposeError] = useState<string | null>(null);
  const [contactModalTarget, setContactModalTarget] = useState<"to" | "cc" | "bcc" | null>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Expanded state for messages inside a thread
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  const displayedMessages = useMemo(() => {
    if (!selectedMessage) return [];
    if (!mailSettings.groupByConversation) return [selectedMessage];
    if (threadMessages.length > 0) return threadMessages;
    return [selectedMessage];
  }, [selectedMessage, threadMessages, mailSettings.groupByConversation]);

  // Auto-expand latest and unread messages when switching threads
  useEffect(() => {
    if (displayedMessages.length === 0) {
      setExpandedIds(new Set());
      return;
    }
    const next = new Set<string>();
    const latest = displayedMessages[displayedMessages.length - 1];
    if (latest) next.add(latest.id);
    if (selectedMessage) next.add(selectedMessage.id);
    for (const m of displayedMessages) {
      if (!m.isRead) next.add(m.id);
    }
    setExpandedIds(next);
  }, [selectedMessage?.id, displayedMessages.length]);

  // Sync compose inputs when opened
  const initialSignatureKey = useMemo(() => {
    if (!composeOpen) return "";
    return JSON.stringify({
      mode: composeInitial?.mode ?? "new",
      to: composeInitial?.to ?? [],
      cc: composeInitial?.cc ?? [],
      bcc: composeInitial?.bcc ?? [],
      subject: composeInitial?.subject ?? "",
      replyToMessageId: composeInitial?.replyToMessageId ?? "",
      body: composeInitial?.body ?? "",
    });
  }, [composeOpen, composeInitial]);

  const mailSettingsRef = useRef(mailSettings);
  mailSettingsRef.current = mailSettings;

  useEffect(() => {
    if (!composeOpen) return;
    const settings = mailSettingsRef.current;
    const to = composeInitial?.to ?? [];
    const cc = composeInitial?.cc ?? [];
    const bcc = composeInitial?.bcc ?? [];
    setToList(to);
    setCcList(cc);
    setBccList(bcc);
    setShowCc(cc.length > 0);
    setShowBcc(bcc.length > 0);
    setSubject(composeInitial?.subject ?? "");
    const sigBlock =
      settings.signatureEnabled && settings.signatureText.trim()
        ? `\n\n--\n${settings.signatureText.trim()}`
        : "";
    setBody((composeInitial?.body ?? "") + sigBlock);
    setComposeFormat(settings.defaultComposeFormat);
    setImportance("normal");
    setIncludeQuote(
      composeInitial?.mode === "forward" ? true : settings.includeQuoteOnReply,
    );
    setComposeError(null);
  }, [composeOpen, initialSignatureKey]);

  const recentContacts = useMemo<ExchangeEmailAddressDTO[]>(() => {
    const map = new Map<string, ExchangeEmailAddressDTO>();
    for (const m of recentMessages) {
      if (m.fromEmail && !map.has(m.fromEmail.toLowerCase())) {
        map.set(m.fromEmail.toLowerCase(), {
          name: m.fromName || m.fromEmail,
          email: m.fromEmail,
        });
      }
      for (const r of [...m.toRecipients, ...m.ccRecipients]) {
        if (r.email && !map.has(r.email.toLowerCase())) {
          map.set(r.email.toLowerCase(), r);
        }
      }
    }
    return Array.from(map.values());
  }, [recentMessages]);

  const folderNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of folders) map.set(f.id, f.name);
    return map;
  }, [folders]);

  function applyFormatSnippet(prefix: string, suffix: string, fallbackText: string) {
    const ta = bodyTextareaRef.current;
    if (!ta) {
      setBody((prev) => `${prev}${prefix}${fallbackText}${suffix}`);
      return;
    }
    const start = ta.selectionStart ?? body.length;
    const end = ta.selectionEnd ?? body.length;
    const selected = body.slice(start, end) || fallbackText;
    const next = `${body.slice(0, start)}${prefix}${selected}${suffix}${body.slice(end)}`;
    setBody(next);
    window.requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + prefix.length, start + prefix.length + selected.length);
    });
  }

  async function submitCompose(saveAsDraft: boolean) {
    setComposeError(null);
    if (toList.length === 0 && !saveAsDraft) {
      setComposeError("Укажите хотя бы одного получателя");
      return;
    }
    if (!subject.trim()) {
      setComposeError("Укажите тему письма");
      return;
    }
    if (!body.trim() && !composeInitial?.quotedText) {
      setComposeError("Введите текст письма");
      return;
    }

    const isHtml = composeFormat === "html";
    let finalBody = body.trim();
    const renderUserHtmlBody = (raw: string): string => {
      const hasMarkup = /<\/?(?:b|strong|i|em|u|ul|ol|li|blockquote|br|p|div|a|span)\b/i.test(raw);
      if (!hasMarkup) {
        return textToHtmlParagraphs(raw);
      }
      const withBreaks = raw.replace(/\r?\n/g, "<br/>");
      return sanitizeEmailHtml(withBreaks, true, false).html;
    };

    if (includeQuote && (composeInitial?.quotedHtml || composeInitial?.quotedText)) {
      if (isHtml) {
        const quotedBlock = composeInitial.quotedHtml
          ? sanitizeEmailHtml(composeInitial.quotedHtml, true, false).html
          : `<pre style="font-family:inherit;white-space:pre-wrap;margin:0">${escapeHtmlBasic(
              composeInitial.quotedText || "",
            )}</pre>`;
        finalBody = `<div>${renderUserHtmlBody(finalBody)}</div><br/><blockquote type="cite" class="gmail_quote" style="margin:8px 0 0 0;border-left:3px solid #cbd5e1;padding-left:12px;color:#475569;">${quotedBlock}</blockquote>`;
      } else {
        finalBody = `${finalBody}\n\n${composeInitial.quotedText || ""}`;
      }
    } else if (isHtml) {
      finalBody = `<div>${renderUserHtmlBody(finalBody)}</div>`;
    }

    try {
      await onSendMail({
        to: toList.length > 0 ? toList : [account?.email || "draft@local"],
        cc: ccList,
        bcc: bccList,
        subject: subject.trim(),
        body: finalBody,
        isHtml,
        importance,
        replyToMessageId: composeInitial?.replyToMessageId,
        replyMode: composeInitial?.mode ?? "new",
        saveAsDraft,
      });
      onCloseCompose();
    } catch (err) {
      setComposeError(err instanceof Error ? err.message : "Не удалось отправить письмо");
    }
  }

  async function handleComposeSubmit(e: FormEvent) {
    e.preventDefault();
    await submitCompose(false);
  }

  useEffect(() => {
    if (!composeOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (contactModalTarget !== null || getOpenModalCount() > 0) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseCompose();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !sending) {
        e.preventDefault();
        void submitCompose(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function handleContactPickerConfirm(target: "to" | "cc" | "bcc", pickedEmails: string[]) {
    const mergeUnique = (prev: string[]) => {
      const next = [...prev];
      for (const email of pickedEmails) {
        if (!next.some((e) => e.toLowerCase() === email.toLowerCase())) {
          next.push(email);
        }
      }
      return next;
    };
    if (target === "to") setToList(mergeUnique);
    if (target === "cc") {
      setShowCc(true);
      setCcList(mergeUnique);
    }
    if (target === "bcc") {
      setShowBcc(true);
      setBccList(mergeUnique);
    }
  }

  if (!account || account.status === "disconnected") {
    return (
      <div
        data-testid="mail-panel-unconnected"
        className="flex flex-1 items-center justify-center p-6"
      >
        <div className="max-w-md rounded-2xl border border-white/[0.06] bg-[#17212b] p-8 text-center space-y-4">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-cyan-500/30 bg-cyan-500/15 text-cyan-400">
            <Server className="h-7 w-7" />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold text-white">Корпоративная почта Exchange</h2>
            <p className="text-xs leading-relaxed text-slate-400">
              Подключите ваш аккаунт On-Premise Exchange (EWS), чтобы синхронизировать папки и
              переписки, просматривать HTML-письма, отвечать коллегам и назначать ВКС-встречи.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenExchangeSettings}
            className="inline-flex items-center gap-2 rounded-xl bg-[#3390ec] px-5 py-2.5 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
          >
            <Server className="h-4 w-4" />
            Настроить Exchange (EWS)
          </button>
        </div>
      </div>
    );
  }

  const latestInThread = displayedMessages[displayedMessages.length - 1] ?? selectedMessage;
  const allExpanded =
    displayedMessages.length > 0 && displayedMessages.every((m) => expandedIds.has(m.id));
  const composeModeLabel =
    composeInitial?.mode === "reply_all"
      ? "Ответ всем"
      : composeInitial?.mode === "reply"
        ? "Ответ"
        : composeInitial?.mode === "forward"
          ? "Пересылка"
          : "Новое письмо";

  return (
    <div data-testid="mail-panel" className="relative flex flex-1 min-h-0 flex-col bg-[#0e1621]">
      {composeOpen ? (
        <form
          data-testid="mail-compose-form"
          onSubmit={handleComposeSubmit}
          className="flex flex-1 min-h-0 flex-col"
        >
          {/* Compose Header */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] bg-[#17212b] px-5 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <PenSquare className="h-4 w-4 text-sky-400" />
              <span>{composeModeLabel}</span>
              <span className="text-xs font-normal text-slate-400">({account.email})</span>
            </div>
            <div className="flex items-center gap-2">
              <select
                data-testid="mail-compose-importance"
                value={importance}
                onChange={(e) => setImportance(e.target.value as ExchangeMailImportance)}
                title="Важность письма"
                className="rounded-lg border border-white/10 bg-[#242f3d] px-2 py-1 text-xs text-slate-200 focus:outline-none"
              >
                <option value="normal">Обычная важность</option>
                <option value="high">Высокая важность</option>
                <option value="low">Низкая важность</option>
              </select>
              <div className="inline-flex rounded-lg bg-[#0e1621] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setComposeFormat("html")}
                  className={`rounded-md px-2 py-1 font-medium transition ${
                    composeFormat === "html"
                      ? "bg-[#2b5278] text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  HTML
                </button>
                <button
                  type="button"
                  onClick={() => setComposeFormat("text")}
                  className={`rounded-md px-2 py-1 font-medium transition ${
                    composeFormat === "text"
                      ? "bg-[#2b5278] text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  Текст
                </button>
              </div>
              <button
                type="button"
                onClick={onCloseCompose}
                className="rounded-full p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Compose Form Body */}
          <div className="lsm-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-3">
            {composeError && (
              <div className="rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
                {composeError}
              </div>
            )}

            <RecipientPickerInput
              label="Кому"
              emails={toList}
              onChange={setToList}
              contacts={contacts}
              recentContacts={recentContacts}
              testId="mail-compose-to"
              pickerBtnTestId="mail-compose-to-contacts-btn"
              onOpenContactModal={() => setContactModalTarget("to")}
            />

            <div className="flex items-center gap-2 text-[11px]">
              {!showCc && (
                <button
                  type="button"
                  data-testid="mail-compose-show-cc-btn"
                  onClick={() => setShowCc(true)}
                  className="rounded-md bg-white/[0.06] px-2 py-0.5 text-slate-300 hover:bg-white/[0.12] transition"
                >
                  + Копия (CC)
                </button>
              )}
              {!showBcc && (
                <button
                  type="button"
                  data-testid="mail-compose-show-bcc-btn"
                  onClick={() => setShowBcc(true)}
                  className="rounded-md bg-white/[0.06] px-2 py-0.5 text-slate-300 hover:bg-white/[0.12] transition"
                >
                  + Скрытая копия (BCC)
                </button>
              )}
            </div>

            {showCc && (
              <RecipientPickerInput
                label="Копия (CC)"
                emails={ccList}
                onChange={setCcList}
                contacts={contacts}
                recentContacts={recentContacts}
                testId="mail-compose-cc"
                pickerBtnTestId="mail-compose-cc-contacts-btn"
                onOpenContactModal={() => setContactModalTarget("cc")}
              />
            )}

            {showBcc && (
              <RecipientPickerInput
                label="Скрытая копия (BCC)"
                emails={bccList}
                onChange={setBccList}
                contacts={contacts}
                recentContacts={recentContacts}
                testId="mail-compose-bcc"
                pickerBtnTestId="mail-compose-bcc-contacts-btn"
                onOpenContactModal={() => setContactModalTarget("bcc")}
              />
            )}

            <div>
              <label className="mb-1 block text-xs text-slate-400">Тема</label>
              <input
                type="text"
                required
                data-testid="mail-compose-subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Тема письма"
                className="w-full rounded-xl border border-white/[0.08] bg-[#17212b] px-3.5 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs text-slate-400">Сообщение</label>
                {composeFormat === "html" && (
                  <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#17212b] p-0.5">
                    <button
                      type="button"
                      title="Жирный"
                      onClick={() => applyFormatSnippet("<b>", "</b>", "текст")}
                      className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                    >
                      <Bold className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Курсив"
                      onClick={() => applyFormatSnippet("<i>", "</i>", "текст")}
                      className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                    >
                      <Italic className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Подчёркнутый"
                      onClick={() => applyFormatSnippet("<u>", "</u>", "текст")}
                      className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                    >
                      <Underline className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Список"
                      onClick={() => applyFormatSnippet("<ul><li>", "</li></ul>", "пункт")}
                      className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                    >
                      <List className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="Цитата"
                      onClick={() => applyFormatSnippet("<blockquote>", "</blockquote>", "цитата")}
                      className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
                    >
                      <Quote className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>

              <textarea
                ref={bodyTextareaRef}
                rows={10}
                data-testid="mail-compose-body"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                placeholder="Текст письма..."
                className="w-full rounded-xl border border-white/[0.08] bg-[#17212b] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            {(composeInitial?.quotedText || composeInitial?.quotedHtml) && (
              <div className="rounded-xl border border-white/[0.06] bg-[#141e29] p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    data-testid="mail-compose-include-quote-checkbox"
                    checked={includeQuote}
                    onChange={(e) => setIncludeQuote(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-[#3390ec]"
                  />
                  <span>Включить цитату исходного письма</span>
                </label>
                {includeQuote && composeInitial.quotedText && (
                  <pre className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[#0e1621] p-2.5 text-[11px] text-slate-400">
                    {composeInitial.quotedText}
                  </pre>
                )}
              </div>
            )}
          </div>

          {/* Compose Footer */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] bg-[#17212b] px-5 py-3">
            <button
              type="button"
              data-testid="mail-compose-draft-btn"
              disabled={sending}
              onClick={() => void submitCompose(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a] disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" />
              Сохранить в черновики
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onCloseCompose}
                className="rounded-xl border border-white/10 bg-[#242f3d] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a]"
              >
                Отмена
              </button>
              <button
                type="submit"
                data-testid="mail-compose-send-btn"
                disabled={sending}
                className="inline-flex items-center gap-2 rounded-xl bg-[#3390ec] px-5 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] disabled:opacity-50"
              >
                {sending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                Отправить через Exchange
              </button>
            </div>
          </div>
        </form>
      ) : selectedMessage && latestInThread ? (
        <div data-testid="mail-reader" className="flex flex-1 min-h-0 flex-col">
          {/* Thread / Message Top Bar */}
          <div className="shrink-0 border-b border-white/[0.06] bg-[#17212b] px-5 py-3.5 space-y-2.5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-base font-semibold text-white break-words">
                    {latestInThread.subject}
                  </h1>
                  {mailSettings.groupByConversation && displayedMessages.length > 1 && (
                    <span
                      data-testid="mail-reader-thread-badge"
                      className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-300"
                    >
                      <Layers className="h-3 w-3" />
                      {displayedMessages.length} в переписке
                    </span>
                  )}
                  {threadLoading && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
                  )}
                </div>
              </div>

              {/* Primary Reply & Thread Actions */}
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="mail-reply-btn"
                  onClick={() => onReply(latestInThread, "reply")}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                    mailSettings.defaultReplyAction === "reply"
                      ? "bg-[#3390ec] text-white hover:bg-[#2b82da]"
                      : "border border-white/10 bg-[#242f3d] text-slate-200 hover:bg-[#2c394a]"
                  }`}
                >
                  <Reply className="h-3.5 w-3.5" />
                  Ответить
                </button>
                <button
                  type="button"
                  data-testid="mail-reply-all-btn"
                  onClick={() => onReply(latestInThread, "reply_all")}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                    mailSettings.defaultReplyAction === "reply_all"
                      ? "bg-[#3390ec] text-white hover:bg-[#2b82da]"
                      : "border border-white/10 bg-[#242f3d] text-slate-200 hover:bg-[#2c394a]"
                  }`}
                >
                  <ReplyAll className="h-3.5 w-3.5" />
                  Ответить всем
                </button>
                <button
                  type="button"
                  data-testid="mail-forward-btn"
                  onClick={() => onReply(latestInThread, "forward")}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-[#2c394a] transition"
                >
                  <Forward className="h-3.5 w-3.5" />
                  Переслать
                </button>
                <button
                  type="button"
                  data-testid="mail-schedule-meeting-btn"
                  onClick={() => onScheduleMeetingFromMail(latestInThread)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/35 bg-sky-500/15 px-2.5 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-500/25 transition"
                >
                  <CalendarPlus className="h-3.5 w-3.5" />
                  Встреча
                </button>

                {/* Move to folder selector */}
                <div className="relative inline-flex items-center">
                  <FolderInput className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-slate-400" />
                  <select
                    data-testid="mail-move-folder-select"
                    value=""
                    onChange={(e) => {
                      const target = e.target.value;
                      if (target) {
                        void onMoveMessage(latestInThread, target);
                      }
                    }}
                    title="Переместить письмо в папку"
                    className="rounded-xl border border-white/10 bg-[#242f3d] py-1.5 pl-7 pr-2 text-xs text-slate-200 hover:bg-[#2c394a] focus:outline-none cursor-pointer"
                  >
                    <option value="">В папку...</option>
                    {folders
                      .filter((f) => f.id !== latestInThread.folder)
                      .map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                  </select>
                </div>

                <button
                  type="button"
                  data-testid="mail-delete-btn"
                  onClick={() => void onDeleteMessage(latestInThread)}
                  title={
                    latestInThread.folder === "deleteditems"
                      ? "Удалить навсегда"
                      : "Переместить в Удалённые"
                  }
                  className="rounded-xl border border-white/10 bg-[#242f3d] p-1.5 text-slate-300 hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-300 transition"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>

                {displayedMessages.length > 1 && (
                  <button
                    type="button"
                    data-testid="mail-toggle-expand-all-btn"
                    onClick={() => {
                      if (allExpanded) {
                        setExpandedIds(new Set([latestInThread.id]));
                      } else {
                        setExpandedIds(new Set(displayedMessages.map((m) => m.id)));
                      }
                    }}
                    title={allExpanded ? "Свернуть ранние письма" : "Развернуть всю переписку"}
                    className="rounded-xl border border-white/10 bg-[#242f3d] p-1.5 text-slate-300 hover:bg-[#2c394a] transition"
                  >
                    {allExpanded ? (
                      <ChevronsDownUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronsUpDown className="h-3.5 w-3.5" />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Thread Messages List */}
          <div
            data-testid="mail-reader-scroll"
            className="lsm-scroll flex-1 min-h-0 overflow-y-auto p-4 sm:p-5 space-y-3"
          >
            <div className="mx-auto max-w-4xl space-y-3">
              {displayedMessages.map((msg) => {
                const isExpanded = expandedIds.has(msg.id);
                const folderLabel = folderNameById.get(msg.folder) || msg.folder;

                return (
                  <div
                    key={msg.id}
                    data-testid={`mail-thread-message-${msg.id}`}
                    className={`rounded-2xl border transition ${
                      isExpanded
                        ? "border-white/[0.08] bg-[#17212b]/95 shadow-md"
                        : "border-white/[0.05] bg-[#17212b]/55 hover:bg-[#1b2733]/80"
                    }`}
                  >
                    {/* Message Header */}
                    <div
                      onClick={() => {
                        if (displayedMessages.length > 1) {
                          setExpandedIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(msg.id)) next.delete(msg.id);
                            else next.add(msg.id);
                            return next;
                          });
                        }
                      }}
                      className={`flex items-start justify-between gap-3 px-4 py-3.5 ${
                        displayedMessages.length > 1 ? "cursor-pointer" : ""
                      }`}
                    >
                      <div className="flex items-start gap-3 min-w-0 flex-1">
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(
                            msg.fromName || msg.fromEmail || "Mail",
                          )}`}
                        >
                          {getInitials(msg.fromName || msg.fromEmail || "M")}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span className="font-semibold text-white">
                              {msg.fromName || msg.fromEmail || "Неизвестный отправитель"}
                            </span>
                            {msg.fromEmail && msg.fromName && msg.fromName !== msg.fromEmail && (
                              <span className="text-slate-400">&lt;{msg.fromEmail}&gt;</span>
                            )}
                            {msg.folder === "sentitems" && (
                              <span className="rounded bg-emerald-500/15 px-1.5 py-0.2 text-[10px] font-medium text-emerald-300">
                                Отправлено
                              </span>
                            )}
                            {msg.importance === "high" && (
                              <span className="inline-flex items-center gap-0.5 rounded bg-rose-500/15 px-1.5 py-0.2 text-[10px] font-medium text-rose-300">
                                <AlertCircle className="h-2.5 w-2.5" />
                                Важно
                              </span>
                            )}
                            {!msg.isRead && (
                              <span className="rounded bg-sky-500/20 px-1.5 py-0.2 text-[10px] font-medium text-sky-300">
                                Новое
                              </span>
                            )}
                          </div>

                          {isExpanded ? (
                            <div onClick={(e) => e.stopPropagation()}>
                              <RecipientsViewer
                                fromName={msg.fromName}
                                fromEmail={msg.fromEmail}
                                toRecipients={msg.toRecipients}
                                ccRecipients={msg.ccRecipients}
                                bccRecipients={msg.bccRecipients}
                                receivedAt={msg.receivedAt}
                                folderLabel={folderLabel}
                                onComposeTo={onComposeToEmail}
                              />
                            </div>
                          ) : (
                            <p className="mt-0.5 truncate text-xs text-slate-400">
                              {msg.bodyPreview || msg.bodyText || "(Пустое сообщение)"}
                            </p>
                          )}
                        </div>
                      </div>

                      <div
                        className="flex shrink-0 items-center gap-2 text-[11px] text-slate-400"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {msg.hasAttachments && <Paperclip className="h-3.5 w-3.5 text-slate-400" />}
                        <span className="tabular-nums">
                          {new Date(msg.receivedAt).toLocaleString("ru-RU", {
                            day: "2-digit",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>

                        {isExpanded && (
                          <div className="flex items-center gap-1 ml-1">
                            <button
                              type="button"
                              onClick={() => onReply(msg, "reply")}
                              title="Ответить"
                              className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white transition"
                            >
                              <Reply className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onReply(msg, "reply_all")}
                              title="Ответить всем"
                              className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white transition"
                            >
                              <ReplyAll className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onReply(msg, "forward")}
                              title="Переслать"
                              className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white transition"
                            >
                              <Forward className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onToggleRead(msg)}
                              title={msg.isRead ? "Отметить непрочитанным" : "Отметить прочитанным"}
                              className="rounded-lg p-1 text-slate-300 hover:bg-white/10 hover:text-white transition"
                            >
                              {msg.isRead ? (
                                <Mail className="h-3.5 w-3.5" />
                              ) : (
                                <MailOpen className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Message Body */}
                    {isExpanded && (
                      <div className="border-t border-white/[0.05] px-4 py-4">
                        <EmailHtmlRenderer
                          messageId={msg.id}
                          bodyHtml={msg.bodyHtml}
                          bodyText={msg.bodyText}
                          bodyPreview={msg.bodyPreview}
                          attachments={msg.attachments}
                          hasAttachments={msg.hasAttachments}
                          defaultTheme={mailSettings.readerTheme}
                          autoLoadExternalImages={mailSettings.autoLoadExternalImages}
                          collapseQuotedText={mailSettings.collapseQuotedText}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState
            tone="sky"
            icon={<Mail className="h-6 w-6" />}
            title="Корпоративная почта"
            description="Выберите переписку слева или напишите новое письмо через Exchange."
            primaryAction={
              onOpenCompose
                ? {
                    label: "Написать письмо",
                    icon: <PenSquare className="h-3.5 w-3.5" />,
                    onClick: onOpenCompose,
                  }
                : undefined
            }
          />
        </div>
      )}

      {/* Contact Picker Modal */}
      <ContactPickerModal
        open={contactModalTarget !== null}
        targetField={contactModalTarget ?? "to"}
        contacts={contacts}
        alreadySelected={
          contactModalTarget === "cc"
            ? ccList
            : contactModalTarget === "bcc"
              ? bccList
              : toList
        }
        alreadySelectedByTarget={{ to: toList, cc: ccList, bcc: bccList }}
        onClose={() => setContactModalTarget(null)}
        onConfirm={handleContactPickerConfirm}
      />

      {/* Mail & Reply Settings Modal */}
      <MailSettingsModal
        open={mailSettingsOpen}
        settings={mailSettings}
        saving={mailSettingsSaving}
        onClose={onCloseMailSettings}
        onSave={onSaveMailSettings}
      />
    </div>
  );
}
