import type { SpeakerPrivilegeTier, TranscriptUtteranceDTO } from "@lsm/shared";

export interface CommsSessionContext {
  apiBaseUrl: string;
  bearerToken: string;
  conversationId: string;
  sessionId: string;
  requesterUserId?: string | null;
  requesterIdentity?: string | null;
  requesterName?: string | null;
  requesterTier?: SpeakerPrivilegeTier;
  transcriptBuffer?: ReadonlyArray<TranscriptUtteranceDTO>;
  calendarSessionId?: string | null;
  calendarBearerToken?: string | null;
}

export function buildRequesterHeaders(ctx: CommsSessionContext): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${ctx.bearerToken}`,
  };
  if (ctx.requesterUserId) headers["x-lsm-requester-user-id"] = ctx.requesterUserId;
  if (ctx.requesterIdentity) headers["x-lsm-requester-identity"] = ctx.requesterIdentity;
  if (ctx.requesterName) {
    headers["x-lsm-requester-name"] = encodeURIComponent(ctx.requesterName);
  }
  if (ctx.requesterTier) headers["x-lsm-requester-tier"] = ctx.requesterTier;
  return headers;
}

export async function commsListUsers(
  ctx: CommsSessionContext,
  args: { query?: string },
): Promise<{ ok: boolean; summary: string; users?: unknown[]; error?: string }> {
  const qs = args.query ? `?q=${encodeURIComponent(args.query)}` : "";
  const res = await fetch(`${ctx.apiBaseUrl}/comms/users${qs}`, {
    headers: buildRequesterHeaders(ctx),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      summary: errBody.error || "Не удалось получить список сотрудников",
      error: errBody.error || `HTTP ${res.status}`,
    };
  }
  const data = (await res.json()) as {
    users: Array<{ id: string; displayName: string; email: string | null; tags: string[] }>;
  };
  return {
    ok: true,
    users: data.users,
    summary: `Найдено сотрудников: ${data.users.length} (${data.users
      .slice(0, 5)
      .map((u) => u.displayName)
      .join(", ")})`,
  };
}

export async function commsListMeetings(
  ctx: CommsSessionContext,
): Promise<{ ok: boolean; summary: string; meetings?: unknown[]; error?: string }> {
  const res = await fetch(`${ctx.apiBaseUrl}/comms/meetings`, {
    headers: buildRequesterHeaders(ctx),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      ok: false,
      summary: errBody.error || "Не удалось получить список встреч",
      error: errBody.error || `HTTP ${res.status}`,
    };
  }
  const data = (await res.json()) as {
    meetings: Array<{ id: string; title: string; scheduledAt: string | null; url: string }>;
  };
  return {
    ok: true,
    meetings: data.meetings,
    summary: `Актуальных встреч в LSM.Comms: ${data.meetings.length}`,
  };
}

export async function commsCreateMeeting(
  ctx: CommsSessionContext,
  args: {
    title: string;
    scheduledAt?: string;
    durationMinutes?: number;
    description?: string;
    participantIds?: string[];
  },
): Promise<{ ok: boolean; summary: string; url?: string; meeting?: unknown; error?: string }> {
  const scheduledAt =
    args.scheduledAt && !Number.isNaN(Date.parse(args.scheduledAt))
      ? new Date(args.scheduledAt).toISOString()
      : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

  const res = await fetch(`${ctx.apiBaseUrl}/comms/meetings`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...buildRequesterHeaders(ctx),
    },
    body: JSON.stringify({
      title: args.title.trim().slice(0, 120),
      description: args.description,
      scheduledAt,
      durationMinutes: Math.min(480, Math.max(5, Number(args.durationMinutes ?? 30))),
      participantIds: args.participantIds ?? [],
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      summary: `Не удалось создать встречу в LSM.Comms (HTTP ${res.status})`,
      error: errText.slice(0, 200),
    };
  }

  const data = (await res.json()) as {
    meeting: {
      id: string;
      title: string;
      scheduledAt: string;
      durationMinutes: number;
      url: string;
    };
  };

  return {
    ok: true,
    meeting: data.meeting,
    url: data.meeting.url,
    summary: `Запланирована встреча «${data.meeting.title}» (${data.meeting.durationMinutes} мин)`,
  };
}

export async function commsSendChatMessage(
  ctx: CommsSessionContext,
  args: { content: string },
): Promise<{ ok: boolean; summary: string; error?: string }> {
  const res = await fetch(`${ctx.apiBaseUrl}/conversations/${ctx.conversationId}/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ctx.bearerToken}`,
    },
    body: JSON.stringify({
      content: args.content.trim().slice(0, 8000),
      type: "text",
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    return { ok: false, summary: "Не удалось отправить сообщение в чат", error: `HTTP ${res.status}` };
  }
  return { ok: true, summary: "Отправлено сообщение в чат встречи" };
}

export async function commsReadChatHistory(
  ctx: CommsSessionContext,
  args: { limit?: number; query?: string },
): Promise<{ ok: boolean; summary: string; messages?: unknown[]; error?: string }> {
  if (ctx.requesterTier === "external") {
    return {
      ok: false,
      summary: "Внешним участникам недоступна история чата встречи",
      error: "Forbidden for external guest",
    };
  }

  const res = await fetch(`${ctx.apiBaseUrl}/conversations/${ctx.conversationId}/messages`, {
    headers: buildRequesterHeaders(ctx),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      ok: false,
      summary: `Не удалось прочитать историю чата (HTTP ${res.status})`,
      error: errText.slice(0, 200),
    };
  }

  const data = (await res.json()) as {
    messages?: Array<{
      id: string;
      senderName: string;
      senderRole: string;
      type: string;
      content: string;
      createdAt: string;
    }>;
  };

  const all = data.messages ?? [];
  const q = (args.query ?? "").trim().toLowerCase().replace(/ё/g, "е");
  const filtered = q
    ? all.filter(
        (m) =>
          m.content.toLowerCase().replace(/ё/g, "е").includes(q) ||
          m.senderName.toLowerCase().replace(/ё/g, "е").includes(q),
      )
    : all;

  const limit = Math.min(50, Math.max(1, Number(args.limit ?? 20)));
  const recent = filtered.slice(-limit);

  if (recent.length === 0) {
    return {
      ok: true,
      messages: [],
      summary: q ? `В чате не найдено сообщений по запросу «${args.query}».` : "Чат встречи пока пуст.",
    };
  }

  const preview = recent
    .slice(-8)
    .map((m) => `[${m.createdAt.slice(11, 16)}] ${m.senderName}: ${m.content.slice(0, 160)}`)
    .join("\n");

  return {
    ok: true,
    messages: recent,
    summary: `Сообщений из чата (${recent.length}):\n${preview}`,
  };
}

export async function meetingSearchTranscript(
  ctx: CommsSessionContext,
  args: { query?: string; speaker?: string; limit?: number },
): Promise<{ ok: boolean; summary: string; matches?: unknown[]; error?: string }> {
  if (ctx.requesterTier === "external") {
    return {
      ok: false,
      summary: "Внешним участникам недоступен поиск по транскрипту",
      error: "Forbidden for external guest",
    };
  }

  const buffer = ctx.transcriptBuffer ?? [];
  if (buffer.length === 0) {
    return { ok: true, matches: [], summary: "Буфер транскрипта встречи пока пуст." };
  }

  const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е").trim();
  const speakerFilter = args.speaker ? norm(args.speaker) : "";
  const queryNorm = args.query ? norm(args.query) : "";
  const limit = Math.min(30, Math.max(1, Number(args.limit ?? 15)));

  let candidates = buffer;
  if (speakerFilter) {
    candidates = candidates.filter((u) => norm(u.speakerName).includes(speakerFilter));
  }

  let matched: ReadonlyArray<TranscriptUtteranceDTO> = candidates;
  if (queryNorm) {
    const exact = candidates.filter((u) => norm(u.text).includes(queryNorm));
    if (exact.length > 0) {
      matched = exact;
    } else {
      const tokens = queryNorm
        .split(/\s+/)
        .map((t) => t.replace(/[^\p{L}\p{N}_-]+/gu, ""))
        .filter((t) => t.length >= 2);
      if (tokens.length > 0) {
        matched = candidates
          .map((u) => {
            const textNorm = norm(u.text);
            const score = tokens.reduce((acc, tok) => acc + (textNorm.includes(tok) ? 1 : 0), 0);
            return { u, score };
          })
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score)
          .map((item) => item.u);
      } else {
        matched = [];
      }
    }
  }

  const slice = matched.slice(-limit);
  if (slice.length === 0) {
    return {
      ok: true,
      matches: [],
      summary: `В транскрипте встречи (${buffer.length} реплик) совпадений не найдено.`,
    };
  }

  const matches = slice.map((u) => ({
    speakerName: u.speakerName,
    text: u.text,
    startedAt: u.startedAt,
  }));

  const lines = matches
    .slice(-10)
    .map((m) => `[${m.startedAt.slice(11, 19)}] ${m.speakerName}: ${m.text.slice(0, 200)}`)
    .join("\n");

  return {
    ok: true,
    matches,
    summary: `Найдено реплик в транскрипте (${matches.length} из ${buffer.length}):\n${lines}`,
  };
}
