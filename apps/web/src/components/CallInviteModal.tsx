import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Loader2,
  Phone,
  PhoneCall,
  PhoneOff,
  Search,
  UserPlus,
  Video,
  X,
} from "lucide-react";
import type { CallInviteDTO, PublicUser } from "@lsm/shared";
import { api } from "../api";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { useModalA11y } from "../lib/useModalA11y";

export interface CallInviteModalProps {
  open: boolean;
  onClose: () => void;
  userToken: string;
  callSessionId: string;
  callTitle: string;
  currentUserId: string | null;
  activeParticipantIdentities: Set<string>;
  invites: CallInviteDTO[];
  onInviteCreated: (invites: CallInviteDTO[]) => void;
  onCancelInvite: (inviteId: string) => Promise<void>;
}

export function CallInviteModal({
  open,
  onClose,
  userToken,
  callSessionId,
  callTitle,
  currentUserId,
  activeParticipantIdentities,
  invites,
  onInviteCreated,
  onCancelInvite,
}: CallInviteModalProps) {
  const [query, setQuery] = useState("");
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [withVideo, setWithVideo] = useState(true);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [cancellingInviteId, setCancellingInviteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useModalA11y({
    open,
    onClose,
    containerRef: dialogRef,
    initialFocusRef: searchInputRef,
  });

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      api
        .listUsers(userToken, { q: query.trim() || undefined })
        .then((res) => {
          if (active) {
            setUsers(res.users.filter((u) => u.role !== "guest"));
          }
        })
        .catch((err) => {
          if (active) {
            setError(err instanceof Error ? err.message : "Не удалось загрузить контакты");
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, query.trim() ? 180 : 0);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, query, userToken]);

  const latestInviteByUser = useMemo(() => {
    const map = new Map<string, CallInviteDTO>();
    for (const inv of invites) {
      const existing = map.get(inv.inviteeId);
      if (!existing || Date.parse(inv.createdAt) > Date.parse(existing.createdAt)) {
        map.set(inv.inviteeId, inv);
      }
    }
    return map;
  }, [invites]);

  const ringingInvites = useMemo(
    () => invites.filter((inv) => inv.status === "ringing"),
    [invites],
  );

  const visibleUsers = useMemo(
    () => users.filter((u) => u.id !== currentUserId),
    [users, currentUserId],
  );

  const handleCallUser = async (targetUserId: string) => {
    if (busyUserId) return;
    setBusyUserId(targetUserId);
    setError(null);
    try {
      const res = await api.inviteToCall(userToken, callSessionId, [targetUserId], withVideo);
      onInviteCreated(res.invites);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось позвонить сотруднику");
    } finally {
      setBusyUserId(null);
    }
  };

  const handleCancel = async (inviteId: string) => {
    if (cancellingInviteId) return;
    setCancellingInviteId(inviteId);
    setError(null);
    try {
      await onCancelInvite(inviteId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось отменить вызов");
    } finally {
      setCancellingInviteId(null);
    }
  };

  if (!open) return null;

  return (
    <div
      data-testid="call-invite-modal"
      role="dialog"
      aria-modal="true"
      aria-label="Позвонить и добавить участника"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="animate-lsm-pop flex max-h-[84vh] w-full max-w-md flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] text-slate-100 shadow-2xl"
      >
        {/* Шапка */}
        <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
              <UserPlus className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white truncate">
                Позвонить коллеге в созвон
              </h2>
              <p className="text-[11px] text-slate-400 truncate">
                {callTitle} • придёт дозвон в приложении и push-уведомление
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="close-call-invite-modal"
            onClick={onClose}
            aria-label="Закрыть"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white transition cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Поиск и режим звонка */}
        <div className="space-y-2.5 border-b border-white/[0.08] px-5 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              ref={searchInputRef}
              type="text"
              data-testid="call-invite-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск коллеги по имени, почте или тегу..."
              autoFocus
              className="w-full rounded-xl border border-white/10 bg-[#242f3d] py-2 pl-9 pr-3 text-sm text-slate-100 placeholder-slate-400 focus:border-sky-500/60 focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="text-slate-400">Тип входящего вызова:</span>
            <div className="inline-flex rounded-lg bg-[#0e1621] p-0.5 border border-white/[0.08]">
              <button
                type="button"
                data-testid="call-invite-mode-video"
                onClick={() => setWithVideo(true)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                  withVideo
                    ? "bg-[#3390ec]/25 text-sky-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Video className="h-3.5 w-3.5" />
                Видео
              </button>
              <button
                type="button"
                data-testid="call-invite-mode-audio"
                onClick={() => setWithVideo(false)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                  !withVideo
                    ? "bg-[#3390ec]/25 text-sky-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Phone className="h-3.5 w-3.5" />
                Аудио
              </button>
            </div>
          </div>
        </div>

        {/* Активные дозвоны */}
        {ringingInvites.length > 0 && (
          <div className="border-b border-white/[0.08] bg-sky-500/[0.06] px-5 py-2.5 space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-sky-400">
              Сейчас вызываем ({ringingInvites.length})
            </div>
            {ringingInvites.map((inv) => (
              <div
                key={inv.id}
                data-testid={`ringing-invite-row-${inv.inviteeId}`}
                className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.05] px-3 py-1.5"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <PhoneCall className="h-3.5 w-3.5 shrink-0 text-sky-400 animate-pulse" />
                  <span className="text-xs font-medium text-white truncate">
                    {inv.inviteeName}
                  </span>
                  <span className="text-[11px] text-sky-300/80">Дозвон...</span>
                </div>
                <button
                  type="button"
                  data-testid={`cancel-invite-${inv.inviteeId}`}
                  disabled={cancellingInviteId === inv.id}
                  onClick={() => void handleCancel(inv.id)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-500/15 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/25 disabled:opacity-50 transition cursor-pointer"
                >
                  {cancellingInviteId === inv.id ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <PhoneOff className="h-3 w-3" />
                  )}
                  Отменить
                </button>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="mx-5 mt-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}

        {/* Список сотрудников */}
        <div className="lsm-scroll flex-1 overflow-y-auto px-5 py-3 space-y-1.5">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              Загрузка сотрудников...
            </div>
          ) : visibleUsers.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-400">
              Сотрудники не найдены
            </div>
          ) : (
            visibleUsers.map((u) => {
              const inRoom = activeParticipantIdentities.has(`user:${u.id}`);
              const invite = latestInviteByUser.get(u.id);
              const isRinging = invite?.status === "ringing";
              const isBusy = busyUserId === u.id;

              return (
                <div
                  key={u.id}
                  data-testid={`call-invite-candidate-${u.id}`}
                  className="flex items-center justify-between gap-3 rounded-xl bg-white/[0.04] px-3 py-2 hover:bg-white/[0.06] transition"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-xs font-semibold text-white ${getAvatarGradient(
                        u.id,
                      )}`}
                    >
                      {getInitials(u.displayName)}
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-white">
                        {u.displayName}
                      </div>
                      <div className="truncate text-[11px] text-slate-400">
                        {u.email || "Сотрудник"}
                      </div>
                      {!inRoom && invite && invite.status !== "ringing" && (
                        <div
                          className={`text-[10px] mt-0.5 ${
                            invite.status === "declined"
                              ? "text-rose-400"
                              : invite.status === "missed"
                                ? "text-amber-400"
                                : "text-slate-400"
                          }`}
                        >
                          {invite.status === "declined"
                            ? "Отклонил(а) вызов"
                            : invite.status === "missed"
                              ? "Нет ответа"
                              : invite.status === "cancelled"
                                ? "Вызов отменён"
                                : "Подключился(ась)"}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="shrink-0">
                    {inRoom ? (
                      <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-medium text-emerald-300">
                        <Check className="h-3.5 w-3.5" />
                        В созвоне
                      </span>
                    ) : isRinging && invite ? (
                      <button
                        type="button"
                        disabled={cancellingInviteId === invite.id}
                        onClick={() => void handleCancel(invite.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500/20 px-2.5 py-1.5 text-[11px] font-medium text-sky-300 hover:bg-rose-500/20 hover:text-rose-300 transition cursor-pointer"
                        title="Нажмите, чтобы отменить вызов"
                      >
                        <PhoneCall className="h-3.5 w-3.5 animate-pulse" />
                        Дозвон...
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-testid={`call-invite-user-${u.id}`}
                        disabled={isBusy}
                        onClick={() => void handleCallUser(u.id)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-semibold text-white transition cursor-pointer"
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : withVideo ? (
                          <Video className="h-3.5 w-3.5" />
                        ) : (
                          <Phone className="h-3.5 w-3.5" />
                        )}
                        Позвонить
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
