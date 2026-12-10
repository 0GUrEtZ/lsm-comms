import type { SpeakerPrivilegeTier } from "@lsm/shared";

export interface CommsSessionContext {
  apiBaseUrl: string;
  bearerToken: string;
  conversationId: string;
  sessionId: string;
  requesterUserId?: string | null;
  requesterIdentity?: string | null;
  requesterName?: string | null;
  requesterTier?: SpeakerPrivilegeTier;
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
