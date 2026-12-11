import type {
  CalendarAvailabilityResponseDTO,
  ConnectorCalendarScheduleResponseDTO,
} from "@lsm/shared";
import { buildRequesterHeaders, type CommsSessionContext } from "./comms.js";

function resolveCalendarAuth(ctx: CommsSessionContext): {
  sessionId: string;
  bearerToken: string;
} | null {
  const sessionId = ctx.calendarSessionId ?? ctx.sessionId;
  const bearerToken = ctx.calendarBearerToken ?? ctx.bearerToken;
  if (!sessionId || sessionId.startsWith("chat-mention:") || !bearerToken) {
    return null;
  }
  return { sessionId, bearerToken };
}

function toValidIso(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function formatShortTime(iso: string, timezone?: string): string {
  try {
    return new Intl.DateTimeFormat("ru-RU", {
      timeZone: timezone || "UTC",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(iso));
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export async function calendarCheckAvailability(
  ctx: CommsSessionContext,
  args: {
    from?: string;
    to?: string;
    queries?: string[];
    userIds?: string[];
    emails?: string[];
    durationMinutes?: number;
    slotStepMinutes?: number;
    proposedStartAt?: string;
    timezone?: string;
    includeOrganizer?: boolean;
  },
): Promise<{
  ok: boolean;
  summary: string;
  availability?: CalendarAvailabilityResponseDTO;
  error?: string;
}> {
  if (ctx.requesterTier === "external") {
    return {
      ok: false,
      summary: "Внешним участникам недоступна проверка корпоративного календаря и занятости.",
      error: "Forbidden for external guest",
    };
  }

  const calAuth = resolveCalendarAuth(ctx);
  if (!calAuth) {
    return {
      ok: false,
      summary:
        "Проверка занятости Exchange доступна в контексте активной встречи. Используйте список встреч LSM.Comms.",
      error: "No active meeting session for calendar availability",
    };
  }

  const stepRaw = Number(args.slotStepMinutes ?? 30);
  const slotStepMinutes: 15 | 30 | 60 = stepRaw === 15 ? 15 : stepRaw === 60 ? 60 : 30;
  const durationMinutes = Math.min(480, Math.max(5, Math.round(Number(args.durationMinutes ?? 30))));

  const body: Record<string, unknown> = {
    requesterUserId: ctx.requesterUserId ?? null,
    requesterIdentity: ctx.requesterIdentity ?? null,
    requesterName: ctx.requesterName ?? null,
    requesterTier: ctx.requesterTier,
    includeOrganizer: args.includeOrganizer ?? true,
    durationMinutes,
    slotStepMinutes,
  };

  const fromIso = toValidIso(args.from);
  const toIso = toValidIso(args.to);
  const proposedIso = toValidIso(args.proposedStartAt);
  if (fromIso) body.from = fromIso;
  if (toIso) body.to = toIso;
  if (proposedIso) body.proposedStartAt = proposedIso;
  if (args.timezone?.trim()) body.timezone = args.timezone.trim().slice(0, 64);
  if (Array.isArray(args.queries) && args.queries.length > 0) {
    body.queries = args.queries.map((q) => String(q).trim()).filter(Boolean).slice(0, 20);
  }
  if (Array.isArray(args.userIds) && args.userIds.length > 0) {
    body.userIds = args.userIds.map(String).slice(0, 50);
  }
  if (Array.isArray(args.emails) && args.emails.length > 0) {
    body.emails = args.emails.map(String).slice(0, 30);
  }

  const res = await fetch(
    `${ctx.apiBaseUrl}/sessions/${encodeURIComponent(calAuth.sessionId)}/calendar/availability`,
    {
      method: "POST",
      headers: {
        ...buildRequesterHeaders(ctx),
        authorization: `Bearer ${calAuth.bearerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    },
  );

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      summary: errBody.error || `Не удалось проверить занятость в календаре (HTTP ${res.status})`,
      error: errBody.error || `HTTP ${res.status}`,
    };
  }

  const data = (await res.json()) as CalendarAvailabilityResponseDTO;
  const tz = data.timezone || args.timezone || "UTC";
  const parts: string[] = [];

  if (data.proposedSummary) {
    const ps = data.proposedSummary;
    parts.push(
      ps.allFree
        ? `Предложенное время ${formatShortTime(ps.startAt, tz)} свободно для всех (${ps.freeCount}/${ps.totalCount}).`
        : `На ${formatShortTime(ps.startAt, tz)} свободны ${ps.freeCount} из ${ps.totalCount} (конфликтов: ${ps.conflictCount}).`,
    );
  }

  const bestSlots = (data.suggestedSlots ?? []).slice(0, 4);
  if (bestSlots.length > 0) {
    const slotStrs = bestSlots.map((s) => {
      const tag = s.allFree ? "все свободны" : `${s.availableCount}/${s.totalCount} свободны`;
      return `${formatShortTime(s.startAt, tz)} (${tag})`;
    });
    parts.push(`Подходящие слоты (${tz}): ${slotStrs.join("; ")}.`);
  } else {
    parts.push("Свободных слотов в заданном окне не найдено.");
  }

  if (data.ewsWarning) {
    parts.push(`Примечание Exchange: ${data.ewsWarning}`);
  }

  return {
    ok: true,
    availability: data,
    summary: parts.join(" "),
  };
}

export async function calendarListSchedule(
  ctx: CommsSessionContext,
  args: { from?: string; to?: string; timezone?: string; includeCancelled?: boolean },
): Promise<{
  ok: boolean;
  summary: string;
  schedule?: ConnectorCalendarScheduleResponseDTO;
  error?: string;
}> {
  if (ctx.requesterTier === "external") {
    return {
      ok: false,
      summary: "Внешним участникам недоступно корпоративное расписание.",
      error: "Forbidden for external guest",
    };
  }

  const calAuth = resolveCalendarAuth(ctx);
  if (!calAuth) {
    return {
      ok: false,
      summary:
        "Расписание Exchange доступно в контексте активной встречи. Используйте список встреч LSM.Comms.",
      error: "No active meeting session for calendar schedule",
    };
  }

  const params = new URLSearchParams();
  const fromIso = toValidIso(args.from);
  const toIso = toValidIso(args.to);
  if (fromIso) params.set("from", fromIso);
  if (toIso) params.set("to", toIso);
  if (args.timezone?.trim()) params.set("timezone", args.timezone.trim().slice(0, 64));
  if (args.includeCancelled) params.set("includeCancelled", "true");
  if (ctx.requesterUserId) params.set("requesterUserId", ctx.requesterUserId);
  if (ctx.requesterIdentity) params.set("requesterIdentity", ctx.requesterIdentity);

  const qs = params.toString();
  const res = await fetch(
    `${ctx.apiBaseUrl}/sessions/${encodeURIComponent(calAuth.sessionId)}/calendar/schedule${qs ? `?${qs}` : ""}`,
    {
      headers: {
        ...buildRequesterHeaders(ctx),
        authorization: `Bearer ${calAuth.bearerToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    },
  );

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      summary: errBody.error || `Не удалось загрузить расписание (HTTP ${res.status})`,
      error: errBody.error || `HTTP ${res.status}`,
    };
  }

  const data = (await res.json()) as ConnectorCalendarScheduleResponseDTO;
  const tz = data.timezone || args.timezone || "UTC";
  if (!data.items || data.items.length === 0) {
    return {
      ok: true,
      schedule: data,
      summary: `У ${data.userName} нет запланированных событий в выбранном периоде.`,
    };
  }

  const list = data.items
    .slice(0, 10)
    .map((ev) => `${formatShortTime(ev.startAt, tz)} — ${ev.title} (${ev.source})`)
    .join("; ");

  return {
    ok: true,
    schedule: data,
    summary: `Расписание ${data.userName} (событий: ${data.items.length}, ${tz}): ${list}`,
  };
}
