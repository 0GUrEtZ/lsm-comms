import { useEffect, useState } from "react";
import type { PublicUser, UserPresenceDTO } from "@lsm/shared";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Mail,
  MessageSquare,
  Phone,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Tag,
  Users,
  X,
} from "lucide-react";
import {
  getAvatarGradient,
  getInitials,
  getTagBadgeClass,
} from "../lib/uiHelpers";

export interface ContactsPanelProps {
  users: PublicUser[];
  availableTags: string[];
  currentUser: PublicUser;
  presences?: Record<string, UserPresenceDTO>;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  selectedTag: string | null;
  onSelectTag: (tag: string | null) => void;
  loading?: boolean;
  busyUserId?: string | null;
  onStartDm: (userId: string) => Promise<void> | void;
  onStartCall: (userId: string) => Promise<void> | void;
  onSendEmail?: (email: string) => void;
  onUpdateUserTags?: (userId: string, tags: string[]) => Promise<void>;
  onResetUserPassword?: (userId: string, newPassword: string) => Promise<void>;
}

const PRESET_TAGS = [
  "DevOps",
  "Backend",
  "Frontend",
  "QA",
  "Дизайн",
  "Менеджмент",
  "Продажи",
  "HR",
  "Поддержка",
] as const;

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 32;

function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").trim().slice(0, MAX_TAG_LENGTH);
}

function appendTagUnique(list: string[], raw: string): string[] {
  const cleaned = normalizeTag(raw);
  if (!cleaned) {
    return list;
  }
  if (list.length >= MAX_TAGS) {
    return list;
  }
  const lower = cleaned.toLowerCase();
  if (list.some((item) => item.toLowerCase() === lower)) {
    return list;
  }
  return [...list, cleaned];
}

function generateTemporaryPassword(length = 14): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export function ContactsPanel({
  users,
  availableTags,
  currentUser,
  presences,
  searchQuery,
  onSearchChange,
  selectedTag,
  onSelectTag,
  loading = false,
  busyUserId = null,
  onStartDm,
  onStartCall,
  onSendEmail,
  onUpdateUserTags,
  onResetUserPassword,
}: ContactsPanelProps) {
  const [editingUser, setEditingUser] = useState<PublicUser | null>(null);
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [resetTargetUser, setResetTargetUser] = useState<PublicUser | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [confirmNewPassword, setConfirmNewPassword] = useState("");
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resettingPassword, setResettingPassword] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetSuccessPassword, setResetSuccessPassword] = useState<string | null>(null);
  const [copiedResetPassword, setCopiedResetPassword] = useState(false);

  const canManageTags =
    currentUser.role === "admin" && typeof onUpdateUserTags === "function";
  const canResetPassword =
    currentUser.role === "admin" && typeof onResetUserPassword === "function";

  function openTagEditor(user: PublicUser) {
    setEditingUser(user);
    setDraftTags(user.tags.slice(0, MAX_TAGS));
    setTagInput("");
    setSaveError(null);
  }

  function closeTagEditor() {
    if (savingTags) {
      return;
    }
    setEditingUser(null);
    setDraftTags([]);
    setTagInput("");
    setSaveError(null);
  }

  function openResetPasswordModal(user: PublicUser) {
    setResetTargetUser(user);
    setNewPassword("");
    setConfirmNewPassword("");
    setShowResetPassword(false);
    setResetError(null);
    setResetSuccessPassword(null);
    setCopiedResetPassword(false);
  }

  function closeResetPasswordModal() {
    if (resettingPassword) {
      return;
    }
    setResetTargetUser(null);
    setNewPassword("");
    setConfirmNewPassword("");
    setShowResetPassword(false);
    setResetError(null);
    setResetSuccessPassword(null);
    setCopiedResetPassword(false);
  }

  function handleGeneratePassword() {
    const generated = generateTemporaryPassword();
    setNewPassword(generated);
    setConfirmNewPassword(generated);
    setShowResetPassword(true);
    setResetError(null);
  }

  async function handleConfirmResetPassword(e: React.FormEvent) {
    e.preventDefault();
    if (!resetTargetUser || !onResetUserPassword || resettingPassword) {
      return;
    }
    if (newPassword.length < 8) {
      setResetError("Пароль должен содержать минимум 8 символов");
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setResetError("Пароли не совпадают");
      return;
    }
    setResettingPassword(true);
    setResetError(null);
    try {
      await onResetUserPassword(resetTargetUser.id, newPassword);
      setResetSuccessPassword(newPassword);
    } catch (err) {
      setResetError(
        err instanceof Error
          ? err.message
          : "Не удалось сбросить пароль пользователя",
      );
    } finally {
      setResettingPassword(false);
    }
  }

  async function handleCopyResetPassword() {
    if (!resetSuccessPassword) return;
    try {
      await navigator.clipboard.writeText(resetSuccessPassword);
      setCopiedResetPassword(true);
      window.setTimeout(() => setCopiedResetPassword(false), 2000);
    } catch {
      // ignore clipboard errors in restricted environments
    }
  }

  useEffect(() => {
    if (!editingUser && !resetTargetUser) {
      return;
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (editingUser && !savingTags) {
          setEditingUser(null);
          setDraftTags([]);
          setTagInput("");
          setSaveError(null);
        }
        if (resetTargetUser && !resettingPassword) {
          setResetTargetUser(null);
          setNewPassword("");
          setConfirmNewPassword("");
          setShowResetPassword(false);
          setResetError(null);
          setResetSuccessPassword(null);
          setCopiedResetPassword(false);
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [editingUser, savingTags, resetTargetUser, resettingPassword]);

  function handleAddInputTag() {
    const cleaned = normalizeTag(tagInput);
    if (!cleaned) {
      setTagInput("");
      return;
    }
    setDraftTags((prev) => appendTagUnique(prev, cleaned));
    setTagInput("");
  }

  function handleRemoveDraftTag(tagToRemove: string) {
    const lower = tagToRemove.toLowerCase();
    setDraftTags((prev) => prev.filter((item) => item.toLowerCase() !== lower));
  }

  function handleTogglePresetTag(preset: string) {
    const lower = preset.toLowerCase();
    setDraftTags((prev) => {
      const exists = prev.some((item) => item.toLowerCase() === lower);
      if (exists) {
        return prev.filter((item) => item.toLowerCase() !== lower);
      }
      return appendTagUnique(prev, preset);
    });
  }

  async function handleSaveTags() {
    if (!editingUser || !onUpdateUserTags || savingTags) {
      return;
    }
    const finalTags = appendTagUnique(draftTags, tagInput);
    setSavingTags(true);
    setSaveError(null);
    try {
      await onUpdateUserTags(editingUser.id, finalTags);
      setEditingUser(null);
      setDraftTags([]);
      setTagInput("");
    } catch (err) {
      setSaveError(
        err instanceof Error
          ? err.message
          : "Не удалось сохранить теги пользователя",
      );
    } finally {
      setSavingTags(false);
    }
  }

  return (
    <div
      data-testid="contacts-panel"
      className="flex h-full min-h-0 flex-col bg-[#0e1621] text-slate-100"
    >
      {/* Header Bar */}
      <div className="shrink-0 border-b border-white/[0.06] bg-[#17212b] px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#3390ec]/15 text-[#3390ec]">
              <Users className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold text-white">
                  Книга контактов
                </h1>
                <span className="inline-flex items-center rounded-full bg-white/[0.07] px-2 py-0.5 text-xs font-medium text-slate-300">
                  {users.length}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Сотрудники, отделы и быстрые звонки
              </p>
            </div>
          </div>

          <div className="relative w-full sm:w-72 md:w-80">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              data-testid="contacts-search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Поиск по имени, email или тегу..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#242f3d] py-2 pr-8 pl-9 text-sm text-slate-100 placeholder-slate-400 outline-none transition focus:border-[#3390ec]/70 focus:ring-2 focus:ring-[#3390ec]/25"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => onSearchChange("")}
                title="Очистить поиск"
                aria-label="Очистить поиск"
                className="absolute top-1/2 right-2.5 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Tag Filter Bar */}
        <div className="lsm-scroll mt-3.5 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          <button
            type="button"
            data-testid="contacts-tag-filter-all"
            onClick={() => onSelectTag(null)}
            className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium transition ${
              selectedTag === null
                ? "bg-[#3390ec] text-white shadow-sm shadow-[#3390ec]/30"
                : "border border-white/[0.08] bg-[#242f3d] text-slate-300 hover:bg-[#2b3849] hover:text-white"
            }`}
          >
            Все
          </button>
          {availableTags.map((tag) => {
            const isActive = selectedTag === tag;
            return (
              <button
                key={tag}
                type="button"
                data-testid={`contacts-tag-filter-${tag}`}
                onClick={() => onSelectTag(isActive ? null : tag)}
                className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium transition ${
                  isActive
                    ? "bg-[#3390ec] text-white shadow-sm shadow-[#3390ec]/30"
                    : "border border-white/[0.08] bg-[#242f3d] text-slate-300 hover:bg-[#2b3849] hover:text-white"
                }`}
              >
                #{tag}
              </button>
            );
          })}
        </div>
      </div>

      {/* Contacts List / Grid */}
      <div className="lsm-scroll min-h-0 flex-1 overflow-y-auto p-5">
        {loading ? (
          <div className="flex h-48 flex-col items-center justify-center gap-2.5 text-slate-400">
            <Loader2 className="h-6 w-6 animate-spin text-[#3390ec]" />
            <span className="text-sm">Загружаем контакты...</span>
          </div>
        ) : users.length === 0 ? (
          <div className="flex h-56 flex-col items-center justify-center rounded-2xl border border-white/[0.06] bg-[#17212b]/70 px-6 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-white/[0.05] text-slate-400">
              <Users className="h-6 w-6" />
            </div>
            <p className="text-sm font-medium text-slate-200">
              Контакты не найдены
            </p>
            <p className="mt-1 text-xs text-slate-400">
              {searchQuery || selectedTag
                ? "Попробуйте изменить поисковый запрос или сбросить фильтр по тегу."
                : "Список сотрудников пока пуст."}
            </p>
            {(searchQuery || selectedTag) && (
              <button
                type="button"
                onClick={() => {
                  onSearchChange("");
                  onSelectTag(null);
                }}
                className="mt-3 rounded-lg bg-[#242f3d] px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-[#2e3c4e]"
              >
                Сбросить фильтры
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
            {users.map((u) => {
              const isSelf = u.id === currentUser.id;
              const isBusy = busyUserId === u.id;
              const presence = presences?.[u.id];
              const presenceStatus = presence?.status ?? "offline";
              return (
                <div
                  key={u.id}
                  data-testid={`contact-card-${u.id}`}
                  className="group flex items-start justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#17212b] p-4 transition hover:border-white/[0.12] hover:bg-[#1b2733]"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3.5">
                    <div className="relative shrink-0">
                      <div
                        className={`flex h-11 w-11 items-center justify-center rounded-full bg-gradient-to-br text-sm font-semibold text-white shadow-sm ${getAvatarGradient(u.displayName)}`}
                      >
                        {getInitials(u.displayName)}
                      </div>
                      {presenceStatus !== "offline" && (
                        <span
                          data-testid={`contact-presence-${u.id}`}
                          data-presence={presenceStatus}
                          title={presenceStatus === "in_call" ? "В звонке" : "В сети"}
                          className={`absolute -right-0.5 -bottom-0.5 h-3.5 w-3.5 rounded-full border-2 border-[#17212b] ${
                            presenceStatus === "in_call" ? "bg-sky-400" : "bg-emerald-400"
                          }`}
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-semibold text-slate-100">
                          {u.displayName}
                        </span>
                        {presenceStatus === "in_call" && (
                          <span className="inline-flex items-center rounded-full border border-sky-500/30 bg-sky-500/15 px-1.5 py-0.25 text-[10px] font-medium text-sky-300">
                            В звонке
                          </span>
                        )}
                        {presenceStatus === "online" && (
                          <span className="inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.25 text-[10px] font-medium text-emerald-300">
                            В сети
                          </span>
                        )}
                        {u.role === "admin" && (
                          <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/15 px-2 py-0.5 text-[11px] font-medium text-sky-300">
                            <ShieldCheck className="h-3 w-3" />
                            Админ
                          </span>
                        )}
                        {isSelf && (
                          <span className="inline-flex items-center rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-medium text-slate-300">
                            Вы
                          </span>
                        )}
                      </div>

                      <p className="mt-0.5 truncate text-xs text-slate-400">
                        {u.email ?? "Нет email"}
                      </p>

                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        {u.tags.length > 0 ? (
                          u.tags.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              data-testid="contact-tag-pill"
                              onClick={() => onSelectTag(tag)}
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium transition hover:brightness-115 ${getTagBadgeClass(tag)}`}
                            >
                              #{tag}
                            </button>
                          ))
                        ) : (
                          <span className="text-[11px] text-slate-500">
                            Нет тегов
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!isSelf && (
                      <>
                        <button
                          type="button"
                          data-testid="contact-dm-btn"
                          disabled={isBusy}
                          onClick={() => void onStartDm(u.id)}
                          title="Написать"
                          aria-label="Написать"
                          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-[#242f3d] text-slate-200 transition hover:border-[#3390ec]/50 hover:bg-[#3390ec]/20 hover:text-sky-300 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <MessageSquare className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          data-testid="contact-call-btn"
                          disabled={isBusy}
                          onClick={() => void onStartCall(u.id)}
                          title="Позвонить"
                          aria-label="Позвонить"
                          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-[#242f3d] text-slate-200 transition hover:border-emerald-500/50 hover:bg-emerald-500/20 hover:text-emerald-300 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Phone className="h-4 w-4" />
                        </button>
                        {onSendEmail && u.email && (
                          <button
                            type="button"
                            data-testid="contact-email-btn"
                            disabled={isBusy}
                            onClick={() => onSendEmail(u.email!)}
                            title={`Написать письмо (${u.email})`}
                            aria-label="Написать письмо"
                            className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-[#242f3d] text-slate-200 transition hover:border-cyan-500/50 hover:bg-cyan-500/20 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <Mail className="h-4 w-4" />
                          </button>
                        )}
                      </>
                    )}
                    {canManageTags && (
                      <button
                        type="button"
                        data-testid="edit-contact-tags-btn"
                        disabled={isBusy}
                        onClick={() => openTagEditor(u)}
                        title="Редактировать теги"
                        aria-label="Редактировать теги"
                        className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-[#242f3d] text-slate-300 transition hover:border-violet-400/50 hover:bg-violet-500/20 hover:text-violet-300 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Tag className="h-4 w-4" />
                      </button>
                    )}
                    {canResetPassword && u.authProvider === "local" && (
                      <button
                        type="button"
                        data-testid="reset-user-password-btn"
                        disabled={isBusy}
                        onClick={() => openResetPasswordModal(u)}
                        title="Сбросить пароль"
                        aria-label="Сбросить пароль"
                        className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/[0.07] bg-[#242f3d] text-slate-300 transition hover:border-amber-400/50 hover:bg-amber-500/20 hover:text-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <KeyRound className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Admin Tag Editor Modal */}
      {editingUser && (
        <div
          data-testid="contact-tags-modal"
          onClick={closeTagEditor}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-md overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] shadow-2xl"
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
              <div className="flex min-w-0 items-center gap-3">
                <div
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-sm font-semibold text-white ${getAvatarGradient(editingUser.displayName)}`}
                >
                  {getInitials(editingUser.displayName)}
                </div>
                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold text-white">
                    {editingUser.displayName}
                  </h2>
                  <p className="truncate text-xs text-slate-400">
                    Теги сотрудника ({draftTags.length}/{MAX_TAGS})
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={savingTags}
                onClick={closeTagEditor}
                aria-label="Закрыть"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition hover:bg-white/[0.07] hover:text-white disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="space-y-4 px-5 py-4">
              {/* Current Editable Chips */}
              <div>
                <div className="mb-2 text-xs font-medium text-slate-400">
                  Текущие теги
                </div>
                <div className="flex min-h-[38px] flex-wrap items-center gap-1.5 rounded-xl border border-white/[0.06] bg-[#0e1621]/70 p-2.5">
                  {draftTags.length > 0 ? (
                    draftTags.map((tag) => (
                      <span
                        key={tag}
                        className={`inline-flex items-center gap-1 rounded-full border py-0.5 pr-1.5 pl-2.5 text-xs font-medium ${getTagBadgeClass(tag)}`}
                      >
                        #{tag}
                        <button
                          type="button"
                          onClick={() => handleRemoveDraftTag(tag)}
                          aria-label={`Удалить тег ${tag}`}
                          className="flex h-4 w-4 items-center justify-center rounded-full transition hover:bg-black/25"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))
                  ) : (
                    <span className="text-xs text-slate-500">
                      Теги не назначены
                    </span>
                  )}
                </div>
              </div>

              {/* Add Tag Input */}
              <div>
                <div className="mb-1.5 text-xs font-medium text-slate-400">
                  Добавить тег
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    data-testid="contact-tag-input"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddInputTag();
                      }
                    }}
                    maxLength={MAX_TAG_LENGTH + 4}
                    placeholder="Например: Backend, DevOps..."
                    disabled={savingTags || draftTags.length >= MAX_TAGS}
                    className="min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#242f3d] px-3 py-2 text-sm text-slate-100 placeholder-slate-400 outline-none transition focus:border-[#3390ec]/70 focus:ring-2 focus:ring-[#3390ec]/25 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={handleAddInputTag}
                    disabled={
                      savingTags ||
                      draftTags.length >= MAX_TAGS ||
                      !normalizeTag(tagInput)
                    }
                    title="Добавить тег"
                    aria-label="Добавить тег"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#3390ec] text-white transition hover:bg-[#2b82da] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
              </div>

              {/* Preset Quick-Toggle Chips */}
              <div>
                <div className="mb-2 text-xs font-medium text-slate-400">
                  Быстрый выбор
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PRESET_TAGS.map((preset) => {
                    const selected = draftTags.some(
                      (t) => t.toLowerCase() === preset.toLowerCase(),
                    );
                    return (
                      <button
                        key={preset}
                        type="button"
                        disabled={
                          savingTags ||
                          (!selected && draftTags.length >= MAX_TAGS)
                        }
                        onClick={() => handleTogglePresetTag(preset)}
                        className={`rounded-full px-2.5 py-1 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                          selected
                            ? "bg-[#3390ec] text-white shadow-sm shadow-[#3390ec]/25"
                            : "border border-white/[0.08] bg-[#242f3d] text-slate-300 hover:bg-[#2e3c4e] hover:text-white"
                        }`}
                      >
                        #{preset}
                      </button>
                    );
                  })}
                </div>
              </div>

              {saveError && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300">
                  {saveError}
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] bg-[#141d26] px-5 py-3.5">
              <button
                type="button"
                disabled={savingTags}
                onClick={closeTagEditor}
                className="rounded-xl border border-white/[0.08] bg-[#242f3d] px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-[#2e3c4e] disabled:cursor-not-allowed disabled:opacity-50"
              >
                Отмена
              </button>
              <button
                type="button"
                data-testid="save-contact-tags-btn"
                disabled={savingTags}
                onClick={() => void handleSaveTags()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#2b82da] disabled:cursor-not-allowed disabled:opacity-50"
              >
                {savingTags && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Сохранить
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Admin Password Reset Modal */}
      {resetTargetUser && (
        <div
          data-testid="reset-password-modal"
          onClick={closeResetPasswordModal}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-[2px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="animate-lsm-pop w-full max-w-md overflow-hidden rounded-2xl border border-white/[0.08] bg-[#17212b] shadow-2xl"
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-white/[0.06] px-5 py-4">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
                  <KeyRound className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold text-white">
                    Сброс пароля
                  </h2>
                  <p className="truncate text-xs text-slate-400">
                    {resetTargetUser.displayName} ({resetTargetUser.email ?? "без email"})
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={resettingPassword}
                onClick={closeResetPasswordModal}
                aria-label="Закрыть"
                className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition hover:bg-white/[0.07] hover:text-white disabled:opacity-50"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {resetSuccessPassword ? (
              <div className="space-y-4 px-5 py-5">
                <div
                  data-testid="reset-password-success"
                  className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-xs text-emerald-200"
                >
                  Пароль для <span className="font-semibold text-white">{resetTargetUser.displayName}</span> успешно обновлён. Передайте новый пароль пользователю по защищённому каналу.
                </div>

                <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2.5">
                  <code className="min-w-0 flex-1 truncate font-mono text-sm text-slate-100">
                    {resetSuccessPassword}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyResetPassword()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#242f3d] px-2.5 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-[#2e3c4e]"
                  >
                    {copiedResetPassword ? (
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

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    data-testid="reset-password-done-btn"
                    onClick={closeResetPasswordModal}
                    className="rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#2b82da]"
                  >
                    Готово
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleConfirmResetPassword}>
                <div className="space-y-3.5 px-5 py-4">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-400">
                      Новый пароль
                    </span>
                    <button
                      type="button"
                      data-testid="admin-generate-password-btn"
                      disabled={resettingPassword}
                      onClick={handleGeneratePassword}
                      className="inline-flex items-center gap-1 rounded-lg border border-white/[0.08] bg-[#242f3d] px-2.5 py-1 text-[11px] font-medium text-sky-300 transition hover:bg-[#2e3c4e] disabled:opacity-50"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Сгенерировать
                    </button>
                  </div>

                  <div className="relative">
                    <input
                      type={showResetPassword ? "text" : "password"}
                      required
                      minLength={8}
                      maxLength={128}
                      data-testid="admin-reset-password-input"
                      value={newPassword}
                      onChange={(e) => {
                        setNewPassword(e.target.value);
                        setResetError(null);
                      }}
                      placeholder="Новый пароль (минимум 8 символов)"
                      disabled={resettingPassword}
                      className="w-full rounded-xl border border-white/[0.08] bg-[#242f3d] py-2 pr-10 pl-3 text-sm text-slate-100 placeholder-slate-400 outline-none transition focus:border-[#3390ec]/70 focus:ring-2 focus:ring-[#3390ec]/25 disabled:opacity-50"
                    />
                    <button
                      type="button"
                      onClick={() => setShowResetPassword((v) => !v)}
                      title={showResetPassword ? "Скрыть пароль" : "Показать пароль"}
                      aria-label={showResetPassword ? "Скрыть пароль" : "Показать пароль"}
                      className="absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
                    >
                      {showResetPassword ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>

                  <div>
                    <input
                      type={showResetPassword ? "text" : "password"}
                      required
                      minLength={8}
                      maxLength={128}
                      data-testid="admin-reset-password-confirm"
                      value={confirmNewPassword}
                      onChange={(e) => {
                        setConfirmNewPassword(e.target.value);
                        setResetError(null);
                      }}
                      placeholder="Повторите новый пароль"
                      disabled={resettingPassword}
                      className={`w-full rounded-xl border bg-[#242f3d] px-3 py-2 text-sm text-slate-100 placeholder-slate-400 outline-none transition disabled:opacity-50 ${
                        confirmNewPassword && newPassword !== confirmNewPassword
                          ? "border-rose-500/70 focus:border-rose-500 focus:ring-2 focus:ring-rose-500/20"
                          : "border-white/[0.08] focus:border-[#3390ec]/70 focus:ring-2 focus:ring-[#3390ec]/25"
                      }`}
                    />
                    {confirmNewPassword && newPassword !== confirmNewPassword && (
                      <p className="mt-1 text-xs text-rose-400">Пароли не совпадают</p>
                    )}
                  </div>

                  {resetError && (
                    <div
                      data-testid="reset-password-error"
                      className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-xs text-rose-300"
                    >
                      {resetError}
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-white/[0.06] bg-[#141d26] px-5 py-3.5">
                  <button
                    type="button"
                    disabled={resettingPassword}
                    onClick={closeResetPasswordModal}
                    className="rounded-xl border border-white/[0.08] bg-[#242f3d] px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-[#2e3c4e] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Отмена
                  </button>
                  <button
                    type="submit"
                    data-testid="submit-reset-password-btn"
                    disabled={
                      resettingPassword ||
                      newPassword.length < 8 ||
                      newPassword !== confirmNewPassword
                    }
                    className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {resettingPassword && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Сбросить пароль
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
