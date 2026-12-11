import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import {
  Check,
  Copy,
  Globe,
  Hash,
  Link2,
  Loader2,
  Lock,
  LogOut,
  MessageSquarePlus,
  Pencil,
  Search,
  Trash2,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import type {
  ConversationMemberDTO,
  ConversationSummaryDTO,
  ExternalInviteDTO,
  MemberRole,
  PublicUser,
} from "@lsm/shared";
import { getAvatarGradient, getInitials, getTagBadgeClass } from "../lib/uiHelpers";

const ROLE_LABELS: Record<MemberRole, string> = {
  owner: "Владелец",
  admin: "Администратор",
  member: "Участник",
  readonly: "Только чтение",
};

function matchesUserQuery(u: PublicUser, query: string): boolean {
  if (!query) return true;
  return (
    u.displayName.toLowerCase().includes(query) ||
    (u.email?.toLowerCase().includes(query) ?? false) ||
    (u.tags?.some((t) => t.toLowerCase().includes(query)) ?? false)
  );
}

function ModalShell({
  open,
  onClose,
  testId,
  title,
  subtitle,
  icon,
  children,
}: {
  open: boolean;
  onClose: () => void;
  testId: string;
  title: string;
  subtitle?: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/75 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] text-slate-100 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-white/[0.06] bg-[#131c26] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-500/30 bg-sky-500/15 text-sky-400">
              {icon}
            </div>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-slate-100">{title}</h2>
              {subtitle && <p className="mt-0.5 truncate text-xs text-slate-400">{subtitle}</p>}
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
        <div className="lsm-scroll flex-1 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. NewDmModal
// ---------------------------------------------------------------------------

export interface NewDmModalProps {
  open: boolean;
  onClose: () => void;
  users: PublicUser[];
  currentUserId: string;
  busy?: boolean;
  onStartDm: (userId: string) => Promise<void> | void;
}

export function NewDmModal({
  open,
  onClose,
  users,
  currentUserId,
  busy = false,
  onStartDm,
}: NewDmModalProps) {
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);

  const colleagues = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users
      .filter((u) => u.id !== currentUserId)
      .filter((u) => matchesUserQuery(u, q));
  }, [users, currentUserId, search]);

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="new-dm-modal"
      title="Новый личный чат"
      subtitle="Выберите коллегу для начала диалога 1-на-1"
      icon={<MessageSquarePlus className="h-4 w-4" />}
    >
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск по имени, email или тегу..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-2 pl-9 pr-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div className="lsm-scroll max-h-72 space-y-1.5 overflow-y-auto pr-1">
          {colleagues.length === 0 ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Коллеги не найдены
            </div>
          ) : (
            colleagues.map((u) => (
              <button
                key={u.id}
                type="button"
                data-testid={`dm-user-${u.id}`}
                disabled={busy}
                onClick={() => void onStartDm(u.id)}
                className="flex w-full items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/75 px-3 py-2.5 text-left transition hover:border-sky-500/40 hover:bg-[#202d3b] disabled:opacity-50"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(u.displayName)}`}
                  >
                    {getInitials(u.displayName)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-slate-100">
                        {u.displayName}
                      </span>
                      {u.role === "guest" && (
                        <span className="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                          Внешний
                        </span>
                      )}
                    </div>
                    {u.email && (
                      <div className="mt-0.5 truncate text-xs text-slate-400">{u.email}</div>
                    )}
                    {u.tags && u.tags.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {u.tags.map((tag) => (
                          <span
                            key={tag}
                            className={`rounded-full border px-1.5 py-0.25 text-[10px] font-medium ${getTagBadgeClass(tag)}`}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <span className="shrink-0 text-xs font-medium text-sky-400">
                  Написать
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </ModalShell>
  );
}

// ---------------------------------------------------------------------------
// 2. ExternalInviteModal
// ---------------------------------------------------------------------------

export interface ExternalInviteModalProps {
  open: boolean;
  onClose: () => void;
  onCreateInvite: (label?: string) => Promise<ExternalInviteDTO>;
}

export function ExternalInviteModal({
  open,
  onClose,
  onCreateInvite,
}: ExternalInviteModalProps) {
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invite, setInvite] = useState<ExternalInviteDTO | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setLabel("");
      setCreating(false);
      setError(null);
      setInvite(null);
      setCopied(false);
    }
  }, [open]);

  const inviteUrl = invite
    ? `${typeof window !== "undefined" ? window.location.origin : ""}${invite.invitePath}`
    : "";

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    setCopied(false);
    try {
      const created = await onCreateInvite(label.trim() || undefined);
      setInvite(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось создать приглашение");
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async () => {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback: ignore if clipboard is unavailable
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="external-invite-modal"
      title="Пригласить внешнего собеседника"
      subtitle="Создайте одноразовую ссылку для личного чата с внешним партнёром"
      icon={<Link2 className="h-4 w-4" />}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1.5 block text-xs font-medium text-slate-300">
            Метка приглашения (необязательно)
          </label>
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            maxLength={80}
            placeholder="Например: Подрядчик по дизайну"
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        {error && (
          <div className="rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        <button
          type="submit"
          data-testid="create-external-invite-btn"
          disabled={creating}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#3390ec] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#2b7fd4] disabled:opacity-50"
        >
          {creating && <Loader2 className="h-4 w-4 animate-spin" />}
          Создать приглашение
        </button>

        {invite && (
          <div className="space-y-2 rounded-xl border border-sky-500/30 bg-[#0e1621]/90 p-3.5">
            <div className="text-xs font-medium text-sky-300">
              Ссылка-приглашение готова
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                readOnly
                data-testid="external-invite-url"
                value={inviteUrl}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 rounded-lg border border-white/[0.08] bg-[#17212b] px-2.5 py-2 font-mono text-xs text-slate-200 focus:border-sky-500/60 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[#242f3d] px-3 py-2 text-xs font-medium text-slate-100 transition hover:bg-[#2e3c4e]"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                    Скопировано
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Копировать
                  </>
                )}
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Действует до {new Date(invite.expiresAt).toLocaleString("ru-RU")}
            </p>
          </div>
        )}
      </form>
    </ModalShell>
  );
}

// ---------------------------------------------------------------------------
// 3. NewGroupOrChannelModal
// ---------------------------------------------------------------------------

export interface NewGroupOrChannelModalProps {
  open: boolean;
  mode: "group" | "channel";
  onClose: () => void;
  users: PublicUser[];
  currentUserId: string;
  busy?: boolean;
  onSubmit: (data: {
    title: string;
    description?: string;
    memberIds: string[];
    isBroadcast?: boolean;
    isPublic?: boolean;
  }) => Promise<void> | void;
}

export function NewGroupOrChannelModal({
  open,
  mode,
  onClose,
  users,
  currentUserId,
  busy = false,
  onSubmit,
}: NewGroupOrChannelModalProps) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isBroadcast, setIsBroadcast] = useState(true);
  const [isPublic, setIsPublic] = useState(true);
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!open) {
      setTitle("");
      setDescription("");
      setSelectedIds([]);
      setIsBroadcast(true);
      setIsPublic(true);
      setSearch("");
    }
  }, [open, mode]);

  const colleagues = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users
      .filter((u) => u.id !== currentUserId)
      .filter((u) => matchesUserQuery(u, q));
  }, [users, currentUserId, search]);

  const toggleMember = (userId: string) => {
    setSelectedIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) return;
    await onSubmit({
      title: trimmedTitle,
      description: description.trim() || undefined,
      memberIds: selectedIds,
      ...(mode === "channel" ? { isBroadcast, isPublic } : {}),
    });
  };

  const isChannel = mode === "channel";

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId={isChannel ? "new-channel-modal" : "new-group-modal"}
      title={isChannel ? "Новый канал" : "Новая группа"}
      subtitle={
        isChannel
          ? "Создайте канал для новостей, анонсов или тематических обсуждений"
          : "Создайте групповой чат для команды или проекта"
      }
      icon={isChannel ? <Hash className="h-4 w-4" /> : <Users className="h-4 w-4" />}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label className="mb-1.5 block text-xs font-medium text-slate-300">
            Название
          </label>
          <input
            type="text"
            required
            maxLength={100}
            data-testid="conv-title-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={isChannel ? "Например: Анонсы релизов" : "Например: Команда разработки"}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div>
          <label className="mb-1.5 block text-xs font-medium text-slate-300">
            Описание (необязательно)
          </label>
          <textarea
            rows={2}
            maxLength={300}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Краткое описание назначения..."
            className="w-full resize-none rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        {isChannel && (
          <div className="space-y-2 rounded-xl border border-white/[0.06] bg-[#0e1621]/70 p-3">
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                data-testid="channel-broadcast-checkbox"
                checked={isBroadcast}
                onChange={(e) => setIsBroadcast(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
              />
              <div>
                <div className="text-xs font-medium text-slate-200">
                  Режим трансляции (только администраторы пишут)
                </div>
                <div className="text-[11px] text-slate-400">
                  Подписчики смогут читать посты и оставлять реакции
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                data-testid="channel-public-checkbox"
                checked={isPublic}
                onChange={(e) => setIsPublic(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
              />
              <div>
                <div className="text-xs font-medium text-slate-200">
                  Публичный канал
                </div>
                <div className="text-[11px] text-slate-400">
                  Отображается в каталоге каналов для всех сотрудников
                </div>
              </div>
            </label>
          </div>
        )}

        <div>
          <div className="mb-1.5 flex items-center justify-between">
            <label className="text-xs font-medium text-slate-300">
              Участники ({selectedIds.length})
            </label>
          </div>
          <div className="relative mb-2">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Фильтр коллег по имени, email или тегу..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
            />
          </div>
          <div className="lsm-scroll max-h-48 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0e1621]/70 p-2">
            {colleagues.length === 0 ? (
              <div className="py-4 text-center text-xs text-slate-500">
                Нет доступных коллег
              </div>
            ) : (
              colleagues.map((u) => {
                const checked = selectedIds.includes(u.id);
                return (
                  <label
                    key={u.id}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 transition ${
                      checked
                        ? "bg-sky-500/15 text-slate-100"
                        : "text-slate-300 hover:bg-white/[0.05]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleMember(u.id)}
                      className="rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
                    />
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(u.displayName)}`}
                    >
                      {getInitials(u.displayName)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-slate-100">
                        {u.displayName}
                      </div>
                      {u.email && (
                        <div className="truncate text-[11px] text-slate-400">{u.email}</div>
                      )}
                      {u.tags && u.tags.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {u.tags.map((tag) => (
                            <span
                              key={tag}
                              className={`rounded-full border px-1.5 py-0.25 text-[10px] font-medium ${getTagBadgeClass(tag)}`}
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </label>
                );
              })
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl px-4 py-2 text-xs font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-100"
          >
            Отмена
          </button>
          <button
            type="submit"
            data-testid="conv-create-submit"
            disabled={busy || !title.trim()}
            className="inline-flex items-center gap-2 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#2b7fd4] disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {isChannel ? "Создать канал" : "Создать группу"}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

// ---------------------------------------------------------------------------
// 4. DiscoverChannelsModal
// ---------------------------------------------------------------------------

export interface DiscoverChannelsModalProps {
  open: boolean;
  onClose: () => void;
  channels: ConversationSummaryDTO[];
  busyId?: string | null;
  onJoin: (channelId: string) => Promise<void> | void;
  onOpenChannel: (channelId: string) => void;
}

export function DiscoverChannelsModal({
  open,
  onClose,
  channels,
  busyId = null,
  onJoin,
  onOpenChannel,
}: DiscoverChannelsModalProps) {
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!open) setSearch("");
  }, [open]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return channels;
    return channels.filter(
      (ch) =>
        ch.title.toLowerCase().includes(q) ||
        (ch.description?.toLowerCase().includes(q) ?? false),
    );
  }, [channels, search]);

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="discover-channels-modal"
      title="Каталог каналов"
      subtitle="Публичные корпоративные каналы, к которым можно присоединиться"
      icon={<Globe className="h-4 w-4" />}
    >
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск каналов..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-2 pl-9 pr-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        <div className="lsm-scroll max-h-80 space-y-2 overflow-y-auto pr-1">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-sm text-slate-500">
              Публичные каналы не найдены
            </div>
          ) : (
            filtered.map((ch) => {
              const isJoined = ch.myRole !== null;
              const isBusy = busyId === ch.id;
              return (
                <div
                  key={ch.id}
                  className="flex items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      {ch.isPublic ? (
                        <Hash className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                      ) : (
                        <Lock className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      )}
                      <span className="truncate text-sm font-semibold text-slate-100">
                        {ch.title}
                      </span>
                    </div>
                    {ch.description && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-slate-400">
                        {ch.description}
                      </p>
                    )}
                    <div className="mt-1 text-[11px] text-slate-500">
                      Участников: {ch.memberCount}
                      {ch.isBroadcast ? " · Трансляция" : ""}
                    </div>
                  </div>

                  {isJoined ? (
                    <button
                      type="button"
                      onClick={() => onOpenChannel(ch.id)}
                      className="shrink-0 rounded-xl bg-[#242f3d] px-3 py-1.5 text-xs font-medium text-slate-100 transition hover:bg-[#2e3c4e]"
                    >
                      Открыть
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-testid="join-channel-btn"
                      disabled={isBusy}
                      onClick={() => void onJoin(ch.id)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#2b7fd4] disabled:opacity-50"
                    >
                      {isBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      Присоединиться
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </ModalShell>
  );
}

// ---------------------------------------------------------------------------
// 5. MembersModal
// ---------------------------------------------------------------------------

export interface MembersModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  conversationId: string;
  conversationType?: "dm" | "group" | "channel" | "meeting";
  description?: string | null;
  isBroadcast?: boolean;
  isPublic?: boolean;
  currentUserId?: string;
  members: ConversationMemberDTO[];
  canManage: boolean;
  availableUsers: PublicUser[];
  onAddMembers: (userIds: string[]) => Promise<void>;
  onChangeRole: (userId: string, role: MemberRole) => Promise<void>;
  onRemoveMember: (userId: string) => Promise<void>;
  onUpdateConversation?: (data: {
    title?: string;
    description?: string | null;
    isBroadcast?: boolean;
    isPublic?: boolean;
  }) => Promise<void>;
  onLeaveConversation?: () => Promise<void>;
}

export function MembersModal({
  open,
  onClose,
  title,
  conversationId: _conversationId,
  conversationType = "group",
  description = null,
  isBroadcast = false,
  isPublic = true,
  currentUserId,
  members,
  canManage,
  availableUsers,
  onAddMembers,
  onChangeRole,
  onRemoveMember,
  onUpdateConversation,
  onLeaveConversation,
}: MembersModalProps) {
  const [selectedToAdd, setSelectedToAdd] = useState<string[]>([]);
  const [memberSearch, setMemberSearch] = useState("");
  const [addSearch, setAddSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [editOpen, setEditOpen] = useState(false);
  const [editTitle, setEditTitle] = useState(title);
  const [editDescription, setEditDescription] = useState(description ?? "");
  const [editBroadcast, setEditBroadcast] = useState(isBroadcast);
  const [editPublic, setEditPublic] = useState(isPublic);
  const [savingSettings, setSavingSettings] = useState(false);

  useEffect(() => {
    if (!open) {
      setSelectedToAdd([]);
      setMemberSearch("");
      setAddSearch("");
      setAdding(false);
      setBusyUserId(null);
      setLeaving(false);
      setError(null);
      setEditOpen(false);
      setSavingSettings(false);
    } else {
      setEditTitle(title);
      setEditDescription(description ?? "");
      setEditBroadcast(isBroadcast);
      setEditPublic(isPublic);
    }
  }, [open, title, description, isBroadcast, isPublic]);

  const filteredMembers = useMemo(() => {
    const q = memberSearch.trim().toLowerCase();
    if (!q) return members;
    return members.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        (m.email?.toLowerCase().includes(q) ?? false) ||
        ROLE_LABELS[m.role].toLowerCase().includes(q),
    );
  }, [members, memberSearch]);

  const nonMembers = useMemo(() => {
    const memberSet = new Set(members.map((m) => m.userId));
    const q = addSearch.trim().toLowerCase();
    return availableUsers
      .filter((u) => !memberSet.has(u.id))
      .filter((u) => matchesUserQuery(u, q));
  }, [availableUsers, members, addSearch]);

  const myMembership = useMemo(
    () => (currentUserId ? members.find((m) => m.userId === currentUserId) ?? null : null),
    [members, currentUserId],
  );
  const isSelfOwner = myMembership?.role === "owner";
  const isGroupOrChannel = conversationType === "group" || conversationType === "channel";
  const canEditInfo = Boolean(canManage && onUpdateConversation && isGroupOrChannel);
  const canLeave = Boolean(!isSelfOwner && onLeaveConversation && isGroupOrChannel);

  const toggleAddUser = (userId: string) => {
    setSelectedToAdd((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleAdd = async () => {
    if (selectedToAdd.length === 0) return;
    setAdding(true);
    setError(null);
    try {
      await onAddMembers(selectedToAdd);
      setSelectedToAdd([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось добавить участников");
    } finally {
      setAdding(false);
    }
  };

  const handleRoleChange = async (userId: string, role: MemberRole) => {
    setBusyUserId(userId);
    setError(null);
    try {
      await onChangeRole(userId, role);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось изменить роль");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleRemove = async (userId: string) => {
    setBusyUserId(userId);
    setError(null);
    try {
      await onRemoveMember(userId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось удалить участника");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    if (!onUpdateConversation || savingSettings) return;
    const trimmedTitle = editTitle.trim();
    if (!trimmedTitle) return;
    setSavingSettings(true);
    setError(null);
    try {
      await onUpdateConversation({
        title: trimmedTitle,
        description: editDescription.trim() || null,
        ...(conversationType === "channel"
          ? { isBroadcast: editBroadcast, isPublic: editPublic }
          : {}),
      });
      setEditOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось сохранить настройки");
    } finally {
      setSavingSettings(false);
    }
  };

  const handleLeave = async () => {
    if (!onLeaveConversation || leaving) return;
    setLeaving(true);
    setError(null);
    try {
      await onLeaveConversation();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось покинуть чат");
    } finally {
      setLeaving(false);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      testId="members-modal"
      title={`Участники · ${title}`}
      subtitle={`Всего участников: ${members.length}${description ? ` · ${description}` : ""}`}
      icon={<Users className="h-4 w-4" />}
    >
      <div className="space-y-4">
        {error && (
          <div className="rounded-xl border border-red-500/30 bg-red-950/60 px-3 py-2 text-xs text-red-300">
            {error}
          </div>
        )}

        {/* Edit Group/Channel title & description */}
        {canEditInfo && (
          <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-slate-200">
                  {conversationType === "channel" ? "Настройки канала" : "Настройки группы"}
                </div>
                {!editOpen && (
                  <div className="mt-0.5 truncate text-[11px] text-slate-400">
                    {description || "Без описания"}
                  </div>
                )}
              </div>
              <button
                type="button"
                data-testid="toggle-edit-conv-btn"
                onClick={() => setEditOpen((v) => !v)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/10 bg-[#17212b] px-2.5 py-1 text-xs font-medium text-sky-300 transition hover:bg-[#202d3b]"
              >
                <Pencil className="h-3 w-3" />
                {editOpen ? "Скрыть" : "Редактировать"}
              </button>
            </div>

            {editOpen && (
              <form onSubmit={(e) => void handleSaveSettings(e)} className="mt-3 space-y-2.5">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Название
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    data-testid="edit-conv-title-input"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#17212b] px-3 py-1.5 text-xs text-slate-100 focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-slate-300">
                    Описание
                  </label>
                  <textarea
                    rows={2}
                    maxLength={300}
                    data-testid="edit-conv-desc-input"
                    value={editDescription}
                    onChange={(e) => setEditDescription(e.target.value)}
                    placeholder="Описание..."
                    className="w-full resize-none rounded-xl border border-white/[0.08] bg-[#17212b] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
                {conversationType === "channel" && (
                  <div className="space-y-1.5 pt-0.5">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={editBroadcast}
                        onChange={(e) => setEditBroadcast(e.target.checked)}
                        className="rounded border-slate-600 bg-[#17212b] text-sky-500"
                      />
                      Режим трансляции (пишут только админы)
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={editPublic}
                        onChange={(e) => setEditPublic(e.target.checked)}
                        className="rounded border-slate-600 bg-[#17212b] text-sky-500"
                      />
                      Публичный канал
                    </label>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-1">
                  <button
                    type="button"
                    disabled={savingSettings}
                    onClick={() => setEditOpen(false)}
                    className="rounded-lg px-3 py-1.5 text-xs text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
                  >
                    Отмена
                  </button>
                  <button
                    type="submit"
                    data-testid="save-conv-settings-btn"
                    disabled={savingSettings || !editTitle.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#3390ec] px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-[#2b7fd4] disabled:opacity-50"
                  >
                    {savingSettings && <Loader2 className="h-3 w-3 animate-spin" />}
                    Сохранить
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {/* Member search filter */}
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            data-testid="members-search-input"
            value={memberSearch}
            onChange={(e) => setMemberSearch(e.target.value)}
            placeholder="Поиск участников по имени, email или роли..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
          />
        </div>

        {/* Current members list */}
        <div className="lsm-scroll max-h-60 space-y-2 overflow-y-auto pr-1">
          {filteredMembers.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">
              Участники не найдены
            </div>
          ) : (
            filteredMembers.map((member) => {
              const isOwner = member.role === "owner";
              const isBusy = busyUserId === member.userId;
              return (
                <div
                  key={member.userId}
                  className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-[#0e1621]/75 px-3 py-2.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(member.displayName)}`}
                    >
                      {getInitials(member.displayName)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-slate-100">
                          {member.displayName}
                        </span>
                        {member.isExternal && (
                          <span className="shrink-0 rounded-md border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                            Внешний
                          </span>
                        )}
                      </div>
                      {member.email && (
                        <div className="truncate text-xs text-slate-400">{member.email}</div>
                      )}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {canManage && !isOwner ? (
                      <>
                        <select
                          aria-label={`Роль для ${member.displayName}`}
                          disabled={isBusy}
                          value={member.role}
                          onChange={(e) =>
                            void handleRoleChange(member.userId, e.target.value as MemberRole)
                          }
                          className="rounded-lg border border-white/[0.1] bg-[#17212b] px-2 py-1 text-xs text-slate-200 focus:border-sky-500/60 focus:outline-none disabled:opacity-50"
                        >
                          <option value="admin">{ROLE_LABELS.admin}</option>
                          <option value="member">{ROLE_LABELS.member}</option>
                          <option value="readonly">{ROLE_LABELS.readonly}</option>
                        </select>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleRemove(member.userId)}
                          title="Удалить участника"
                          aria-label={`Удалить ${member.displayName}`}
                          className="rounded-lg p-1.5 text-slate-400 transition hover:bg-red-950/40 hover:text-red-400 disabled:opacity-50"
                        >
                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </>
                    ) : (
                      <span className="rounded-lg bg-[#242f3d] px-2 py-0.5 text-[11px] font-medium text-slate-300">
                        {ROLE_LABELS[member.role]}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Add colleagues section */}
        {canManage && (
          <div className="space-y-2.5 border-t border-white/[0.06] pt-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
              <UserPlus className="h-3.5 w-3.5 text-sky-400" />
              Добавить коллег
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                data-testid="members-add-search-input"
                value={addSearch}
                onChange={(e) => setAddSearch(e.target.value)}
                placeholder="Фильтр коллег для добавления..."
                className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
              />
            </div>

            {nonMembers.length === 0 ? (
              <p className="text-xs text-slate-500">
                {addSearch.trim() ? "Коллеги по запросу не найдены." : "Все коллеги уже добавлены."}
              </p>
            ) : (
              <>
                <div className="lsm-scroll max-h-40 space-y-1 overflow-y-auto rounded-xl border border-white/[0.06] bg-[#0e1621]/70 p-2">
                  {nonMembers.map((u) => {
                    const checked = selectedToAdd.includes(u.id);
                    return (
                      <label
                        key={u.id}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 transition ${
                          checked
                            ? "bg-sky-500/15 text-slate-100"
                            : "text-slate-300 hover:bg-white/[0.05]"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleAddUser(u.id)}
                          className="rounded border-slate-600 bg-[#17212b] text-sky-500 focus:ring-sky-500"
                        />
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white shadow-sm ${getAvatarGradient(u.displayName)}`}
                        >
                          {getInitials(u.displayName)}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-slate-100">
                            {u.displayName}
                          </div>
                          {u.email && (
                            <div className="truncate text-[11px] text-slate-400">{u.email}</div>
                          )}
                          {u.tags && u.tags.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {u.tags.map((tag) => (
                                <span
                                  key={tag}
                                  className={`rounded-full border px-1.5 py-0.25 text-[10px] font-medium ${getTagBadgeClass(tag)}`}
                                >
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={adding || selectedToAdd.length === 0}
                  onClick={() => void handleAdd()}
                  className="inline-flex items-center gap-2 rounded-xl bg-[#3390ec] px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-[#2b7fd4] disabled:opacity-50"
                >
                  {adding ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <UserPlus className="h-3.5 w-3.5" />
                  )}
                  Добавить выбранных ({selectedToAdd.length})
                </button>
              </>
            )}
          </div>
        )}

        {/* Leave group/channel for non-owners */}
        {canLeave && (
          <div className="border-t border-white/[0.06] pt-3">
            <button
              type="button"
              data-testid="leave-conversation-btn"
              disabled={leaving}
              onClick={() => void handleLeave()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-2 text-xs font-semibold text-red-300 transition hover:bg-red-500/20 disabled:opacity-50"
            >
              {leaving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogOut className="h-3.5 w-3.5" />
              )}
              {conversationType === "channel" ? "Покинуть канал" : "Покинуть группу"}
            </button>
          </div>
        )}
      </div>
    </ModalShell>
  );
}
