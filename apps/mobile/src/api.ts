import type {
  AgentHeartbeatEventDTO,
  AgentMode,
  AgentPoolStatusDTO,
  AgentToolExecutionDTO,
  AiAgentUsageStatsDTO,
  AiUsageRange,
  AttachmentDTO,
  CalendarEventDTO,
  CallInviteDTO,
  ChatFolderDTO,
  ChatMessageDTO,
  ConversationAttachmentItemDTO,
  ConversationLinkItemDTO,
  ConversationMemberDTO,
  ConversationSummaryDTO,
  DirectCallDTO,
  GlobalSearchMessageDTO,
  JoinMeetingResponse,
  MeetingActionItemDTO,
  MeetingActionItemStatus,
  MeetingAiInsightsDTO,
  MeetingCatchUpResponseDTO,
  MeetingInsightsResponseDTO,
  MeetingSlugInfoDTO,
  MeetingSummary,
  PinScope,
  PollDTO,
  PublicUser,
  RegisteredAgentDTO,
  TranscriptUtteranceDTO,
  UserPresenceDTO,
} from "./types";

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request<T>(
  baseUrl: string,
  path: string,
  options: RequestInit & { timeoutMs?: number } = {},
  token?: string | null,
): Promise<T> {
  const { timeoutMs, signal: externalSignal, ...fetchOptions } = options;
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const isFormData = fetchOptions.body instanceof FormData;
  const effectiveTimeoutMs = timeoutMs ?? (isFormData ? 60_000 : 15_000);
  const headers: Record<string, string> = {
    ...(fetchOptions.body && !isFormData ? { "content-type": "application/json" } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  let controller: AbortController | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let signal = externalSignal;
  let onExternalAbort: (() => void) | null = null;

  if (effectiveTimeoutMs > 0) {
    controller = new AbortController();
    signal = controller.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        onExternalAbort = () => controller?.abort();
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    timerId = setTimeout(() => controller?.abort(), effectiveTimeoutMs);
  }

  try {
    const res = await fetch(`${normalizedBase}${path}`, {
      ...fetchOptions,
      headers: {
        ...headers,
        ...(fetchOptions.headers as Record<string, string> | undefined),
      },
      signal,
    });

    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(
        typeof data.error === "string" ? data.error : `HTTP ${res.status}`,
        res.status,
      );
    }
    return data as T;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function buildAuthAssetUrl(baseUrl: string, assetPath: string, token: string): string {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const full = assetPath.startsWith("http") ? assetPath : `${normalizedBase}${assetPath}`;
  const sep = full.includes("?") ? "&" : "?";
  return `${full}${sep}token=${encodeURIComponent(token)}`;
}

/**
 * When testing on Android Emulator against a local API (10.0.2.2), LiveKit public URL
 * from server env may still return ws://localhost:7880; rewrite localhost -> 10.0.2.2
 * if serverUrl uses 10.0.2.2 so native WebRTC connects cleanly.
 */
export function resolveLivekitUrlForDevice(serverUrl: string, rawLivekitUrl: string): string {
  try {
    const apiHost = new URL(serverUrl).hostname;
    const lk = new URL(rawLivekitUrl);
    if (
      (lk.hostname === "localhost" || lk.hostname === "127.0.0.1") &&
      apiHost !== "localhost" &&
      apiHost !== "127.0.0.1"
    ) {
      lk.hostname = apiHost;
      return lk.toString().replace(/\/$/, "");
    }
  } catch {
    // Keep original URL
  }
  return rawLivekitUrl;
}

export function normalizeCalendarEvent(raw: CalendarEventDTO): CalendarEventDTO {
  const meetingId = raw.meetingId ?? raw.meeting?.id ?? null;
  const title = raw.effectiveTitle || raw.title || raw.meeting?.title || "Встреча";
  const startMs = Date.parse(raw.startAt);
  const endMs = Date.parse(raw.endAt);
  const fallbackDuration =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.max(1, Math.round((endMs - startMs) / 60_000))
      : 30;
  const durationMinutes =
    typeof raw.effectiveDurationMinutes === "number" && Number.isFinite(raw.effectiveDurationMinutes)
      ? raw.effectiveDurationMinutes
      : typeof raw.durationMinutes === "number" && Number.isFinite(raw.durationMinutes)
        ? raw.durationMinutes
        : raw.meeting?.durationMinutes ?? fallbackDuration;
  const occurrenceId =
    raw.occurrenceId ||
    raw.eventId ||
    `${meetingId ?? "event"}-${raw.startAt || "0"}-${raw.occurrenceIndex ?? 0}`;
  const status = raw.meeting?.status ?? raw.status ?? "active";

  return {
    ...raw,
    occurrenceId,
    meetingId,
    effectiveTitle: title,
    effectiveDurationMinutes: durationMinutes,
    eventId: raw.eventId ?? occurrenceId,
    title: raw.title ?? title,
    durationMinutes: raw.durationMinutes ?? durationMinutes,
    status,
    inviteSlug: raw.inviteSlug ?? raw.meeting?.inviteSlug ?? null,
  };
}

export const mobileApi = {
  getAuthProviders: (baseUrl: string) =>
    request<{ local: boolean; oidc: boolean }>(baseUrl, "/api/v1/auth/providers"),

  login: (baseUrl: string, body: { email: string; password: string }) =>
    request<{ token: string; user: PublicUser }>(baseUrl, "/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  register: (baseUrl: string, body: { email: string; password: string; displayName: string }) =>
    request<{ token: string; user: PublicUser }>(baseUrl, "/api/v1/auth/register", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  me: (baseUrl: string, token: string) =>
    request<{ user: PublicUser }>(baseUrl, "/api/v1/auth/me", {}, token),

  listUsers: (baseUrl: string, token: string, q?: string) => {
    const qs = q?.trim() ? `?q=${encodeURIComponent(q.trim())}` : "";
    return request<{ users: PublicUser[]; availableTags?: string[] }>(
      baseUrl,
      `/api/v1/users${qs}`,
      {},
      token,
    );
  },

  getUsersPresence: (baseUrl: string, token: string, userIds?: string[]) => {
    const qs =
      userIds && userIds.length > 0
        ? `?userIds=${encodeURIComponent(userIds.join(","))}`
        : "";
    return request<{ presences: UserPresenceDTO[] }>(
      baseUrl,
      `/api/v1/users/presence${qs}`,
      {},
      token,
    );
  },

  listConversations: (baseUrl: string, token: string) =>
    request<{ conversations: ConversationSummaryDTO[] }>(
      baseUrl,
      "/api/v1/conversations",
      {},
      token,
    ),

  discoverChannels: (baseUrl: string, token: string) =>
    request<{ channels: ConversationSummaryDTO[] }>(
      baseUrl,
      "/api/v1/conversations/discover",
      {},
      token,
    ),

  joinPublicChannel: (baseUrl: string, token: string, conversationId: string) =>
    request<{ conversation: ConversationSummaryDTO }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/join`,
      { method: "POST" },
      token,
    ),

  createDm: (baseUrl: string, token: string, targetUserId: string) =>
    request<{ conversation: ConversationSummaryDTO }>(
      baseUrl,
      "/api/v1/conversations/dm",
      { method: "POST", body: JSON.stringify({ targetUserId }) },
      token,
    ),

  createGroup: (
    baseUrl: string,
    token: string,
    body: { title: string; memberIds: string[]; description?: string },
  ) =>
    request<{ conversation: ConversationSummaryDTO }>(
      baseUrl,
      "/api/v1/conversations/groups",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  createChannel: (
    baseUrl: string,
    token: string,
    body: {
      title: string;
      description?: string;
      isBroadcast?: boolean;
      isPublic?: boolean;
      memberIds?: string[];
    },
  ) =>
    request<{ conversation: ConversationSummaryDTO }>(
      baseUrl,
      "/api/v1/conversations/channels",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updateConversation: (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: {
      title?: string;
      description?: string | null;
      isBroadcast?: boolean;
      isPublic?: boolean;
    },
  ) =>
    request<{ conversation: ConversationSummaryDTO }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  updateConversationPreferences: (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: {
      mutedUntil?: string | null;
      isArchived?: boolean;
      markedUnread?: boolean;
    },
  ) =>
    request<{
      ok: boolean;
      preferences: {
        mutedUntil: string | null;
        isArchived: boolean;
        markedUnread: boolean;
      };
    }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/preferences`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  pinConversation: (
    baseUrl: string,
    token: string,
    conversationId: string,
    pinned: boolean,
  ) =>
    request<{ ok: boolean; isPinned: boolean; pinOrder: number | null }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/pin`,
      { method: "PATCH", body: JSON.stringify({ pinned }) },
      token,
    ),

  listConversationMembers: (baseUrl: string, token: string, conversationId: string) =>
    request<{ members: ConversationMemberDTO[] }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/members`,
      {},
      token,
    ),

  removeConversationMember: (
    baseUrl: string,
    token: string,
    conversationId: string,
    userId: string,
  ) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/members/${userId}`,
      { method: "DELETE" },
      token,
    ),

  markConversationRead: (baseUrl: string, token: string, conversationId: string) =>
    request<{ ok: boolean; lastReadAt?: string }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/read`,
      { method: "POST" },
      token,
    ),

  listChatFolders: (baseUrl: string, token: string) =>
    request<{ folders: ChatFolderDTO[]; totalChatsUnread?: number }>(
      baseUrl,
      "/api/v1/chat-folders",
      {},
      token,
    ),

  listMessages: (
    baseUrl: string,
    token: string,
    conversationId: string,
    options?:
      | boolean
      | {
          q?: string;
          pinnedOnly?: boolean;
          before?: string;
          after?: string;
          limit?: number;
          signal?: AbortSignal;
        },
  ) => {
    const params = new URLSearchParams();
    let signal: AbortSignal | undefined;
    if (typeof options === "boolean") {
      if (options) params.set("pinnedOnly", "true");
    } else if (options) {
      if (options.q?.trim()) params.set("q", options.q.trim());
      if (options.pinnedOnly) params.set("pinnedOnly", "true");
      if (options.before) params.set("before", options.before);
      if (options.after) params.set("after", options.after);
      if (options.limit) params.set("limit", String(options.limit));
      signal = options.signal;
    }
    const qs = params.toString();
    return request<{ messages: ChatMessageDTO[]; hasMore?: boolean; nextCursor?: string | null }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages${qs ? `?${qs}` : ""}`,
      { signal },
      token,
    );
  },

  listMessagesAround: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
    options?: { signal?: AbortSignal },
  ) =>
    request<{
      messages: ChatMessageDTO[];
      anchorMessageId: string;
      hasMoreOlder: boolean;
      hasMoreNewer: boolean;
      olderCursor: string | null;
      newerCursor: string | null;
    }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/around/${messageId}`,
      { signal: options?.signal },
      token,
    ),

  searchGlobalMessages: (
    baseUrl: string,
    token: string,
    options: {
      q?: string;
      conversationId?: string;
      hasAttachment?: boolean;
      limit?: number;
      signal?: AbortSignal;
    },
  ) => {
    const params = new URLSearchParams();
    if (options.q?.trim()) params.set("q", options.q.trim());
    if (options.conversationId) params.set("conversationId", options.conversationId);
    if (options.hasAttachment) params.set("hasAttachment", "true");
    if (options.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    return request<{ messages: GlobalSearchMessageDTO[] }>(
      baseUrl,
      `/api/v1/messages/search${qs ? `?${qs}` : ""}`,
      { signal: options.signal },
      token,
    );
  },

  listConversationAttachments: (
    baseUrl: string,
    token: string,
    conversationId: string,
    options?: {
      kind?: "media" | "files" | "links";
      limit?: number;
      before?: string;
      signal?: AbortSignal;
    },
  ) => {
    const params = new URLSearchParams();
    if (options?.kind) params.set("kind", options.kind);
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.before) params.set("before", options.before);
    const qs = params.toString();
    return request<
      | { kind: "media" | "files"; items: ConversationAttachmentItemDTO[] }
      | { kind: "links"; items: ConversationLinkItemDTO[] }
    >(
      baseUrl,
      `/api/v1/conversations/${conversationId}/attachments${qs ? `?${qs}` : ""}`,
      { signal: options?.signal },
      token,
    );
  },

  listActiveCalls: (baseUrl: string, token: string) =>
    request<{ incomingCalls: DirectCallDTO[] }>(baseUrl, "/api/v1/calls/active", {}, token),

  sendMessage: (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: { content: string; replyToId?: string },
  ) =>
    request<{ message: ChatMessageDTO }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages`,
      { method: "POST", body: JSON.stringify({ ...body, type: "text" }) },
      token,
    ),

  editMessage: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
    content: string,
  ) =>
    request<{ message: ChatMessageDTO }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/${messageId}`,
      { method: "PATCH", body: JSON.stringify({ content }) },
      token,
    ),

  deleteMessage: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
  ) =>
    request<{ ok: boolean; messageId: string; deletedAt: string }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/${messageId}`,
      { method: "DELETE" },
      token,
    ),

  forwardMessages: (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: { messageIds: string[]; targetConversationIds: string[] },
  ) =>
    request<{ messages: ChatMessageDTO[] }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/forward`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  uploadAttachment: (
    baseUrl: string,
    token: string,
    conversationId: string,
    fileOrFiles:
      | { uri: string; name: string; type: string }
      | Array<{ uri: string; name: string; type: string }>,
    options?:
      | string
      | {
          caption?: string;
          replyToId?: string;
          isVoice?: boolean;
          durationSec?: number;
          waveform?: number[];
        },
  ) => {
    const opts = typeof options === "string" ? { caption: options } : options;
    const form = new FormData();
    const files = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
    for (const file of files) {
      form.append("file", file as unknown as Blob);
    }
    if (opts?.caption?.trim()) {
      form.append("caption", opts.caption.trim());
    }
    if (opts?.replyToId) {
      form.append("replyToId", opts.replyToId);
    }
    if (opts?.isVoice) {
      form.append("isVoice", "true");
    }
    if (opts?.durationSec !== undefined && Number.isFinite(opts.durationSec)) {
      form.append("durationSec", String(Math.max(0, Math.round(opts.durationSec))));
    }
    if (opts?.waveform && opts.waveform.length > 0) {
      form.append("waveform", JSON.stringify(opts.waveform));
    }
    return request<{ message: ChatMessageDTO; attachment?: AttachmentDTO; attachments?: AttachmentDTO[] }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/attachments`,
      { method: "POST", body: form },
      token,
    );
  },

  uploadVoiceAttachment: (
    baseUrl: string,
    token: string,
    conversationId: string,
    file: { uri: string; name?: string; type?: string },
    options?: {
      durationSec?: number;
      waveform?: number[];
      replyToId?: string;
    },
  ) => {
    const form = new FormData();
    form.append("file", {
      uri: file.uri,
      name: file.name || `voice-${Date.now()}.m4a`,
      type: file.type || "audio/mp4",
    } as unknown as Blob);
    form.append("isVoice", "true");
    if (options?.durationSec !== undefined && Number.isFinite(options.durationSec)) {
      form.append("durationSec", String(Math.max(0, Math.round(options.durationSec))));
    }
    if (options?.waveform && options.waveform.length > 0) {
      form.append("waveform", JSON.stringify(options.waveform));
    }
    if (options?.replyToId) {
      form.append("replyToId", options.replyToId);
    }
    return request<{ message: ChatMessageDTO; attachment?: AttachmentDTO; attachments?: AttachmentDTO[] }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/attachments`,
      { method: "POST", body: form },
      token,
    );
  },

  createPoll: (
    baseUrl: string,
    token: string,
    conversationId: string,
    body: {
      question: string;
      options: string[];
      allowMultiple?: boolean;
      isAnonymous?: boolean;
    },
  ) =>
    request<{ message: ChatMessageDTO; poll: PollDTO | null }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/polls`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  votePoll: (
    baseUrl: string,
    token: string,
    pollId: string,
    optionIds: string[],
    mode?: "toggle" | "replace",
  ) =>
    request<{ poll: PollDTO | null }>(
      baseUrl,
      `/api/v1/polls/${pollId}/vote`,
      { method: "POST", body: JSON.stringify(mode ? { optionIds, mode } : { optionIds }) },
      token,
    ),

  toggleReaction: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
    emoji: string,
  ) =>
    request<{ messageId: string; reactions: ChatMessageDTO["reactions"] }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/${messageId}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
      token,
    ),

  togglePinMessage: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
    pinned?: boolean,
    scope: PinScope = "all",
  ) =>
    request<{
      messageId: string;
      scope: PinScope;
      pinnedAt: string | null;
      personalPinnedAt: string | null;
    }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/${messageId}/pin`,
      { method: "POST", body: JSON.stringify({ ...(pinned !== undefined ? { pinned } : {}), scope }) },
      token,
    ),

  pinMessage: (
    baseUrl: string,
    token: string,
    conversationId: string,
    messageId: string,
    pinned: boolean,
    scope: PinScope = "all",
  ) =>
    request<{
      messageId: string;
      scope: PinScope;
      pinnedAt: string | null;
      personalPinnedAt: string | null;
    }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/messages/${messageId}/pin`,
      { method: "POST", body: JSON.stringify({ pinned, scope }) },
      token,
    ),

  listMeetings: (baseUrl: string, token: string) =>
    request<{ meetings: MeetingSummary[] }>(baseUrl, "/api/v1/meetings", {}, token),

  createMeeting: (baseUrl: string, token: string, title: string) =>
    request<{ meeting: MeetingSummary }>(
      baseUrl,
      "/api/v1/meetings",
      { method: "POST", body: JSON.stringify({ title }) },
      token,
    ),

  getMeetingBySlug: (baseUrl: string, slug: string) =>
    request<{ meeting: MeetingSlugInfoDTO }>(
      baseUrl,
      `/api/v1/meetings/slug/${encodeURIComponent(slug)}`,
    ),

  joinMeeting: (baseUrl: string, token: string, meetingId: string) =>
    request<JoinMeetingResponse>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/join`,
      { method: "POST" },
      token,
    ),

  endMeeting: (baseUrl: string, token: string, meetingId: string) =>
    request<{ ok: boolean }>(baseUrl, `/api/v1/meetings/${meetingId}/end`, { method: "POST" }, token),

  startRecording: (
    baseUrl: string,
    token: string,
    meetingId: string,
    mode?: "audio_video" | "audio_only",
  ) =>
    request<{ recording: { id: string; mode: "audio_video" | "audio_only" } }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/recording/start`,
      { method: "POST", body: JSON.stringify(mode ? { mode } : {}) },
      token,
    ),

  stopRecording: (baseUrl: string, token: string, meetingId: string) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/recording/stop`,
      { method: "POST" },
      token,
    ),

  listCalendarEvents: async (baseUrl: string, token: string, fromIso: string, toIso: string) => {
    const res = await request<{
      from?: string;
      to?: string;
      events?: CalendarEventDTO[];
      meetings?: MeetingSummary[];
    }>(
      baseUrl,
      `/api/v1/calendar/events?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&includeInstant=true`,
      {},
      token,
    );
    return {
      ...res,
      events: Array.isArray(res.events) ? res.events.map(normalizeCalendarEvent) : [],
    };
  },

  startDirectCall: (
    baseUrl: string,
    token: string,
    conversationId: string,
    withVideo: boolean,
  ) =>
    request<{ call: DirectCallDTO; session: JoinMeetingResponse }>(
      baseUrl,
      `/api/v1/conversations/${conversationId}/call`,
      { method: "POST", body: JSON.stringify({ withVideo }) },
      token,
    ),

  acceptDirectCall: (baseUrl: string, token: string, callId: string) =>
    request<{
      session: JoinMeetingResponse;
      callKind?: "direct_call" | "meeting";
      isInvitedParticipant?: boolean;
    }>(
      baseUrl,
      `/api/v1/calls/${callId}/accept`,
      { method: "POST" },
      token,
    ),

  inviteToCall: (
    baseUrl: string,
    token: string,
    callId: string,
    userIds: string[],
    withVideo = true,
  ) =>
    request<{ invites: CallInviteDTO[] }>(
      baseUrl,
      `/api/v1/calls/${callId}/invite`,
      { method: "POST", body: JSON.stringify({ userIds, withVideo }) },
      token,
    ),

  listCallInvites: (baseUrl: string, token: string, callId: string) =>
    request<{ invites: CallInviteDTO[] }>(
      baseUrl,
      `/api/v1/calls/${callId}/invites`,
      {},
      token,
    ),

  rejoinDirectCall: (baseUrl: string, token: string, callId: string) =>
    request<{ session: JoinMeetingResponse; status: "ringing" | "active" | "ended" }>(
      baseUrl,
      `/api/v1/calls/${callId}/rejoin`,
      { method: "POST" },
      token,
    ),

  cancelCallInvite: (baseUrl: string, token: string, callId: string, inviteId: string) =>
    request<{ ok: boolean; invite?: CallInviteDTO }>(
      baseUrl,
      `/api/v1/calls/${callId}/invites/${inviteId}/cancel`,
      { method: "POST" },
      token,
    ),

  declineDirectCall: (baseUrl: string, token: string, callId: string) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/calls/${callId}/decline`,
      { method: "POST" },
      token,
    ),

  endDirectCall: (baseUrl: string, token: string, callId: string) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/calls/${callId}/end`,
      { method: "POST" },
      token,
    ),

  registerDeviceToken: async (
    baseUrl: string,
    token: string,
    payload: {
      platform: "android_fcm" | "ios_apns" | "ios_voip";
      token: string;
      deviceLabel?: string;
      appVersion?: string;
    },
  ): Promise<boolean> => {
    try {
      await request<{ device: unknown }>(
        baseUrl,
        "/api/v1/devices/token",
        { method: "POST", body: JSON.stringify(payload) },
        token,
      );
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        return false;
      }
      throw err;
    }
  },

  // --- Phase 4: ИИ-агент «Плюшкин» ---
  listAgents: (baseUrl: string, token: string) =>
    request<{ agents: RegisteredAgentDTO[] }>(baseUrl, "/api/v1/agents", {}, token),

  inviteAgent: (baseUrl: string, token: string, meetingId: string, agentId: string, mode: AgentMode) =>
    request<{ session: { id: string } }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agents/${agentId}/invite`,
      { method: "POST", body: JSON.stringify({ mode }) },
      token,
    ),

  disconnectAgent: (baseUrl: string, token: string, meetingId: string, sessionId: string) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agents/${sessionId}`,
      { method: "DELETE" },
      token,
    ),

  switchAgentMode: (baseUrl: string, token: string, meetingId: string, mode: AgentMode) =>
    request<{ ok: boolean; mode: AgentMode }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agent/mode`,
      { method: "POST", body: JSON.stringify({ mode }) },
      token,
    ),

  getAiClientSettings: (baseUrl: string) =>
    request<{
      agentName: string;
      wakeWords: string[];
      clientSttDefault: string;
      serverSttEngine?: string;
      serverSttAvailable?: boolean;
      ttsEngine?: string;
      ttsVoice?: string;
    }>(baseUrl, "/api/v1/ai/client-settings"),

  getAdminAiConfig: (baseUrl: string, token: string) =>
    request<{
      config: {
        ttsEngine: string;
        ttsVoice: string;
        ttsSpeed: number;
      };
    }>(baseUrl, "/api/v1/admin/ai-config", {}, token),

  updateAdminAiConfig: (
    baseUrl: string,
    token: string,
    body: { ttsEngine?: string; ttsVoice?: string; ttsSpeed?: number },
  ) =>
    request<{
      config: {
        ttsEngine: string;
        ttsVoice: string;
        ttsSpeed: number;
      };
    }>(
      baseUrl,
      "/api/v1/admin/ai-config",
      { method: "PUT", body: JSON.stringify(body) },
      token,
    ),

  testAdminAiTts: (
    baseUrl: string,
    token: string,
    body: { ttsEngine?: string; ttsVoice?: string; ttsSpeed?: number; text?: string },
  ) =>
    request<{
      ok: boolean;
      ttsEngine?: string;
      voiceUsed?: string;
      voice?: string;
      latencyMs?: number;
      spokenText?: string;
      audioBase64?: string | null;
      audioMimeType?: string | null;
      error?: string;
    }>(
      baseUrl,
      "/api/v1/admin/ai-config/test-tts",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  getMeetingTranscript: (baseUrl: string, token: string, meetingId: string) =>
    request<{
      segments: TranscriptUtteranceDTO[];
      latestHeartbeat: AgentHeartbeatEventDTO | null;
      toolLogs: AgentToolExecutionDTO[];
    }>(baseUrl, `/api/v1/meetings/${meetingId}/transcript`, {}, token),

  getMeetingInsights: (baseUrl: string, token: string, meetingId: string) =>
    request<MeetingInsightsResponseDTO>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/insights`,
      {},
      token,
    ),

  toggleMeetingActionItem: (
    baseUrl: string,
    token: string,
    meetingId: string,
    itemId: string,
    status: MeetingActionItemStatus,
  ) =>
    request<{
      ok: boolean;
      actionItem: MeetingActionItemDTO;
      insights: MeetingAiInsightsDTO;
    }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/insights/action-items/${encodeURIComponent(itemId)}`,
      { method: "PATCH", body: JSON.stringify({ status }) },
      token,
    ),

  createJiraFromActionItem: (
    baseUrl: string,
    token: string,
    meetingId: string,
    itemId: string,
    body?: {
      projectKey?: string;
      issueType?: string;
      summary?: string;
      description?: string;
    },
  ) =>
    request<{
      ok: boolean;
      alreadyCreated?: boolean;
      jiraKey: string | null;
      jiraUrl: string | null;
      actionItem: MeetingActionItemDTO;
      insights: MeetingAiInsightsDTO;
    }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/insights/action-items/${encodeURIComponent(itemId)}/jira`,
      {
        method: "POST",
        timeoutMs: 25_000,
        body: JSON.stringify(body ?? {}),
      },
      token,
    ),

  requestPlushkinCatchUp: (
    baseUrl: string,
    token: string,
    meetingId: string,
    sinceMinutes?: number,
  ) =>
    request<MeetingCatchUpResponseDTO>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agent/catch-up`,
      {
        method: "POST",
        timeoutMs: 25_000,
        body: JSON.stringify(sinceMinutes ? { sinceMinutes } : {}),
      },
      token,
    ),

  submitTranscriptUtterance: (
    baseUrl: string,
    token: string,
    meetingId: string,
    body: { text: string; source?: string; forceDirect?: boolean },
  ) =>
    request<{ utterance: TranscriptUtteranceDTO }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/transcript/utterances`,
      {
        method: "POST",
        body: JSON.stringify({
          text: body.text,
          isFinal: true,
          source: body.source ?? "manual",
          language: "ru",
          forceDirect: body.forceDirect ?? true,
        }),
      },
      token,
    ),

  submitTranscriptAudioChunk: (
    baseUrl: string,
    token: string,
    meetingId: string,
    body: {
      audioBase64: string;
      mimeType?: string;
      language?: string;
      startedAt?: string;
      endedAt?: string;
      source?: "server_stt" | "client_mobile";
      forceDirect?: boolean;
    },
  ) =>
    request<{
      utterance: TranscriptUtteranceDTO | null;
      ignored?: boolean;
      engine?: string;
      model?: string;
      latencyMs?: number;
    }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/transcript/audio-chunk`,
      {
        method: "POST",
        timeoutMs: 45_000,
        body: JSON.stringify({
          audioBase64: body.audioBase64,
          mimeType: body.mimeType ?? "audio/m4a",
          language: body.language ?? "ru",
          startedAt: body.startedAt,
          endedAt: body.endedAt,
          source: body.source ?? "client_mobile",
          forceDirect: body.forceDirect,
        }),
      },
      token,
    ),

  updateAgentFloor: (
    baseUrl: string,
    token: string,
    meetingId: string,
    body: { speakingIdentities: string[]; bargeIn: boolean },
  ) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agent/floor`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  stopAgentSpeech: (baseUrl: string, token: string, meetingId: string) =>
    request<{ ok: boolean }>(
      baseUrl,
      `/api/v1/meetings/${meetingId}/agent/stop-speech`,
      { method: "POST" },
      token,
    ),

  getAdminAiPool: (baseUrl: string, token: string) =>
    request<{ pool: AgentPoolStatusDTO }>(baseUrl, "/api/v1/admin/ai-config/pool", {}, token),

  getAdminAiUsageStats: (baseUrl: string, token: string, range: AiUsageRange = "7d") =>
    request<{ stats: AiAgentUsageStatsDTO }>(
      baseUrl,
      `/api/v1/admin/ai-config/usage-stats?range=${encodeURIComponent(range)}`,
      {},
      token,
    ),

  scaleAdminAiPool: (
    baseUrl: string,
    token: string,
    action: "scale_up" | "scale_down",
  ) =>
    request<{ ok: boolean; pool: AgentPoolStatusDTO }>(
      baseUrl,
      "/api/v1/admin/ai-config/pool/scale",
      { method: "POST", body: JSON.stringify({ action }) },
      token,
    ),
};
