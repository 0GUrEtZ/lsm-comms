import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Calendar as CalendarIcon,
  CalendarClock,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FileText,
  Film,
  Globe,
  HelpCircle,
  LayoutGrid,
  List,
  Loader2,
  Lock,
  MapPin,
  MessageSquare,
  Plus,
  RefreshCw,
  Repeat,
  Server,
  Trash2,
  Users,
  Video,
  X,
  XCircle,
} from "lucide-react";
import {
  ACCESS_POLICY_LABELS_RU,
  formatRecurrenceSummary,
  getZonedParts,
  type CalendarAvailabilityResponseDTO,
  type CalendarEventDTO,
  type CancelMeetingOccurrenceInput,
  type ExchangeAccountDTO,
  type ExchangeExternalEventDTO,
  type ExchangeNotifyMode,
  type MeetingRsvpStatus,
  type MeetingSummary,
  type PublicUser,
  type SuggestedTimeSlotDTO,
  type UpdateMeetingOccurrenceInput,
} from "@lsm/shared";
import { api } from "../api";
import { getAvatarGradient, getInitials } from "../lib/uiHelpers";
import { useModalA11y } from "../lib/useModalA11y";
import {
  AvailabilityStatusStrip,
  getDayWindowInTimezone,
  parseDateInTimezone,
  SchedulingAssistant,
} from "./SchedulingAssistant";

export type CalendarViewMode = "month" | "week" | "agenda" | "assistant";
export type CalendarScope = "mine" | "organized";

const WEEKDAY_HEADERS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

const MONTH_NAMES_NOMINATIVE = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
];

const RSVP_META: Record<
  MeetingRsvpStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  accepted: {
    label: "Пойдёт",
    badgeClass: "border-emerald-500/35 bg-emerald-500/15 text-emerald-300",
    dotClass: "bg-emerald-400",
  },
  tentative: {
    label: "Под вопросом",
    badgeClass: "border-amber-500/35 bg-amber-500/15 text-amber-300",
    dotClass: "bg-amber-400",
  },
  declined: {
    label: "Не сможет",
    badgeClass: "border-rose-500/35 bg-rose-500/15 text-rose-300",
    dotClass: "bg-rose-400",
  },
  pending: {
    label: "Нет ответа",
    badgeClass: "border-white/10 bg-white/[0.05] text-slate-400",
    dotClass: "bg-slate-500",
  },
};

export function toDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function startOfIsoWeek(date: Date): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dow = d.getDay() === 0 ? 7 : d.getDay();
  d.setDate(d.getDate() - (dow - 1));
  return d;
}

export function getCalendarQueryRange(anchorDate: Date, viewMode: CalendarViewMode): {
  from: Date;
  to: Date;
} {
  if (viewMode === "week") {
    const start = startOfIsoWeek(anchorDate);
    const from = new Date(start.getFullYear(), start.getMonth(), start.getDate() - 1, 0, 0, 0);
    const to = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 8, 23, 59, 59);
    return { from, to };
  }
  if (viewMode === "agenda") {
    const from = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() - 3, 0, 0, 0);
    const to = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + 45, 23, 59, 59);
    return { from, to };
  }
  // month view — include visible leading/trailing days + extra buffer for mini-calendar
  const firstOfMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
  const gridStart = startOfIsoWeek(firstOfMonth);
  const from = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() - 1, 0, 0, 0);
  const to = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + 43, 23, 59, 59);
  return { from, to };
}

function formatTimeHM(date: Date): string {
  return date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function formatDurationRu(minutes: number): string {
  if (minutes < 60) return `${minutes} мин`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

function buildMonthGrid(anchorDate: Date): Date[] {
  const first = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
  const start = startOfIsoWeek(first);
  const days: Date[] = [];
  for (let i = 0; i < 42; i++) {
    days.push(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }
  return days;
}

// ---------------------------------------------------------------------------
// Sidebar widget for Calendar tab
// ---------------------------------------------------------------------------

export interface CalendarSidebarProps {
  anchorDate: Date;
  onSelectDate: (date: Date) => void;
  scope: CalendarScope;
  onScopeChange: (scope: CalendarScope) => void;
  includeInstant: boolean;
  onIncludeInstantChange: (next: boolean) => void;
  events: CalendarEventDTO[];
  externalEvents: ExchangeExternalEventDTO[];
  selectedOccurrenceId: string | null;
  selectedExternalEventId: string | null;
  onSelectEvent: (event: CalendarEventDTO) => void;
  onSelectExternalEvent: (event: ExchangeExternalEventDTO) => void;
  onCreateMeeting: (initialDate?: Date) => void;
  onJoinMeeting: (meeting: MeetingSummary) => void;
}

export function CalendarSidebar({
  anchorDate,
  onSelectDate,
  scope,
  onScopeChange,
  includeInstant,
  onIncludeInstantChange,
  events,
  externalEvents,
  selectedOccurrenceId,
  selectedExternalEventId,
  onSelectEvent,
  onSelectExternalEvent,
  onCreateMeeting,
  onJoinMeeting,
}: CalendarSidebarProps) {
  const todayKey = toDateKey(new Date());
  const selectedDayKey = toDateKey(anchorDate);
  const miniDays = useMemo(() => buildMonthGrid(anchorDate), [anchorDate]);

  const eventDatesSet = useMemo(() => {
    const set = new Set<string>();
    for (const ev of events) {
      set.add(toDateKey(new Date(ev.startAt)));
    }
    for (const ext of externalEvents) {
      set.add(toDateKey(new Date(ext.startAt)));
    }
    return set;
  }, [events, externalEvents]);

  const upcomingMixed = useMemo(() => {
    const nowMs = Date.now() - 30 * 60_000;
    const list: Array<
      | { kind: "lsm"; startMs: number; ev: CalendarEventDTO }
      | { kind: "outlook"; startMs: number; ext: ExchangeExternalEventDTO }
    > = [];
    for (const ev of events) {
      if (Date.parse(ev.endAt) >= nowMs) {
        list.push({ kind: "lsm", startMs: Date.parse(ev.startAt), ev });
      }
    }
    for (const ext of externalEvents) {
      if (!ext.isCancelled && Date.parse(ext.endAt) >= nowMs) {
        list.push({ kind: "outlook", startMs: Date.parse(ext.startAt), ext });
      }
    }
    list.sort((a, b) => a.startMs - b.startMs);
    return list.slice(0, 8);
  }, [events, externalEvents]);

  return (
    <div className="flex flex-1 min-h-0 flex-col">
      {/* Create button */}
      <div className="border-b border-white/[0.06] p-3">
        <button
          type="button"
          data-testid="calendar-create-meeting-btn"
          onClick={() => onCreateMeeting()}
          className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#3390ec] px-3.5 py-2.5 text-xs font-semibold text-white shadow-sm shadow-sky-500/20 hover:bg-[#2b82da] transition"
        >
          <Plus className="h-4 w-4" />
          Запланировать встречу
        </button>
      </div>

      {/* Scope filter */}
      <div className="border-b border-white/[0.06] px-3 py-2.5 space-y-2">
        <div className="grid grid-cols-2 rounded-xl bg-[#0e1621] p-1 text-[11px] font-medium">
          {(
            [
              { id: "mine", label: "Мои встречи" },
              { id: "organized", label: "Организатор" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              data-testid={`calendar-scope-${item.id}`}
              onClick={() => onScopeChange(item.id)}
              className={`rounded-lg py-1.5 transition ${
                scope === item.id
                  ? "bg-[#2b5278] text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-[11px] text-slate-400 cursor-pointer select-none px-0.5">
          <input
            type="checkbox"
            data-testid="calendar-include-instant-toggle"
            checked={includeInstant}
            onChange={(e) => onIncludeInstantChange(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-white/20 bg-[#0e1621] text-sky-500 focus:ring-sky-500"
          />
          <span>Показывать мгновенные встречи</span>
        </label>
      </div>

      {/* Mini month calendar */}
      <div className="border-b border-white/[0.06] px-3 py-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-100">
            {MONTH_NAMES_NOMINATIVE[anchorDate.getMonth()]} {anchorDate.getFullYear()}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() =>
                onSelectDate(new Date(anchorDate.getFullYear(), anchorDate.getMonth() - 1, 1))
              }
              className="rounded-lg p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              aria-label="Предыдущий месяц"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                onSelectDate(new Date(anchorDate.getFullYear(), anchorDate.getMonth() + 1, 1))
              }
              className="rounded-lg p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              aria-label="Следующий месяц"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-7 gap-0.5 text-center text-[10px] font-medium text-slate-500 mb-1">
          {WEEKDAY_HEADERS.map((wd) => (
            <div key={wd} className="py-0.5">
              {wd}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-0.5">
          {miniDays.map((day) => {
            const key = toDateKey(day);
            const inMonth = day.getMonth() === anchorDate.getMonth();
            const isToday = key === todayKey;
            const isSelected = key === selectedDayKey;
            const hasEvents = eventDatesSet.has(key);
            return (
              <button
                key={key}
                type="button"
                onClick={() => onSelectDate(day)}
                className={`relative flex h-7 flex-col items-center justify-center rounded-lg text-[11px] transition ${
                  isSelected
                    ? "bg-[#3390ec] font-semibold text-white"
                    : isToday
                      ? "border border-sky-400/60 bg-sky-500/15 font-semibold text-sky-300"
                      : inMonth
                        ? "text-slate-200 hover:bg-white/[0.08]"
                        : "text-slate-600 hover:bg-white/[0.04]"
                }`}
              >
                <span>{day.getDate()}</span>
                {hasEvents && (
                  <span
                    className={`absolute bottom-0.5 h-1 w-1 rounded-full ${
                      isSelected ? "bg-white" : "bg-sky-400"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Upcoming list */}
      <div className="flex flex-1 min-h-0 flex-col">
        <div className="px-3.5 pt-2.5 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Ближайшие встречи
        </div>
        <div className="lsm-scroll flex-1 overflow-y-auto px-2 pb-3 space-y-1.5">
          {upcomingMixed.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-500">
              В выбранном периоде нет предстоящих встреч.
            </div>
          ) : (
            upcomingMixed.map((item) => {
              if (item.kind === "outlook") {
                const ext = item.ext;
                const start = new Date(ext.startAt);
                const isSelected = selectedExternalEventId === ext.id;
                return (
                  <div
                    key={`ext-${ext.id}`}
                    onClick={() => onSelectExternalEvent(ext)}
                    className={`cursor-pointer rounded-xl border p-2.5 transition ${
                      isSelected
                        ? "border-cyan-400/60 bg-cyan-900/45"
                        : "border-cyan-500/20 bg-cyan-950/25 hover:bg-cyan-950/45"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-cyan-50">
                        {ext.subject}
                      </span>
                      <span className="shrink-0 rounded bg-cyan-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-cyan-300">
                        Outlook
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">
                      {start.toLocaleDateString("ru-RU", {
                        day: "2-digit",
                        month: "short",
                      })}{" "}
                      • {formatTimeHM(start)}
                    </div>
                  </div>
                );
              }

              const ev = item.ev;
              const start = new Date(ev.startAt);
              const isSelected = selectedOccurrenceId === ev.occurrenceId;
              return (
                <div
                  key={ev.occurrenceId}
                  onClick={() => onSelectEvent(ev)}
                  className={`cursor-pointer rounded-xl border p-2.5 transition ${
                    isSelected
                      ? "border-sky-400/50 bg-[#2b5278]/85"
                      : "border-white/[0.06] bg-[#1b2733]/75 hover:bg-[#202b36]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-white">
                      {ev.effectiveTitle}
                    </span>
                    <div className="flex items-center gap-1 shrink-0 mt-0.5">
                      {ev.isModifiedOccurrence && (
                        <span className="h-1.5 w-1.5 rounded-full bg-amber-400" title="Перенесена" />
                      )}
                      {ev.isRecurring && <Repeat className="h-3 w-3 text-sky-400" />}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span>
                      {start.toLocaleDateString("ru-RU", {
                        day: "2-digit",
                        month: "short",
                      })}{" "}
                      • {formatTimeHM(start)}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onJoinMeeting(ev.meeting);
                      }}
                      className="inline-flex items-center gap-1 rounded-md bg-sky-500/20 px-1.5 py-0.5 text-[10px] font-medium text-sky-300 hover:bg-sky-500/35"
                    >
                      <Video className="h-2.5 w-2.5" />
                      Войти
                    </button>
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

// ---------------------------------------------------------------------------
// Main Calendar Panel
// ---------------------------------------------------------------------------

export interface CalendarPanelProps {
  token: string;
  users: PublicUser[];
  availableTags: string[];
  currentUserId: string;
  anchorDate: Date;
  onAnchorDateChange: (date: Date) => void;
  viewMode: CalendarViewMode;
  onViewModeChange: (mode: CalendarViewMode) => void;
  events: CalendarEventDTO[];
  externalEvents: ExchangeExternalEventDTO[];
  exchangeAccount: ExchangeAccountDTO | null;
  exchangeSyncing: boolean;
  loading: boolean;
  selectedEvent: CalendarEventDTO | null;
  selectedExternalEvent: ExchangeExternalEventDTO | null;
  onSelectEvent: (event: CalendarEventDTO | null) => void;
  onSelectExternalEvent: (event: ExchangeExternalEventDTO | null) => void;
  copiedMeetingId: string | null;
  rsvpBusyMeetingId: string | null;
  deletingMeetingId: string | null;
  reschedulingMeetingId?: string | null;
  syncingMeetingId: string | null;
  onCreateMeetingAt: (date?: Date) => void;
  onCreateMeetingFromAssistant?: (opts: {
    startDate: Date;
    durationMinutes: number;
    participantIds: string[];
    externalAttendeeEmails: string[];
  }) => void;
  onEditMeeting: (meeting: MeetingSummary) => void;
  onDeleteMeeting: (meetingId: string, notify?: ExchangeNotifyMode) => Promise<void>;
  onRescheduleOccurrence: (meetingId: string, body: UpdateMeetingOccurrenceInput) => Promise<void>;
  onRescheduleSeries: (
    meetingId: string,
    body: { scheduledAt: string; durationMinutes: number; notifyAttendees: ExchangeNotifyMode },
  ) => Promise<void>;
  onCancelOccurrence: (meetingId: string, body: CancelMeetingOccurrenceInput) => Promise<void>;
  onUpdateRsvp: (meetingId: string, status: MeetingRsvpStatus) => Promise<void>;
  onJoinMeeting: (meeting: MeetingSummary) => void;
  onCopyLink: (meeting: MeetingSummary) => void;
  onDownloadIcs: (meeting: MeetingSummary) => void;
  onSyncMeetingToExchange: (meeting: MeetingSummary) => void;
  onOpenExchangeSettings: () => void;
  onSyncExchangeCalendar: () => void;
  onOpenMeetingWorkspace: (meeting: MeetingSummary, tab?: "chat" | "recordings" | "transcripts") => void;
}

export function CalendarPanel({
  token,
  users,
  availableTags,
  currentUserId,
  anchorDate,
  onAnchorDateChange,
  viewMode,
  onViewModeChange,
  events,
  externalEvents,
  exchangeAccount,
  exchangeSyncing,
  loading,
  selectedEvent,
  selectedExternalEvent,
  onSelectEvent,
  onSelectExternalEvent,
  copiedMeetingId,
  rsvpBusyMeetingId,
  deletingMeetingId,
  reschedulingMeetingId = null,
  syncingMeetingId,
  onCreateMeetingAt,
  onCreateMeetingFromAssistant,
  onEditMeeting,
  onDeleteMeeting,
  onRescheduleOccurrence,
  onRescheduleSeries,
  onCancelOccurrence,
  onUpdateRsvp,
  onJoinMeeting,
  onCopyLink,
  onDownloadIcs,
  onSyncMeetingToExchange,
  onOpenExchangeSettings,
  onSyncExchangeCalendar,
  onOpenMeetingWorkspace,
}: CalendarPanelProps) {
  const browserTz = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  }, []);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteSilent, setDeleteSilent] = useState(false);
  const [rescheduleTarget, setRescheduleTarget] = useState<CalendarEventDTO | null>(null);
  const [rescheduleScope, setRescheduleScope] = useState<"single" | "series">("single");
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [rescheduleTime, setRescheduleTime] = useState("");
  const [rescheduleDuration, setRescheduleDuration] = useState(60);
  const [rescheduleTitle, setRescheduleTitle] = useState("");
  const [rescheduleNotify, setRescheduleNotify] = useState<ExchangeNotifyMode>("auto");
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [rescheduleAvailData, setRescheduleAvailData] =
    useState<CalendarAvailabilityResponseDTO | null>(null);
  const [rescheduleAvailLoading, setRescheduleAvailLoading] = useState(false);
  const [rescheduleAvailError, setRescheduleAvailError] = useState<string | null>(null);

  // Standalone Scheduling Assistant view state
  const [assistantTimeStr, setAssistantTimeStr] = useState("10:00");
  const [assistantDuration, setAssistantDuration] = useState(60);
  const [assistantParticipantIds, setAssistantParticipantIds] = useState<string[]>([]);
  const [assistantExtraEmails, setAssistantExtraEmails] = useState<string[]>([]);
  const weekScrollRef = useRef<HTMLDivElement | null>(null);
  const rescheduleModalRef = useRef<HTMLDivElement | null>(null);

  useModalA11y({
    open: Boolean(rescheduleTarget),
    onClose: () => {
      if (!reschedulingMeetingId) setRescheduleTarget(null);
    },
    containerRef: rescheduleModalRef,
  });

  // Live availability check inside Reschedule Modal
  useEffect(() => {
    if (!rescheduleTarget || !rescheduleDate || !rescheduleTime) {
      setRescheduleAvailData(null);
      setRescheduleAvailError(null);
      return;
    }
    const dayWindow = getDayWindowInTimezone(rescheduleDate, browserTz);
    const proposedDt = parseDateInTimezone(rescheduleDate, rescheduleTime, browserTz);
    if (!dayWindow || !proposedDt) return;

    const participantIds = rescheduleTarget.meeting.participants
      .map((p) => p.userId)
      .filter((uid) => uid !== currentUserId);

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setRescheduleAvailLoading(true);
      setRescheduleAvailError(null);
      try {
        const res = await api.getCalendarAvailability(token, {
          from: dayWindow.from.toISOString(),
          to: dayWindow.to.toISOString(),
          userIds: participantIds,
          emails: rescheduleTarget.meeting.externalAttendeeEmails ?? [],
          includeOrganizer: true,
          durationMinutes: Math.max(5, Math.min(1440, Math.round(rescheduleDuration || 60))),
          slotStepMinutes: 30,
          timezone: browserTz,
          proposedStartAt: proposedDt.toISOString(),
          excludeMeetingId: rescheduleTarget.meetingId,
          excludeOccurrenceStartAt:
            rescheduleTarget.isRecurring && rescheduleScope === "single"
              ? rescheduleTarget.originalStartAt
              : null,
        });
        if (!cancelled) {
          setRescheduleAvailData(res);
        }
      } catch (err) {
        if (!cancelled) {
          setRescheduleAvailError(
            err instanceof Error ? err.message : "Ошибка проверки занятости",
          );
        }
      } finally {
        if (!cancelled) {
          setRescheduleAvailLoading(false);
        }
      }
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    rescheduleTarget,
    rescheduleScope,
    rescheduleDate,
    rescheduleTime,
    rescheduleDuration,
    browserTz,
    currentUserId,
    token,
  ]);

  useEffect(() => {
    setConfirmDeleteId(null);
    setDeleteSilent(false);
  }, [selectedEvent?.occurrenceId]);

  function openRescheduleModal(ev: CalendarEventDTO) {
    const start = new Date(ev.startAt);
    setRescheduleTarget(ev);
    setRescheduleScope(ev.isRecurring ? "single" : "series");
    setRescheduleDate(toDateKey(start));
    setRescheduleTime(
      `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`,
    );
    setRescheduleDuration(ev.effectiveDurationMinutes || ev.meeting.durationMinutes || 60);
    setRescheduleTitle(ev.effectiveTitle);
    setRescheduleNotify("auto");
    setRescheduleError(null);
  }

  async function handleRescheduleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!rescheduleTarget) return;
    setRescheduleError(null);
    if (!rescheduleDate || !rescheduleTime) {
      setRescheduleError("Укажите новую дату и время");
      return;
    }
    const nextDt = new Date(`${rescheduleDate}T${rescheduleTime}:00`);
    if (!Number.isFinite(nextDt.getTime())) {
      setRescheduleError("Некорректная дата или время");
      return;
    }
    const dur = Math.max(5, Math.min(1440, Math.round(rescheduleDuration || 60)));
    try {
      if (rescheduleTarget.isRecurring && rescheduleScope === "single") {
        const trimmedTitle = rescheduleTitle.trim();
        await onRescheduleOccurrence(rescheduleTarget.meetingId, {
          originalStartAt: rescheduleTarget.originalStartAt,
          occurrenceIndex: rescheduleTarget.occurrenceIndex,
          newStartAt: nextDt.toISOString(),
          durationMinutes: dur,
          ...(trimmedTitle && trimmedTitle !== rescheduleTarget.meeting.title
            ? { title: trimmedTitle }
            : {}),
          notifyAttendees: rescheduleNotify,
        });
      } else {
        // При переносе всей серии сдвигаем базовое начало серии на разницу выбранного экземпляра
        let newSeriesStartIso = nextDt.toISOString();
        if (rescheduleTarget.isRecurring && rescheduleTarget.meeting.scheduledAt) {
          const deltaMs = nextDt.getTime() - Date.parse(rescheduleTarget.startAt);
          const baseMs = Date.parse(rescheduleTarget.meeting.scheduledAt);
          if (Number.isFinite(baseMs) && Number.isFinite(deltaMs)) {
            newSeriesStartIso = new Date(baseMs + deltaMs).toISOString();
          }
        }
        await onRescheduleSeries(rescheduleTarget.meetingId, {
          scheduledAt: newSeriesStartIso,
          durationMinutes: dur,
          notifyAttendees: rescheduleNotify,
        });
      }
      setRescheduleTarget(null);
    } catch (err) {
      setRescheduleError(err instanceof Error ? err.message : "Не удалось перенести встречу");
    }
  }

  useEffect(() => {
    if (viewMode === "week" && weekScrollRef.current) {
      // Scroll to 08:00 (each hour = 56px)
      weekScrollRef.current.scrollTop = 8 * 56 - 16;
    }
  }, [viewMode]);

  const todayKey = toDateKey(new Date());

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEventDTO[]>();
    for (const ev of events) {
      const key = toDateKey(new Date(ev.startAt));
      const list = map.get(key) ?? [];
      list.push(ev);
      map.set(key, list);
    }
    return map;
  }, [events]);

  const externalEventsByDay = useMemo(() => {
    const map = new Map<string, ExchangeExternalEventDTO[]>();
    for (const ext of externalEvents) {
      if (ext.isCancelled) continue;
      const key = toDateKey(new Date(ext.startAt));
      const list = map.get(key) ?? [];
      list.push(ext);
      map.set(key, list);
    }
    return map;
  }, [externalEvents]);

  const monthDays = useMemo(() => buildMonthGrid(anchorDate), [anchorDate]);

  const weekDays = useMemo(() => {
    const start = startOfIsoWeek(anchorDate);
    return Array.from({ length: 7 }, (_, idx) => {
      return new Date(start.getFullYear(), start.getMonth(), start.getDate() + idx);
    });
  }, [anchorDate]);

  const agendaGroups = useMemo(() => {
    type AgendaEntry =
      | { kind: "lsm"; startMs: number; ev: CalendarEventDTO }
      | { kind: "outlook"; startMs: number; ext: ExchangeExternalEventDTO };
    const groups: Array<{ dateKey: string; date: Date; items: AgendaEntry[] }> = [];
    const byKey = new Map<string, AgendaEntry[]>();
    for (const ev of events) {
      const d = new Date(ev.startAt);
      const key = toDateKey(d);
      const list = byKey.get(key) ?? [];
      list.push({ kind: "lsm", startMs: d.getTime(), ev });
      byKey.set(key, list);
    }
    for (const ext of externalEvents) {
      if (ext.isCancelled) continue;
      const d = new Date(ext.startAt);
      const key = toDateKey(d);
      const list = byKey.get(key) ?? [];
      list.push({ kind: "outlook", startMs: d.getTime(), ext });
      byKey.set(key, list);
    }
    for (const [dateKey, items] of byKey.entries()) {
      items.sort((a, b) => a.startMs - b.startMs);
      const [y, m, d] = dateKey.split("-").map(Number);
      groups.push({
        dateKey,
        date: new Date(y!, m! - 1, d!),
        items,
      });
    }
    groups.sort((a, b) => a.date.getTime() - b.date.getTime());
    return groups;
  }, [events, externalEvents]);

  const headerTitle = useMemo(() => {
    if (viewMode === "assistant") {
      return `Помощник по планированию — ${anchorDate.toLocaleDateString("ru-RU", {
        day: "numeric",
        month: "long",
        year: "numeric",
      })}`;
    }
    if (viewMode === "week") {
      const first = weekDays[0]!;
      const last = weekDays[6]!;
      const sameMonth = first.getMonth() === last.getMonth();
      if (sameMonth) {
        return `${first.getDate()}–${last.getDate()} ${MONTH_NAMES_NOMINATIVE[first.getMonth()]} ${first.getFullYear()}`;
      }
      return `${first.getDate()} ${first.toLocaleDateString("ru-RU", { month: "short" })} – ${last.getDate()} ${last.toLocaleDateString("ru-RU", { month: "short" })} ${last.getFullYear()}`;
    }
    return `${MONTH_NAMES_NOMINATIVE[anchorDate.getMonth()]} ${anchorDate.getFullYear()}`;
  }, [anchorDate, viewMode, weekDays]);

  function handleNavigate(direction: -1 | 1) {
    if (viewMode === "assistant") {
      onAnchorDateChange(
        new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + direction),
      );
    } else if (viewMode === "week") {
      onAnchorDateChange(
        new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + direction * 7),
      );
    } else if (viewMode === "agenda") {
      onAnchorDateChange(
        new Date(anchorDate.getFullYear(), anchorDate.getMonth(), anchorDate.getDate() + direction * 14),
      );
    } else {
      onAnchorDateChange(new Date(anchorDate.getFullYear(), anchorDate.getMonth() + direction, 1));
    }
  }

  const now = new Date();
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  return (
    <div data-testid="calendar-panel" className="flex flex-1 min-h-0 flex-col bg-[#0e1621]">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] bg-[#17212b] px-4 py-3 shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1 rounded-xl border border-white/[0.08] bg-[#0e1621] p-0.5">
            <button
              type="button"
              data-testid="calendar-prev-btn"
              onClick={() => handleNavigate(-1)}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
              aria-label="Назад"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              data-testid="calendar-today-btn"
              onClick={() => onAnchorDateChange(new Date())}
              className="rounded-lg px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-white/[0.08] transition"
            >
              Сегодня
            </button>
            <button
              type="button"
              data-testid="calendar-next-btn"
              onClick={() => handleNavigate(1)}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
              aria-label="Вперёд"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <h1
            data-testid="calendar-header-title"
            className="text-sm sm:text-base font-semibold text-white"
          >
            {headerTitle}
          </h1>

          {loading && <Loader2 className="h-4 w-4 animate-spin text-sky-400" />}
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-xl border border-white/[0.08] bg-[#0e1621] p-0.5 text-xs font-medium">
            {(
              [
                { id: "month", label: "Месяц", icon: CalendarIcon },
                { id: "week", label: "Неделя", icon: Clock },
                { id: "agenda", label: "Список", icon: List },
                { id: "assistant", label: "Помощник", icon: LayoutGrid },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                data-testid={`calendar-view-${id}`}
                onClick={() => onViewModeChange(id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 transition ${
                  viewMode === id
                    ? "bg-[#2b5278] text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{label}</span>
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="calendar-exchange-settings-btn"
            onClick={onOpenExchangeSettings}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition ${
              exchangeAccount?.status === "connected"
                ? "border-cyan-500/35 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25"
                : "border-white/10 bg-[#242f3d] text-slate-200 hover:bg-[#2c394a]"
            }`}
          >
            <Server className="h-3.5 w-3.5 text-cyan-400" />
            <span className="hidden md:inline">
              {exchangeAccount?.status === "connected" ? "Outlook / Exchange" : "Подключить Outlook"}
            </span>
            {exchangeAccount?.status === "connected" && (
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
            )}
          </button>

          {exchangeAccount?.status === "connected" && (
            <button
              type="button"
              data-testid="calendar-exchange-sync-btn"
              disabled={exchangeSyncing}
              onClick={onSyncExchangeCalendar}
              title="Синхронизировать календарь с Exchange"
              className="rounded-xl border border-white/10 bg-[#242f3d] p-1.5 text-slate-200 hover:bg-[#2c394a] disabled:opacity-50 transition"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${exchangeSyncing ? "animate-spin text-cyan-400" : ""}`} />
            </button>
          )}

          <button
            type="button"
            data-testid="calendar-toolbar-new-btn"
            onClick={() => onCreateMeetingAt()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
          >
            <Plus className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Новая встреча</span>
          </button>
        </div>
      </div>

      {/* Main Content + Right Details Panel */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        <div className="flex flex-1 min-w-0 flex-col overflow-hidden">
          {/* MONTH VIEW */}
          {viewMode === "month" && (
            <div data-testid="calendar-month-grid" className="lsm-scroll flex flex-1 min-h-0 flex-col overflow-x-auto">
              <div className="flex flex-1 min-h-0 min-w-[680px] flex-col">
                <div className="grid grid-cols-7 border-b border-white/[0.06] bg-[#131c26] text-center text-[11px] font-semibold uppercase tracking-wider text-slate-400 shrink-0">
                  {WEEKDAY_HEADERS.map((wd, i) => (
                    <div
                      key={wd}
                      className={`py-2 ${i >= 5 ? "text-slate-400" : ""}`}
                    >
                      {wd}
                    </div>
                  ))}
                </div>
                <div className="lsm-scroll grid flex-1 min-h-0 grid-cols-7 grid-rows-6 divide-x divide-y divide-white/[0.05] overflow-y-auto">
                {monthDays.map((day) => {
                  const key = toDateKey(day);
                  const inMonth = day.getMonth() === anchorDate.getMonth();
                  const isToday = key === todayKey;
                  const dayEvents = eventsByDay.get(key) ?? [];
                  const dayExternal = externalEventsByDay.get(key) ?? [];
                  const combined = [
                    ...dayEvents.map((ev) => ({ kind: "lsm" as const, startMs: Date.parse(ev.startAt), ev })),
                    ...dayExternal.map((ext) => ({
                      kind: "outlook" as const,
                      startMs: Date.parse(ext.startAt),
                      ext,
                    })),
                  ].sort((a, b) => a.startMs - b.startMs);
                  const visibleItems = combined.slice(0, 3);
                  const overflowCount = combined.length - visibleItems.length;

                  return (
                    <div
                      key={key}
                      data-testid={`calendar-day-${key}`}
                      onClick={() => {
                        const slot = new Date(
                          day.getFullYear(),
                          day.getMonth(),
                          day.getDate(),
                          10,
                          0,
                          0,
                        );
                        onCreateMeetingAt(slot);
                      }}
                      className={`group flex min-h-[104px] flex-col p-1.5 transition cursor-pointer ${
                        inMonth
                          ? "bg-[#0e1621] hover:bg-[#131e2c]"
                          : "bg-[#0a1018]/80 hover:bg-[#111a26]"
                      }`}
                    >
                      <div className="mb-1 flex items-center justify-between px-0.5">
                        <span
                          className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${
                            isToday
                              ? "bg-[#3390ec] text-white font-semibold shadow-sm"
                              : inMonth
                                ? "text-slate-200"
                                : "text-slate-600"
                          }`}
                        >
                          {day.getDate()}
                        </span>
                        <span className="opacity-0 group-hover:opacity-100 rounded p-0.5 text-slate-400 hover:text-sky-300 transition">
                          <Plus className="h-3 w-3" />
                        </span>
                      </div>

                      <div className="space-y-1 flex-1 min-h-0 overflow-hidden">
                        {visibleItems.map((item) => {
                          if (item.kind === "outlook") {
                            const ext = item.ext;
                            const start = new Date(ext.startAt);
                            const isSelected = selectedExternalEvent?.id === ext.id;
                            return (
                              <button
                                key={`ext-${ext.id}`}
                                type="button"
                                data-testid={`calendar-external-event-${ext.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectExternalEvent(ext);
                                }}
                                title={`Outlook: ${formatTimeHM(start)} ${ext.subject}`}
                                className={`flex w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-[11px] transition truncate ${
                                  isSelected
                                    ? "bg-cyan-600 text-white ring-1 ring-cyan-300"
                                    : "bg-cyan-500/18 text-cyan-100 hover:bg-cyan-500/30 border border-cyan-500/35"
                                }`}
                              >
                                <span className="shrink-0 font-mono text-[10px] opacity-80">
                                  {formatTimeHM(start)}
                                </span>
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {ext.subject}
                                </span>
                              </button>
                            );
                          }

                          const ev = item.ev;
                          const start = new Date(ev.startAt);
                          const isSelected = selectedEvent?.occurrenceId === ev.occurrenceId;
                          return (
                            <button
                              key={ev.occurrenceId}
                              type="button"
                              data-testid={`calendar-event-${ev.meetingId}`}
                              data-occurrence-id={ev.occurrenceId}
                              data-occurrence-index={ev.occurrenceIndex}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectEvent(ev);
                              }}
                              className={`flex w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-[11px] transition truncate ${
                                isSelected
                                  ? "bg-[#3390ec] text-white ring-1 ring-sky-300"
                                  : ev.isModifiedOccurrence
                                    ? "bg-amber-500/20 text-amber-100 hover:bg-amber-500/30 border border-amber-500/35"
                                    : ev.meeting.isOrganizer
                                      ? "bg-sky-500/20 text-sky-100 hover:bg-sky-500/30 border border-sky-500/30"
                                      : ev.meeting.isParticipant
                                        ? "bg-emerald-500/18 text-emerald-100 hover:bg-emerald-500/28 border border-emerald-500/30"
                                        : "bg-[#242f3d] text-slate-200 hover:bg-[#2c394a] border border-white/[0.06]"
                              }`}
                              title={`${formatTimeHM(start)} ${ev.effectiveTitle}${ev.isModifiedOccurrence ? " (перенесена)" : ""}`}
                            >
                              <span className="shrink-0 font-mono text-[10px] opacity-80">
                                {formatTimeHM(start)}
                              </span>
                              <span className="min-w-0 flex-1 truncate font-medium">
                                {ev.effectiveTitle}
                              </span>
                              {ev.isModifiedOccurrence && (
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-300" />
                              )}
                              {ev.isRecurring && (
                                <Repeat className="h-2.5 w-2.5 shrink-0 opacity-75" />
                              )}
                            </button>
                          );
                        })}
                        {overflowCount > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onAnchorDateChange(day);
                              onViewModeChange("agenda");
                            }}
                            className="w-full rounded px-1.5 py-0.5 text-left text-[10px] font-medium text-sky-400 hover:bg-sky-500/10"
                          >
                            +{overflowCount} ещё
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              </div>
            </div>
          )}

          {/* WEEK VIEW */}
          {viewMode === "week" && (
            <div data-testid="calendar-week-grid" className="lsm-scroll flex flex-1 min-h-0 flex-col overflow-x-auto">
              <div className="flex flex-1 min-h-0 min-w-[700px] flex-col">
                {/* Day headers */}
              <div className="grid grid-cols-[56px_repeat(7,minmax(0,1fr))] border-b border-white/[0.06] bg-[#131c26] shrink-0">
                <div className="border-r border-white/[0.06]" />
                {weekDays.map((day, idx) => {
                  const key = toDateKey(day);
                  const isToday = key === todayKey;
                  return (
                    <div
                      key={key}
                      className={`border-r border-white/[0.05] px-2 py-2 text-center ${
                        isToday ? "bg-sky-500/10" : ""
                      }`}
                    >
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {WEEKDAY_HEADERS[idx]}
                      </div>
                      <div
                        className={`mx-auto mt-0.5 flex h-7 w-7 items-center justify-center rounded-full text-sm font-semibold ${
                          isToday ? "bg-[#3390ec] text-white" : "text-slate-100"
                        }`}
                      >
                        {day.getDate()}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Scrollable hourly grid */}
              <div ref={weekScrollRef} className="lsm-scroll flex-1 overflow-y-auto">
                <div className="relative grid grid-cols-[56px_repeat(7,minmax(0,1fr))] min-h-[1344px]">
                  {/* Time gutter */}
                  <div className="border-r border-white/[0.06] bg-[#111923]">
                    {Array.from({ length: 24 }, (_, hour) => (
                      <div
                        key={hour}
                        className="h-14 border-b border-white/[0.04] pr-2 pt-1 text-right font-mono text-[10px] text-slate-500"
                      >
                        {String(hour).padStart(2, "0")}:00
                      </div>
                    ))}
                  </div>

                  {/* 7 day columns */}
                  {weekDays.map((day) => {
                    const key = toDateKey(day);
                    const isToday = key === todayKey;
                    const dayEvents = eventsByDay.get(key) ?? [];

                    return (
                      <div
                        key={key}
                        className={`relative border-r border-white/[0.05] ${
                          isToday ? "bg-sky-500/[0.03]" : ""
                        }`}
                      >
                        {/* Clickable hour slots */}
                        {Array.from({ length: 24 }, (_, hour) => (
                          <div
                            key={hour}
                            onClick={() => {
                              const slot = new Date(
                                day.getFullYear(),
                                day.getMonth(),
                                day.getDate(),
                                hour,
                                0,
                                0,
                              );
                              onCreateMeetingAt(slot);
                            }}
                            className="h-14 border-b border-white/[0.04] hover:bg-sky-500/[0.06] cursor-pointer transition"
                          />
                        ))}

                        {/* Current time line */}
                        {isToday && (
                          <div
                            style={{ top: `${(nowMinutes / 60) * 56}px` }}
                            className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
                          >
                            <span className="-ml-1 h-2 w-2 rounded-full bg-rose-500" />
                            <div className="h-[1.5px] flex-1 bg-rose-500/80" />
                          </div>
                        )}

                        {/* Positioned events (LSM + Outlook) */}
                        {(() => {
                          const dayExt = externalEventsByDay.get(key) ?? [];
                          const allBlocks = [
                            ...dayEvents.map((ev) => {
                              const s = new Date(ev.startAt);
                              const startMin = s.getHours() * 60 + s.getMinutes();
                              const dur = Math.max(20, ev.effectiveDurationMinutes || 60);
                              return { kind: "lsm" as const, id: ev.occurrenceId, startMin, dur, ev };
                            }),
                            ...dayExt.map((ext) => {
                              const s = new Date(ext.startAt);
                              const e = new Date(ext.endAt);
                              const startMin = s.getHours() * 60 + s.getMinutes();
                              const dur = Math.max(
                                20,
                                Math.round((e.getTime() - s.getTime()) / 60_000) || 60,
                              );
                              return { kind: "outlook" as const, id: `ext-${ext.id}`, startMin, dur, ext };
                            }),
                          ];

                          return allBlocks.map((blk, blkIdx) => {
                            const topPx = (blk.startMin / 60) * 56;
                            const heightPx = Math.max(26, (blk.dur / 60) * 56 - 2);
                            const overlapping = allBlocks.filter(
                              (o) => o.startMin < blk.startMin + blk.dur && o.startMin + o.dur > blk.startMin,
                            );
                            const colCount = Math.max(1, overlapping.length);
                            const colPos = Math.max(
                              0,
                              overlapping.findIndex((o) => o.id === blk.id),
                            );
                            const widthPct = 100 / colCount;
                            const leftPct = colPos * widthPct;

                            if (blk.kind === "outlook") {
                              const ext = blk.ext;
                              const start = new Date(ext.startAt);
                              const isSelected = selectedExternalEvent?.id === ext.id;
                              return (
                                <button
                                  key={`${blk.id}-${blkIdx}`}
                                  type="button"
                                  data-testid={`calendar-week-external-${ext.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onSelectExternalEvent(ext);
                                  }}
                                  style={{
                                    top: `${topPx}px`,
                                    height: `${heightPx}px`,
                                    left: `calc(${leftPct}% + 2px)`,
                                    width: `calc(${widthPct}% - 4px)`,
                                  }}
                                  className={`absolute z-20 overflow-hidden rounded-lg border px-1.5 py-1 text-left transition ${
                                    isSelected
                                      ? "border-cyan-300 bg-cyan-600 text-white shadow-lg"
                                      : "border-cyan-400/45 bg-cyan-500/20 text-cyan-50 hover:bg-cyan-500/30"
                                  }`}
                                >
                                  <div className="flex items-center gap-1 text-[10px] font-mono opacity-85">
                                    <span>{formatTimeHM(start)}</span>
                                    <span className="rounded bg-black/25 px-1 text-[8px]">Outlook</span>
                                  </div>
                                  <div className="truncate text-[11px] font-semibold leading-tight">
                                    {ext.subject}
                                  </div>
                                </button>
                              );
                            }

                            const ev = blk.ev;
                            const start = new Date(ev.startAt);
                            const isSelected = selectedEvent?.occurrenceId === ev.occurrenceId;
                            return (
                              <button
                                key={`${ev.occurrenceId}-${blkIdx}`}
                                type="button"
                                data-testid={`calendar-week-event-${ev.meetingId}`}
                                data-occurrence-id={ev.occurrenceId}
                                data-occurrence-index={ev.occurrenceIndex}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectEvent(ev);
                                }}
                                style={{
                                  top: `${topPx}px`,
                                  height: `${heightPx}px`,
                                  left: `calc(${leftPct}% + 2px)`,
                                  width: `calc(${widthPct}% - 4px)`,
                                }}
                                className={`absolute z-20 overflow-hidden rounded-lg border px-1.5 py-1 text-left transition ${
                                  isSelected
                                    ? "border-sky-300 bg-[#3390ec] text-white shadow-lg"
                                    : ev.isModifiedOccurrence
                                      ? "border-amber-400/50 bg-amber-500/25 text-amber-50 hover:bg-amber-500/35"
                                      : ev.meeting.isOrganizer
                                        ? "border-sky-400/40 bg-sky-500/25 text-sky-50 hover:bg-sky-500/35"
                                        : "border-emerald-400/35 bg-emerald-500/20 text-emerald-50 hover:bg-emerald-500/30"
                                }`}
                              >
                                <div className="flex items-center gap-1 text-[10px] font-mono opacity-85">
                                  <span>{formatTimeHM(start)}</span>
                                  {ev.isRecurring && <Repeat className="h-2.5 w-2.5 shrink-0" />}
                                </div>
                                <div className="truncate text-[11px] font-semibold leading-tight">
                                  {ev.effectiveTitle}
                                </div>
                              </button>
                            );
                          });
                        })()}
                      </div>
                    );
                  })}
                </div>
              </div>
              </div>
            </div>
          )}

          {/* AGENDA / LIST VIEW */}
          {viewMode === "agenda" && (
            <div
              data-testid="calendar-agenda-list"
              className="lsm-scroll flex-1 overflow-y-auto p-4 sm:p-6 space-y-5"
            >
              {agendaGroups.length === 0 ? (
                <div className="mx-auto max-w-md rounded-2xl border border-white/[0.06] bg-[#17212b]/80 p-8 text-center space-y-3">
                  <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-500/15 text-sky-400">
                    <CalendarIcon className="h-6 w-6" />
                  </div>
                  <h3 className="text-sm font-semibold text-white">Нет запланированных встреч</h3>
                  <p className="text-xs text-slate-400">
                    Создайте первую встречу с расписанием, участниками и правилами доступа к записи
                    и транскрибации.
                  </p>
                  <button
                    type="button"
                    onClick={() => onCreateMeetingAt()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-4 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Запланировать встречу
                  </button>
                </div>
              ) : (
                agendaGroups.map((group) => {
                  const isToday = group.dateKey === todayKey;
                  return (
                    <div key={group.dateKey} className="space-y-2.5">
                      <div className="flex items-center gap-2.5">
                        <span
                          className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                            isToday
                              ? "bg-[#3390ec] text-white"
                              : "border border-white/[0.08] bg-[#17212b] text-slate-200"
                          }`}
                        >
                          {group.date.toLocaleDateString("ru-RU", {
                            weekday: "short",
                            day: "2-digit",
                            month: "long",
                          })}
                        </span>
                        {isToday && (
                          <span className="text-[11px] font-medium text-sky-400">Сегодня</span>
                        )}
                      </div>

                      <div className="space-y-2">
                        {group.items.map((item) => {
                          if (item.kind === "outlook") {
                            const ext = item.ext;
                            const start = new Date(ext.startAt);
                            const end = new Date(ext.endAt);
                            const isSelected = selectedExternalEvent?.id === ext.id;
                            return (
                              <div
                                key={`ext-${ext.id}`}
                                data-testid={`calendar-agenda-external-${ext.id}`}
                                onClick={() => onSelectExternalEvent(ext)}
                                className={`cursor-pointer rounded-2xl border p-4 transition ${
                                  isSelected
                                    ? "border-cyan-400/60 bg-cyan-950/50"
                                    : "border-cyan-500/25 bg-[#13222e] hover:border-cyan-400/45"
                                }`}
                              >
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="min-w-0 flex-1 space-y-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="font-mono text-xs font-semibold text-cyan-300">
                                        {formatTimeHM(start)} – {formatTimeHM(end)}
                                      </span>
                                      <span className="text-sm font-semibold text-white">
                                        {ext.subject}
                                      </span>
                                      <span className="rounded-full border border-cyan-500/35 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold text-cyan-200">
                                        Outlook / Exchange
                                      </span>
                                    </div>
                                    {ext.location && (
                                      <div className="inline-flex items-center gap-1 text-xs text-slate-300">
                                        <MapPin className="h-3 w-3 text-cyan-400" />
                                        <span className="truncate">{ext.location}</span>
                                      </div>
                                    )}
                                    {ext.bodyPreview && (
                                      <p className="line-clamp-2 text-xs text-slate-400">
                                        {ext.bodyPreview}
                                      </p>
                                    )}
                                  </div>
                                </div>
                              </div>
                            );
                          }

                          const ev = item.ev;
                          const start = new Date(ev.startAt);
                          const end = new Date(ev.endAt);
                          const isSelected = selectedEvent?.occurrenceId === ev.occurrenceId;
                          return (
                            <div
                              key={ev.occurrenceId}
                              data-testid={`calendar-agenda-event-${ev.meetingId}`}
                              data-occurrence-id={ev.occurrenceId}
                              data-occurrence-index={ev.occurrenceIndex}
                              onClick={() => onSelectEvent(ev)}
                              className={`cursor-pointer rounded-2xl border p-4 transition ${
                                isSelected
                                  ? "border-sky-400/60 bg-[#1e344b]"
                                  : "border-white/[0.06] bg-[#17212b] hover:border-white/[0.14] hover:bg-[#1b2734]"
                              }`}
                            >
                              <div className="flex flex-wrap items-start justify-between gap-3">
                                <div className="min-w-0 flex-1 space-y-1.5">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="font-mono text-xs font-semibold text-sky-300">
                                      {formatTimeHM(start)} – {formatTimeHM(end)}
                                    </span>
                                    <span className="text-sm font-semibold text-white">
                                      {ev.effectiveTitle}
                                    </span>
                                    {ev.isModifiedOccurrence && (
                                      <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-200">
                                        Перенесена
                                      </span>
                                    )}
                                    {ev.isRecurring && (
                                      <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-medium text-sky-300">
                                        <Repeat className="h-2.5 w-2.5" />
                                        {formatRecurrenceSummary(
                                          ev.meeting.recurrence,
                                          ev.meeting.scheduledAt,
                                        )}
                                      </span>
                                    )}
                                  </div>

                                  {ev.effectiveDescription && (
                                    <p className="line-clamp-2 text-xs text-slate-300">
                                      {ev.effectiveDescription}
                                    </p>
                                  )}

                                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400 pt-0.5">
                                    <span className="inline-flex items-center gap-1">
                                      <Users className="h-3 w-3 text-slate-400" />
                                      {Math.max(1, ev.meeting.participants.length)} уч.
                                    </span>
                                    <span className="inline-flex items-center gap-1">
                                      {ev.meeting.allowExternalGuests ? (
                                        <>
                                          <Globe className="h-3 w-3 text-emerald-400" />
                                          {ev.meeting.lobbyEnabled
                                            ? "Внешние (лобби)"
                                            : "Внешние разрешены"}
                                        </>
                                      ) : (
                                        <>
                                          <Lock className="h-3 w-3 text-amber-400" />
                                          Только сотрудники
                                        </>
                                      )}
                                    </span>
                                    <span className="inline-flex items-center gap-1">
                                      <Film className="h-3 w-3 text-sky-400" />
                                      Запись: {ACCESS_POLICY_LABELS_RU[ev.meeting.recordingAccess]}
                                    </span>
                                    <span className="inline-flex items-center gap-1">
                                      <FileText className="h-3 w-3 text-violet-400" />
                                      Транскрипт:{" "}
                                      {ACCESS_POLICY_LABELS_RU[ev.meeting.transcriptAccess]}
                                    </span>
                                  </div>
                                </div>

                                <div className="flex items-center gap-2 shrink-0">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onJoinMeeting(ev.meeting);
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#2b82da] transition"
                                  >
                                    <Video className="h-3.5 w-3.5" />
                                    Войти
                                  </button>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onCopyLink(ev.meeting);
                                    }}
                                    className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-[#242f3d] px-2.5 py-1.5 text-xs text-slate-200 hover:bg-[#2e3c4e] transition"
                                  >
                                    {copiedMeetingId === ev.meeting.id ? (
                                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                                    ) : (
                                      <Copy className="h-3.5 w-3.5" />
                                    )}
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* SCHEDULING ASSISTANT VIEW */}
          {viewMode === "assistant" && (
            <div className="lsm-scroll flex flex-1 min-h-0 flex-col overflow-y-auto">
              <SchedulingAssistant
                token={token}
                users={users}
                availableTags={availableTags}
                currentUserId={currentUserId}
                dateStr={toDateKey(anchorDate)}
                timeStr={assistantTimeStr}
                durationMinutes={assistantDuration}
                timezone={browserTz}
                participantIds={assistantParticipantIds}
                extraEmails={assistantExtraEmails}
                onChangeExtraEmails={setAssistantExtraEmails}
                onChangeParticipants={setAssistantParticipantIds}
                onChangeDate={(nextDateStr) => {
                  const parts = nextDateStr.split("-").map(Number);
                  if (parts.length === 3 && parts.every(Number.isFinite)) {
                    onAnchorDateChange(new Date(parts[0]!, parts[1]! - 1, parts[2]!));
                  }
                }}
                onChangeTime={setAssistantTimeStr}
                onChangeDuration={setAssistantDuration}
                exchangeConnected={exchangeAccount?.status === "connected"}
                mode="standalone"
                onCreateMeetingFromSlot={() => {
                  const dt =
                    parseDateInTimezone(toDateKey(anchorDate), assistantTimeStr, browserTz) ??
                    anchorDate;
                  if (onCreateMeetingFromAssistant) {
                    onCreateMeetingFromAssistant({
                      startDate: dt,
                      durationMinutes: assistantDuration,
                      participantIds: assistantParticipantIds,
                      externalAttendeeEmails: assistantExtraEmails,
                    });
                  } else {
                    onCreateMeetingAt(dt);
                  }
                }}
              />
            </div>
          )}
        </div>

        {/* Selected Meeting Details Panel */}
        {selectedEvent && (
          <aside
            data-testid="calendar-event-detail"
            className="flex w-full max-w-[336px] shrink-0 flex-col border-l border-white/[0.06] bg-[#141e29] shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-sky-400">
                  <CalendarIcon className="h-3.5 w-3.5" />
                  <span>{selectedEvent.isScheduled ? "Запланированная встреча" : "Мгновенная встреча"}</span>
                  {selectedEvent.isModifiedOccurrence && (
                    <span
                      data-testid="calendar-event-modified-badge"
                      className="rounded-full border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-200"
                    >
                      Перенесена
                    </span>
                  )}
                </div>
                <h2 className="mt-1 text-base font-semibold text-white break-words">
                  {selectedEvent.effectiveTitle}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onSelectEvent(null)}
                aria-label="Закрыть детали"
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="lsm-scroll flex-1 overflow-y-auto p-4 space-y-4">
              {/* Primary CTA */}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="calendar-detail-join-btn"
                  onClick={() => onJoinMeeting(selectedEvent.meeting)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#3390ec] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#2b82da] transition"
                >
                  <Video className="h-4 w-4" />
                  Войти в ВКС
                </button>
                <button
                  type="button"
                  data-testid="calendar-detail-copy-btn"
                  onClick={() => onCopyLink(selectedEvent.meeting)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-[#2e3c4e] transition"
                >
                  {copiedMeetingId === selectedEvent.meeting.id ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedMeetingId === selectedEvent.meeting.id
                    ? "Скопировано"
                    : selectedEvent.meeting.allowExternalGuests
                      ? "Ссылка"
                      : "Ссылка (внутр.)"}
                </button>
              </div>

              {/* Outlook .ics & Exchange Sync */}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-testid="calendar-detail-ics-btn"
                  onClick={() => onDownloadIcs(selectedEvent.meeting)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#1c2836] px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-[#243243] transition"
                >
                  <Download className="h-3.5 w-3.5 text-sky-400" />
                  В Outlook (.ics)
                </button>

                {selectedEvent.meeting.exchangeSynced ? (
                  <span
                    data-testid="calendar-detail-exchange-synced-badge"
                    className="inline-flex items-center gap-1 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] font-medium text-emerald-300"
                  >
                    <Check className="h-3 w-3" />
                    В Exchange
                  </span>
                ) : exchangeAccount?.status === "connected" ? (
                  <button
                    type="button"
                    data-testid="calendar-detail-push-exchange-btn"
                    disabled={syncingMeetingId === selectedEvent.meeting.id}
                    onClick={() => onSyncMeetingToExchange(selectedEvent.meeting)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-cyan-500/35 bg-cyan-500/15 px-2.5 py-1.5 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/25 disabled:opacity-50 transition"
                  >
                    {syncingMeetingId === selectedEvent.meeting.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Server className="h-3 w-3" />
                    )}
                    Отправить в Exchange
                  </button>
                ) : null}
              </div>

              {/* Date / Time / Recurrence */}
              <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3 space-y-2 text-xs">
                <div className="flex items-start gap-2.5 text-slate-200">
                  <Clock className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                  <div>
                    <div className="font-medium">
                      {new Date(selectedEvent.startAt).toLocaleDateString("ru-RU", {
                        weekday: "long",
                        day: "2-digit",
                        month: "long",
                        year: "numeric",
                      })}
                    </div>
                    <div className="text-slate-400">
                      {new Date(selectedEvent.startAt).toLocaleTimeString("ru-RU", {
                        hour: "2-digit",
                        minute: "2-digit",
                        timeZone: selectedEvent.meeting.timezone,
                      })}{" "}
                      –{" "}
                      {new Date(selectedEvent.endAt).toLocaleTimeString("ru-RU", {
                        hour: "2-digit",
                        minute: "2-digit",
                        timeZone: selectedEvent.meeting.timezone,
                      })}{" "}
                      ({formatDurationRu(selectedEvent.effectiveDurationMinutes)}) •{" "}
                      {selectedEvent.meeting.timezone}
                    </div>
                    {selectedEvent.isModifiedOccurrence && (
                      <div className="mt-1 text-[11px] text-amber-300/90">
                        Исходное время в серии:{" "}
                        {new Date(selectedEvent.originalStartAt).toLocaleString("ru-RU", {
                          day: "2-digit",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {selectedEvent.meeting.recurrence &&
                  selectedEvent.meeting.recurrence.frequency !== "none" && (
                    <div className="flex items-center gap-2.5 text-sky-300 border-t border-white/[0.06] pt-2">
                      <Repeat className="h-4 w-4 shrink-0" />
                      <span>
                        {formatRecurrenceSummary(
                          selectedEvent.meeting.recurrence,
                          selectedEvent.meeting.scheduledAt,
                        )}
                      </span>
                    </div>
                  )}
              </div>

              {/* Description */}
              {selectedEvent.effectiveDescription && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Описание
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3 text-xs leading-relaxed text-slate-200 whitespace-pre-wrap">
                    {selectedEvent.effectiveDescription}
                  </div>
                </div>
              )}

              {/* My RSVP */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Ваш статус участия
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { status: "accepted", label: "Пойду", icon: Check },
                      { status: "tentative", label: "Возможно", icon: HelpCircle },
                      { status: "declined", label: "Не смогу", icon: XCircle },
                    ] as const
                  ).map(({ status, label, icon: Icon }) => {
                    const active = selectedEvent.meeting.myRsvpStatus === status;
                    const busy = rsvpBusyMeetingId === selectedEvent.meeting.id;
                    return (
                      <button
                        key={status}
                        type="button"
                        data-testid={`calendar-rsvp-${status}`}
                        disabled={busy}
                        onClick={() => void onUpdateRsvp(selectedEvent.meeting.id, status)}
                        className={`inline-flex items-center justify-center gap-1 rounded-xl border py-1.5 text-[11px] font-medium transition ${
                          active
                            ? RSVP_META[status].badgeClass
                            : "border-white/[0.08] bg-[#0e1621]/75 text-slate-300 hover:bg-[#202d3b]"
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* External guests & Artifact Access Policies */}
              <div className="space-y-2 rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3 text-xs">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Доступ и безопасность
                </div>

                <div className="flex items-start gap-2.5">
                  {selectedEvent.meeting.allowExternalGuests ? (
                    <Globe className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                  ) : (
                    <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  )}
                  <div>
                    <div className="font-medium text-slate-100">
                      {selectedEvent.meeting.allowExternalGuests
                        ? selectedEvent.meeting.lobbyEnabled
                          ? "Внешние участники через комнату ожидания"
                          : "Внешние участники разрешены по ссылке"
                        : "Внешние участники отключены"}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      Код комнаты: <span className="font-mono">{selectedEvent.meeting.inviteSlug}</span>
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-2.5 border-t border-white/[0.05] pt-2">
                  <Film className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
                  <div className="min-w-0">
                    <div className="text-slate-200">
                      <span className="text-slate-400">Запись: </span>
                      <span className="font-medium">
                        {ACCESS_POLICY_LABELS_RU[selectedEvent.meeting.recordingAccess]}
                      </span>
                    </div>
                    {selectedEvent.meeting.recordingAccess === "selected_users" &&
                      selectedEvent.meeting.recordingAccessUsers.length > 0 && (
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {selectedEvent.meeting.recordingAccessUsers
                            .map((u) => u.displayName)
                            .join(", ")}
                        </div>
                      )}
                  </div>
                </div>

                <div className="flex items-start gap-2.5 border-t border-white/[0.05] pt-2">
                  <FileText className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" />
                  <div className="min-w-0">
                    <div className="text-slate-200">
                      <span className="text-slate-400">Транскрибация: </span>
                      <span className="font-medium">
                        {ACCESS_POLICY_LABELS_RU[selectedEvent.meeting.transcriptAccess]}
                      </span>
                    </div>
                    {selectedEvent.meeting.transcriptAccess === "selected_users" &&
                      selectedEvent.meeting.transcriptAccessUsers.length > 0 && (
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {selectedEvent.meeting.transcriptAccessUsers
                            .map((u) => u.displayName)
                            .join(", ")}
                        </div>
                      )}
                  </div>
                </div>
              </div>

              {/* Participants */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <span>
                    Участники (
                    {selectedEvent.meeting.participants.length +
                      (selectedEvent.meeting.externalAttendeeEmails?.length ?? 0)}
                    )
                  </span>
                </div>
                <div className="space-y-1.5">
                  {selectedEvent.meeting.participants.length === 0 &&
                  (selectedEvent.meeting.externalAttendeeEmails?.length ?? 0) === 0 ? (
                    <div className="text-xs text-slate-500">
                      Организатор: {selectedEvent.meeting.organizerName || "Сотрудник"}
                    </div>
                  ) : (
                    <>
                      {selectedEvent.meeting.participants.map((p) => (
                        <div
                          key={p.userId}
                          className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.05] bg-[#0e1621]/60 px-2.5 py-2"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <div
                              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[10px] font-semibold text-white ${getAvatarGradient(p.displayName)}`}
                            >
                              {getInitials(p.displayName)}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium text-slate-100">
                                  {p.displayName}
                                </span>
                                {p.role === "organizer" && (
                                  <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-sky-300">
                                    Организатор
                                  </span>
                                )}
                              </div>
                              {p.email && (
                                <div className="truncate text-[10px] text-slate-500">{p.email}</div>
                              )}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium ${RSVP_META[p.rsvpStatus].badgeClass}`}
                          >
                            {RSVP_META[p.rsvpStatus].label}
                          </span>
                        </div>
                      ))}
                      {(selectedEvent.meeting.externalAttendeeEmails ?? []).map((email) => (
                        <div
                          key={email}
                          data-testid={`calendar-detail-external-attendee-${email}`}
                          className="flex items-center justify-between gap-2 rounded-xl border border-cyan-500/20 bg-cyan-950/20 px-2.5 py-2"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <div
                              className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[10px] font-semibold text-white ${getAvatarGradient(email)}`}
                            >
                              {getInitials(email)}
                            </div>
                            <div className="min-w-0">
                              <div className="truncate text-xs font-medium text-cyan-100">
                                {email}
                              </div>
                              <div className="truncate text-[10px] text-slate-400">
                                Приглашён по email (Exchange / Outlook)
                              </div>
                            </div>
                          </div>
                          <span className="shrink-0 rounded-full border border-cyan-500/35 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-medium text-cyan-200">
                            Outlook
                          </span>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              </div>

              {/* Jump to chat / recordings / transcripts */}
              <div className="space-y-1.5 border-t border-white/[0.06] pt-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Материалы встречи
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    data-testid="calendar-detail-open-chat-btn"
                    onClick={() => onOpenMeetingWorkspace(selectedEvent.meeting, "chat")}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-[#17212b] py-2 text-[11px] font-medium text-slate-200 hover:bg-[#202d3b] transition"
                  >
                    <MessageSquare className="h-3.5 w-3.5 text-sky-400" />
                    Чат
                  </button>
                  <button
                    type="button"
                    data-testid="calendar-detail-open-recordings-btn"
                    onClick={() => onOpenMeetingWorkspace(selectedEvent.meeting, "recordings")}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-[#17212b] py-2 text-[11px] font-medium text-slate-200 hover:bg-[#202d3b] transition"
                  >
                    {selectedEvent.meeting.canAccessRecordings ? (
                      <Film className="h-3.5 w-3.5 text-sky-400" />
                    ) : (
                      <Lock className="h-3.5 w-3.5 text-amber-400" />
                    )}
                    Записи
                  </button>
                  <button
                    type="button"
                    data-testid="calendar-detail-open-transcripts-btn"
                    onClick={() => onOpenMeetingWorkspace(selectedEvent.meeting, "transcripts")}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-white/[0.08] bg-[#17212b] py-2 text-[11px] font-medium text-slate-200 hover:bg-[#202d3b] transition"
                  >
                    {selectedEvent.meeting.canAccessTranscript ? (
                      <FileText className="h-3.5 w-3.5 text-violet-400" />
                    ) : (
                      <Lock className="h-3.5 w-3.5 text-amber-400" />
                    )}
                    Текст
                  </button>
                </div>
              </div>
            </div>

            {/* Organizer footer actions */}
            {selectedEvent.meeting.isOrganizer && (
              <div className="border-t border-white/[0.06] bg-[#131c26] p-3 space-y-2">
                {confirmDeleteId === selectedEvent.meeting.id ? (
                  <div className="space-y-2 rounded-xl border border-rose-500/40 bg-rose-950/50 p-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-rose-100">
                        {selectedEvent.isRecurring
                          ? "Отменить только эту встречу или всю серию?"
                          : "Удалить встречу?"}
                      </span>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-lg px-1.5 py-0.5 text-[11px] text-slate-300 hover:bg-white/10"
                      >
                        Отмена
                      </button>
                    </div>

                    {selectedEvent.meeting.exchangeSynced && (
                      <label className="flex items-center gap-2 text-[11px] text-rose-200/90 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          data-testid="calendar-delete-silent-checkbox"
                          checked={deleteSilent}
                          onChange={(e) => setDeleteSilent(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-rose-400/40 bg-[#0e1621] text-rose-500"
                        />
                        <span>Без рассылки писем отмены в Exchange</span>
                      </label>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-1.5 pt-0.5">
                      {selectedEvent.isRecurring && (
                        <button
                          type="button"
                          data-testid="calendar-delete-single-occurrence-btn"
                          disabled={deletingMeetingId === selectedEvent.meeting.id}
                          onClick={() =>
                            void onCancelOccurrence(selectedEvent.meeting.id, {
                              originalStartAt: selectedEvent.originalStartAt,
                              occurrenceIndex: selectedEvent.occurrenceIndex,
                              notifyAttendees: deleteSilent ? "none" : "auto",
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
                        >
                          {deletingMeetingId === selectedEvent.meeting.id && (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          )}
                          Только эту
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="calendar-detail-confirm-delete-btn"
                        disabled={deletingMeetingId === selectedEvent.meeting.id}
                        onClick={() =>
                          void onDeleteMeeting(
                            selectedEvent.meeting.id,
                            deleteSilent ? "none" : "auto",
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                      >
                        {deletingMeetingId === selectedEvent.meeting.id && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        {selectedEvent.isRecurring ? "Всю серию" : "Удалить"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    {selectedEvent.isScheduled && (
                      <button
                        type="button"
                        data-testid="calendar-detail-reschedule-btn"
                        onClick={() => openRescheduleModal(selectedEvent)}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-400/30 bg-amber-500/15 px-2.5 py-2 text-xs font-medium text-amber-100 hover:bg-amber-500/25 transition"
                      >
                        <CalendarClock className="h-3.5 w-3.5 text-amber-300" />
                        Перенести
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="calendar-detail-edit-btn"
                      onClick={() => onEditMeeting(selectedEvent.meeting)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-[#242f3d] px-2.5 py-2 text-xs font-medium text-slate-100 hover:bg-[#2c394a] transition"
                    >
                      <Edit3 className="h-3.5 w-3.5 text-sky-400" />
                      {selectedEvent.isScheduled ? "Настройки" : "Редактировать"}
                    </button>
                    <button
                      type="button"
                      data-testid="calendar-detail-delete-btn"
                      onClick={() => setConfirmDeleteId(selectedEvent.meeting.id)}
                      className="inline-flex items-center justify-center gap-1 rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-xs font-medium text-rose-300 hover:bg-rose-500/20 transition"
                      title="Удалить встречу"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </aside>
        )}

        {/* Selected External Outlook/Exchange Event Details Panel */}
        {!selectedEvent && selectedExternalEvent && (
          <aside
            data-testid="calendar-external-event-detail"
            className="flex w-full max-w-[336px] shrink-0 flex-col border-l border-white/[0.06] bg-[#141e29] shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2 border-b border-white/[0.06] px-4 py-3.5">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-cyan-400">
                  <Server className="h-3.5 w-3.5" />
                  <span>Outlook / Exchange</span>
                </div>
                <h2 className="mt-1 text-base font-semibold text-white break-words">
                  {selectedExternalEvent.subject}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => onSelectExternalEvent(null)}
                aria-label="Закрыть детали"
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="lsm-scroll flex-1 overflow-y-auto p-4 space-y-4 text-xs">
              <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3 space-y-2">
                <div className="flex items-start gap-2.5 text-slate-200">
                  <Clock className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                  <div>
                    <div className="font-medium">
                      {new Date(selectedExternalEvent.startAt).toLocaleDateString("ru-RU", {
                        weekday: "long",
                        day: "2-digit",
                        month: "long",
                        year: "numeric",
                      })}
                    </div>
                    <div className="text-slate-400">
                      {formatTimeHM(new Date(selectedExternalEvent.startAt))} –{" "}
                      {formatTimeHM(new Date(selectedExternalEvent.endAt))}
                    </div>
                  </div>
                </div>

                {selectedExternalEvent.location && (
                  <div className="flex items-start gap-2.5 border-t border-white/[0.06] pt-2 text-slate-200">
                    <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-cyan-400" />
                    <div className="min-w-0 break-all">
                      {/^https?:\/\//i.test(selectedExternalEvent.location.trim()) ? (
                        <a
                          href={selectedExternalEvent.location.trim()}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                        >
                          <span>{selectedExternalEvent.location.trim()}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      ) : (
                        <span>{selectedExternalEvent.location}</span>
                      )}
                    </div>
                  </div>
                )}

                {selectedExternalEvent.organizerName && (
                  <div className="border-t border-white/[0.06] pt-2 text-slate-400">
                    Организатор:{" "}
                    <span className="font-medium text-slate-200">
                      {selectedExternalEvent.organizerName}
                    </span>
                    {selectedExternalEvent.organizerEmail && (
                      <span className="ml-1 text-[11px]">({selectedExternalEvent.organizerEmail})</span>
                    )}
                  </div>
                )}
              </div>

              {selectedExternalEvent.bodyPreview && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Описание из Outlook
                  </div>
                  <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/75 p-3 leading-relaxed text-slate-200 whitespace-pre-wrap">
                    {selectedExternalEvent.bodyPreview}
                  </div>
                </div>
              )}

              {selectedExternalEvent.attendees.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Участники ({selectedExternalEvent.attendees.length})
                  </div>
                  <div className="space-y-1">
                    {selectedExternalEvent.attendees.map((att, idx) => (
                      <div
                        key={`${att.email}-${idx}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.05] bg-[#0e1621]/60 px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium text-slate-100">{att.name || att.email}</div>
                          {att.email && att.name !== att.email && (
                            <div className="truncate text-[10px] text-slate-500">{att.email}</div>
                          )}
                        </div>
                        {att.responseType && (
                          <span className="shrink-0 rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] text-slate-300">
                            {att.responseType}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Reschedule Modal (single occurrence or entire series, with anti-spam Exchange notify) */}
      {rescheduleTarget && (
        <div
          data-testid="calendar-reschedule-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Перенос встречи"
          onClick={(e) => {
            if (e.target === e.currentTarget && !reschedulingMeetingId) {
              setRescheduleTarget(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#060b12]/80 p-4 backdrop-blur-sm"
        >
          <div
            ref={rescheduleModalRef}
            className="animate-lsm-pop w-full max-w-md overflow-hidden rounded-2xl border border-white/10 bg-[#17212b] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/[0.06] bg-[#131c26] px-5 py-3.5">
              <div className="flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
                  <CalendarClock className="h-4 w-4" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-white">Перенести встречу</h3>
                  <p className="truncate max-w-[260px] text-[11px] text-slate-400">
                    {rescheduleTarget.effectiveTitle}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={Boolean(reschedulingMeetingId)}
                onClick={() => setRescheduleTarget(null)}
                className="rounded-full p-1.5 text-slate-400 hover:bg-white/[0.08] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleRescheduleSubmit(e)} className="p-5 space-y-4 text-xs">
              {rescheduleError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-rose-200">
                  {rescheduleError}
                </div>
              )}

              {rescheduleTarget.isRecurring && (
                <div className="space-y-1.5">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Что перенести?
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="reschedule-scope-single"
                      onClick={() => setRescheduleScope("single")}
                      className={`rounded-xl border px-3 py-2.5 text-left transition ${
                        rescheduleScope === "single"
                          ? "border-amber-400/60 bg-amber-500/15 text-amber-100"
                          : "border-white/[0.08] bg-[#0e1621] text-slate-300 hover:bg-[#131d2b]"
                      }`}
                    >
                      <div className="font-semibold">Только эту встречу</div>
                      <div className="mt-0.5 text-[10px] text-slate-400">
                        Остальная серия останется по графику
                      </div>
                    </button>
                    <button
                      type="button"
                      data-testid="reschedule-scope-series"
                      onClick={() => setRescheduleScope("series")}
                      className={`rounded-xl border px-3 py-2.5 text-left transition ${
                        rescheduleScope === "series"
                          ? "border-sky-400/60 bg-sky-500/15 text-sky-100"
                          : "border-white/[0.08] bg-[#0e1621] text-slate-300 hover:bg-[#131d2b]"
                      }`}
                    >
                      <div className="font-semibold">Всю серию</div>
                      <div className="mt-0.5 text-[10px] text-slate-400">
                        Сдвинет все повторения
                      </div>
                    </button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">Новая дата</label>
                  <input
                    type="date"
                    data-testid="reschedule-date"
                    required
                    value={rescheduleDate}
                    onChange={(e) => setRescheduleDate(e.target.value)}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">Новое время</label>
                  <input
                    type="time"
                    data-testid="reschedule-time"
                    required
                    value={rescheduleTime}
                    onChange={(e) => setRescheduleTime(e.target.value)}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-[11px] font-medium text-slate-300">
                  Длительность (минут)
                </label>
                <div className="flex items-center gap-2">
                  {[30, 45, 60, 90].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setRescheduleDuration(m)}
                      className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                        rescheduleDuration === m
                          ? "border-sky-400/60 bg-sky-500/20 text-sky-100"
                          : "border-white/[0.08] bg-[#0e1621] text-slate-300 hover:bg-[#131d2b]"
                      }`}
                    >
                      {m} м
                    </button>
                  ))}
                  <input
                    type="number"
                    data-testid="reschedule-duration"
                    min={5}
                    max={1440}
                    value={rescheduleDuration}
                    onChange={(e) => setRescheduleDuration(Number(e.target.value) || 60)}
                    className="w-20 rounded-lg border border-white/[0.08] bg-[#0e1621] px-2.5 py-1.5 text-xs text-white focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
              </div>

              {/* Проверка занятости участников при переносе + быстрые свободные окна */}
              <AvailabilityStatusStrip
                loading={rescheduleAvailLoading}
                error={rescheduleAvailError}
                data={rescheduleAvailData}
                timezone={browserTz}
                showQuickSlots={true}
                onApplySlot={(slot: SuggestedTimeSlotDTO) => {
                  const start = new Date(slot.startAt);
                  if (!Number.isFinite(start.getTime())) return;
                  const p = getZonedParts(start, browserTz);
                  setRescheduleDate(
                    `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`,
                  );
                  setRescheduleTime(
                    `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`,
                  );
                }}
              />

              {rescheduleTarget.isRecurring && rescheduleScope === "single" && (
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-slate-300">
                    Название для этого экземпляра (необязательно)
                  </label>
                  <input
                    type="text"
                    data-testid="reschedule-title"
                    value={rescheduleTitle}
                    onChange={(e) => setRescheduleTitle(e.target.value)}
                    placeholder={rescheduleTarget.meeting.title}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                  />
                </div>
              )}

              {rescheduleTarget.meeting.exchangeSynced && (
                <div className="rounded-xl border border-cyan-500/25 bg-cyan-500/[0.06] p-3 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] font-medium text-cyan-100">
                    <Server className="h-3.5 w-3.5 text-cyan-400" />
                    Уведомления в Exchange / Outlook
                  </div>
                  <select
                    data-testid="reschedule-notify-mode"
                    value={rescheduleNotify}
                    onChange={(e) => setRescheduleNotify(e.target.value as ExchangeNotifyMode)}
                    className="w-full rounded-lg border border-white/[0.08] bg-[#17212b] px-2.5 py-1.5 text-xs text-slate-100 focus:border-cyan-500/60 focus:outline-none"
                  >
                    <option value="auto">
                      Отправить 1 уведомление участникам о новом времени
                    </option>
                    <option value="none">
                      Тихо — перенести в Exchange без рассылки писем
                    </option>
                  </select>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={Boolean(reschedulingMeetingId)}
                  onClick={() => setRescheduleTarget(null)}
                  className="rounded-xl border border-white/10 bg-[#242f3d] px-4 py-2 text-xs font-medium text-slate-200 hover:bg-[#2c394a] transition"
                >
                  Отмена
                </button>
                <button
                  type="submit"
                  data-testid="reschedule-submit-btn"
                  disabled={Boolean(reschedulingMeetingId)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50 transition"
                >
                  {reschedulingMeetingId && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {rescheduleTarget.isRecurring && rescheduleScope === "single"
                    ? "Перенести только эту"
                    : "Перенести"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
