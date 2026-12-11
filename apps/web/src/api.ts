import type {
  AdminAgentDTO,
  AdminOverviewDTO,
  AdminUpdateAgentInput,
  AdminUpdateUserInput,
  AdminUserDTO,
  AgentHeartbeatEventDTO,
  AgentMode,
  AgentPoolStatusDTO,
  AgentToolExecutionDTO,
  AiAgentPublicConfigDTO,
  AiAgentUsageStatsDTO,
  AiUsageRange,
  AttachmentDTO,
  AuditLogDTO,
  CallInviteDTO,
  CalendarAvailabilityQueryInput,
  CalendarAvailabilityResponseDTO,
  CalendarEventDTO,
  CalendarFeedInfoDTO,
  CancelMeetingOccurrenceInput,
  ChatFolderConversationType,
  ChatFolderDTO,
  ChatFolderIcon,
  ChatMessageDTO,
  ClientReleaseChannel,
  ClientReleaseDTO,
  ClientSttMode,
  CreateJiraFromActionItemInput,
  LatestClientReleasesDTO,
  OAuthExchangeInput,
  OAuthProviderPreset,
  ScheduledMessageDTO,
  ConnectExchangeInput,
  ConversationMemberDTO,
  ConversationSummaryDTO,
  ConversationType,
  CreateMeetingInput,
  CreatePollInput,
  DirectCallDTO,
  ExchangeAccountDTO,
  ExchangeContactDTO,
  ExchangeExternalEventDTO,
  ExchangeMailFolder,
  ExchangeMailFolderDTO,
  ExchangeMailMessageDTO,
  ExchangeMailSettingsDTO,
  ExchangeNotifyMode,
  ExternalInviteDTO,
  JoinGuestResponse,
  JoinMeetingResponse,
  LinkPreviewDTO,
  LobbyRequestDTO,
  LobbyWaitingResponse,
  MediaLibraryItemDTO,
  MediaLibraryKind,
  MeetingActionItemDTO,
  MeetingActionItemStatus,
  MeetingAiInsightsDTO,
  MeetingCatchUpResponseDTO,
  MeetingInsightsResponseDTO,
  MeetingOccurrenceOverrideDTO,
  MeetingRsvpStatus,
  MeetingSummary,
  MemberRole,
  MessageType,
  ModerateMeetingInput,
  PinScope,
  PollDTO,
  PublicUser,
  PushPublicConfigDTO,
  PushSubscriptionDTO,
  ReactionSummaryDTO,
  RecordingDTO,
  RecordingMode,
  RegisterAgentInput,
  RoomFloorUpdateInput,
  ScaleAgentPoolInput,
  SendExchangeMailInput,
  ServerSttEngine,
  SubmitTranscriptAudioChunkInput,
  SubmitTranscriptUtteranceInput,
  SystemSettingsDTO,
  TranscriptExportFormat,
  TranscriptUtteranceDTO,
  TtsEngine,
  UpdateAiAgentConfigInput,
  UpdateClientReleaseInput,
  UpdateConversationInput,
  UpdateConversationPreferencesInput,
  UpdateMeetingInput,
  UpdateMeetingOccurrenceInput,
  UpdatePushPreferencesInput,
  UpdateSystemSettingsInput,
  UpsertPushSubscriptionInput,
  UserPresenceDTO,
  VotePollInput,
  WebhookDeliveryDTO,
} from "@lsm/shared";

export interface GlobalSearchMessageDTO extends ChatMessageDTO {
  conversationTitle: string;
  conversationType: ConversationType;
}

export interface MessagesAroundResponseDTO {
  messages: ChatMessageDTO[];
  anchorMessageId: string;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  olderCursor: string | null;
  newerCursor: string | null;
}

export interface ConversationAttachmentItemDTO extends AttachmentDTO {
  senderId: string | null;
  senderName: string;
  createdAt: string;
}

export interface ConversationLinkItemDTO {
  id: string;
  messageId: string;
  urls: string[];
  linkPreviews: LinkPreviewDTO[];
  content: string;
  senderId: string | null;
  senderName: string;
  createdAt: string;
}

export type ConversationAttachmentsResponseDTO =
  | { kind: "media" | "files"; items: ConversationAttachmentItemDTO[] }
  | { kind: "links"; items: ConversationLinkItemDTO[] };

export interface UploadMessageAttachmentsOptions {
  caption?: string;
  replyToId?: string;
  isVoice?: boolean;
  durationSec?: number;
  waveform?: number[];
  onProgress?: (pct: number) => void;
}

export interface OAuthPresetDTO {
  id: OAuthProviderPreset;
  label: string;
  description: string;
  apiProtocol: "openai" | "anthropic" | "gemini";
  authorizeUrl: string;
  tokenUrl: string;
  apiBaseUrl: string;
  defaultScopes: string;
  defaultModel: string;
}

export interface AiClientSettingsDTO {
  agentName: string;
  wakeWords: string[];
  clientSttDefault: ClientSttMode;
  clientWhisperModel: string;
  serverSttEngine?: ServerSttEngine;
  serverSttAvailable?: boolean;
  heartbeatIntervalSec: number;
  silenceWaitMs: number;
  ttsEngine: TtsEngine;
  ttsVoice?: string;
}

export interface RegisteredAgentDTO {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  defaultMode: AgentMode;
  enabled: boolean;
}

export function isLobbyWaitingResponse(res: JoinGuestResponse): res is LobbyWaitingResponse {
  return "waiting" in res && res.waiting === true;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

async function request<T>(
  path: string,
  options: RequestInit & { timeoutMs?: number } = {},
  token?: string | null,
): Promise<T> {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal: externalSignal, ...fetchOptions } = options;
  const headers: Record<string, string> = {
    ...(fetchOptions.body ? { "content-type": "application/json" } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };

  let controller: AbortController | null = null;
  let timerId: number | null = null;
  let signal = externalSignal;
  let onExternalAbort: (() => void) | null = null;

  if (typeof timeoutMs === "number" && timeoutMs > 0) {
    controller = new AbortController();
    signal = controller.signal;
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        onExternalAbort = () => controller?.abort(externalSignal.reason);
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    timerId = window.setTimeout(() => {
      controller?.abort(new Error(`Request timeout (${timeoutMs}ms)`));
    }, timeoutMs);
  }

  try {
    const res = await fetch(path, {
      ...fetchOptions,
      headers,
      signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(data.error || `HTTP ${res.status}`, res.status);
    }
    return data as T;
  } finally {
    if (timerId !== null) {
      window.clearTimeout(timerId);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function uploadMessageAttachmentsImpl(
  token: string,
  conversationId: string,
  fileOrFiles: File | File[],
  options?: UploadMessageAttachmentsOptions,
): Promise<{ message: ChatMessageDTO; attachment: AttachmentDTO; attachments?: AttachmentDTO[] }> {
  const form = new FormData();
  if (options?.caption) form.append("caption", options.caption);
  if (options?.replyToId) form.append("replyToId", options.replyToId);
  if (options?.isVoice) form.append("isVoice", "true");
  if (options?.durationSec !== undefined) form.append("durationSec", String(options.durationSec));
  if (options?.waveform && options.waveform.length > 0) {
    form.append("waveform", JSON.stringify(options.waveform));
  }
  const files = Array.isArray(fileOrFiles) ? fileOrFiles : [fileOrFiles];
  for (const file of files) {
    form.append("file", file);
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/v1/conversations/${conversationId}/attachments`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.timeout = 120_000;

    xhr.upload.onprogress = (evt) => {
      if (options?.onProgress && evt.lengthComputable && evt.total > 0) {
        options.onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
      }
    };

    xhr.onload = () => {
      let data: {
        message?: ChatMessageDTO;
        attachment?: AttachmentDTO;
        attachments?: AttachmentDTO[];
        error?: string;
      } = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        // ignore invalid JSON
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.message && data.attachment) {
        if (options?.onProgress) {
          options.onProgress(100);
        }
        resolve({
          message: data.message,
          attachment: data.attachment,
          attachments: data.attachments,
        });
      } else {
        reject(new ApiError(data.error || `HTTP ${xhr.status}`, xhr.status || 500));
      }
    };

    xhr.onerror = () => reject(new Error("Ошибка сети при загрузке файла"));
    xhr.ontimeout = () => reject(new Error("Превышено время ожидания загрузки файла"));
    xhr.onabort = () => reject(new Error("Загрузка файла отменена"));
    xhr.send(form);
  });
}

export const api = {
  getAuthProviders: () => request<{ local: boolean; oidc: boolean }>("/api/v1/auth/providers"),

  register: (body: { email: string; password: string; displayName: string }) =>
    request<{ token: string; user: PublicUser }>("/api/v1/auth/register", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  login: (body: { email: string; password: string }) =>
    request<{ token: string; user: PublicUser }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  me: (token: string) => request<{ user: PublicUser }>("/api/v1/auth/me", {}, token),

  listUsers: (token: string, options?: string | { q?: string; tag?: string }) => {
    const opts = typeof options === "string" ? { q: options } : options;
    const params = new URLSearchParams();
    if (opts?.q?.trim()) params.set("q", opts.q.trim());
    if (opts?.tag?.trim()) params.set("tag", opts.tag.trim());
    const qs = params.toString();
    return request<{ users: PublicUser[]; availableTags: string[] }>(
      `/api/v1/users${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  updateUserTags: (token: string, userId: string, tags: string[]) =>
    request<{ user: PublicUser }>(
      `/api/v1/users/${userId}/tags`,
      { method: "PATCH", body: JSON.stringify({ tags }) },
      token,
    ),

  resetUserPassword: (token: string, userId: string, newPassword: string) =>
    request<{ ok: boolean; user: PublicUser }>(
      `/api/v1/users/${userId}/reset-password`,
      { method: "POST", body: JSON.stringify({ newPassword }) },
      token,
    ),

  listConversations: (token: string, type?: ConversationType) =>
    request<{ conversations: ConversationSummaryDTO[] }>(
      `/api/v1/conversations${type ? `?type=${encodeURIComponent(type)}` : ""}`,
      {},
      token,
    ),

  discoverChannels: (token: string) =>
    request<{ channels: ConversationSummaryDTO[] }>("/api/v1/conversations/discover", {}, token),

  createDm: (token: string, targetUserId: string) =>
    request<{ conversation: ConversationSummaryDTO }>(
      "/api/v1/conversations/dm",
      { method: "POST", body: JSON.stringify({ targetUserId }) },
      token,
    ),

  createExternalInvite: (token: string, label?: string) =>
    request<{ invite: ExternalInviteDTO }>(
      "/api/v1/conversations/external-invites",
      { method: "POST", body: JSON.stringify(label ? { label } : {}) },
      token,
    ),

  getExternalInvite: (inviteToken: string) =>
    request<{
      valid: boolean;
      reason?: string;
      inviterName?: string;
      label?: string | null;
      expiresAt?: string;
    }>(`/api/v1/conversations/external-invites/${encodeURIComponent(inviteToken)}`),

  acceptExternalInvite: (
    inviteToken: string,
    body: { displayName: string; email: string; password: string },
  ) =>
    request<{ token: string; user: PublicUser; conversation: ConversationSummaryDTO }>(
      `/api/v1/conversations/external-invites/${encodeURIComponent(inviteToken)}/accept`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  createGroup: (
    token: string,
    body: {
      title: string;
      description?: string;
      memberIds?: string[];
      isExternalAllowed?: boolean;
    },
  ) =>
    request<{ conversation: ConversationSummaryDTO }>(
      "/api/v1/conversations/groups",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  createChannel: (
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
      "/api/v1/conversations/channels",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  joinPublicChannel: (token: string, conversationId: string) =>
    request<{ conversation: ConversationSummaryDTO }>(
      `/api/v1/conversations/${conversationId}/join`,
      { method: "POST" },
      token,
    ),

  listConversationMembers: (token: string, conversationId: string) =>
    request<{ members: ConversationMemberDTO[] }>(
      `/api/v1/conversations/${conversationId}/members`,
      {},
      token,
    ),

  addConversationMembers: (token: string, conversationId: string, userIds: string[]) =>
    request<{ members: ConversationMemberDTO[] }>(
      `/api/v1/conversations/${conversationId}/members`,
      { method: "POST", body: JSON.stringify({ userIds }) },
      token,
    ),

  updateConversationMemberRole: (
    token: string,
    conversationId: string,
    userId: string,
    role: MemberRole,
  ) =>
    request<{ ok: boolean }>(
      `/api/v1/conversations/${conversationId}/members/${userId}`,
      { method: "PATCH", body: JSON.stringify({ role }) },
      token,
    ),

  removeConversationMember: (token: string, conversationId: string, userId: string) =>
    request<{ ok: boolean }>(
      `/api/v1/conversations/${conversationId}/members/${userId}`,
      { method: "DELETE" },
      token,
    ),

  listChatFolders: (token: string) =>
    request<{ folders: ChatFolderDTO[] }>("/api/v1/chat-folders", {}, token),

  createChatFolder: (
    token: string,
    body: {
      name: string;
      icon?: ChatFolderIcon;
      includeTypes?: ChatFolderConversationType[];
      conversationIds?: string[];
    },
  ) =>
    request<{ folder: ChatFolderDTO; folders: ChatFolderDTO[] }>(
      "/api/v1/chat-folders",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updateChatFolder: (
    token: string,
    folderId: string,
    body: {
      name?: string;
      icon?: ChatFolderIcon;
      position?: number;
      includeTypes?: ChatFolderConversationType[];
      conversationIds?: string[];
    },
  ) =>
    request<{ folder: ChatFolderDTO | null; folders: ChatFolderDTO[] }>(
      `/api/v1/chat-folders/${folderId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  deleteChatFolder: (token: string, folderId: string) =>
    request<{ ok: boolean; id: string; folders: ChatFolderDTO[] }>(
      `/api/v1/chat-folders/${folderId}`,
      { method: "DELETE" },
      token,
    ),

  setConversationFolders: (token: string, conversationId: string, folderIds: string[]) =>
    request<{ ok: boolean; folders: ChatFolderDTO[] }>(
      `/api/v1/conversations/${conversationId}/folders`,
      { method: "PUT", body: JSON.stringify({ folderIds }) },
      token,
    ),

  pinConversation: (token: string, conversationId: string, pinned: boolean) =>
    request<{ ok: boolean; isPinned: boolean; pinOrder: number | null }>(
      `/api/v1/conversations/${conversationId}/pin`,
      { method: "PATCH", body: JSON.stringify({ pinned }) },
      token,
    ),

  reorderPinnedConversations: (token: string, conversationIds: string[]) =>
    request<{ ok: boolean; orderedIds: string[] }>(
      "/api/v1/conversations/pinned-order",
      { method: "PUT", body: JSON.stringify({ conversationIds }) },
      token,
    ),

  markConversationRead: (token: string, conversationId: string) =>
    request<{ ok: boolean; lastReadAt: string }>(
      `/api/v1/conversations/${conversationId}/read`,
      { method: "POST" },
      token,
    ),

  listMeetings: (token: string, opts?: { scope?: "mine" | "organized"; scheduledOnly?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.scope) params.set("scope", opts.scope);
    if (opts?.scheduledOnly) params.set("scheduledOnly", "true");
    const qs = params.toString();
    return request<{ meetings: MeetingSummary[] }>(`/api/v1/meetings${qs ? `?${qs}` : ""}`, {}, token);
  },

  getMeeting: (token: string, meetingId: string) =>
    request<{ meeting: MeetingSummary }>(`/api/v1/meetings/${meetingId}`, {}, token),

  createMeeting: (token: string, body: Partial<CreateMeetingInput> & { title: string }) =>
    request<{ meeting: MeetingSummary }>(
      "/api/v1/meetings",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updateMeeting: (token: string, meetingId: string, body: UpdateMeetingInput) =>
    request<{
      meeting: MeetingSummary;
      exchangeSync?: { synced: boolean; skipped?: boolean; sendMode?: string; error?: string };
    }>(
      `/api/v1/meetings/${meetingId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  updateMeetingOccurrence: (
    token: string,
    meetingId: string,
    body: UpdateMeetingOccurrenceInput,
  ) =>
    request<{
      ok: boolean;
      override: MeetingOccurrenceOverrideDTO;
      exchangeSync?: { synced: boolean; sendMode?: string; error?: string };
    }>(
      `/api/v1/meetings/${meetingId}/occurrences`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  cancelMeetingOccurrence: (
    token: string,
    meetingId: string,
    body: CancelMeetingOccurrenceInput,
  ) =>
    request<{
      ok: boolean;
      exchangeSync?: { synced: boolean; sendMode?: string; error?: string };
    }>(
      `/api/v1/meetings/${meetingId}/occurrences`,
      { method: "DELETE", body: JSON.stringify(body) },
      token,
    ),

  deleteMeeting: (token: string, meetingId: string, notify?: ExchangeNotifyMode) => {
    const qs = notify ? `?notify=${encodeURIComponent(notify)}` : "";
    return request<{ ok: boolean; id: string }>(
      `/api/v1/meetings/${meetingId}${qs}`,
      { method: "DELETE" },
      token,
    );
  },

  updateMeetingRsvp: (token: string, meetingId: string, status: MeetingRsvpStatus) =>
    request<{ meeting: MeetingSummary }>(
      `/api/v1/meetings/${meetingId}/rsvp`,
      { method: "PATCH", body: JSON.stringify({ status }) },
      token,
    ),

  listCalendarEvents: (
    token: string,
    opts: {
      from: string;
      to: string;
      scope?: "mine" | "organized";
      includeInstant?: boolean;
    },
  ) => {
    const params = new URLSearchParams({ from: opts.from, to: opts.to });
    if (opts.scope) params.set("scope", opts.scope);
    if (opts.includeInstant !== undefined) {
      params.set("includeInstant", opts.includeInstant ? "true" : "false");
    }
    return request<{
      from: string;
      to: string;
      events: CalendarEventDTO[];
      externalEvents: ExchangeExternalEventDTO[];
      meetings: MeetingSummary[];
    }>(`/api/v1/calendar/events?${params.toString()}`, {}, token);
  },

  getCalendarAvailability: (token: string, body: Partial<CalendarAvailabilityQueryInput> & { from: string; to: string }) =>
    request<CalendarAvailabilityResponseDTO>(
      "/api/v1/calendar/availability",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  getMeetingIcsUrl: (token: string, meetingId: string) =>
    `/api/v1/meetings/${meetingId}/ics?token=${encodeURIComponent(token)}`,

  getCalendarFeedToken: (token: string) =>
    request<{ feed: CalendarFeedInfoDTO }>("/api/v1/calendar/feed-token", {}, token),

  rotateCalendarFeedToken: (token: string) =>
    request<{ feed: CalendarFeedInfoDTO }>(
      "/api/v1/calendar/feed-token/rotate",
      { method: "POST" },
      token,
    ),

  getExchangeAccount: (token: string) =>
    request<{ account: ExchangeAccountDTO | null }>("/api/v1/exchange/account", {}, token),

  testExchangeConnection: (token: string, body: ConnectExchangeInput) =>
    request<{ ok: true; calendarDisplayName: string; inboxUnreadCount: number }>(
      "/api/v1/exchange/test",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  saveExchangeAccount: (token: string, body: ConnectExchangeInput) =>
    request<{
      account: ExchangeAccountDTO;
      calendarSync: { importedCount: number; skippedDuplicates: number } | null;
      mailSync: { inboxCount: number; sentCount: number } | null;
    }>("/api/v1/exchange/account", { method: "PUT", body: JSON.stringify(body) }, token),

  disconnectExchangeAccount: (token: string) =>
    request<{ ok: boolean }>("/api/v1/exchange/account", { method: "DELETE" }, token),

  syncExchangeCalendar: (token: string) =>
    request<{ ok: boolean; importedCount: number; skippedDuplicates: number }>(
      "/api/v1/exchange/sync-calendar",
      { method: "POST" },
      token,
    ),

  syncExchangeMail: (token: string) =>
    request<{ ok: boolean; inboxCount: number; sentCount: number }>(
      "/api/v1/exchange/sync-mail",
      { method: "POST" },
      token,
    ),

  syncMeetingToExchange: (token: string, meetingId: string) =>
    request<{ ok: boolean; ewsItemId?: string }>(
      `/api/v1/meetings/${meetingId}/sync-exchange`,
      { method: "POST" },
      token,
    ),

  searchExchangeContacts: (token: string, query?: string, limit = 25) => {
    const params = new URLSearchParams();
    if (query?.trim()) params.set("q", query.trim());
    params.set("limit", String(limit));
    return request<{
      exchangeConnected: boolean;
      contacts: ExchangeContactDTO[];
      warning: string | null;
    }>(`/api/v1/exchange/contacts?${params.toString()}`, {}, token);
  },

  updateExchangeMailSettings: (token: string, body: Partial<ExchangeMailSettingsDTO>) =>
    request<{ mailSettings: ExchangeMailSettingsDTO; account: ExchangeAccountDTO }>(
      "/api/v1/exchange/mail/settings",
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  listExchangeMailFolders: (token: string) =>
    request<{ folders: ExchangeMailFolderDTO[] }>("/api/v1/exchange/mail/folders", {}, token),

  createExchangeMailFolder: (token: string, name: string) =>
    request<{ folder: ExchangeMailFolderDTO }>(
      "/api/v1/exchange/mail/folders",
      { method: "POST", body: JSON.stringify({ name }) },
      token,
    ),

  renameExchangeMailFolder: (token: string, folderKey: string, name: string) =>
    request<{ folder: ExchangeMailFolderDTO }>(
      `/api/v1/exchange/mail/folders/${encodeURIComponent(folderKey)}`,
      { method: "PATCH", body: JSON.stringify({ name }) },
      token,
    ),

  deleteExchangeMailFolder: (token: string, folderKey: string) =>
    request<{ ok: boolean }>(
      `/api/v1/exchange/mail/folders/${encodeURIComponent(folderKey)}`,
      { method: "DELETE" },
      token,
    ),

  listExchangeMail: (token: string, opts?: { folder?: ExchangeMailFolder; q?: string }) => {
    const params = new URLSearchParams();
    if (opts?.folder) params.set("folder", opts.folder);
    if (opts?.q?.trim()) params.set("q", opts.q.trim());
    const qs = params.toString();
    return request<{
      folder: ExchangeMailFolder;
      unreadInboxCount: number;
      messages: ExchangeMailMessageDTO[];
    }>(`/api/v1/exchange/mail${qs ? `?${qs}` : ""}`, {}, token);
  },

  getExchangeMailThread: (token: string, opts: { threadKey?: string; conversationId?: string }) => {
    const params = new URLSearchParams();
    if (opts.threadKey) params.set("threadKey", opts.threadKey);
    if (opts.conversationId) params.set("conversationId", opts.conversationId);
    return request<{ threadKey: string; messages: ExchangeMailMessageDTO[] }>(
      `/api/v1/exchange/mail/thread?${params.toString()}`,
      {},
      token,
    );
  },

  getExchangeMailMessage: (token: string, messageId: string) =>
    request<{ message: ExchangeMailMessageDTO }>(`/api/v1/exchange/mail/${messageId}`, {}, token),

  markExchangeMailRead: (token: string, messageId: string, isRead: boolean) =>
    request<{ message: ExchangeMailMessageDTO }>(
      `/api/v1/exchange/mail/${messageId}/read`,
      { method: "PATCH", body: JSON.stringify({ isRead }) },
      token,
    ),

  moveExchangeMailMessage: (
    token: string,
    messageId: string,
    targetFolder: ExchangeMailFolder,
  ) =>
    request<{ message: ExchangeMailMessageDTO }>(
      `/api/v1/exchange/mail/${messageId}/move`,
      { method: "POST", body: JSON.stringify({ targetFolder }) },
      token,
    ),

  deleteExchangeMailMessage: (token: string, messageId: string) =>
    request<{ ok: boolean; hardDeleted: boolean }>(
      `/api/v1/exchange/mail/${messageId}`,
      { method: "DELETE" },
      token,
    ),

  sendExchangeMail: (token: string, body: SendExchangeMailInput) =>
    request<{ ok: boolean; message: ExchangeMailMessageDTO | null }>(
      "/api/v1/exchange/mail/send",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  listTranscripts: (token: string, meetingId: string) =>
    request<{ transcripts: ChatMessageDTO[] }>(`/api/v1/meetings/${meetingId}/transcripts`, {}, token),

  getPublicMeeting: (slug: string) =>
    request<{
      meeting: {
        id: string;
        title: string;
        description: string | null;
        inviteSlug: string;
        allowExternalGuests: boolean;
        lobbyEnabled: boolean;
        status: string;
        scheduledAt: string | null;
        durationMinutes: number;
        timezone: string;
      };
    }>(`/api/v1/meetings/slug/${encodeURIComponent(slug)}`),

  joinMeeting: (token: string, meetingId: string, opts?: { timeoutMs?: number }) =>
    request<JoinMeetingResponse>(
      `/api/v1/meetings/${meetingId}/join`,
      { method: "POST", timeoutMs: opts?.timeoutMs },
      token,
    ),

  rejoinMeetingAsGuest: (
    guestChatToken: string,
    meetingId: string,
    opts?: { timeoutMs?: number },
  ) =>
    request<JoinMeetingResponse>(
      `/api/v1/meetings/${meetingId}/rejoin-guest`,
      { method: "POST", timeoutMs: opts?.timeoutMs ?? 10_000 },
      guestChatToken,
    ),

  joinMeetingAsGuest: (slug: string, displayName: string) =>
    request<JoinGuestResponse>(`/api/v1/meetings/slug/${encodeURIComponent(slug)}/join-guest`, {
      method: "POST",
      body: JSON.stringify({ displayName }),
    }),

  listLobbyRequests: (token: string, meetingId: string) =>
    request<{ requests: LobbyRequestDTO[] }>(`/api/v1/meetings/${meetingId}/lobby`, {}, token),

  admitLobbyRequest: (token: string, meetingId: string, requestId: string) =>
    request<{ ok: boolean; requestId: string }>(
      `/api/v1/meetings/${meetingId}/lobby/${requestId}/admit`,
      { method: "POST" },
      token,
    ),

  rejectLobbyRequest: (token: string, meetingId: string, requestId: string) =>
    request<{ ok: boolean }>(
      `/api/v1/meetings/${meetingId}/lobby/${requestId}/reject`,
      { method: "POST" },
      token,
    ),

  getLobbyStatus: (slug: string, requestId: string, waitingToken: string) =>
    request<
      | { status: "waiting" }
      | { status: "rejected"; reason: string }
      | { status: "admitted"; session: JoinMeetingResponse }
    >(
      `/api/v1/meetings/slug/${encodeURIComponent(slug)}/lobby/${encodeURIComponent(requestId)}/status?waitingToken=${encodeURIComponent(waitingToken)}`,
    ),

  listRecordings: (token: string, meetingId: string) =>
    request<{ recordings: RecordingDTO[] }>(`/api/v1/meetings/${meetingId}/recordings`, {}, token),

  moderateMeeting: (token: string, meetingId: string, body: ModerateMeetingInput) =>
    request<{ ok: boolean; mutedCount?: number }>(
      `/api/v1/meetings/${meetingId}/moderate`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  startDirectCall: (token: string, conversationId: string, withVideo = true) =>
    request<{ call: DirectCallDTO; session: JoinMeetingResponse }>(
      `/api/v1/conversations/${conversationId}/call`,
      { method: "POST", body: JSON.stringify({ withVideo }) },
      token,
    ),

  acceptCall: (token: string, callId: string) =>
    request<{
      session: JoinMeetingResponse;
      callKind?: "direct_call" | "meeting";
      isInvitedParticipant?: boolean;
    }>(
      `/api/v1/calls/${callId}/accept`,
      { method: "POST" },
      token,
    ),

  rejoinDirectCall: (token: string, callId: string, opts?: { timeoutMs?: number }) =>
    request<{ session: JoinMeetingResponse; status: string }>(
      `/api/v1/calls/${callId}/rejoin`,
      { method: "POST", timeoutMs: opts?.timeoutMs ?? 10_000 },
      token,
    ),

  declineCall: (token: string, callId: string) =>
    request<{ ok: boolean }>(`/api/v1/calls/${callId}/decline`, { method: "POST" }, token),

  endCall: (token: string, callId: string) =>
    request<{ ok: boolean }>(`/api/v1/calls/${callId}/end`, { method: "POST" }, token),

  inviteToCall: (token: string, callId: string, userIds: string[], withVideo = true) =>
    request<{ invites: CallInviteDTO[] }>(
      `/api/v1/calls/${callId}/invite`,
      { method: "POST", body: JSON.stringify({ userIds, withVideo }) },
      token,
    ),

  listCallInvites: (token: string, callId: string) =>
    request<{ invites: CallInviteDTO[] }>(`/api/v1/calls/${callId}/invites`, {}, token),

  cancelCallInvite: (token: string, callId: string, inviteId: string) =>
    request<{ ok: boolean; invite: CallInviteDTO | null }>(
      `/api/v1/calls/${callId}/invites/${inviteId}/cancel`,
      { method: "POST" },
      token,
    ),

  listActiveCalls: (token: string) =>
    request<{ incomingCalls: DirectCallDTO[] }>("/api/v1/calls/active", {}, token),

  listMediaLibrary: (token: string) =>
    request<{ stickers: MediaLibraryItemDTO[]; gifs: MediaLibraryItemDTO[] }>(
      "/api/v1/media-library",
      {},
      token,
    ),

  uploadMediaLibraryItem: async (
    token: string,
    kind: MediaLibraryKind,
    title: string,
    file: File,
    packName?: string,
  ): Promise<{ item: MediaLibraryItemDTO }> => {
    const form = new FormData();
    form.append("kind", kind);
    form.append("title", title);
    if (packName) form.append("packName", packName);
    form.append("file", file);

    const res = await fetch("/api/v1/media-library", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
      },
      body: form,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data as { item: MediaLibraryItemDTO };
  },

  listMessages: (
    token: string,
    conversationId: string,
    options?: { q?: string; pinnedOnly?: boolean; before?: string; after?: string; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options?.q) params.set("q", options.q);
    if (options?.pinnedOnly) params.set("pinnedOnly", "true");
    if (options?.before) params.set("before", options.before);
    if (options?.after) params.set("after", options.after);
    if (options?.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    return request<{ messages: ChatMessageDTO[]; hasMore?: boolean; nextCursor?: string | null }>(
      `/api/v1/conversations/${conversationId}/messages${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  listMessagesAround: (token: string, conversationId: string, messageId: string) =>
    request<MessagesAroundResponseDTO>(
      `/api/v1/conversations/${conversationId}/messages/around/${messageId}`,
      {},
      token,
    ),

  searchGlobalMessages: (
    token: string,
    options?: { q?: string; conversationId?: string; hasAttachment?: boolean; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options?.q?.trim()) params.set("q", options.q.trim());
    if (options?.conversationId) params.set("conversationId", options.conversationId);
    if (options?.hasAttachment) params.set("hasAttachment", "true");
    if (options?.limit) params.set("limit", String(options.limit));
    const qs = params.toString();
    return request<{ messages: GlobalSearchMessageDTO[] }>(
      `/api/v1/messages/search${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  listConversationAttachments: (
    token: string,
    conversationId: string,
    options?: { kind?: "media" | "files" | "links"; limit?: number; before?: string },
  ) => {
    const params = new URLSearchParams();
    if (options?.kind) params.set("kind", options.kind);
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.before) params.set("before", options.before);
    const qs = params.toString();
    return request<ConversationAttachmentsResponseDTO>(
      `/api/v1/conversations/${conversationId}/attachments${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  sendMessage: (
    token: string,
    conversationId: string,
    content: string,
    options?: { type?: MessageType; replyToId?: string },
  ) =>
    request<{ message: ChatMessageDTO }>(
      `/api/v1/conversations/${conversationId}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          content,
          ...(options?.type ? { type: options.type } : {}),
          ...(options?.replyToId ? { replyToId: options.replyToId } : {}),
        }),
      },
      token,
    ),

  editMessage: (token: string, conversationId: string, messageId: string, content: string) =>
    request<{ message: ChatMessageDTO }>(
      `/api/v1/conversations/${conversationId}/messages/${messageId}`,
      { method: "PATCH", body: JSON.stringify({ content }) },
      token,
    ),

  deleteMessage: (token: string, conversationId: string, messageId: string) =>
    request<{ ok: boolean; messageId: string; deletedAt: string }>(
      `/api/v1/conversations/${conversationId}/messages/${messageId}`,
      { method: "DELETE" },
      token,
    ),

  forwardMessages: (
    token: string,
    sourceConversationId: string,
    body: { messageIds: string[]; targetConversationIds: string[] },
  ) =>
    request<{ messages: ChatMessageDTO[] }>(
      `/api/v1/conversations/${sourceConversationId}/messages/forward`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  uploadMessageAttachments: uploadMessageAttachmentsImpl,
  uploadAttachment: uploadMessageAttachmentsImpl,

  updateConversation: (token: string, conversationId: string, body: UpdateConversationInput) =>
    request<{ conversation: ConversationSummaryDTO }>(
      `/api/v1/conversations/${conversationId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  updateConversationPreferences: (
    token: string,
    conversationId: string,
    body: UpdateConversationPreferencesInput,
  ) =>
    request<{
      ok: boolean;
      preferences: { mutedUntil: string | null; isArchived: boolean; markedUnread: boolean };
    }>(
      `/api/v1/conversations/${conversationId}/preferences`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  createPoll: (token: string, conversationId: string, body: CreatePollInput) =>
    request<{ message: ChatMessageDTO; poll: PollDTO | null }>(
      `/api/v1/conversations/${conversationId}/polls`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  votePoll: (token: string, pollId: string, body: VotePollInput) =>
    request<{ poll: PollDTO | null }>(
      `/api/v1/polls/${pollId}/vote`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  getUsersPresence: (token: string, userIds?: string[]) => {
    const params = new URLSearchParams();
    if (userIds && userIds.length > 0) {
      params.set("userIds", userIds.join(","));
    }
    const qs = params.toString();
    return request<{ presences: UserPresenceDTO[] }>(
      `/api/v1/users/presence${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  listScheduledMessages: (token: string, conversationId: string) =>
    request<{ scheduledMessages: ScheduledMessageDTO[] }>(
      `/api/v1/conversations/${conversationId}/scheduled-messages`,
      {},
      token,
    ),

  createScheduledMessage: (
    token: string,
    conversationId: string,
    body: { content: string; scheduledFor: string; type?: MessageType; replyToId?: string },
  ) =>
    request<{ scheduledMessage: ScheduledMessageDTO }>(
      `/api/v1/conversations/${conversationId}/scheduled-messages`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updateScheduledMessage: (
    token: string,
    conversationId: string,
    scheduledId: string,
    body: { content?: string; scheduledFor?: string },
  ) =>
    request<{ scheduledMessage: ScheduledMessageDTO }>(
      `/api/v1/conversations/${conversationId}/scheduled-messages/${scheduledId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  sendScheduledMessageNow: (token: string, conversationId: string, scheduledId: string) =>
    request<{ message: ChatMessageDTO }>(
      `/api/v1/conversations/${conversationId}/scheduled-messages/${scheduledId}/send-now`,
      { method: "POST" },
      token,
    ),

  deleteScheduledMessage: (token: string, conversationId: string, scheduledId: string) =>
    request<{ ok: boolean; id: string }>(
      `/api/v1/conversations/${conversationId}/scheduled-messages/${scheduledId}`,
      { method: "DELETE" },
      token,
    ),

  toggleReaction: (token: string, conversationId: string, messageId: string, emoji: string) =>
    request<{ messageId: string; reactions: ReactionSummaryDTO[] }>(
      `/api/v1/conversations/${conversationId}/messages/${messageId}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji }) },
      token,
    ),

  pinMessage: (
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
      `/api/v1/conversations/${conversationId}/messages/${messageId}/pin`,
      { method: "POST", body: JSON.stringify({ pinned, scope }) },
      token,
    ),

  startRecording: (token: string, meetingId: string, mode?: RecordingMode) =>
    request<{ recording: { id: string; mode: RecordingMode } }>(
      `/api/v1/meetings/${meetingId}/recording/start`,
      { method: "POST", body: JSON.stringify(mode ? { mode } : {}) },
      token,
    ),

  stopRecording: (token: string, meetingId: string) =>
    request<{ ok: boolean }>(
      `/api/v1/meetings/${meetingId}/recording/stop`,
      { method: "POST" },
      token,
    ),

  listAgents: (token: string) =>
    request<{ agents: RegisteredAgentDTO[] }>("/api/v1/agents", {}, token),

  inviteAgent: (token: string, meetingId: string, agentId: string, mode?: AgentMode) =>
    request<{ session: { id: string } }>(
      `/api/v1/meetings/${meetingId}/agents/${agentId}/invite`,
      { method: "POST", body: JSON.stringify({ mode }) },
      token,
    ),

  disconnectAgent: (token: string, meetingId: string, sessionId: string) =>
    request<{ ok: boolean }>(
      `/api/v1/meetings/${meetingId}/agents/${sessionId}`,
      { method: "DELETE" },
      token,
    ),

  // --- Web Push (PWA / VAPID) ---
  getPushVapidConfig: () => request<PushPublicConfigDTO>("/api/v1/push/vapid-public-key"),

  listPushSubscriptions: (token: string) =>
    request<{ subscriptions: PushSubscriptionDTO[] }>("/api/v1/push/subscriptions", {}, token),

  upsertPushSubscription: (token: string, body: UpsertPushSubscriptionInput) =>
    request<{ subscription: PushSubscriptionDTO }>(
      "/api/v1/push/subscriptions",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updatePushSubscription: (token: string, id: string, body: UpdatePushPreferencesInput) =>
    request<{ subscription: PushSubscriptionDTO }>(
      `/api/v1/push/subscriptions/${id}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  deletePushSubscription: (token: string, body: { id?: string; endpoint?: string }) =>
    request<{ ok: boolean }>(
      "/api/v1/push/subscriptions",
      { method: "DELETE", body: JSON.stringify(body) },
      token,
    ),

  sendTestPush: (token: string) =>
    request<{
      ok: boolean;
      result: { attempted: number; delivered: number; failed: number; removed: number };
    }>("/api/v1/push/test", { method: "POST" }, token),

  endMeeting: (token: string, meetingId: string) =>
    request<{ ok: boolean; status: "ended"; endedAt: string; webhooksDispatched: number }>(
      `/api/v1/meetings/${meetingId}/end`,
      { method: "POST" },
      token,
    ),

  // --- Admin Panel ---
  getAdminOverview: (token: string) =>
    request<{ overview: AdminOverviewDTO }>("/api/v1/admin/overview", {}, token),

  listAdminUsers: (
    token: string,
    params?: { q?: string; role?: string; blocked?: string },
  ) => {
    const sp = new URLSearchParams();
    if (params?.q?.trim()) sp.set("q", params.q.trim());
    if (params?.role && params.role !== "all") sp.set("role", params.role);
    if (params?.blocked && params.blocked !== "all") sp.set("blocked", params.blocked);
    const qs = sp.toString();
    return request<{ users: AdminUserDTO[] }>(
      `/api/v1/admin/users${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  updateAdminUser: (token: string, userId: string, body: AdminUpdateUserInput) =>
    request<{ user: AdminUserDTO }>(
      `/api/v1/admin/users/${userId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  getAdminSettings: (token: string) =>
    request<{ settings: SystemSettingsDTO }>("/api/v1/admin/settings", {}, token),

  updateAdminSettings: (token: string, body: UpdateSystemSettingsInput) =>
    request<{ settings: SystemSettingsDTO }>(
      "/api/v1/admin/settings",
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  listAuditLogs: (
    token: string,
    params?: { action?: string; q?: string; limit?: number; offset?: number },
  ) => {
    const sp = new URLSearchParams();
    if (params?.action && params.action !== "all") sp.set("action", params.action);
    if (params?.q?.trim()) sp.set("q", params.q.trim());
    if (params?.limit) sp.set("limit", String(params.limit));
    if (params?.offset) sp.set("offset", String(params.offset));
    const qs = sp.toString();
    return request<{ logs: AuditLogDTO[]; total: number; limit: number; offset: number }>(
      `/api/v1/admin/audit-logs${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  listAdminAgents: (token: string) =>
    request<{ agents: AdminAgentDTO[] }>("/api/v1/admin/agents", {}, token),

  registerAdminAgent: (token: string, body: RegisterAgentInput) =>
    request<{ agent: AdminAgentDTO }>(
      "/api/v1/agents",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  updateAdminAgent: (token: string, agentId: string, body: AdminUpdateAgentInput) =>
    request<{ agent: AdminAgentDTO }>(
      `/api/v1/admin/agents/${agentId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  deleteAdminAgent: (token: string, agentId: string) =>
    request<{ ok: boolean }>(`/api/v1/admin/agents/${agentId}`, { method: "DELETE" }, token),

  listAdminWebhooks: (
    token: string,
    params?: { status?: string; event?: string; limit?: number },
  ) => {
    const sp = new URLSearchParams();
    if (params?.status && params.status !== "all") sp.set("status", params.status);
    if (params?.event && params.event !== "all") sp.set("event", params.event);
    if (params?.limit) sp.set("limit", String(params.limit));
    const qs = sp.toString();
    return request<{ deliveries: WebhookDeliveryDTO[] }>(
      `/api/v1/admin/webhooks${qs ? `?${qs}` : ""}`,
      {},
      token,
    );
  },

  retryAdminWebhook: (token: string, deliveryId: string) =>
    request<{ ok: boolean; status: number; error?: string }>(
      `/api/v1/admin/webhooks/${deliveryId}/retry`,
      { method: "POST" },
      token,
    ),

  // --- Client Auto-Updates & Releases ---
  getLatestClientReleases: (channel: ClientReleaseChannel = "stable") =>
    request<LatestClientReleasesDTO>(`/api/v1/updates/latest?channel=${encodeURIComponent(channel)}`),

  listAdminReleases: (token: string) =>
    request<{ releases: ClientReleaseDTO[] }>("/api/v1/admin/releases", {}, token),

  uploadAdminRelease: (
    token: string,
    formData: FormData,
    onProgress?: (percent: number) => void,
  ) =>
    new Promise<{ release: ClientReleaseDTO }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/v1/admin/releases");
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.upload.onprogress = (evt) => {
        if (onProgress && evt.lengthComputable && evt.total > 0) {
          onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
        }
      };
      xhr.onload = () => {
        let data: { release?: ClientReleaseDTO; error?: string } = {};
        try {
          data = JSON.parse(xhr.responseText || "{}");
        } catch {
          // ignore invalid JSON
        }
        if (xhr.status >= 200 && xhr.status < 300 && data.release) {
          resolve({ release: data.release });
        } else {
          reject(new ApiError(data.error || `HTTP ${xhr.status}`, xhr.status || 500));
        }
      };
      xhr.onerror = () => reject(new Error("Ошибка сети при загрузке файла релиза"));
      xhr.send(formData);
    }),

  updateAdminRelease: (token: string, releaseId: string, body: UpdateClientReleaseInput) =>
    request<{ release: ClientReleaseDTO }>(
      `/api/v1/admin/releases/${releaseId}`,
      { method: "PATCH", body: JSON.stringify(body) },
      token,
    ),

  deleteAdminRelease: (token: string, releaseId: string) =>
    request<{ ok: boolean }>(`/api/v1/admin/releases/${releaseId}`, { method: "DELETE" }, token),

  // --- Phase 4: ИИ-агент «Плюшкин», локализованный STT, Floor Control и Админ-настройки ---
  getAiClientSettings: () => request<AiClientSettingsDTO>("/api/v1/ai/client-settings"),

  submitTranscriptUtterance: (
    token: string,
    meetingId: string,
    body: SubmitTranscriptUtteranceInput,
  ) =>
    request<{ utterance: TranscriptUtteranceDTO }>(
      `/api/v1/meetings/${meetingId}/transcript/utterances`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  submitTranscriptAudioChunk: (
    token: string,
    meetingId: string,
    body: SubmitTranscriptAudioChunkInput,
  ) =>
    request<{
      utterance: TranscriptUtteranceDTO | null;
      ignored?: boolean;
      engine?: string;
      model?: string;
      latencyMs?: number;
    }>(
      `/api/v1/meetings/${meetingId}/transcript/audio-chunk`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  getMeetingTranscript: (token: string, meetingId: string) =>
    request<{
      segments: TranscriptUtteranceDTO[];
      latestHeartbeat: AgentHeartbeatEventDTO | null;
      toolLogs: AgentToolExecutionDTO[];
    }>(`/api/v1/meetings/${meetingId}/transcript`, {}, token),

  getMeetingInsights: (token: string, meetingId: string) =>
    request<MeetingInsightsResponseDTO>(`/api/v1/meetings/${meetingId}/insights`, {}, token),

  toggleMeetingActionItem: (
    token: string,
    meetingId: string,
    itemId: string,
    status: MeetingActionItemStatus,
  ) =>
    request<{ ok: boolean; actionItem: MeetingActionItemDTO; insights: MeetingAiInsightsDTO }>(
      `/api/v1/meetings/${meetingId}/insights/action-items/${encodeURIComponent(itemId)}`,
      { method: "PATCH", body: JSON.stringify({ status }) },
      token,
    ),

  createJiraFromActionItem: (
    token: string,
    meetingId: string,
    itemId: string,
    body?: CreateJiraFromActionItemInput,
  ) =>
    request<{
      ok: boolean;
      alreadyCreated?: boolean;
      jiraKey: string | null;
      jiraUrl: string | null;
      actionItem: MeetingActionItemDTO;
      insights: MeetingAiInsightsDTO;
    }>(
      `/api/v1/meetings/${meetingId}/insights/action-items/${encodeURIComponent(itemId)}/jira`,
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  getMeetingTranscriptExportUrl: (
    meetingId: string,
    format: TranscriptExportFormat = "md",
    query?: string,
  ) => {
    const params = new URLSearchParams({ format });
    if (query?.trim()) params.set("q", query.trim());
    return `/api/v1/meetings/${meetingId}/transcript/export?${params.toString()}`;
  },

  downloadMeetingTranscriptExport: async (
    token: string,
    meetingId: string,
    format: TranscriptExportFormat = "md",
    query?: string,
  ): Promise<{ blob: Blob; filename: string }> => {
    const url = api.getMeetingTranscriptExportUrl(meetingId, format, query);
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(
        (data as { error?: string }).error || `HTTP ${res.status}`,
        res.status,
      );
    }
    const disposition = res.headers.get("content-disposition") ?? "";
    let filename = `transcript-${meetingId.slice(0, 8)}.${format}`;
    const utfMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const plainMatch = disposition.match(/filename="([^"]+)"/i);
    if (utfMatch?.[1]) {
      try {
        filename = decodeURIComponent(utfMatch[1]);
      } catch {
        filename = utfMatch[1];
      }
    } else if (plainMatch?.[1]) {
      filename = plainMatch[1];
    }
    const blob = await res.blob();
    return { blob, filename };
  },

  requestPlushkinCatchUp: (token: string, meetingId: string, sinceMinutes?: number) =>
    request<MeetingCatchUpResponseDTO>(
      `/api/v1/meetings/${meetingId}/agent/catch-up`,
      {
        method: "POST",
        body: JSON.stringify(sinceMinutes !== undefined ? { sinceMinutes } : {}),
      },
      token,
    ),

  updateAgentFloor: (token: string, meetingId: string, body: RoomFloorUpdateInput) =>
    request<{ ok: boolean }>(
      `/api/v1/meetings/${meetingId}/agent/floor`,
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  stopAgentSpeech: (token: string, meetingId: string) =>
    request<{ ok: boolean }>(
      `/api/v1/meetings/${meetingId}/agent/stop-speech`,
      { method: "POST" },
      token,
    ),

  switchAgentMode: (token: string, meetingId: string, mode: AgentMode) =>
    request<{ ok: boolean; mode: AgentMode }>(
      `/api/v1/meetings/${meetingId}/agent/mode`,
      { method: "POST", body: JSON.stringify({ mode }) },
      token,
    ),

  getAdminAiConfig: (token: string) =>
    request<{ config: AiAgentPublicConfigDTO; oauthPresets: OAuthPresetDTO[] }>(
      "/api/v1/admin/ai-config",
      {},
      token,
    ),

  updateAdminAiConfig: (token: string, body: UpdateAiAgentConfigInput) =>
    request<{ config: AiAgentPublicConfigDTO }>(
      "/api/v1/admin/ai-config",
      { method: "PUT", body: JSON.stringify(body) },
      token,
    ),

  testAdminAiLlm: (
    token: string,
    body?: {
      llmProvider?: string;
      llmBaseUrl?: string;
      llmModel?: string;
      apiKey?: string;
      llmApiKey?: string;
      llmCustomHeaders?: Record<string, string>;
      openRouterSiteUrl?: string;
      openRouterAppName?: string;
      modelProxyUrl?: string;
      modelProxyApiKey?: string;
      oauthPreset?: string;
      oauthApiProtocol?: string;
      oauthApiBaseUrl?: string;
    },
  ) =>
    request<{ ok: boolean; provider?: string; model?: string; detail?: string; error?: string }>(
      "/api/v1/admin/ai-config/test-llm",
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  testAdminAiTts: (
    token: string,
    body?: {
      ttsEngine?: string;
      ttsVoice?: string;
      ttsSpeed?: number;
      ttsApiUrl?: string;
      ttsApiKey?: string;
      ttsModel?: string;
      piperModelPath?: string;
      text?: string;
    },
  ) =>
    request<{
      ok: boolean;
      ttsEngine?: string;
      voiceUsed?: string;
      latencyMs?: number;
      spokenText?: string;
      audioBase64?: string | null;
      audioMimeType?: string | null;
      error?: string;
    }>(
      "/api/v1/admin/ai-config/test-tts",
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  testAdminAiStt: (
    token: string,
    body?: {
      serverSttEngine?: string;
      serverSttUrl?: string;
      serverSttApiKey?: string;
      serverSttModel?: string;
      whisperCppBinPath?: string;
      whisperCppModelPath?: string;
    },
  ) =>
    request<{
      ok: boolean;
      engine?: string;
      model?: string;
      latencyMs?: number;
      detail?: string;
      error?: string;
    }>(
      "/api/v1/admin/ai-config/test-stt",
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  fetchModelProxyModels: (token: string, apiKey?: string) =>
    request<{
      ok: boolean;
      models: Array<{ id: string; name: string; provider: string }>;
      source: string;
    }>(
      "/api/v1/admin/ai-config/modelproxy/models",
      { method: "POST", body: JSON.stringify(apiKey ? { apiKey } : {}) },
      token,
    ),

  testAdminAiJira: (
    token: string,
    body?: {
      jiraDeployment?: string;
      jiraBaseUrl?: string;
      jiraAuthType?: string;
      jiraEmailOrUsername?: string;
      jiraToken?: string | null;
      jiraAllowSelfSignedTls?: boolean;
    },
  ) =>
    request<{ ok: boolean; deployment?: string; account?: string; detail?: string; error?: string }>(
      "/api/v1/admin/ai-config/test-jira",
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  testAdminAiConfluence: (
    token: string,
    body?: {
      confluenceDeployment?: string;
      confluenceBaseUrl?: string;
      confluenceAuthType?: string;
      confluenceEmailOrUsername?: string;
      confluenceToken?: string | null;
      confluenceAllowSelfSignedTls?: boolean;
    },
  ) =>
    request<{ ok: boolean; deployment?: string; detail?: string; error?: string }>(
      "/api/v1/admin/ai-config/test-confluence",
      { method: "POST", body: JSON.stringify(body ?? {}) },
      token,
    ),

  startAdminAiOAuth: (token: string) =>
    request<{ authorizeUrl: string; state: string; redirectUri: string }>(
      "/api/v1/admin/ai-config/oauth/start",
      { method: "POST" },
      token,
    ),

  exchangeAdminAiOAuth: (token: string, body: OAuthExchangeInput) =>
    request<{ ok: boolean; config: AiAgentPublicConfigDTO }>(
      "/api/v1/admin/ai-config/oauth/exchange",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),

  disconnectAdminAiOAuth: (token: string) =>
    request<{ ok: boolean; config: AiAgentPublicConfigDTO }>(
      "/api/v1/admin/ai-config/oauth/disconnect",
      { method: "POST" },
      token,
    ),

  getAdminAiToolLogs: (token: string) =>
    request<{ logs: AgentToolExecutionDTO[] }>("/api/v1/admin/ai-config/tool-logs", {}, token),

  getAdminAiUsageStats: (token: string, range: AiUsageRange = "7d") =>
    request<{ stats: AiAgentUsageStatsDTO }>(
      `/api/v1/admin/ai-config/usage-stats?range=${encodeURIComponent(range)}`,
      {},
      token,
    ),

  clearAdminAiUsageStats: (token: string) =>
    request<{ ok: boolean; deletedCount: number }>(
      "/api/v1/admin/ai-config/usage-stats",
      { method: "DELETE" },
      token,
    ),

  getAdminAiPool: (token: string) =>
    request<{ pool: AgentPoolStatusDTO }>("/api/v1/admin/ai-config/pool", {}, token),

  scaleAdminAiPool: (token: string, body: ScaleAgentPoolInput) =>
    request<{ ok: boolean; pool: AgentPoolStatusDTO }>(
      "/api/v1/admin/ai-config/pool/scale",
      { method: "POST", body: JSON.stringify(body) },
      token,
    ),
};
