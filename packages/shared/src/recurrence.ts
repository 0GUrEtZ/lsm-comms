import type {
  MeetingAccessPolicy,
  MeetingOccurrenceOverrideDTO,
  MeetingRecurrenceRule,
} from "./schemas.js";

export interface ZonedDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

export interface ExpandedOccurrence {
  occurrenceId: string;
  meetingId: string;
  originalStartAt: string;
  startAt: string;
  endAt: string;
  occurrenceIndex: number;
  isRecurring: boolean;
  isScheduled: boolean;
  isModifiedOccurrence: boolean;
  overrideTitle: string | null;
  overrideDescription: string | null;
  overrideDurationMinutes: number | null;
}

export const ISO_WEEKDAY_SHORT_RU: Record<number, string> = {
  1: "Пн",
  2: "Вт",
  3: "Ср",
  4: "Чт",
  5: "Пт",
  6: "Сб",
  7: "Вс",
};

export const ACCESS_POLICY_LABELS_RU: Record<MeetingAccessPolicy, string> = {
  organizer_only: "Только организатор",
  participants: "Участники встречи",
  all_employees: "Все сотрудники",
  selected_users: "Выбранные сотрудники",
};

export function normalizeTimezone(tz?: string | null): string {
  const candidate = tz?.trim();
  if (!candidate) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "UTC";
  }
}

export function getZonedParts(date: Date, timeZone: string): ZonedDateParts {
  const tz = normalizeTimezone(timeZone);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year ?? date.getUTCFullYear(),
    month: map.month ?? date.getUTCMonth() + 1,
    day: map.day ?? date.getUTCDate(),
    hour: (map.hour ?? 0) % 24,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

export function zonedPartsToUtcDate(parts: ZonedDateParts, timeZone: string): Date {
  const tz = normalizeTimezone(timeZone);
  const desiredUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );

  let guessMs = desiredUtcMs;
  let prevDiff: number | null = null;
  for (let i = 0; i < 4; i++) {
    const actual = getZonedParts(new Date(guessMs), tz);
    const actualAsUtcMs = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    );
    const diff = desiredUtcMs - actualAsUtcMs;
    if (diff === 0) break;
    // DST spring-forward gap: wall-clock time does not exist, so adjustment oscillates.
    // Settle on the post-transition instant (the later wall-clock time).
    if (prevDiff !== null && Math.sign(diff) === -Math.sign(prevDiff)) {
      if (diff > 0) {
        guessMs += diff;
      }
      break;
    }
    prevDiff = diff;
    guessMs += diff;
  }
  return new Date(guessMs);
}

export function getIsoWeekday(year: number, month: number, day: number): number {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function compareYmd(
  a: { year: number; month: number; day: number },
  b: { year: number; month: number; day: number },
): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

function daysBetweenYmd(
  a: { year: number; month: number; day: number },
  b: { year: number; month: number; day: number },
): number {
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.floor((msB - msA) / 86_400_000);
}

export function expandMeetingOccurrences(params: {
  meetingId: string;
  scheduledAt: Date | string | null;
  createdAt: Date | string;
  durationMinutes: number;
  timezone: string;
  recurrence: MeetingRecurrenceRule | null;
  overrides?: MeetingOccurrenceOverrideDTO[];
  rangeStart: Date;
  rangeEnd: Date;
  includeUnscheduled?: boolean;
  maxOccurrences?: number;
}): ExpandedOccurrence[] {
  const baseDurationMinutes = Math.max(5, params.durationMinutes || 60);
  const durationMs = baseDurationMinutes * 60_000;
  const rangeStartMs = params.rangeStart.getTime();
  const rangeEndMs = params.rangeEnd.getTime();
  const maxOccurrences = params.maxOccurrences ?? 250;

  if (!params.scheduledAt) {
    if (!params.includeUnscheduled) return [];
    const start = new Date(params.createdAt);
    const startMs = start.getTime();
    const endMs = startMs + durationMs;
    if (endMs <= rangeStartMs || startMs >= rangeEndMs) return [];
    return [
      {
        occurrenceId: `${params.meetingId}:0`,
        meetingId: params.meetingId,
        originalStartAt: start.toISOString(),
        startAt: start.toISOString(),
        endAt: new Date(endMs).toISOString(),
        occurrenceIndex: 0,
        isRecurring: false,
        isScheduled: false,
        isModifiedOccurrence: false,
        overrideTitle: null,
        overrideDescription: null,
        overrideDurationMinutes: null,
      },
    ];
  }

  const baseStart = new Date(params.scheduledAt);
  const baseStartMs = baseStart.getTime();
  if (!Number.isFinite(baseStartMs)) return [];

  const rule = params.recurrence;
  if (!rule || rule.frequency === "none") {
    const endMs = baseStartMs + durationMs;
    if (endMs <= rangeStartMs || baseStartMs >= rangeEndMs) return [];
    return [
      {
        occurrenceId: `${params.meetingId}:0`,
        meetingId: params.meetingId,
        originalStartAt: baseStart.toISOString(),
        startAt: baseStart.toISOString(),
        endAt: new Date(endMs).toISOString(),
        occurrenceIndex: 0,
        isRecurring: false,
        isScheduled: true,
        isModifiedOccurrence: false,
        overrideTitle: null,
        overrideDescription: null,
        overrideDurationMinutes: null,
      },
    ];
  }

  const overrides = params.overrides ?? [];
  const consumedOverrideIds = new Set<string>();
  const findOverride = (
    occStartMs: number,
    _occIndex: number,
  ): MeetingOccurrenceOverrideDTO | undefined => {
    for (const ov of overrides) {
      const ovOrigMs = Date.parse(ov.originalStartAt);
      if (Number.isFinite(ovOrigMs) && Math.abs(ovOrigMs - occStartMs) <= 60_000) {
        return ov;
      }
    }
    return undefined;
  };

  const tz = normalizeTimezone(params.timezone);
  const startParts = getZonedParts(baseStart, tz);
  const interval = Math.max(1, Math.min(52, rule.interval || 1));
  const endType = rule.endType ?? "never";
  const untilMs =
    endType === "until" && rule.until ? new Date(rule.until).getTime() : Number.POSITIVE_INFINITY;
  const maxCount =
    endType === "count" && rule.count ? Math.max(1, Math.min(365, rule.count)) : Number.POSITIVE_INFINITY;

  const hardStopMs = Math.min(rangeEndMs, untilMs);

  const results: ExpandedOccurrence[] = [];
  const emitIfInRange = (occStart: Date, occurrenceIndex: number): boolean => {
    const origStartMs = occStart.getTime();
    if (origStartMs > untilMs) return false;
    const origIso = occStart.toISOString();
    const ov = findOverride(origStartMs, occurrenceIndex);
    if (ov) {
      consumedOverrideIds.add(ov.id);
      if (ov.isCancelled) {
        // Пропускаем отменённый экземпляр, но продолжаем серию!
        return origStartMs < rangeEndMs;
      }
      const effStartMs = ov.overrideStartAt ? Date.parse(ov.overrideStartAt) : origStartMs;
      const effDurationMin = ov.overrideDurationMinutes ?? baseDurationMinutes;
      const effEndMs = effStartMs + Math.max(5, effDurationMin) * 60_000;
      if (effEndMs > rangeStartMs && effStartMs < rangeEndMs) {
        results.push({
          occurrenceId: `${params.meetingId}:${occurrenceIndex}`,
          meetingId: params.meetingId,
          originalStartAt: origIso,
          startAt: new Date(effStartMs).toISOString(),
          endAt: new Date(effEndMs).toISOString(),
          occurrenceIndex,
          isRecurring: true,
          isScheduled: true,
          isModifiedOccurrence: true,
          overrideTitle: ov.overrideTitle,
          overrideDescription: ov.overrideDescription,
          overrideDurationMinutes: ov.overrideDurationMinutes,
        });
      }
      return results.length < maxOccurrences && origStartMs < rangeEndMs;
    }

    if (origStartMs >= rangeEndMs) return false;
    const endMs = origStartMs + durationMs;
    if (endMs > rangeStartMs && origStartMs < rangeEndMs) {
      results.push({
        occurrenceId: `${params.meetingId}:${occurrenceIndex}`,
        meetingId: params.meetingId,
        originalStartAt: origIso,
        startAt: origIso,
        endAt: new Date(endMs).toISOString(),
        occurrenceIndex,
        isRecurring: true,
        isScheduled: true,
        isModifiedOccurrence: false,
        overrideTitle: null,
        overrideDescription: null,
        overrideDurationMinutes: null,
      });
    }
    return results.length < maxOccurrences;
  };

  const appendMovedOverridesIntoRange = (): ExpandedOccurrence[] => {
    // Если какой-то экземпляр был перенесён из-за пределов [rangeStart, rangeEnd] ВНУТРЬ этого интервала
    for (const ov of overrides) {
      if (ov.isCancelled || consumedOverrideIds.has(ov.id) || !ov.overrideStartAt) continue;
      const effStartMs = Date.parse(ov.overrideStartAt);
      if (!Number.isFinite(effStartMs)) continue;
      const effDurationMin = ov.overrideDurationMinutes ?? baseDurationMinutes;
      const effEndMs = effStartMs + Math.max(5, effDurationMin) * 60_000;
      if (effEndMs > rangeStartMs && effStartMs < rangeEndMs) {
        results.push({
          occurrenceId: `${params.meetingId}:${ov.occurrenceIndex}`,
          meetingId: params.meetingId,
          originalStartAt: ov.originalStartAt,
          startAt: new Date(effStartMs).toISOString(),
          endAt: new Date(effEndMs).toISOString(),
          occurrenceIndex: ov.occurrenceIndex,
          isRecurring: true,
          isScheduled: true,
          isModifiedOccurrence: true,
          overrideTitle: ov.overrideTitle,
          overrideDescription: ov.overrideDescription,
          overrideDurationMinutes: ov.overrideDurationMinutes,
        });
      }
    }
    results.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));
    return results;
  };

  if (baseStartMs > hardStopMs) return appendMovedOverridesIntoRange();

  if (rule.frequency === "daily") {
    let step = 0;
    if (endType !== "count" && baseStartMs < rangeStartMs - durationMs) {
      const approxDays = Math.floor((rangeStartMs - durationMs - baseStartMs) / 86_400_000);
      step = Math.max(0, Math.floor(approxDays / interval) - 1);
    }
    let safety = 0;
    while (safety < 2000 && step < maxCount) {
      safety += 1;
      const ymd = addCalendarDays(startParts.year, startParts.month, startParts.day, step * interval);
      const occStart = zonedPartsToUtcDate({ ...startParts, ...ymd }, tz);
      if (occStart.getTime() > hardStopMs) break;
      if (!emitIfInRange(occStart, step)) break;
      step += 1;
    }
    return appendMovedOverridesIntoRange();
  }

  if (rule.frequency === "weekdays") {
    let emittedCount = 0;
    let dayOffset = 0;
    if (endType !== "count" && baseStartMs < rangeStartMs - durationMs) {
      const approxDays = Math.floor((rangeStartMs - durationMs - baseStartMs) / 86_400_000);
      dayOffset = Math.max(0, approxDays - 2);
      const fullWeeks = Math.floor(dayOffset / 7);
      const remDays = dayOffset % 7;
      let weekdaysInRem = 0;
      for (let r = 0; r < remDays; r++) {
        const ymd = addCalendarDays(startParts.year, startParts.month, startParts.day, r);
        if (getIsoWeekday(ymd.year, ymd.month, ymd.day) <= 5) {
          weekdaysInRem += 1;
        }
      }
      emittedCount = fullWeeks * 5 + weekdaysInRem;
    }
    let safety = 0;
    while (safety < 4000 && emittedCount < maxCount) {
      safety += 1;
      const ymd = addCalendarDays(startParts.year, startParts.month, startParts.day, dayOffset);
      const isoDow = getIsoWeekday(ymd.year, ymd.month, ymd.day);
      dayOffset += 1;
      if (isoDow > 5) continue;
      const occStart = zonedPartsToUtcDate({ ...startParts, ...ymd }, tz);
      if (occStart.getTime() > hardStopMs) break;
      if (!emitIfInRange(occStart, emittedCount)) break;
      emittedCount += 1;
    }
    return appendMovedOverridesIntoRange();
  }

  if (rule.frequency === "weekly") {
    const startDow = getIsoWeekday(startParts.year, startParts.month, startParts.day);
    const weekdays =
      rule.byWeekday && rule.byWeekday.length > 0
        ? Array.from(new Set(rule.byWeekday.filter((d) => d >= 1 && d <= 7))).sort((a, b) => a - b)
        : [startDow];

    const startWeekMonday = addCalendarDays(
      startParts.year,
      startParts.month,
      startParts.day,
      -(startDow - 1),
    );
    const startYmd = { year: startParts.year, month: startParts.month, day: startParts.day };

    let weekIndex = 0;
    let emittedCount = 0;
    if (endType !== "count" && baseStartMs < rangeStartMs - durationMs) {
      const rangeStartParts = getZonedParts(new Date(rangeStartMs - durationMs), tz);
      const totalDays = daysBetweenYmd(startWeekMonday, rangeStartParts);
      const weeks = Math.floor(totalDays / (7 * interval));
      if (weeks > 1) {
        weekIndex = weeks - 1;
        const skippedInFirstWeek = weekdays.filter((d) => d < startDow).length;
        emittedCount = Math.max(0, weekIndex * weekdays.length - skippedInFirstWeek);
      }
    }

    let safety = 0;
    while (safety < 1000 && emittedCount < maxCount) {
      safety += 1;
      const weekMonday = addCalendarDays(
        startWeekMonday.year,
        startWeekMonday.month,
        startWeekMonday.day,
        weekIndex * interval * 7,
      );
      let exceeded = false;
      for (const dow of weekdays) {
        if (emittedCount >= maxCount) {
          exceeded = true;
          break;
        }
        const ymd = addCalendarDays(weekMonday.year, weekMonday.month, weekMonday.day, dow - 1);
        if (compareYmd(ymd, startYmd) < 0) continue;
        const occStart = zonedPartsToUtcDate({ ...startParts, ...ymd }, tz);
        if (occStart.getTime() > hardStopMs) {
          exceeded = true;
          break;
        }
        if (!emitIfInRange(occStart, emittedCount)) {
          exceeded = true;
          break;
        }
        emittedCount += 1;
      }
      if (exceeded) break;
      weekIndex += 1;
    }
    return appendMovedOverridesIntoRange();
  }

  if (rule.frequency === "monthly") {
    let step = 0;
    if (endType !== "count" && baseStartMs < rangeStartMs - durationMs) {
      const rangeStartParts = getZonedParts(new Date(rangeStartMs - durationMs), tz);
      const monthDiff =
        (rangeStartParts.year - startParts.year) * 12 + (rangeStartParts.month - startParts.month);
      step = Math.max(0, Math.floor(monthDiff / interval) - 1);
    }

    let safety = 0;
    while (safety < 500 && step < maxCount) {
      safety += 1;
      const totalMonths = startParts.year * 12 + (startParts.month - 1) + step * interval;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const clampedDay = Math.min(startParts.day, daysInMonth(year, month));
      const occStart = zonedPartsToUtcDate(
        {
          ...startParts,
          year,
          month,
          day: clampedDay,
        },
        tz,
      );
      if (occStart.getTime() > hardStopMs) break;
      if (!emitIfInRange(occStart, step)) break;
      step += 1;
    }
    return appendMovedOverridesIntoRange();
  }

  return appendMovedOverridesIntoRange();
}

export function formatRecurrenceSummary(
  rule: MeetingRecurrenceRule | null | undefined,
  scheduledAt?: string | null,
  timezone?: string | null,
): string {
  if (!rule || rule.frequency === "none") {
    return "Без повторения";
  }

  const interval = Math.max(1, rule.interval || 1);
  const tz = timezone ? normalizeTimezone(timezone) : undefined;
  let base = "";

  switch (rule.frequency) {
    case "daily":
      base = interval === 1 ? "Ежедневно" : `Каждые ${interval} дн.`;
      break;
    case "weekdays":
      base = "По будням (Пн–Пт)";
      break;
    case "weekly": {
      const days =
        rule.byWeekday && rule.byWeekday.length > 0
          ? Array.from(new Set(rule.byWeekday))
              .sort((a, b) => a - b)
              .map((d) => ISO_WEEKDAY_SHORT_RU[d] ?? "")
              .filter(Boolean)
              .join(", ")
          : scheduledAt
            ? (() => {
                const d = new Date(scheduledAt);
                if (!Number.isFinite(d.getTime())) return "";
                const dow = tz
                  ? (() => {
                      const p = getZonedParts(d, tz);
                      return getIsoWeekday(p.year, p.month, p.day);
                    })()
                  : d.getDay() === 0
                    ? 7
                    : d.getDay();
                return ISO_WEEKDAY_SHORT_RU[dow] ?? "";
              })()
            : "";
      const prefix =
        interval === 1 ? "Еженедельно" : interval === 2 ? "Раз в 2 недели" : `Каждые ${interval} нед.`;
      base = days ? `${prefix} (${days})` : prefix;
      break;
    }
    case "monthly":
      base = interval === 1 ? "Ежемесячно" : `Каждые ${interval} мес.`;
      break;
  }

  if (rule.endType === "until" && rule.until) {
    const d = new Date(rule.until);
    if (Number.isFinite(d.getTime())) {
      const formatted = d.toLocaleDateString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        ...(tz ? { timeZone: tz } : {}),
      });
      return `${base}, до ${formatted}`;
    }
  } else if (rule.endType === "count" && rule.count) {
    return `${base}, ${rule.count} раз(а)`;
  }

  return base;
}
