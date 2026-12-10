import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  HelpCircle,
  Loader2,
  MailPlus,
  Plus,
  RefreshCw,
  Search,
  Server,
  Sparkles,
  Tag,
  Users,
  X,
} from "lucide-react";
import {
  getZonedParts,
  zonedPartsToUtcDate,
  type AttendeeAvailabilityDTO,
  type AvailabilityBlockDTO,
  type AvailabilityBusyType,
  type CalendarAvailabilityResponseDTO,
  type PublicUser,
  type SuggestedTimeSlotDTO,
} from "@lsm/shared";
import { api } from "../api";
import { getAvatarGradient, getInitials, getTagBadgeClass } from "../lib/uiHelpers";

export const BUSY_META: Record<
  AvailabilityBusyType,
  {
    label: string;
    shortLabel: string;
    badgeClass: string;
    blockClass: string;
    legendSwatchClass: string;
    striped?: boolean;
  }
> = {
  free: {
    label: "Свободен",
    shortLabel: "Свободно",
    badgeClass: "border-emerald-500/35 bg-emerald-500/15 text-emerald-300",
    blockClass: "bg-emerald-500/15 border-emerald-500/30 text-emerald-200",
    legendSwatchClass: "bg-emerald-500/20 border border-emerald-500/45",
  },
  busy: {
    label: "Занят",
    shortLabel: "Занят",
    badgeClass: "border-sky-500/40 bg-sky-500/20 text-sky-200",
    blockClass: "bg-[#2563eb]/85 border-sky-400/75 text-white",
    legendSwatchClass: "bg-[#2563eb]/85 border border-sky-400/75",
  },
  tentative: {
    label: "Под вопросом",
    shortLabel: "Возможно",
    badgeClass: "border-amber-500/40 bg-amber-500/15 text-amber-300",
    blockClass: "bg-amber-500/30 border-amber-400/75 text-amber-100",
    legendSwatchClass: "bg-amber-500/35 border border-amber-400/75",
    striped: true,
  },
  oof: {
    label: "Нет на месте (OOF)",
    shortLabel: "Нет на месте",
    badgeClass: "border-purple-500/45 bg-purple-500/20 text-purple-200",
    blockClass: "bg-purple-600/80 border-purple-400/80 text-white",
    legendSwatchClass: "bg-purple-600/80 border border-purple-400/80",
  },
  working_elsewhere: {
    label: "Работает удалённо",
    shortLabel: "Удалённо",
    badgeClass: "border-cyan-500/40 bg-cyan-500/15 text-cyan-200",
    blockClass: "bg-cyan-500/20 border-cyan-400/70 border-dashed text-cyan-100",
    legendSwatchClass: "bg-cyan-500/20 border border-dashed border-cyan-400/70",
  },
  no_data: {
    label: "Нет данных",
    shortLabel: "Нет данных",
    badgeClass: "border-slate-500/35 bg-slate-500/15 text-slate-300",
    blockClass: "bg-slate-600/40 border-slate-400/50 text-slate-200",
    legendSwatchClass: "bg-slate-600/45 border border-slate-400/50",
    striped: true,
  },
};

const HATCH_BG_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, rgba(255,255,255,0.14) 0px, rgba(255,255,255,0.14) 4px, transparent 4px, transparent 8px)",
};

const NON_WORKING_BG_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, rgba(148,163,184,0.06) 0px, rgba(148,163,184,0.06) 5px, rgba(15,23,42,0.35) 5px, rgba(15,23,42,0.35) 10px)",
};

const DURATION_QUICK = [
  { label: "30м", minutes: 30 },
  { label: "45м", minutes: 45 },
  { label: "1ч", minutes: 60 },
  { label: "1.5ч", minutes: 90 },
  { label: "2ч", minutes: 120 },
];

export function parseDateInTimezone(dateStr: string, timeStr: string, timeZone: string): Date | null {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  const tm = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr);
  if (!dm || !tm) return null;
  const d = zonedPartsToUtcDate(
    {
      year: Number(dm[1]),
      month: Number(dm[2]),
      day: Number(dm[3]),
      hour: Number(tm[1]),
      minute: Number(tm[2]),
      second: tm[3] ? Number(tm[3]) : 0,
    },
    timeZone,
  );
  return Number.isFinite(d.getTime()) ? d : null;
}

export function getDayWindowInTimezone(
  dateStr: string,
  timeZone: string,
): { from: Date; to: Date; isoWeekday: number } | null {
  const start = parseDateInTimezone(dateStr, "00:00", timeZone);
  if (!start) return null;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!dm) return null;
  const nextDayUtc = new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]) + 1));
  const nextDateStr = `${String(nextDayUtc.getUTCFullYear()).padStart(4, "0")}-${String(nextDayUtc.getUTCMonth() + 1).padStart(2, "0")}-${String(nextDayUtc.getUTCDate()).padStart(2, "0")}`;
  const end = parseDateInTimezone(nextDateStr, "00:00", timeZone) ?? new Date(start.getTime() + 86_400_000);
  const sp = getZonedParts(new Date(start.getTime() + 12 * 3_600_000), timeZone);
  const utcDow = new Date(Date.UTC(sp.year, sp.month - 1, sp.day)).getUTCDay();
  const isoWeekday = utcDow === 0 ? 7 : utcDow;
  return { from: start, to: end, isoWeekday };
}

function shiftDateStr(dateStr: string, deltaDays: number): string {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!dm) return dateStr;
  const d = new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]) + deltaDays));
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function formatZonedHM(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "--:--";
  const p = getZonedParts(d, timeZone);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

function formatZonedDateStr(date: Date, timeZone: string): string {
  const p = getZonedParts(date, timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

function minutesToHM(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function parseTimeToMinutes(timeStr: string): number {
  const m = /^(\d{2}):(\d{2})/.exec(timeStr);
  if (!m) return 9 * 60;
  return Math.max(0, Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2])));
}

function formatDateRuHeading(dateStr: string): string {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!dm) return dateStr;
  const d = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
  return d.toLocaleDateString("ru-RU", {
    weekday: "short",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// ---------------------------------------------------------------------------
// Compact Live Availability Strip (for MeetingModal Details tab & Reschedule)
// ---------------------------------------------------------------------------

export interface AvailabilityStatusStripProps {
  loading: boolean;
  error: string | null;
  data: CalendarAvailabilityResponseDTO | null;
  timezone: string;
  onOpenAssistant?: () => void;
  onApplySlot?: (slot: SuggestedTimeSlotDTO) => void;
  showQuickSlots?: boolean;
}

export function AvailabilityStatusStrip({
  loading,
  error,
  data,
  timezone,
  onOpenAssistant,
  onApplySlot,
  showQuickSlots = false,
}: AvailabilityStatusStripProps) {
  const summary = data?.proposedSummary ?? null;
  const conflicts = useMemo(() => {
    if (!data) return [];
    return data.attendees.filter(
      (a) =>
        a.selectedSlotStatus === "busy" ||
        a.selectedSlotStatus === "oof" ||
        a.selectedSlotStatus === "tentative",
    );
  }, [data]);

  const freeSlots = useMemo(() => {
    if (!data) return [];
    return data.suggestedSlots.filter((s) => s.allFree).slice(0, 4);
  }, [data]);

  if (error) {
    return (
      <div
        data-testid="availability-strip-error"
        className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-950/35 px-3 py-2 text-[11px] text-rose-200"
      >
        <span className="truncate">Не удалось проверить занятость: {error}</span>
        {onOpenAssistant && (
          <button
            type="button"
            onClick={onOpenAssistant}
            className="shrink-0 rounded-lg border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-white/[0.12]"
          >
            Помощник
          </button>
        )}
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div
        data-testid="availability-strip-loading"
        className="flex items-center gap-2 rounded-xl border border-white/[0.07] bg-[#0e1621]/70 px-3 py-2 text-[11px] text-slate-400"
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
        <span>Проверяем занятость участников...</span>
      </div>
    );
  }

  if (!data || !summary) return null;

  const hasHardConflict = summary.conflictCount > 0;
  const hasTentative = !hasHardConflict && summary.tentativeCount > 0;

  const containerClass = hasHardConflict
    ? "border-rose-500/35 bg-rose-500/[0.09] text-rose-100"
    : hasTentative
      ? "border-amber-500/35 bg-amber-500/[0.09] text-amber-100"
      : "border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-100";

  return (
    <div
      data-testid="availability-status-strip"
      className={`rounded-xl border px-3 py-2.5 text-xs space-y-2 ${containerClass}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {loading ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin text-sky-400" />
          ) : hasHardConflict ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
          ) : hasTentative ? (
            <HelpCircle className="h-4 w-4 shrink-0 text-amber-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          )}
          <div className="min-w-0">
            <div className="font-medium leading-snug">
              {hasHardConflict ? (
                <>
                  Конфликт в расписании: заняты {summary.conflictCount} из {summary.totalCount}{" "}
                  участников
                </>
              ) : hasTentative ? (
                <>
                  Под вопросом у {summary.tentativeCount} из {summary.totalCount} участников
                </>
              ) : (
                <>
                  Все участники свободны ({summary.freeCount}/{summary.totalCount})
                </>
              )}
            </div>
            {conflicts.length > 0 && (
              <div className="mt-0.5 truncate text-[11px] opacity-85">
                {conflicts
                  .slice(0, 3)
                  .map((c) => `${c.displayName} (${BUSY_META[c.selectedSlotStatus].shortLabel})`)
                  .join(", ")}
                {conflicts.length > 3 ? ` +${conflicts.length - 3}` : ""}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {data.ewsUsed && (
            <span
              title="Данные объединены с Exchange / Outlook в реальном времени"
              className="hidden sm:inline-flex items-center gap-1 rounded-full border border-cyan-400/30 bg-cyan-500/15 px-2 py-0.5 text-[10px] font-medium text-cyan-200"
            >
              <Server className="h-2.5 w-2.5" />
              Exchange
            </span>
          )}
          {onOpenAssistant && (
            <button
              type="button"
              data-testid="open-scheduling-assistant-btn"
              onClick={onOpenAssistant}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0e1621]/75 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#1b2838] transition"
            >
              <CalendarClock className="h-3.5 w-3.5 text-sky-400" />
              <span>Помощник по планированию</span>
            </button>
          )}
        </div>
      </div>

      {showQuickSlots && (hasHardConflict || hasTentative) && freeSlots.length > 0 && onApplySlot && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
          <span className="inline-flex items-center gap-1 text-[11px] opacity-85">
            <Sparkles className="h-3 w-3 text-emerald-300" />
            Свободные окна:
          </span>
          {freeSlots.map((slot) => (
            <button
              key={slot.startAt}
              type="button"
              data-testid={`quick-free-slot-${formatZonedHM(slot.startAt, timezone)}`}
              onClick={() => onApplySlot(slot)}
              className="rounded-lg border border-emerald-400/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/30 transition"
            >
              {formatZonedHM(slot.startAt, timezone)}–{formatZonedHM(slot.endAt, timezone)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Full Outlook-Style Scheduling Assistant Component
// ---------------------------------------------------------------------------

export interface SchedulingAssistantProps {
  token: string;
  users: PublicUser[];
  availableTags: string[];
  currentUserId: string;
  dateStr: string;
  timeStr: string;
  durationMinutes: number;
  timezone: string;
  participantIds: string[];
  extraEmails?: string[];
  onChangeExtraEmails?: (emails: string[]) => void;
  onChangeParticipants: (nextIds: string[]) => void;
  onChangeDate: (nextDateStr: string) => void;
  onChangeTime: (nextTimeStr: string) => void;
  onChangeDuration: (nextDurationMinutes: number) => void;
  excludeMeetingId?: string | null;
  excludeOccurrenceStartAt?: string | null;
  exchangeConnected?: boolean;
  externalData?: CalendarAvailabilityResponseDTO | null;
  externalLoading?: boolean;
  externalError?: string | null;
  onRequestRefresh?: (forceRefresh?: boolean) => void;
  onCreateMeetingFromSlot?: () => void;
  mode?: "embedded" | "standalone";
}

export function SchedulingAssistant({
  token,
  users,
  availableTags,
  currentUserId,
  dateStr,
  timeStr,
  durationMinutes,
  timezone,
  participantIds,
  extraEmails = [],
  onChangeExtraEmails,
  onChangeParticipants,
  onChangeDate,
  onChangeTime,
  onChangeDuration,
  excludeMeetingId = null,
  excludeOccurrenceStartAt = null,
  exchangeConnected = false,
  externalData,
  externalLoading,
  externalError,
  onRequestRefresh,
  onCreateMeetingFromSlot,
  mode = "embedded",
}: SchedulingAssistantProps) {
  const [showFullDay, setShowFullDay] = useState(false);
  const [addSearch, setAddSearch] = useState("");
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [emailInput, setEmailInput] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);

  // Internal fetch state used when externalData is not managed by parent
  const isControlled = externalData !== undefined;
  const [internalData, setInternalData] = useState<CalendarAvailabilityResponseDTO | null>(null);
  const [internalLoading, setInternalLoading] = useState(false);
  const [internalError, setInternalError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [forceNextRefresh, setForceNextRefresh] = useState(false);

  const dayWindow = useMemo(() => getDayWindowInTimezone(dateStr, timezone), [dateStr, timezone]);
  const proposedDate = useMemo(
    () => parseDateInTimezone(dateStr, timeStr, timezone),
    [dateStr, timeStr, timezone],
  );

  const participantIdsKey = participantIds.join(",");
  const extraEmailsKey = extraEmails.join(",");

  useEffect(() => {
    if (isControlled || !dayWindow) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      setInternalLoading(true);
      setInternalError(null);
      try {
        const res = await api.getCalendarAvailability(token, {
          from: dayWindow.from.toISOString(),
          to: dayWindow.to.toISOString(),
          userIds: participantIds,
          emails: extraEmails,
          includeOrganizer: true,
          durationMinutes: Math.max(5, Math.min(1440, durationMinutes || 60)),
          slotStepMinutes: 30,
          timezone,
          proposedStartAt: proposedDate ? proposedDate.toISOString() : null,
          excludeMeetingId,
          excludeOccurrenceStartAt,
          forceRefresh: forceNextRefresh,
        });
        if (!cancelled) {
          setInternalData(res);
          setForceNextRefresh(false);
        }
      } catch (err) {
        if (!cancelled) {
          setInternalError(err instanceof Error ? err.message : "Ошибка загрузки занятости");
        }
      } finally {
        if (!cancelled) {
          setInternalLoading(false);
        }
      }
    }, 140);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    isControlled,
    token,
    dayWindow,
    participantIdsKey,
    extraEmailsKey,
    durationMinutes,
    timezone,
    proposedDate,
    excludeMeetingId,
    excludeOccurrenceStartAt,
    refreshTick,
  ]);

  const data = isControlled ? externalData : internalData;
  const loading = isControlled ? Boolean(externalLoading) : internalLoading;
  const error = isControlled ? (externalError ?? null) : internalError;

  const handleRefresh = useCallback(() => {
    if (onRequestRefresh) {
      onRequestRefresh(true);
    } else {
      setForceNextRefresh(true);
      setRefreshTick((t) => t + 1);
    }
  }, [onRequestRefresh]);

  // Timeline grid geometry (30-min intervals)
  const startHour = showFullDay ? 0 : 8;
  const endHour = showFullDay ? 24 : 20;
  const startMinutesOfDay = startHour * 60;
  const endMinutesOfDay = endHour * 60;
  const totalViewMinutes = endMinutesOfDay - startMinutesOfDay;
  const slotStep = 30;
  const slotCount = totalViewMinutes / slotStep;
  const slotWidthPx = showFullDay ? 34 : 44;
  const timelineWidthPx = slotCount * slotWidthPx;

  const selectedStartMinutes = useMemo(() => parseTimeToMinutes(timeStr), [timeStr]);
  const selectedDuration = Math.max(5, Math.min(1440, durationMinutes || 60));
  const selectedEndMinutes = selectedStartMinutes + selectedDuration;

  const selectionOverlay = useMemo(() => {
    const clampedStart = Math.max(startMinutesOfDay, selectedStartMinutes);
    const clampedEnd = Math.min(endMinutesOfDay, selectedEndMinutes);
    if (clampedEnd <= clampedStart) return null;
    const leftPct = ((clampedStart - startMinutesOfDay) / totalViewMinutes) * 100;
    const widthPct = ((clampedEnd - clampedStart) / totalViewMinutes) * 100;
    return { leftPct, widthPct };
  }, [selectedStartMinutes, selectedEndMinutes, startMinutesOfDay, endMinutesOfDay, totalViewMinutes]);

  const attendees = data?.attendees ?? [];
  const summary = data?.proposedSummary ?? null;
  const suggestedSlots = data?.suggestedSlots ?? [];

  // Build per-slot aggregate status for the top "Все участники" summary row
  const summarySlotStatuses = useMemo(() => {
    if (!dayWindow) return [];
    const baseMs = dayWindow.from.getTime();
    const out: Array<{
      slotIdx: number;
      minuteOfDay: number;
      freeCount: number;
      totalCount: number;
      worst: AvailabilityBusyType;
    }> = [];

    for (let i = 0; i < slotCount; i++) {
      const minuteOfDay = startMinutesOfDay + i * slotStep;
      const slotStartMs = baseMs + minuteOfDay * 60_000;
      const slotEndMs = slotStartMs + slotStep * 60_000;
      let freeCount = 0;
      let worst: AvailabilityBusyType = "free";

      for (const att of attendees) {
        let attWorst: AvailabilityBusyType = "free";
        for (const b of att.blocks) {
          const bs = Date.parse(b.startAt);
          const be = Date.parse(b.endAt);
          if (bs < slotEndMs && be > slotStartMs) {
            if (
              b.busyType === "oof" ||
              (b.busyType === "busy" && attWorst !== "oof") ||
              (b.busyType === "tentative" && attWorst !== "oof" && attWorst !== "busy") ||
              (b.busyType === "no_data" && attWorst === "free") ||
              (b.busyType === "working_elsewhere" && attWorst === "free")
            ) {
              attWorst = b.busyType;
            }
          }
        }
        if (attWorst === "free" || attWorst === "working_elsewhere") {
          freeCount += 1;
        }
        if (
          attWorst === "oof" ||
          (attWorst === "busy" && worst !== "oof") ||
          (attWorst === "tentative" && worst !== "oof" && worst !== "busy") ||
          (attWorst === "no_data" && worst === "free")
        ) {
          worst = attWorst;
        }
      }

      out.push({
        slotIdx: i,
        minuteOfDay,
        freeCount,
        totalCount: attendees.length,
        worst,
      });
    }
    return out;
  }, [dayWindow, slotCount, startMinutesOfDay, slotStep, attendees]);

  const participantSet = useMemo(() => new Set(participantIds), [participantIds]);

  const addableColleagues = useMemo(() => {
    const q = addSearch.trim().toLowerCase();
    return users
      .filter((u) => u.id !== currentUserId && !participantSet.has(u.id))
      .filter(
        (u) =>
          !q ||
          u.displayName.toLowerCase().includes(q) ||
          (u.email?.toLowerCase().includes(q) ?? false) ||
          (u.tags?.some((t) => t.toLowerCase().includes(q)) ?? false),
      )
      .slice(0, 50);
  }, [users, currentUserId, participantSet, addSearch]);

  function handleSelectSlotMinute(minuteOfDay: number) {
    onChangeTime(minutesToHM(minuteOfDay));
  }

  function handleApplySuggestedSlot(slot: SuggestedTimeSlotDTO) {
    const d = new Date(slot.startAt);
    if (!Number.isFinite(d.getTime())) return;
    onChangeDate(formatZonedDateStr(d, timezone));
    onChangeTime(formatZonedHM(slot.startAt, timezone));
  }

  function handleFindNextFree() {
    const firstAllFree = suggestedSlots.find((s) => s.allFree && s.withinWorkingHours) ??
      suggestedSlots.find((s) => s.allFree);
    if (firstAllFree) {
      handleApplySuggestedSlot(firstAllFree);
    } else {
      // Advance to next day if today has no 100% free slots
      onChangeDate(shiftDateStr(dateStr, 1));
    }
  }

  function handleAddByTag(tag: string) {
    const tagLower = tag.toLowerCase();
    const matched = users
      .filter(
        (u) =>
          u.id !== currentUserId && u.tags?.some((t) => t.toLowerCase() === tagLower),
      )
      .map((u) => u.id);
    if (matched.length === 0) return;
    onChangeParticipants(Array.from(new Set([...participantIds, ...matched])));
  }

  function handleAddExternalEmail() {
    if (!onChangeExtraEmails) return;
    const cleaned = emailInput.trim().toLowerCase();
    if (!cleaned) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
      setEmailError("Введите корректный email (например, room-a@company.local)");
      return;
    }
    setEmailError(null);
    // If email matches a directory colleague, add them as participant instead
    const matchedUser = users.find((u) => u.email?.toLowerCase() === cleaned);
    if (matchedUser && matchedUser.id !== currentUserId) {
      if (!participantSet.has(matchedUser.id)) {
        onChangeParticipants([...participantIds, matchedUser.id]);
      }
      setEmailInput("");
      return;
    }
    if (!extraEmails.includes(cleaned)) {
      onChangeExtraEmails([...extraEmails, cleaned]);
    }
    setEmailInput("");
  }

  function handleRemoveAttendee(att: AttendeeAvailabilityDTO) {
    if (att.isOrganizer) return;
    if (att.userId) {
      onChangeParticipants(participantIds.filter((id) => id !== att.userId));
    } else if (att.email && onChangeExtraEmails) {
      onChangeExtraEmails(extraEmails.filter((e) => e.toLowerCase() !== att.email!.toLowerCase()));
    }
  }

  function getBlockGeometry(block: AvailabilityBlockDTO): { leftPct: number; widthPct: number } | null {
    if (!dayWindow) return null;
    const baseMs = dayWindow.from.getTime();
    const viewStartMs = baseMs + startMinutesOfDay * 60_000;
    const viewEndMs = baseMs + endMinutesOfDay * 60_000;
    const bStart = Math.max(viewStartMs, Date.parse(block.startAt));
    const bEnd = Math.min(viewEndMs, Date.parse(block.endAt));
    if (bEnd <= bStart) return null;
    const totalMs = totalViewMinutes * 60_000;
    return {
      leftPct: ((bStart - viewStartMs) / totalMs) * 100,
      widthPct: Math.max(0.8, ((bEnd - bStart) / totalMs) * 100),
    };
  }

  const selectionTone = !summary
    ? "sky"
    : summary.conflictCount > 0
      ? "rose"
      : summary.tentativeCount > 0
        ? "amber"
        : "emerald";

  const selectionBorderClass =
    selectionTone === "emerald"
      ? "border-emerald-400/90 bg-emerald-400/[0.11]"
      : selectionTone === "amber"
        ? "border-amber-400/90 bg-amber-400/[0.12]"
        : selectionTone === "rose"
          ? "border-rose-400/90 bg-rose-500/[0.13]"
          : "border-sky-400/90 bg-sky-400/[0.11]";

  const selectionPillClass =
    selectionTone === "emerald"
      ? "bg-emerald-500 text-slate-950"
      : selectionTone === "amber"
        ? "bg-amber-400 text-slate-950"
        : selectionTone === "rose"
          ? "bg-rose-500 text-white"
          : "bg-sky-500 text-white";

  const todayDateStr = useMemo(() => formatZonedDateStr(new Date(), timezone), [timezone]);

  return (
    <div
      data-testid="scheduling-assistant"
      className={`flex flex-col gap-3 ${mode === "standalone" ? "flex-1 min-h-0 p-4" : ""}`}
    >
      {/* Top Controls Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-white/[0.07] bg-[#131c26]/90 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Date navigation */}
          <div className="flex items-center gap-1 rounded-xl border border-white/[0.08] bg-[#0e1621] p-0.5">
            <button
              type="button"
              data-testid="sa-prev-day-btn"
              onClick={() => onChangeDate(shiftDateStr(dateStr, -1))}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
              aria-label="Предыдущий день"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <input
              type="date"
              data-testid="sa-date-input"
              value={dateStr}
              onChange={(e) => e.target.value && onChangeDate(e.target.value)}
              className="bg-transparent px-1.5 py-1 text-xs font-medium text-white focus:outline-none"
            />
            <button
              type="button"
              data-testid="sa-today-btn"
              onClick={() => onChangeDate(todayDateStr)}
              className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
            >
              Сегодня
            </button>
            <button
              type="button"
              data-testid="sa-next-day-btn"
              onClick={() => onChangeDate(shiftDateStr(dateStr, 1))}
              className="rounded-lg p-1.5 text-slate-300 hover:bg-white/[0.08] hover:text-white transition"
              aria-label="Следующий день"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <span className="hidden xl:inline text-xs font-medium capitalize text-slate-300">
            {formatDateRuHeading(dateStr)}
          </span>

          {/* Time & duration quick pick */}
          <div className="flex items-center gap-1.5 rounded-xl border border-white/[0.08] bg-[#0e1621] px-2.5 py-1">
            <Clock className="h-3.5 w-3.5 text-sky-400" />
            <input
              type="time"
              data-testid="sa-time-input"
              value={timeStr}
              onChange={(e) => e.target.value && onChangeTime(e.target.value)}
              className="bg-transparent text-xs font-semibold text-white focus:outline-none"
            />
            <span className="text-[11px] text-slate-500">–</span>
            <span className="text-xs font-medium text-slate-300">
              {minutesToHM(selectedEndMinutes)}
            </span>
          </div>

          <div className="flex items-center gap-1 rounded-xl border border-white/[0.08] bg-[#0e1621] p-0.5">
            {DURATION_QUICK.map((d) => (
              <button
                key={d.minutes}
                type="button"
                data-testid={`sa-duration-${d.minutes}`}
                onClick={() => onChangeDuration(d.minutes)}
                className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                  selectedDuration === d.minutes
                    ? "bg-[#3390ec] text-white"
                    : "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Working hours vs 24h toggle */}
          <button
            type="button"
            data-testid="sa-toggle-fullday"
            onClick={() => setShowFullDay((v) => !v)}
            className={`rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition ${
              showFullDay
                ? "border-sky-500/50 bg-sky-500/15 text-sky-200"
                : "border-white/[0.08] bg-[#0e1621] text-slate-300 hover:bg-white/[0.06]"
            }`}
          >
            {showFullDay ? "00:00–24:00" : "08:00–20:00"}
          </button>

          {/* Auto-pick next free slot */}
          <button
            type="button"
            data-testid="sa-find-free-btn"
            onClick={handleFindNextFree}
            className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/25 transition"
          >
            <Sparkles className="h-3.5 w-3.5" />
            <span>Автоподбор</span>
          </button>

          {/* Refresh */}
          <button
            type="button"
            data-testid="sa-refresh-btn"
            disabled={loading}
            onClick={handleRefresh}
            title="Обновить занятость (LSM.Comms + Exchange EWS)"
            className="rounded-xl border border-white/[0.08] bg-[#0e1621] p-1.5 text-slate-300 hover:bg-white/[0.08] hover:text-white disabled:opacity-50 transition"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin text-sky-400" : ""}`} />
          </button>

          {onCreateMeetingFromSlot && (
            <button
              type="button"
              data-testid="sa-create-meeting-btn"
              onClick={onCreateMeetingFromSlot}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#3390ec] px-3 py-1.5 text-xs font-semibold text-white shadow-sm shadow-sky-500/20 hover:bg-[#2b82da] transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Создать встречу</span>
            </button>
          )}
        </div>
      </div>

      {/* Source Status / Warnings Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-slate-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/25 bg-sky-500/10 px-2.5 py-0.5 text-sky-200">
            <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
            Календарь LSM.Comms
          </span>
          {data?.ewsUsed ? (
            <span
              data-testid="sa-ews-live-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-cyan-500/35 bg-cyan-500/15 px-2.5 py-0.5 text-cyan-200"
            >
              <Server className="h-3 w-3 text-cyan-400" />
              Exchange / Outlook Free/Busy (Live EWS)
            </span>
          ) : exchangeConnected ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-amber-200">
              <Server className="h-3 w-3 text-amber-400" />
              Exchange: кэш / ожидание EWS
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-slate-400">
              <Server className="h-3 w-3" />
              Exchange не подключён — показан календарь LSM.Comms
            </span>
          )}
        </div>
        <span className="text-[11px] text-slate-500">
          Кликните по любой ячейке таймлайна, чтобы выбрать время начала • Часовой пояс: {timezone}
        </span>
      </div>

      {data?.ewsWarning && (
        <div
          data-testid="sa-ews-warning"
          className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          <span>
            Exchange EWS временно недоступен ({data.ewsWarning}). Показана занятость из календаря
            LSM.Comms и локального кэша.
          </span>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
          {error}
        </div>
      )}

      {/* Main Split: Timeline Matrix + Suggested Slots Sidebar */}
      <div
        className={`grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_272px] ${
          mode === "standalone" ? "flex-1 min-h-0" : ""
        }`}
      >
        {/* Left: Outlook Free/Busy Grid */}
        <div className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-white/[0.07] bg-[#131c26]">
          <div className="lsm-scroll relative flex-1 overflow-x-auto overflow-y-auto">
            <div style={{ minWidth: `${220 + timelineWidthPx}px` }}>
              {/* Header Row: Attendee Label + Hour Ticks */}
              <div className="sticky top-0 z-20 flex border-b border-white/[0.08] bg-[#101822]">
                <div className="sticky left-0 z-30 flex w-[220px] shrink-0 items-center justify-between border-r border-white/[0.08] bg-[#101822] px-3 py-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  <span className="inline-flex items-center gap-1.5">
                    <Users className="h-3.5 w-3.5 text-sky-400" />
                    Участники ({attendees.length})
                  </span>
                  {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />}
                </div>
                <div
                  className="relative flex select-none"
                  style={{ width: `${timelineWidthPx}px` }}
                >
                  {Array.from({ length: endHour - startHour }, (_, idx) => {
                    const hour = startHour + idx;
                    return (
                      <div
                        key={hour}
                        style={{ width: `${slotWidthPx * 2}px` }}
                        className="shrink-0 border-r border-white/[0.06] px-1.5 py-2 text-[11px] font-medium text-slate-400"
                      >
                        {String(hour).padStart(2, "0")}:00
                      </div>
                    );
                  })}

                  {/* Proposed Time Floating Pill on Header */}
                  {selectionOverlay && (
                    <div
                      style={{
                        left: `${selectionOverlay.leftPct}%`,
                        width: `${selectionOverlay.widthPct}%`,
                      }}
                      className="pointer-events-none absolute inset-y-0 flex items-center justify-center"
                    >
                      <span
                        data-testid="sa-selection-badge"
                        className={`truncate rounded-md px-1.5 py-0.5 text-[10px] font-bold shadow-md ${selectionPillClass}`}
                      >
                        {minutesToHM(selectedStartMinutes)}–{minutesToHM(selectedEndMinutes)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Body Rows Container (with continuous vertical selection overlay) */}
              <div className="relative">
                {/* Summary Row: "Все участники" */}
                <div
                  data-testid="sa-summary-row"
                  className="flex border-b border-white/[0.08] bg-[#16212e]/90"
                >
                  <div className="sticky left-0 z-10 flex w-[220px] shrink-0 items-center justify-between gap-2 border-r border-white/[0.08] bg-[#16212e] px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-white">
                        Все участники
                      </div>
                      <div className="text-[10px] text-slate-400">
                        Сводная занятость
                      </div>
                    </div>
                    {summary && (
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          summary.conflictCount > 0
                            ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                            : summary.tentativeCount > 0
                              ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                              : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                        }`}
                      >
                        {summary.freeCount}/{summary.totalCount}
                      </span>
                    )}
                  </div>

                  <div
                    className="relative flex h-11"
                    style={{ width: `${timelineWidthPx}px` }}
                  >
                    {summarySlotStatuses.map((cell) => {
                      const cellBg =
                        cell.totalCount === 0
                          ? ""
                          : cell.worst === "oof"
                            ? "bg-purple-500/35"
                            : cell.worst === "busy"
                              ? "bg-rose-500/25"
                              : cell.worst === "tentative"
                                ? "bg-amber-500/20"
                                : "bg-emerald-500/[0.09]";

                      return (
                        <button
                          key={cell.slotIdx}
                          type="button"
                          data-testid={`sa-slot-${minutesToHM(cell.minuteOfDay)}`}
                          onClick={() => handleSelectSlotMinute(cell.minuteOfDay)}
                          title={`${minutesToHM(cell.minuteOfDay)}–${minutesToHM(cell.minuteOfDay + slotStep)}: свободны ${cell.freeCount} из ${cell.totalCount}`}
                          style={{ width: `${slotWidthPx}px` }}
                          className={`h-full shrink-0 border-r transition hover:bg-sky-400/25 ${
                            cell.slotIdx % 2 === 1
                              ? "border-white/[0.07]"
                              : "border-white/[0.03]"
                          } ${cellBg}`}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* Individual Attendee Rows */}
                {attendees.map((att) => {
                  const statusMeta = BUSY_META[att.selectedSlotStatus];
                  const isWorkingDay = dayWindow
                    ? att.workingHours.daysOfWeek.includes(dayWindow.isoWeekday)
                    : true;
                  const whStart = isWorkingDay ? att.workingHours.startMinutes : endMinutesOfDay;
                  const whEnd = isWorkingDay ? att.workingHours.endMinutes : startMinutesOfDay;

                  const nonWorkLeftWidthPct = Math.max(
                    0,
                    Math.min(100, ((whStart - startMinutesOfDay) / totalViewMinutes) * 100),
                  );
                  const nonWorkRightStartPct = Math.max(
                    0,
                    Math.min(100, ((whEnd - startMinutesOfDay) / totalViewMinutes) * 100),
                  );
                  const nonWorkRightWidthPct = Math.max(0, 100 - nonWorkRightStartPct);

                  return (
                    <div
                      key={att.key}
                      data-testid={`sa-attendee-row-${att.userId ?? att.email ?? att.key}`}
                      className="group flex border-b border-white/[0.06] last:border-b-0 hover:bg-white/[0.02]"
                    >
                      {/* Sticky Left Attendee Info */}
                      <div className="sticky left-0 z-10 flex w-[220px] shrink-0 items-center justify-between gap-2 border-r border-white/[0.08] bg-[#131c26] px-3 py-2 group-hover:bg-[#172230]">
                        <div className="flex min-w-0 items-center gap-2">
                          <div
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[10px] font-semibold text-white ${getAvatarGradient(att.displayName)}`}
                          >
                            {getInitials(att.displayName)}
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1">
                              <span className="truncate text-xs font-medium text-slate-100">
                                {att.displayName}
                              </span>
                              {att.isOrganizer && (
                                <span className="shrink-0 rounded bg-sky-500/20 px-1 py-0.2 text-[9px] font-semibold text-sky-300">
                                  Вы
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1">
                              <span
                                data-testid={`sa-attendee-status-${att.userId ?? att.email ?? att.key}`}
                                className={`inline-block rounded-full border px-1.5 py-0 text-[9px] font-semibold leading-4 ${statusMeta.badgeClass}`}
                              >
                                {statusMeta.shortLabel}
                              </span>
                              {att.sourceFlags.exchangeEws && !att.ewsError && (
                                <span
                                  title="Синхронизировано с Exchange EWS"
                                  className="text-[9px] text-cyan-400/90"
                                >
                                  EWS
                                </span>
                              )}
                              {att.ewsError && (
                                <span
                                  title={att.ewsError}
                                  className="text-[9px] text-amber-400"
                                >
                                  ⚠
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {!att.isOrganizer && (
                          <button
                            type="button"
                            onClick={() => handleRemoveAttendee(att)}
                            title={`Убрать ${att.displayName}`}
                            className="rounded-md p-1 text-slate-500 opacity-60 hover:bg-white/[0.08] hover:text-rose-300 hover:opacity-100 transition"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </div>

                      {/* Right Timeline Cells + Busy Blocks */}
                      <div
                        className="relative flex h-13"
                        style={{ width: `${timelineWidthPx}px` }}
                      >
                        {/* Non-working hours shading */}
                        {nonWorkLeftWidthPct > 0 && (
                          <div
                            style={{
                              left: "0%",
                              width: `${nonWorkLeftWidthPct}%`,
                              ...NON_WORKING_BG_STYLE,
                            }}
                            className="pointer-events-none absolute inset-y-0"
                          />
                        )}
                        {nonWorkRightWidthPct > 0 && (
                          <div
                            style={{
                              left: `${nonWorkRightStartPct}%`,
                              width: `${nonWorkRightWidthPct}%`,
                              ...NON_WORKING_BG_STYLE,
                            }}
                            className="pointer-events-none absolute inset-y-0"
                          />
                        )}

                        {/* Interactive 30-min clickable background cells */}
                        {Array.from({ length: slotCount }, (_, idx) => {
                          const minuteOfDay = startMinutesOfDay + idx * slotStep;
                          return (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => handleSelectSlotMinute(minuteOfDay)}
                              style={{ width: `${slotWidthPx}px` }}
                              className={`h-full shrink-0 border-r transition hover:bg-sky-400/15 ${
                                idx % 2 === 1 ? "border-white/[0.06]" : "border-white/[0.025]"
                              }`}
                              aria-label={`Выбрать ${minutesToHM(minuteOfDay)}`}
                            />
                          );
                        })}

                        {/* Busy / Tentative / OOF Event Blocks */}
                        {att.blocks.map((block, bIdx) => {
                          const geom = getBlockGeometry(block);
                          if (!geom) return null;
                          const bMeta = BUSY_META[block.busyType];
                          const startHM = formatZonedHM(block.startAt, timezone);
                          const endHM = formatZonedHM(block.endAt, timezone);
                          const sourceLabel =
                            block.source === "exchange_ews"
                              ? "Exchange / Outlook"
                              : block.source === "exchange_cache"
                                ? "Outlook (кэш)"
                                : "LSM.Comms";
                          const displayLabel = block.subject
                            ? block.subject
                            : block.isPrivate
                              ? "Личное событие"
                              : bMeta.shortLabel;

                          return (
                            <div
                              key={`${block.startAt}-${block.endAt}-${bIdx}`}
                              data-testid="sa-busy-block"
                              data-busy-type={block.busyType}
                              data-source={block.source}
                              style={{
                                left: `${geom.leftPct}%`,
                                width: `${geom.widthPct}%`,
                                ...(bMeta.striped ? HATCH_BG_STYLE : {}),
                              }}
                              title={`${displayLabel}\n${startHM} – ${endHM} • ${bMeta.label}\nИсточник: ${sourceLabel}${block.location ? `\nМесто: ${block.location}` : ""}`}
                              className={`pointer-events-none absolute top-1.5 bottom-1.5 z-[5] flex items-center overflow-hidden rounded-md border px-1.5 text-[10px] font-medium shadow-sm ${bMeta.blockClass}`}
                            >
                              <span className="truncate">{displayLabel}</span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}

                {/* Continuous Vertical Proposed Meeting Selection Frame across all rows */}
                {selectionOverlay && (
                  <div
                    className="pointer-events-none absolute inset-y-0 z-10"
                    style={{
                      left: `calc(220px + (${selectionOverlay.leftPct} * ${timelineWidthPx}px / 100))`,
                      width: `calc(${selectionOverlay.widthPct} * ${timelineWidthPx}px / 100)`,
                    }}
                  >
                    <div className={`h-full w-full border-x-2 ${selectionBorderClass}`} />
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Add Participant / Department / External Exchange Mailbox Bar */}
          <div className="border-t border-white/[0.07] bg-[#101822]/90 px-3.5 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {/* Search & add LSM employee */}
              <div className="relative flex-1 min-w-[200px]">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  data-testid="sa-add-participant-search"
                  value={addSearch}
                  onFocus={() => setAddMenuOpen(true)}
                  onChange={(e) => {
                    setAddSearch(e.target.value);
                    setAddMenuOpen(true);
                  }}
                  placeholder="Добавить участника из каталога..."
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/60 focus:outline-none"
                />
                {addMenuOpen && (addSearch.trim() || addableColleagues.length > 0) && (
                  <div className="absolute bottom-full left-0 right-0 z-40 mb-1.5 max-h-48 overflow-y-auto rounded-xl border border-white/10 bg-[#17212b] p-1.5 shadow-2xl">
                    <div className="flex items-center justify-between px-2 py-1 text-[10px] text-slate-400">
                      <span>Добавить коллегу в расписание</span>
                      <button
                        type="button"
                        onClick={() => setAddMenuOpen(false)}
                        className="text-slate-400 hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                    {addableColleagues.length === 0 ? (
                      <div className="px-2 py-3 text-center text-[11px] text-slate-500">
                        Все подходящие сотрудники уже добавлены
                      </div>
                    ) : (
                      addableColleagues.map((u) => (
                        <button
                          key={u.id}
                          type="button"
                          data-testid={`sa-add-user-${u.id}`}
                          onClick={() => {
                            onChangeParticipants([...participantIds, u.id]);
                            setAddSearch("");
                            setAddMenuOpen(false);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-slate-200 hover:bg-sky-500/15 hover:text-white transition"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <div
                              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-[9px] font-semibold text-white ${getAvatarGradient(u.displayName)}`}
                            >
                              {getInitials(u.displayName)}
                            </div>
                            <span className="truncate">{u.displayName}</span>
                            {u.email && (
                              <span className="truncate text-[10px] text-slate-500">{u.email}</span>
                            )}
                          </div>
                          <Plus className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* External Exchange Mailbox / Meeting Room Email Input */}
              {onChangeExtraEmails && (
                <div className="flex items-center gap-1.5">
                  <div className="relative">
                    <MailPlus className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-cyan-400" />
                    <input
                      type="email"
                      data-testid="sa-external-email-input"
                      value={emailInput}
                      onChange={(e) => {
                        setEmailInput(e.target.value);
                        if (emailError) setEmailError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddExternalEmail();
                        }
                      }}
                      placeholder="Ящик Exchange / переговорная..."
                      className="w-56 rounded-xl border border-white/[0.08] bg-[#0e1621] py-1.5 pl-8 pr-2.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-cyan-500/60 focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    data-testid="sa-external-email-add-btn"
                    onClick={handleAddExternalEmail}
                    className="rounded-xl border border-cyan-500/35 bg-cyan-500/15 px-2.5 py-1.5 text-xs font-medium text-cyan-200 hover:bg-cyan-500/25 transition"
                  >
                    Проверить
                  </button>
                </div>
              )}
            </div>

            {emailError && <div className="text-[11px] text-rose-300">{emailError}</div>}

            {/* Department tags + Legend */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              {availableTags.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  <span className="inline-flex items-center gap-1 text-[10px] text-slate-500 mr-0.5">
                    <Tag className="h-2.5 w-2.5" />
                    Отделы:
                  </span>
                  {availableTags.slice(0, 6).map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => handleAddByTag(tag)}
                      className={`rounded-full border px-2 py-0 text-[10px] font-medium transition hover:brightness-125 ${getTagBadgeClass(tag)}`}
                    >
                      +{tag}
                    </button>
                  ))}
                </div>
              ) : (
                <div />
              )}

              {/* Outlook Legend */}
              <div className="flex flex-wrap items-center gap-2.5 text-[10px] text-slate-400">
                {(["free", "busy", "tentative", "oof", "working_elsewhere", "no_data"] as const).map(
                  (bt) => {
                    const meta = BUSY_META[bt];
                    return (
                      <span key={bt} className="inline-flex items-center gap-1">
                        <span
                          className={`inline-block h-2.5 w-3.5 rounded-[3px] ${meta.legendSwatchClass}`}
                          style={meta.striped ? HATCH_BG_STYLE : undefined}
                        />
                        <span>{meta.shortLabel}</span>
                      </span>
                    );
                  },
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right Sidebar: Suggested Free Time Slots (Outlook Room/Time Finder) */}
        <div className="flex flex-col overflow-hidden rounded-2xl border border-white/[0.07] bg-[#131c26]">
          {/* Selected Slot Summary */}
          <div className="border-b border-white/[0.07] bg-[#101822] px-3.5 py-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <CalendarClock className="h-3.5 w-3.5 text-sky-400" />
                Выбранный слот
              </span>
              <span className="text-xs font-bold text-white">
                {minutesToHM(selectedStartMinutes)}–{minutesToHM(selectedEndMinutes)}
              </span>
            </div>

            {summary ? (
              <div
                data-testid="sa-selected-summary"
                className={`rounded-xl border px-2.5 py-2 text-[11px] ${
                  summary.conflictCount > 0
                    ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
                    : summary.tentativeCount > 0
                      ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                      : "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                }`}
              >
                <div className="font-semibold">
                  {summary.conflictCount > 0
                    ? `Конфликт у ${summary.conflictCount} из ${summary.totalCount}`
                    : summary.tentativeCount > 0
                      ? `Под вопросом у ${summary.tentativeCount} из ${summary.totalCount}`
                      : `Все ${summary.totalCount} участников свободны`}
                </div>
                {summary.conflictCount > 0 || summary.tentativeCount > 0 ? (
                  <div className="mt-1 space-y-0.5 text-[10px] opacity-90">
                    {attendees
                      .filter(
                        (a) =>
                          a.selectedSlotStatus === "busy" ||
                          a.selectedSlotStatus === "oof" ||
                          a.selectedSlotStatus === "tentative",
                      )
                      .slice(0, 4)
                      .map((a) => (
                        <div key={a.key} className="truncate">
                          • {a.displayName} — {BUSY_META[a.selectedSlotStatus].label}
                        </div>
                      ))}
                  </div>
                ) : (
                  <div className="mt-0.5 text-[10px] opacity-85">
                    Пересечений в LSM.Comms{data?.ewsUsed ? " и Exchange" : ""} не найдено
                  </div>
                )}
              </div>
            ) : (
              <div className="text-[11px] text-slate-500">Загрузка расписания...</div>
            )}
          </div>

          {/* Suggested Times List */}
          <div className="flex flex-1 min-h-0 flex-col">
            <div className="flex items-center justify-between px-3.5 pt-2.5 pb-1.5">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <Sparkles className="h-3.5 w-3.5 text-emerald-400" />
                Подходящее время
              </span>
              <span className="text-[10px] text-slate-500">{selectedDuration} мин</span>
            </div>

            <div
              className={`lsm-scroll flex-1 overflow-y-auto px-2.5 pb-3 space-y-1.5 ${
                mode === "embedded" ? "max-h-[290px]" : "max-h-[340px] lg:max-h-none"
              }`}
            >
              {suggestedSlots.length === 0 ? (
                <div className="rounded-xl border border-white/[0.06] bg-[#0e1621]/60 p-4 text-center text-xs text-slate-500">
                  {loading
                    ? "Ищем свободные окна..."
                    : "На этот день нет подходящих слотов. Попробуйте другой день или уменьшите длительность."}
                </div>
              ) : (
                suggestedSlots.map((slot) => {
                  const startHM = formatZonedHM(slot.startAt, timezone);
                  const endHM = formatZonedHM(slot.endAt, timezone);
                  const isActive = startHM === timeStr;
                  return (
                    <button
                      key={slot.startAt}
                      type="button"
                      data-testid={`sa-suggested-slot-${startHM}`}
                      data-all-free={slot.allFree ? "true" : "false"}
                      onClick={() => handleApplySuggestedSlot(slot)}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                        isActive
                          ? "border-sky-400/70 bg-sky-500/20 text-white shadow-sm"
                          : slot.allFree
                            ? "border-emerald-500/25 bg-[#0e1621]/80 text-slate-100 hover:border-emerald-400/50 hover:bg-emerald-500/10"
                            : "border-white/[0.06] bg-[#0e1621]/60 text-slate-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs font-semibold">
                          <span>
                            {startHM} – {endHM}
                          </span>
                          {isActive && <Check className="h-3.5 w-3.5 text-sky-300" />}
                        </div>
                        <div className="mt-0.5 truncate text-[10px] text-slate-400">
                          {slot.allFree
                            ? slot.withinWorkingHours
                              ? "Рабочие часы • без конфликтов"
                              : "Вне рабочих часов • без конфликтов"
                            : `Конфликт: ${slot.conflictAttendees.map((c) => c.displayName).join(", ")}`}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          slot.allFree
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                            : "border-amber-500/40 bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {slot.availableCount}/{slot.totalCount}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
