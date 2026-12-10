import { buildRequesterHeaders, type CommsSessionContext } from "./comms.js";

export interface RoomToolResponse {
  ok: boolean;
  summary: string;
  error?: string;
  [k: string]: unknown;
}

function buildRequesterPayload(ctx: CommsSessionContext, reason?: string) {
  return {
    requesterUserId: ctx.requesterUserId ?? null,
    requesterIdentity: ctx.requesterIdentity ?? null,
    requesterName: ctx.requesterName ?? null,
    requesterTier: ctx.requesterTier,
    ...(reason ? { reason: reason.slice(0, 480) } : {}),
  };
}

async function callRoomEndpoint(
  ctx: CommsSessionContext,
  pathSuffix: string,
  method: "GET" | "POST",
  body?: Record<string, unknown>,
): Promise<RoomToolResponse> {
  const headers: Record<string, string> = {
    ...buildRequesterHeaders(ctx),
    ...(method === "POST" ? { "content-type": "application/json" } : {}),
  };
  const res = await fetch(`${ctx.apiBaseUrl}/sessions/${ctx.sessionId}${pathSuffix}`, {
    method,
    headers,
    ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    signal: AbortSignal.timeout(12_000),
  });

  const data = (await res.json().catch(() => ({}))) as Partial<RoomToolResponse> & {
    error?: string;
  };
  if (!res.ok || data.ok === false) {
    return {
      ...data,
      ok: false,
      summary: data.summary || data.error || `Ошибка управления комнатой (HTTP ${res.status})`,
      error: data.error || `HTTP ${res.status}`,
    };
  }
  return {
    ...data,
    ok: true,
    summary: data.summary || "Действие в комнате выполнено",
  };
}

export async function roomGetState(ctx: CommsSessionContext): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/state", "GET");
}

export async function roomRecording(
  ctx: CommsSessionContext,
  args: { action: "start" | "stop"; mode?: "audio_video" | "audio_only"; reason?: string },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/recording", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
    action: args.action,
    ...(args.mode ? { mode: args.mode } : {}),
  });
}

export async function roomModerate(
  ctx: CommsSessionContext,
  args: {
    action:
      | "mute_audio"
      | "mute_video"
      | "mute_all"
      | "kick"
      | "restrict_publish"
      | "allow_publish";
    targetIdentity?: string;
    targetName?: string;
    reason?: string;
  },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/moderate", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
    action: args.action,
    ...(args.targetIdentity ? { targetIdentity: args.targetIdentity } : {}),
    ...(args.targetName ? { targetName: args.targetName } : {}),
  });
}

export async function roomLobbyAction(
  ctx: CommsSessionContext,
  args: {
    action: "list" | "admit" | "reject" | "admit_all";
    requestId?: string;
    guestName?: string;
    reason?: string;
  },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/lobby", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
    action: args.action,
    ...(args.requestId ? { requestId: args.requestId } : {}),
    ...(args.guestName ? { guestName: args.guestName } : {}),
  });
}

export async function roomUpdateSettings(
  ctx: CommsSessionContext,
  args: {
    title?: string;
    lobbyEnabled?: boolean;
    allowExternalGuests?: boolean;
    reason?: string;
  },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/settings", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.lobbyEnabled !== undefined ? { lobbyEnabled: args.lobbyEnabled } : {}),
    ...(args.allowExternalGuests !== undefined
      ? { allowExternalGuests: args.allowExternalGuests }
      : {}),
  });
}

export async function roomInviteColleague(
  ctx: CommsSessionContext,
  args: {
    userId?: string;
    query?: string;
    withVideo?: boolean;
    reason?: string;
  },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/invite", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
    ...(args.userId ? { userId: args.userId } : {}),
    ...(args.query ? { query: args.query } : {}),
    withVideo: args.withVideo ?? true,
  });
}

export async function roomEndMeeting(
  ctx: CommsSessionContext,
  args: { reason?: string },
): Promise<RoomToolResponse> {
  return callRoomEndpoint(ctx, "/room/end", "POST", {
    ...buildRequesterPayload(ctx, args.reason),
  });
}
