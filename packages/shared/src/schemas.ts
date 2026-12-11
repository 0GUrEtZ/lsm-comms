import { z } from "zod";

// --- Auth ---

export const authProviderSchema = z.enum(["local", "oidc"]);
export type AuthProvider = z.infer<typeof authProviderSchema>;

export const userRoleSchema = z.enum(["admin", "employee", "guest", "ai_agent"]);
export type UserRole = z.infer<typeof userRoleSchema>;

export const registerSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(2).max(80),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

export interface PublicUser {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  authProvider: AuthProvider;
  tags: string[];
}

export const updateUserTagsSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(32)).max(20),
});
export type UpdateUserTagsInput = z.infer<typeof updateUserTagsSchema>;

export const adminResetPasswordSchema = z.object({
  newPassword: z.string().min(8).max(128),
});
export type AdminResetPasswordInput = z.infer<typeof adminResetPasswordSchema>;

// --- Meetings & Calls ---

export const meetingAccessPolicySchema = z.enum([
  "organizer_only",
  "participants",
  "all_employees",
  "selected_users",
]);
export type MeetingAccessPolicy = z.infer<typeof meetingAccessPolicySchema>;

export const meetingParticipantRoleSchema = z.enum(["organizer", "participant"]);
export type MeetingParticipantRole = z.infer<typeof meetingParticipantRoleSchema>;

export const meetingRsvpStatusSchema = z.enum(["pending", "accepted", "declined", "tentative"]);
export type MeetingRsvpStatus = z.infer<typeof meetingRsvpStatusSchema>;

export const recurrenceFrequencySchema = z.enum(["none", "daily", "weekdays", "weekly", "monthly"]);
export type RecurrenceFrequency = z.infer<typeof recurrenceFrequencySchema>;

export const recurrenceEndTypeSchema = z.enum(["never", "until", "count"]);
export type RecurrenceEndType = z.infer<typeof recurrenceEndTypeSchema>;

export const meetingRecurrenceSchema = z.object({
  frequency: recurrenceFrequencySchema.default("none"),
  interval: z.number().int().min(1).max(52).default(1),
  byWeekday: z.array(z.number().int().min(1).max(7)).max(7).optional(),
  endType: recurrenceEndTypeSchema.default("never"),
  until: z.string().datetime().nullable().optional(),
  count: z.number().int().min(1).max(365).nullable().optional(),
});
export type MeetingRecurrenceRule = z.infer<typeof meetingRecurrenceSchema>;

export const recordingModeSchema = z.enum(["audio_video", "audio_only"]);
export type RecordingMode = z.infer<typeof recordingModeSchema>;

export const startRecordingSchema = z.object({
  mode: recordingModeSchema.optional(),
});
export type StartRecordingInput = z.infer<typeof startRecordingSchema>;

export const createMeetingSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).nullable().optional(),
  scheduledAt: z.string().datetime().nullable().optional(),
  durationMinutes: z.number().int().min(5).max(1440).default(60),
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  recurrence: meetingRecurrenceSchema.nullable().optional(),
  participantIds: z.array(z.string().uuid()).max(200).default([]),
  externalAttendeeEmails: z.array(z.string().trim().email()).max(100).default([]),
  allowExternalGuests: z.boolean().default(true),
  lobbyEnabled: z.boolean().default(false),
  recordingMode: recordingModeSchema.default("audio_video"),
  recordingAccess: meetingAccessPolicySchema.default("participants"),
  recordingAccessUserIds: z.array(z.string().uuid()).max(200).default([]),
  transcriptAccess: meetingAccessPolicySchema.default("participants"),
  transcriptAccessUserIds: z.array(z.string().uuid()).max(200).default([]),
  syncToExchange: z.boolean().optional(),
});
export type CreateMeetingInput = z.infer<typeof createMeetingSchema>;

export const joinGuestSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
});
export type JoinGuestInput = z.infer<typeof joinGuestSchema>;

export interface MeetingParticipantDTO {
  userId: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  role: MeetingParticipantRole;
  rsvpStatus: MeetingRsvpStatus;
  tags: string[];
}

export interface MeetingAccessUserDTO {
  userId: string;
  displayName: string;
  email: string | null;
}

export interface MeetingSummary {
  id: string;
  conversationId: string;
  title: string;
  description: string | null;
  inviteSlug: string;
  livekitRoomName: string;
  status: "ringing" | "active" | "ended";
  scheduledAt: string | null;
  durationMinutes: number;
  timezone: string;
  recurrence: MeetingRecurrenceRule | null;
  allowExternalGuests: boolean;
  lobbyEnabled: boolean;
  recordingMode: RecordingMode;
  recordingAccess: MeetingAccessPolicy;
  recordingAccessUserIds: string[];
  recordingAccessUsers: MeetingAccessUserDTO[];
  transcriptAccess: MeetingAccessPolicy;
  transcriptAccessUserIds: string[];
  transcriptAccessUsers: MeetingAccessUserDTO[];
  participants: MeetingParticipantDTO[];
  externalAttendeeEmails: string[];
  organizerName: string | null;
  createdById?: string | null;
  createdAt: string;
  isOrganizer: boolean;
  isParticipant: boolean;
  myRsvpStatus: MeetingRsvpStatus | null;
  canAccessRecordings: boolean;
  canAccessTranscript: boolean;
  exchangeSynced?: boolean;
  activeRecordingId: string | null;
  activeRecordingMode?: RecordingMode | null;
  activeAgentSession: {
    sessionId: string;
    agentId: string;
    displayName: string;
    mode: AgentMode;
    status: AgentSessionStatus;
  } | null;
}

export const exchangeNotifyModeSchema = z.enum(["auto", "all", "changed_only", "none"]);
export type ExchangeNotifyMode = z.infer<typeof exchangeNotifyModeSchema>;

export interface MeetingOccurrenceOverrideDTO {
  id: string;
  callSessionId: string;
  originalStartAt: string;
  occurrenceIndex: number;
  isCancelled: boolean;
  overrideStartAt: string | null;
  overrideDurationMinutes: number | null;
  overrideTitle: string | null;
  overrideDescription: string | null;
}

export const updateMeetingOccurrenceSchema = z.object({
  originalStartAt: z.string().datetime(),
  occurrenceIndex: z.number().int().min(0).max(5000),
  newStartAt: z.string().datetime().optional(),
  durationMinutes: z.number().int().min(5).max(1440).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  notifyAttendees: exchangeNotifyModeSchema.default("auto"),
});
export type UpdateMeetingOccurrenceInput = z.infer<typeof updateMeetingOccurrenceSchema>;

export const cancelMeetingOccurrenceSchema = z.object({
  originalStartAt: z.string().datetime(),
  occurrenceIndex: z.number().int().min(0).max(5000),
  notifyAttendees: exchangeNotifyModeSchema.default("auto"),
});
export type CancelMeetingOccurrenceInput = z.infer<typeof cancelMeetingOccurrenceSchema>;

export interface CalendarEventDTO {
  occurrenceId: string;
  meetingId: string;
  originalStartAt: string;
  startAt: string;
  endAt: string;
  occurrenceIndex: number;
  isRecurring: boolean;
  isScheduled: boolean;
  isModifiedOccurrence: boolean;
  effectiveTitle: string;
  effectiveDescription: string | null;
  effectiveDurationMinutes: number;
  meeting: MeetingSummary;
}

export const updateMeetingRsvpSchema = z.object({
  status: meetingRsvpStatusSchema,
});
export type UpdateMeetingRsvpInput = z.infer<typeof updateMeetingRsvpSchema>;

export interface JoinMeetingResponse {
  meeting: MeetingSummary;
  livekit: {
    url: string;
    roomName: string;
    token: string;
  };
  chatToken: string;
  participant: {
    identity: string;
    displayName: string;
    isExternal: boolean;
  };
}

export const lobbyStatusSchema = z.enum(["waiting", "admitted", "rejected"]);
export type LobbyStatus = z.infer<typeof lobbyStatusSchema>;

export interface LobbyRequestDTO {
  id: string;
  meetingId: string;
  displayName: string;
  status: LobbyStatus;
  createdAt: string;
}

export interface LobbyWaitingResponse {
  waiting: true;
  requestId: string;
  waitingToken: string;
  meeting: {
    id: string;
    title: string;
    inviteSlug: string;
    lobbyEnabled: boolean;
  };
}

export type JoinGuestResponse = JoinMeetingResponse | LobbyWaitingResponse;

export interface RecordingDTO {
  id: string;
  callSessionId: string;
  mode: RecordingMode;
  status: "starting" | "active" | "completed" | "failed";
  s3Key: string;
  durationSec: number | null;
  createdAt: string;
  completedAt: string | null;
  streamUrl: string;
}

export const updateMeetingSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  scheduledAt: z.string().datetime().nullable().optional(),
  durationMinutes: z.number().int().min(5).max(1440).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  recurrence: meetingRecurrenceSchema.nullable().optional(),
  participantIds: z.array(z.string().uuid()).max(200).optional(),
  externalAttendeeEmails: z.array(z.string().trim().email()).max(100).optional(),
  allowExternalGuests: z.boolean().optional(),
  lobbyEnabled: z.boolean().optional(),
  recordingMode: recordingModeSchema.optional(),
  recordingAccess: meetingAccessPolicySchema.optional(),
  recordingAccessUserIds: z.array(z.string().uuid()).max(200).optional(),
  transcriptAccess: meetingAccessPolicySchema.optional(),
  transcriptAccessUserIds: z.array(z.string().uuid()).max(200).optional(),
  notifyAttendees: exchangeNotifyModeSchema.optional(),
});
export type UpdateMeetingInput = z.infer<typeof updateMeetingSchema>;

export const moderateMeetingSchema = z.object({
  action: z.enum(["mute_participant", "mute_all", "kick_participant"]),
  identity: z.string().min(1).optional(),
});
export type ModerateMeetingInput = z.infer<typeof moderateMeetingSchema>;

// --- Persistent Chat ---

export const attachmentKindSchema = z.enum(["image", "video", "audio", "file"]);
export type AttachmentKind = z.infer<typeof attachmentKindSchema>;

export interface AttachmentDTO {
  id: string;
  messageId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: AttachmentKind;
  url: string;
  durationSec?: number | null;
  waveform?: number[] | null;
}

export interface ReactionSummaryDTO {
  emoji: string;
  count: number;
  reactedByMe: boolean;
  users: string[];
  userIds?: string[];
}

export const toggleReactionSchema = z.object({
  emoji: z.string().trim().min(1).max(16),
});
export type ToggleReactionInput = z.infer<typeof toggleReactionSchema>;

export const pinScopeSchema = z.enum(["all", "self"]);
export type PinScope = z.infer<typeof pinScopeSchema>;

export const pinMessageSchema = z.object({
  pinned: z.boolean().optional(),
  scope: pinScopeSchema.default("all"),
});
export type PinMessageInput = z.infer<typeof pinMessageSchema>;

export const messageTypeSchema = z.enum([
  "text",
  "file",
  "media",
  "voice",
  "sticker",
  "gif",
  "call_log",
  "system",
  "ai_summary",
  "poll",
]);
export type MessageType = z.infer<typeof messageTypeSchema>;

export const clientMessageTypeSchema = z.enum(["text", "sticker", "gif"]);
export type ClientMessageType = z.infer<typeof clientMessageTypeSchema>;

export const createScheduledMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  type: clientMessageTypeSchema.default("text"),
  replyToId: z.string().uuid().optional(),
  scheduledFor: z.string().datetime(),
});
export type CreateScheduledMessageInput = z.infer<typeof createScheduledMessageSchema>;

export const updateScheduledMessageSchema = z
  .object({
    content: z.string().trim().min(1).max(8000).optional(),
    scheduledFor: z.string().datetime().optional(),
  })
  .refine((data) => data.content !== undefined || data.scheduledFor !== undefined, {
    message: "At least one of content or scheduledFor must be provided",
  });
export type UpdateScheduledMessageInput = z.infer<typeof updateScheduledMessageSchema>;

export interface ScheduledMessageDTO {
  id: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  type: MessageType;
  content: string;
  replyToId: string | null;
  scheduledFor: string;
  status: "pending" | "sent" | "cancelled";
  createdAt: string;
}

export interface ReplyPreviewDTO {
  id: string;
  senderName: string;
  content: string;
  type: MessageType;
}

export interface LinkPreviewDTO {
  url: string;
  title: string;
  description?: string | null;
  imageUrl?: string | null;
  siteName?: string | null;
}

export interface ForwardedFromDTO {
  messageId?: string | null;
  senderName: string;
  chatTitle?: string | null;
}

export interface PollOptionDTO {
  id: string;
  text: string;
  voteCount: number;
  voterIds?: string[];
  votedByMe: boolean;
}

export interface PollDTO {
  id: string;
  question: string;
  allowMultiple: boolean;
  isAnonymous: boolean;
  totalVotes: number;
  closedAt?: string | null;
  options: PollOptionDTO[];
}

export const sendMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  type: clientMessageTypeSchema.default("text"),
  replyToId: z.string().uuid().optional(),
});
export type SendMessageInput = z.infer<typeof sendMessageSchema>;

export const editMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
});
export type EditMessageInput = z.infer<typeof editMessageSchema>;

export const forwardMessagesSchema = z.object({
  messageIds: z.array(z.string().uuid()).min(1).max(20),
  targetConversationIds: z.array(z.string().uuid()).min(1).max(10),
});
export type ForwardMessagesInput = z.infer<typeof forwardMessagesSchema>;

export const createPollSchema = z.object({
  question: z.string().trim().min(1).max(300),
  options: z.array(z.string().trim().min(1).max(140)).min(2).max(10),
  allowMultiple: z.boolean().default(false),
  isAnonymous: z.boolean().default(false),
});
export type CreatePollInput = z.infer<typeof createPollSchema>;

export const votePollSchema = z.object({
  optionIds: z.array(z.string().uuid()).max(10),
  mode: z.enum(["toggle", "replace"]).optional(),
});
export type VotePollInput = z.infer<typeof votePollSchema>;

export const presenceStatusSchema = z.enum(["online", "in_call", "offline"]);
export type PresenceStatus = z.infer<typeof presenceStatusSchema>;

export interface UserPresenceDTO {
  userId: string;
  status: PresenceStatus;
  lastSeenAt: string | null;
}

export interface ChatMessageDTO {
  id: string;
  conversationId: string;
  senderId: string | null;
  senderName: string;
  senderRole: UserRole;
  type: MessageType;
  content: string;
  replyToId: string | null;
  pinnedAt: string | null;
  personalPinnedAt?: string | null;
  createdAt: string;
  editedAt?: string | null;
  deletedAt?: string | null;
  forwardedFrom?: ForwardedFromDTO | null;
  linkPreviews?: LinkPreviewDTO[];
  poll?: PollDTO | null;
  attachments?: AttachmentDTO[];
  reactions?: ReactionSummaryDTO[];
  replyTo?: ReplyPreviewDTO | null;
}

// --- AI Agent Connector v1 ---

export const agentCapabilitySchema = z.enum([
  "voice_listen",
  "voice_speak",
  "chat_read",
  "chat_write",
  "recording_read",
  "room_control",
]);
export type AgentCapability = z.infer<typeof agentCapabilitySchema>;

export const speakerPrivilegeTierSchema = z.enum(["organizer", "internal", "external"]);
export type SpeakerPrivilegeTier = z.infer<typeof speakerPrivilegeTierSchema>;

export const agentModeSchema = z.enum(["passive_notetaker", "active_voice"]);
export type AgentMode = z.infer<typeof agentModeSchema>;

export const agentSessionStatusSchema = z.enum([
  "requested",
  "joining",
  "listening",
  "thinking",
  "waiting_for_silence",
  "speaking",
  "summarizing",
  "disconnected",
  "error",
]);
export type AgentSessionStatus = z.infer<typeof agentSessionStatusSchema>;

export const registerAgentSchema = z.object({
  slug: z.string().trim().min(2).max(64).regex(/^[a-z0-9-]+$/),
  displayName: z.string().trim().min(2).max(80),
  avatarUrl: z.string().url().optional(),
  webhookUrl: z.string().url(),
  webhookSecret: z.string().min(16).max(256),
  capabilities: z.array(agentCapabilitySchema).min(1),
  defaultMode: agentModeSchema.default("passive_notetaker"),
});
export type RegisterAgentInput = z.infer<typeof registerAgentSchema>;

export const inviteAgentSchema = z.object({
  mode: agentModeSchema.optional(),
});
export type InviteAgentInput = z.infer<typeof inviteAgentSchema>;

export const agentStatusUpdateSchema = z.object({
  status: agentSessionStatusSchema,
  detail: z.string().max(300).optional(),
});
export type AgentStatusUpdateInput = z.infer<typeof agentStatusUpdateSchema>;

export interface AgentSessionRequestedWebhook {
  event: "agent.session.requested";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  mode: AgentMode;
  livekit: {
    url: string;
    roomName: string;
    token: string;
    identity: string;
  };
  api: {
    baseUrl: string;
    bearerToken: string;
  };
}

export interface AgentSessionTerminatedWebhook {
  event: "agent.session.terminated";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  reason: "host_removed" | "meeting_ended";
}

export interface AgentRecordingReadyWebhook {
  event: "recording.ready";
  timestamp: string;
  meetingId: string;
  conversationId: string;
  recordingId: string;
  mode: RecordingMode;
  s3Key: string;
  sizeBytes: number | null;
  durationSec: number | null;
  downloadUrl: string;
  expiresAt: string;
}

export interface AgentCallEndedWebhook {
  event: "call.ended";
  timestamp: string;
  meetingId: string;
  conversationId: string;
  title: string;
  reason: "host_ended" | "room_finished" | "call_ended";
  startedAt: string;
  endedAt: string;
  durationSec: number;
  recordingCount: number;
}

export interface AgentTranscriptUtteranceWebhook {
  event: "transcript.utterance";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  priority: "direct" | "normal";
  speakerTier?: SpeakerPrivilegeTier;
  utterance: TranscriptUtteranceDTO;
  /** Optional buffered normal utterances flushed alongside a Priority-1 direct command */
  contextUtterances?: TranscriptUtteranceDTO[];
}

export interface AgentTranscriptUtteranceBatchWebhook {
  event: "transcript.utterance_batch";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  utterances: TranscriptUtteranceDTO[];
}

export interface AgentFloorUpdateWebhook {
  event: "room.floor_updated";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  speakingIdentities: string[];
  bargeIn: boolean;
  bargeInBy?: string | null;
  /** True for explicit user/host stop button; false/omitted for automatic voice activity barge-in */
  force?: boolean;
}

export interface AgentModeChangedWebhook {
  event: "agent.mode.changed";
  timestamp: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  mode: AgentMode;
}

export interface AgentChatMentionRecentMessageDTO {
  id: string;
  senderName: string;
  senderRole: UserRole;
  type: MessageType;
  content: string;
  createdAt: string;
}

export interface AgentChatMentionWebhook {
  event: "chat.mention";
  timestamp: string;
  conversationId: string;
  messageId: string;
  conversationType: ConversationType;
  conversationTitle: string;
  prompt: string;
  rawContent: string;
  requester: {
    userId: string;
    displayName: string;
    role: UserRole;
    tier: SpeakerPrivilegeTier;
  };
  canAccessMeetingTranscript?: boolean;
  recentMessages: AgentChatMentionRecentMessageDTO[];
  api: {
    baseUrl: string;
    bearerToken: string;
  };
}

export type AgentWebhookPayload =
  | AgentSessionRequestedWebhook
  | AgentSessionTerminatedWebhook
  | AgentCallEndedWebhook
  | AgentRecordingReadyWebhook
  | AgentTranscriptUtteranceWebhook
  | AgentTranscriptUtteranceBatchWebhook
  | AgentFloorUpdateWebhook
  | AgentModeChangedWebhook
  | AgentChatMentionWebhook;

// --- Realtime Socket.IO Events ---

export interface ServerToClientEvents {
  "message:new": (message: ChatMessageDTO) => void;
  "message:updated": (message: ChatMessageDTO) => void;
  "message:deleted": (payload: {
    conversationId: string;
    messageId: string;
    deletedAt: string;
  }) => void;
  "message:reaction": (payload: {
    conversationId: string;
    messageId: string;
    reactions: ReactionSummaryDTO[];
  }) => void;
  "message:pinned": (payload: {
    conversationId: string;
    messageId: string;
    pinnedAt: string | null;
    scope?: PinScope;
  }) => void;
  "poll:updated": (payload: { conversationId: string; poll: PollDTO }) => void;
  "scheduled:updated": (payload: { conversationId: string }) => void;
  "meeting:recording": (payload: {
    meetingId: string;
    recordingId: string | null;
    mode?: RecordingMode | null;
    status: string;
  }) => void;
  "meeting:agent_status": (payload: {
    meetingId: string;
    sessionId: string;
    agentId: string;
    displayName: string;
    mode: AgentMode;
    status: AgentSessionStatus;
    detail?: string | null;
  }) => void;
  "meeting:transcript_segment": (payload: TranscriptUtteranceDTO) => void;
  "meeting:agent_speech": (payload: AgentSpeechEventDTO) => void;
  "meeting:agent_speech_cancel": (payload: {
    meetingId: string;
    sessionId: string;
    speechId?: string | null;
    reason: "barge_in" | "host_stopped" | "disconnected";
    interruptedBy?: string | null;
  }) => void;
  "meeting:agent_heartbeat": (payload: AgentHeartbeatEventDTO) => void;
  "meeting:agent_tool_log": (payload: AgentToolExecutionDTO) => void;
  "meeting:agent_tool_progress": (payload: AgentToolProgressEventDTO) => void;
  "meeting:agent_insights": (payload: MeetingAgentInsightsEventDTO) => void;
  "meeting:room_updated": (payload: {
    meetingId: string;
    title: string;
    lobbyEnabled: boolean;
    allowExternalGuests: boolean;
    status: "ringing" | "active" | "ended";
  }) => void;
  "meeting:lobby_request": (payload: LobbyRequestDTO) => void;
  "meeting:lobby_resolved": (payload: {
    meetingId: string;
    requestId: string;
    status: "admitted" | "rejected";
  }) => void;
  "lobby:admitted": (payload: JoinMeetingResponse) => void;
  "lobby:rejected": (payload: { requestId: string; reason: string }) => void;
  // Задел для Phase 2 (прямые звонки с дозвоном и звонок из созвона)
  "call:incoming": (payload: {
    callId: string;
    conversationId: string;
    conversationTitle: string;
    callerName: string;
    callerId: string;
    withVideo: boolean;
    callKind?: "direct_call" | "meeting";
    inviteId?: string | null;
  }) => void;
  "call:accepted": (payload: {
    callId: string;
    conversationId: string;
    acceptedByName: string;
  }) => void;
  "call:answered_elsewhere": (payload: { callId: string }) => void;
  "call:ended": (payload: { callId: string; reason: string }) => void;
  "call:invite_updated": (payload: {
    callSessionId: string;
    invite: CallInviteDTO;
  }) => void;
  "conversation:updated": (payload: { conversationId: string }) => void;
  "conversation:typing": (payload: {
    conversationId: string;
    userId: string;
    displayName: string;
    isTyping: boolean;
  }) => void;
  "conversation:read": (payload: {
    conversationId: string;
    userId: string;
    lastReadAt: string;
  }) => void;
  "presence:update": (payload: UserPresenceDTO) => void;
  "conversation:message_notify": (payload: {
    conversationId: string;
    conversationTitle: string;
    conversationType: ConversationType;
    messageId: string;
    senderId: string | null;
    senderName: string;
    preview: string;
    createdAt: string;
  }) => void;
  "folders:updated": (payload: Record<string, never>) => void;
  "meeting:updated": (payload: { meetingId: string }) => void;
  "meeting:deleted": (payload: { meetingId: string }) => void;
  "exchange:updated": (payload: { scope: "calendar" | "mail" | "account" }) => void;
}

export interface ClientToServerEvents {
  "conversation:join": (conversationId: string) => void;
  "conversation:leave": (conversationId: string) => void;
  "typing:start": (payload: { conversationId: string } | string) => void;
  "typing:stop": (payload: { conversationId: string } | string) => void;
  "call:join": (callSessionId: string) => void;
  "call:leave": (callSessionId: string) => void;
  "meeting:join_host": (meetingId: string) => void;
  "meeting:leave_host": (meetingId: string) => void;
  "lobby:watch": (payload: { requestId: string; waitingToken: string }) => void;
}

// --- Phase 2A: Corporate Messenger, Media Library & Direct Calls ---

export const conversationTypeSchema = z.enum(["dm", "group", "channel", "meeting"]);
export type ConversationType = z.infer<typeof conversationTypeSchema>;

export const memberRoleSchema = z.enum(["owner", "admin", "member", "readonly"]);
export type MemberRole = z.infer<typeof memberRoleSchema>;

export const mediaLibraryKindSchema = z.enum(["sticker", "gif"]);
export type MediaLibraryKind = z.infer<typeof mediaLibraryKindSchema>;

export interface ConversationMemberDTO {
  userId: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  role: MemberRole;
  userRole: UserRole;
  isExternal: boolean;
  joinedAt: string;
}

export interface ConversationSummaryDTO {
  id: string;
  type: ConversationType;
  title: string;
  description: string | null;
  isBroadcast: boolean;
  isPublic: boolean;
  isExternalAllowed: boolean;
  hasExternalMember: boolean;
  myRole: MemberRole | null;
  memberCount: number;
  isPinned: boolean;
  pinOrder: number | null;
  unreadCount: number;
  mutedUntil?: string | null;
  isArchived?: boolean;
  markedUnread?: boolean;
  peerLastReadAt?: string | null;
  peerUserId?: string | null;
  peerUser: PublicUser | null;
  lastMessage: {
    id: string;
    senderName: string;
    content: string;
    type: MessageType;
    createdAt: string;
  } | null;
  createdAt: string;
}

export interface ExternalInviteDTO {
  id: string;
  token: string;
  invitePath: string;
  label: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface MediaLibraryItemDTO {
  id: string;
  kind: MediaLibraryKind;
  packName: string;
  title: string;
  url: string;
  mimeType: string;
  isBuiltIn: boolean;
}

export type CallInviteStatus = "ringing" | "accepted" | "declined" | "missed" | "cancelled";

export interface CallInviteDTO {
  id: string;
  callSessionId: string;
  inviterId: string;
  inviterName: string;
  inviteeId: string;
  inviteeName: string;
  inviteeEmail: string | null;
  withVideo: boolean;
  status: CallInviteStatus;
  createdAt: string;
  respondedAt: string | null;
}

export interface DirectCallDTO {
  callId: string;
  conversationId: string;
  conversationTitle: string;
  callerId: string;
  callerName: string;
  withVideo: boolean;
  status: "ringing" | "active" | "ended";
  createdAt: string;
  callKind?: "direct_call" | "meeting";
  inviteId?: string | null;
}

export const createDmSchema = z.object({
  targetUserId: z.string().uuid(),
});
export type CreateDmInput = z.infer<typeof createDmSchema>;

export const createExternalInviteSchema = z.object({
  label: z.string().trim().max(80).optional(),
});
export type CreateExternalInviteInput = z.infer<typeof createExternalInviteSchema>;

export const acceptExternalInviteSchema = z.object({
  displayName: z.string().trim().min(2).max(80),
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
});
export type AcceptExternalInviteInput = z.infer<typeof acceptExternalInviteSchema>;

export const createGroupSchema = z.object({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
  memberIds: z.array(z.string().uuid()).default([]),
  isExternalAllowed: z.boolean().default(false),
});
export type CreateGroupInput = z.infer<typeof createGroupSchema>;

export const createChannelSchema = z.object({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
  isBroadcast: z.boolean().default(true),
  isPublic: z.boolean().default(true),
  memberIds: z.array(z.string().uuid()).default([]),
});
export type CreateChannelInput = z.infer<typeof createChannelSchema>;

export const addMembersSchema = z.object({
  userIds: z.array(z.string().uuid()).min(1),
});
export type AddMembersInput = z.infer<typeof addMembersSchema>;

export const updateMemberRoleSchema = z.object({
  role: memberRoleSchema,
});
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleSchema>;

export const updateConversationSchema = z
  .object({
    title: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(300).nullable().optional(),
    isBroadcast: z.boolean().optional(),
    isPublic: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.description !== undefined ||
      data.isBroadcast !== undefined ||
      data.isPublic !== undefined,
    { message: "At least one field must be provided" },
  );
export type UpdateConversationInput = z.infer<typeof updateConversationSchema>;

export const updateConversationPreferencesSchema = z
  .object({
    mutedUntil: z.string().datetime().nullable().optional(),
    isArchived: z.boolean().optional(),
    markedUnread: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.mutedUntil !== undefined ||
      data.isArchived !== undefined ||
      data.markedUnread !== undefined,
    { message: "At least one preference field must be provided" },
  );
export type UpdateConversationPreferencesInput = z.infer<
  typeof updateConversationPreferencesSchema
>;

export const startDirectCallSchema = z.object({
  withVideo: z.boolean().default(true),
});
export type StartDirectCallInput = z.infer<typeof startDirectCallSchema>;

export const inviteToCallSchema = z.object({
  userIds: z.array(z.string().uuid()).min(1).max(20),
  withVideo: z.boolean().default(true),
});
export type InviteToCallInput = z.infer<typeof inviteToCallSchema>;

// --- Chat Folders (Unified Chats & Channels) ---

export const chatFolderConversationTypeSchema = z.enum(["dm", "group", "channel"]);
export type ChatFolderConversationType = z.infer<typeof chatFolderConversationTypeSchema>;

export const chatFolderIconSchema = z.enum([
  "folder",
  "briefcase",
  "megaphone",
  "users",
  "star",
  "bookmark",
  "code",
  "flame",
]);
export type ChatFolderIcon = z.infer<typeof chatFolderIconSchema>;

export interface ChatFolderDTO {
  id: string;
  name: string;
  icon: ChatFolderIcon;
  position: number;
  includeTypes: ChatFolderConversationType[];
  conversationIds: string[];
  createdAt: string;
  updatedAt: string;
}

export const createChatFolderSchema = z.object({
  name: z.string().trim().min(1).max(40),
  icon: chatFolderIconSchema.default("folder"),
  includeTypes: z.array(chatFolderConversationTypeSchema).max(3).default([]),
  conversationIds: z.array(z.string().uuid()).max(500).default([]),
});
export type CreateChatFolderInput = z.infer<typeof createChatFolderSchema>;

export const updateChatFolderSchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  icon: chatFolderIconSchema.optional(),
  position: z.number().int().min(0).max(1000).optional(),
  includeTypes: z.array(chatFolderConversationTypeSchema).max(3).optional(),
  conversationIds: z.array(z.string().uuid()).max(500).optional(),
});
export type UpdateChatFolderInput = z.infer<typeof updateChatFolderSchema>;

export const setConversationFoldersSchema = z.object({
  folderIds: z.array(z.string().uuid()).max(50),
});
export type SetConversationFoldersInput = z.infer<typeof setConversationFoldersSchema>;

export const pinConversationSchema = z.object({
  pinned: z.boolean(),
});
export type PinConversationInput = z.infer<typeof pinConversationSchema>;

export const reorderPinnedConversationsSchema = z.object({
  conversationIds: z.array(z.string().uuid()).max(100),
});
export type ReorderPinnedConversationsInput = z.infer<typeof reorderPinnedConversationsSchema>;

// --- Phase 2D: Outlook / On-Premise Exchange (EWS) & iCalendar Integration ---

export function normalizeExchangeServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const url = new URL(withScheme);
  const pathLower = url.pathname.toLowerCase();
  if (
    !url.pathname ||
    url.pathname === "/" ||
    pathLower === "/ews" ||
    pathLower === "/ews/"
  ) {
    url.pathname = "/EWS/Exchange.asmx";
  }
  return url.toString();
}

export const exchangeAuthTypeSchema = z.enum(["auto", "ntlm", "basic"]);
export type ExchangeAuthType = z.infer<typeof exchangeAuthTypeSchema>;

export const exchangeAccountStatusSchema = z.enum(["connected", "error", "disconnected"]);
export type ExchangeAccountStatus = z.infer<typeof exchangeAccountStatusSchema>;

export const SYSTEM_MAIL_FOLDERS = [
  "inbox",
  "sentitems",
  "drafts",
  "archive",
  "junkemail",
  "deleteditems",
] as const;
export const exchangeSystemMailFolderSchema = z.enum(SYSTEM_MAIL_FOLDERS);
export type ExchangeSystemMailFolder = z.infer<typeof exchangeSystemMailFolderSchema>;

export const exchangeMailFolderSchema = z.string().trim().min(1).max(160);
export type ExchangeMailFolder = z.infer<typeof exchangeMailFolderSchema>;

export const exchangeMailImportanceSchema = z.enum(["low", "normal", "high"]);
export type ExchangeMailImportance = z.infer<typeof exchangeMailImportanceSchema>;

export const exchangeMailSettingsSchema = z.object({
  groupByConversation: z.boolean().default(true),
  defaultReplyAction: z.enum(["reply", "reply_all"]).default("reply"),
  includeQuoteOnReply: z.boolean().default(true),
  collapseQuotedText: z.boolean().default(true),
  defaultComposeFormat: z.enum(["html", "text"]).default("html"),
  autoLoadExternalImages: z.boolean().default(false),
  readerTheme: z.enum(["light", "dark"]).default("light"),
  markReadOnOpen: z.boolean().default(true),
  signatureEnabled: z.boolean().default(false),
  signatureText: z.string().max(2000).default(""),
});
export type ExchangeMailSettingsDTO = z.infer<typeof exchangeMailSettingsSchema>;

export const DEFAULT_EXCHANGE_MAIL_SETTINGS: ExchangeMailSettingsDTO = {
  groupByConversation: true,
  defaultReplyAction: "reply",
  includeQuoteOnReply: true,
  collapseQuotedText: true,
  defaultComposeFormat: "html",
  autoLoadExternalImages: false,
  readerTheme: "light",
  markReadOnOpen: true,
  signatureEnabled: false,
  signatureText: "",
};

export function normalizeMailSubject(subject: string): string {
  let s = subject.trim();
  // Strip repeated Re:, Fwd:, FW:, Ответ:, Пересл:, HA:, AW: prefixes
  const prefixRe = /^(?:(?:re|fwd|fw|aw|sv|ответ|пересл|на)\s*(?:\[\d+\])?\s*:\s*)+/i;
  while (prefixRe.test(s)) {
    s = s.replace(prefixRe, "").trim();
  }
  return s.toLowerCase().replace(/\s+/g, " ") || "(без темы)";
}

export function computeMailThreadKey(conversationId: string | null | undefined, subject: string): string {
  if (conversationId && conversationId.trim()) {
    return `conv:${conversationId.trim()}`;
  }
  return `subj:${normalizeMailSubject(subject)}`;
}

export const createExchangeMailFolderSchema = z.object({
  name: z.string().trim().min(1, "Введите название папки").max(80),
});
export type CreateExchangeMailFolderInput = z.infer<typeof createExchangeMailFolderSchema>;

export const updateExchangeMailFolderSchema = z.object({
  name: z.string().trim().min(1, "Введите название папки").max(80),
});
export type UpdateExchangeMailFolderInput = z.infer<typeof updateExchangeMailFolderSchema>;

export const moveExchangeMailSchema = z.object({
  targetFolder: exchangeMailFolderSchema,
});
export type MoveExchangeMailInput = z.infer<typeof moveExchangeMailSchema>;

export const connectExchangeSchema = z.object({
  ewsUrl: z
    .string()
    .trim()
    .min(3, "Укажите адрес сервера Exchange (например, mail.company.local)")
    .max(300)
    .transform((val, ctx) => {
      try {
        const normalized = normalizeExchangeServerUrl(val);
        const parsed = new URL(normalized);
        if (!parsed.hostname || !parsed.hostname.includes(".")) {
          // Разрешаем localhost / IP для локального тестирования
          if (parsed.hostname !== "localhost" && !/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "Укажите корректное доменное имя сервера (например, mail.company.local)",
            });
            return z.NEVER;
          }
        }
        return normalized;
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Некорректный адрес сервера Exchange",
        });
        return z.NEVER;
      }
    }),
  email: z.string().trim().email(),
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(256).optional(),
  authType: exchangeAuthTypeSchema.default("auto"),
  allowSelfSignedTls: z.boolean().default(true),
  syncCalendarEnabled: z.boolean().default(true),
  pushMeetingsEnabled: z.boolean().default(true),
  syncMailEnabled: z.boolean().default(true),
});
export type ConnectExchangeInput = z.infer<typeof connectExchangeSchema>;

export const sendExchangeMailSchema = z.object({
  to: z.array(z.string().trim().email()).min(1).max(50),
  cc: z.array(z.string().trim().email()).max(50).default([]),
  bcc: z.array(z.string().trim().email()).max(50).default([]),
  subject: z.string().trim().min(1).max(300),
  body: z.string().min(1).max(250_000),
  isHtml: z.boolean().default(false),
  importance: exchangeMailImportanceSchema.default("normal"),
  replyToMessageId: z.string().uuid().optional(),
  replyMode: z.enum(["new", "reply", "reply_all", "forward"]).default("new"),
  saveAsDraft: z.boolean().optional(),
});
export type SendExchangeMailInput = z.infer<typeof sendExchangeMailSchema>;

export const markExchangeMailReadSchema = z.object({
  isRead: z.boolean(),
});
export type MarkExchangeMailReadInput = z.infer<typeof markExchangeMailReadSchema>;

export interface ExchangeAccountDTO {
  id: string;
  ewsUrl: string;
  email: string;
  username: string;
  authType: ExchangeAuthType;
  allowSelfSignedTls: boolean;
  syncCalendarEnabled: boolean;
  pushMeetingsEnabled: boolean;
  syncMailEnabled: boolean;
  mailSettings: ExchangeMailSettingsDTO;
  status: ExchangeAccountStatus;
  lastError: string | null;
  lastCalendarSyncAt: string | null;
  lastMailSyncAt: string | null;
  updatedAt: string;
}

export interface ExchangeCalendarAttendeeDTO {
  name: string;
  email: string;
  responseType?: string;
}

export interface ExchangeExternalEventDTO {
  id: string;
  ewsItemId: string;
  subject: string;
  bodyPreview: string | null;
  location: string | null;
  organizerName: string | null;
  organizerEmail: string | null;
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  isRecurring: boolean;
  isCancelled: boolean;
  myResponseType: string | null;
  attendees: ExchangeCalendarAttendeeDTO[];
}

export interface ExchangeEmailAddressDTO {
  name: string;
  email: string;
}

export interface ExchangeContactDTO {
  email: string;
  displayName: string;
  jobTitle: string | null;
  department: string | null;
  company: string | null;
  mailboxType: string | null;
  source: "exchange_gal" | "exchange_contacts" | "exchange_recent";
}

export interface ExchangeMailAttachmentDTO {
  attachmentId: string;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  contentId?: string | null;
}

export interface ExchangeMailFolderDTO {
  id: string;
  ewsFolderId: string | null;
  name: string;
  kind: "system" | "custom";
  systemType: ExchangeSystemMailFolder | null;
  unreadCount: number;
  totalCount: number;
}

export interface ExchangeMailMessageDTO {
  id: string;
  folder: ExchangeMailFolder;
  ewsItemId: string;
  conversationId: string | null;
  threadKey: string;
  internetMessageId: string | null;
  inReplyTo: string | null;
  subject: string;
  fromName: string | null;
  fromEmail: string | null;
  toRecipients: ExchangeEmailAddressDTO[];
  ccRecipients: ExchangeEmailAddressDTO[];
  bccRecipients: ExchangeEmailAddressDTO[];
  bodyPreview: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  importance: ExchangeMailImportance;
  isRead: boolean;
  hasAttachments: boolean;
  attachments: ExchangeMailAttachmentDTO[];
  receivedAt: string;
}

export interface CalendarFeedInfoDTO {
  token: string;
  httpsUrl: string;
  webcalUrl: string;
  rotatedAt: string;
}

// --- Scheduling Assistant (Outlook Free/Busy + LSM Calendar Availability) ---

export const availabilityBusyTypeSchema = z.enum([
  "free",
  "tentative",
  "busy",
  "oof",
  "working_elsewhere",
  "no_data",
]);
export type AvailabilityBusyType = z.infer<typeof availabilityBusyTypeSchema>;

export const availabilitySourceSchema = z.enum(["lsm", "exchange_ews", "exchange_cache"]);
export type AvailabilitySource = z.infer<typeof availabilitySourceSchema>;

export interface AvailabilityBlockDTO {
  startAt: string;
  endAt: string;
  busyType: AvailabilityBusyType;
  source: AvailabilitySource;
  subject: string | null;
  location: string | null;
  isPrivate: boolean;
  meetingId: string | null;
}

export interface WorkingHoursDTO {
  daysOfWeek: number[]; // ISO weekdays: 1 = Monday .. 7 = Sunday
  startMinutes: number; // minutes from midnight (0..1440), e.g. 540 = 09:00
  endMinutes: number; // minutes from midnight (0..1440), e.g. 1080 = 18:00
  timezone: string;
}

export interface AttendeeAvailabilityDTO {
  key: string;
  userId: string | null;
  email: string | null;
  displayName: string;
  isOrganizer: boolean;
  isExternalMailbox: boolean;
  sourceFlags: {
    lsm: boolean;
    exchangeEws: boolean;
    exchangeCache: boolean;
  };
  ewsError: string | null;
  workingHours: WorkingHoursDTO;
  blocks: AvailabilityBlockDTO[];
  selectedSlotStatus: AvailabilityBusyType;
}

export interface SuggestedTimeSlotDTO {
  startAt: string;
  endAt: string;
  availableCount: number;
  totalCount: number;
  conflictAttendees: Array<{
    key: string;
    displayName: string;
    busyType: AvailabilityBusyType;
  }>;
  allFree: boolean;
  withinWorkingHours: boolean;
  score: number;
}

export const calendarAvailabilityQuerySchema = z.object({
  from: z.string().datetime(),
  to: z.string().datetime(),
  userIds: z.array(z.string().uuid()).max(50).default([]),
  emails: z.array(z.string().trim().email()).max(30).default([]),
  includeOrganizer: z.boolean().default(true),
  durationMinutes: z.number().int().min(5).max(1440).default(60),
  slotStepMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
  timezone: z.string().trim().min(1).max(64).default("UTC"),
  proposedStartAt: z.string().datetime().nullable().optional(),
  excludeMeetingId: z.string().uuid().nullable().optional(),
  excludeOccurrenceStartAt: z.string().datetime().nullable().optional(),
  forceRefresh: z.boolean().default(false),
});
export type CalendarAvailabilityQueryInput = z.infer<typeof calendarAvailabilityQuerySchema>;

export interface CalendarAvailabilityResponseDTO {
  from: string;
  to: string;
  timezone: string;
  exchangeConnected: boolean;
  ewsUsed: boolean;
  ewsWarning: string | null;
  fetchedAt: string;
  attendees: AttendeeAvailabilityDTO[];
  suggestedSlots: SuggestedTimeSlotDTO[];
  proposedSummary: {
    startAt: string;
    endAt: string;
    allFree: boolean;
    freeCount: number;
    conflictCount: number;
    tentativeCount: number;
    noDataCount: number;
    totalCount: number;
  } | null;
}

// --- Web Push Notifications (PWA / VAPID) ---

export const upsertPushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({
    p256dh: z.string().min(16).max(512),
    auth: z.string().min(8).max(256),
  }),
  deviceLabel: z.string().trim().min(1).max(120).optional(),
  notifyMessages: z.boolean().optional(),
  notifyCalls: z.boolean().optional(),
  notifyMail: z.boolean().optional(),
  privacyHideContent: z.boolean().optional(),
});
export type UpsertPushSubscriptionInput = z.infer<typeof upsertPushSubscriptionSchema>;

export const updatePushPreferencesSchema = z.object({
  deviceLabel: z.string().trim().min(1).max(120).optional(),
  notifyMessages: z.boolean().optional(),
  notifyCalls: z.boolean().optional(),
  notifyMail: z.boolean().optional(),
  privacyHideContent: z.boolean().optional(),
});
export type UpdatePushPreferencesInput = z.infer<typeof updatePushPreferencesSchema>;

export const deletePushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(2048).optional(),
  id: z.string().uuid().optional(),
});

export interface PushSubscriptionDTO {
  id: string;
  endpoint: string;
  deviceLabel: string;
  userAgent: string | null;
  notifyMessages: boolean;
  notifyCalls: boolean;
  notifyMail: boolean;
  privacyHideContent: boolean;
  createdAt: string;
  updatedAt: string;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
}

export interface PushPublicConfigDTO {
  enabled: boolean;
  publicKey: string | null;
}

export type PushNotificationKind =
  | "incoming_call"
  | "call_ended"
  | "call_missed"
  | "message"
  | "mail"
  | "test";

export interface PushNotificationPayloadDTO {
  type: PushNotificationKind;
  title: string;
  body: string;
  tag: string;
  url: string;
  renotify?: boolean;
  requireInteraction?: boolean;
  callId?: string;
  conversationId?: string;
  callerName?: string;
  withVideo?: boolean;
  timestamp: string;
}

// --- Admin Panel, Quotas, Audit Logs & Webhook Deliveries ---

export const webhookDeliveryStatusSchema = z.enum(["pending", "delivered", "failed"]);
export type WebhookDeliveryStatus = z.infer<typeof webhookDeliveryStatusSchema>;

export const adminUpdateUserSchema = z.object({
  role: z.enum(["admin", "employee", "guest"]).optional(),
  isBlocked: z.boolean().optional(),
  blockedReason: z.string().trim().max(240).nullable().optional(),
  storageQuotaMb: z.number().int().min(1).max(1_000_000).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).optional(),
});
export type AdminUpdateUserInput = z.infer<typeof adminUpdateUserSchema>;

export const updateSystemSettingsSchema = z.object({
  maxAttachmentMb: z.number().int().min(1).max(500).optional(),
  defaultUserStorageQuotaMb: z.number().int().min(10).max(1_000_000).optional(),
  globalStorageQuotaGb: z.number().int().min(1).max(100_000).optional(),
  allowAudioVideoRecording: z.boolean().optional(),
  maxRecordingDurationMinutes: z.number().int().min(5).max(1440).optional(),
});
export type UpdateSystemSettingsInput = z.infer<typeof updateSystemSettingsSchema>;

export const adminUpdateAgentSchema = z.object({
  displayName: z.string().trim().min(2).max(80).optional(),
  webhookUrl: z.string().url().optional(),
  webhookSecret: z.string().min(16).max(256).optional(),
  capabilities: z.array(agentCapabilitySchema).min(1).optional(),
  defaultMode: agentModeSchema.optional(),
  enabled: z.boolean().optional(),
});
export type AdminUpdateAgentInput = z.infer<typeof adminUpdateAgentSchema>;

export interface SystemSettingsDTO {
  maxAttachmentMb: number;
  defaultUserStorageQuotaMb: number;
  globalStorageQuotaGb: number;
  allowAudioVideoRecording: boolean;
  maxRecordingDurationMinutes: number;
  updatedAt: string;
}

export interface AdminUserDTO extends PublicUser {
  isBlocked: boolean;
  blockedAt: string | null;
  blockedReason: string | null;
  storageQuotaMb: number | null;
  effectiveQuotaMb: number;
  attachmentsBytes: number;
  recordingsBytes: number;
  totalStorageBytes: number;
  createdAt: string;
}

export interface AdminOverviewDTO {
  users: {
    total: number;
    admins: number;
    employees: number;
    guests: number;
    blocked: number;
  };
  meetings: {
    total: number;
    active: number;
    recordingsTotal: number;
    recordingsCompleted: number;
  };
  storage: {
    attachmentsBytes: number;
    recordingsBytes: number;
    totalBytes: number;
    globalQuotaBytes: number;
  };
  webhooks: {
    total: number;
    delivered: number;
    pending: number;
    failed: number;
  };
  settings: SystemSettingsDTO;
}

export interface AuditLogDTO {
  id: string;
  actorId: string | null;
  actorName: string;
  actorRole: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  summary: string;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  createdAt: string;
}

export interface AdminAgentDTO {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  webhookUrl: string;
  capabilities: AgentCapability[];
  defaultMode: AgentMode;
  enabled: boolean;
  createdAt: string;
}

export interface WebhookDeliveryDTO {
  id: string;
  agentId: string;
  agentName: string;
  callSessionId: string | null;
  event: string;
  pathSuffix: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextRetryAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

// --- Native / Desktop Device Token Registration (Phase 3 Pilot) ---

export const devicePlatformSchema = z.enum([
  "android_fcm",
  "ios_apns",
  "ios_voip",
  "desktop_electron",
]);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;

export const registerDeviceTokenSchema = z.object({
  platform: devicePlatformSchema,
  token: z.string().trim().min(8).max(512),
  deviceLabel: z.string().trim().min(1).max(120).optional(),
  appVersion: z.string().trim().min(1).max(40).optional(),
});
export type RegisterDeviceTokenInput = z.infer<typeof registerDeviceTokenSchema>;

export const deleteDeviceTokenSchema = z.object({
  token: z.string().trim().min(8).max(512).optional(),
  id: z.string().uuid().optional(),
});
export type DeleteDeviceTokenInput = z.infer<typeof deleteDeviceTokenSchema>;

export interface DeviceTokenDTO {
  id: string;
  platform: DevicePlatform;
  token: string;
  deviceLabel: string;
  appVersion: string | null;
  createdAt: string;
  updatedAt: string;
}

// --- Self-Hosted Client Auto-Updates (Phase 3B) ---

export const clientReleasePlatformSchema = z.enum([
  "desktop_mac_arm64",
  "desktop_mac_x64",
  "desktop_win_x64",
  "desktop_win_portable",
  "android_arm64",
  "android_universal",
]);
export type ClientReleasePlatform = z.infer<typeof clientReleasePlatformSchema>;

export const clientReleaseChannelSchema = z.enum(["stable", "beta"]);
export type ClientReleaseChannel = z.infer<typeof clientReleaseChannelSchema>;

export const semverStringSchema = z
  .string()
  .trim()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "Expected SemVer format (e.g. 0.2.0)");

export const updateClientReleaseSchema = z.object({
  isActive: z.boolean().optional(),
  mandatory: z.boolean().optional(),
  minSupportedVersion: semverStringSchema.nullable().optional(),
  releaseNotes: z.string().max(10000).optional(),
});
export type UpdateClientReleaseInput = z.infer<typeof updateClientReleaseSchema>;

export interface ClientReleaseDTO {
  id: string;
  platform: ClientReleasePlatform;
  channel: ClientReleaseChannel;
  version: string;
  versionCode: number;
  minSupportedVersion: string | null;
  mandatory: boolean;
  releaseNotes: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  sha512Base64: string;
  contentType: string;
  isActive: boolean;
  downloadUrl: string;
  publishedById: string | null;
  publishedByName: string | null;
  createdAt: string;
}

export interface UpdateCheckResponseDTO {
  updateAvailable: boolean;
  mandatory: boolean;
  currentVersion: string;
  currentBuild?: number;
  latest: ClientReleaseDTO | null;
}

export interface LatestClientReleasesDTO {
  channel: ClientReleaseChannel;
  releases: ClientReleaseDTO[];
}

// --- Phase 4: AI Agent «Плюшкин» (Client-Localized STT, Heartbeat, TTS, LLM Router & Tools) ---

export const transcriptSourceSchema = z.enum([
  "server_stt",
  "client_whisper",
  "client_webspeech",
  "client_mobile",
  "server_whisper",
  "manual",
]);
export type TranscriptSource = z.infer<typeof transcriptSourceSchema>;

export const submitTranscriptAudioChunkSchema = z.object({
  audioBase64: z.string().min(64).max(3_200_000),
  mimeType: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .default("audio/wav"),
  language: z.string().trim().min(2).max(16).default("ru"),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  source: z.enum(["server_stt", "client_mobile"]).default("server_stt"),
  forceDirect: z.boolean().optional(),
});
export type SubmitTranscriptAudioChunkInput = z.infer<typeof submitTranscriptAudioChunkSchema>;

export const submitTranscriptUtteranceSchema = z.object({
  text: z.string().trim().min(1).max(4000),
  isFinal: z.boolean().default(true),
  source: transcriptSourceSchema.default("client_webspeech"),
  language: z.string().trim().min(2).max(16).default("ru"),
  confidence: z.number().min(0).max(1).nullable().optional(),
  startedAt: z.string().datetime().optional(),
  endedAt: z.string().datetime().optional(),
  clientSegmentId: z.string().trim().max(128).optional(),
  forceDirect: z.boolean().optional(),
});
export type SubmitTranscriptUtteranceInput = z.infer<typeof submitTranscriptUtteranceSchema>;

export interface TranscriptUtteranceDTO {
  id: string;
  meetingId: string;
  conversationId: string;
  speakerId: string | null;
  speakerIdentity: string;
  speakerName: string;
  speakerTier?: SpeakerPrivilegeTier;
  text: string;
  isFinal: boolean;
  source: TranscriptSource;
  language: string;
  confidence: number | null;
  wakeWordDetected: boolean;
  wakeCommand: string | null;
  startedAt: string;
  endedAt: string;
  createdAt: string;
}

export const roomFloorUpdateSchema = z.object({
  speakingIdentities: z.array(z.string().trim().min(1).max(128)).max(100),
  bargeIn: z.boolean().default(false),
});
export type RoomFloorUpdateInput = z.infer<typeof roomFloorUpdateSchema>;

export const switchAgentModeSchema = z.object({
  mode: agentModeSchema,
});
export type SwitchAgentModeInput = z.infer<typeof switchAgentModeSchema>;

export const ttsEngineSchema = z.enum([
  "auto",
  "teratts_v2",
  "silero_v5",
  "edge_neural",
  "piper",
  "openai_compatible",
  "system_os",
  "client_browser",
]);
export type TtsEngine = z.infer<typeof ttsEngineSchema>;

export const agentSpeechPrioritySchema = z.enum(["direct", "heartbeat"]);
export type AgentSpeechPriority = z.infer<typeof agentSpeechPrioritySchema>;

export const connectorSpeechSchema = z.object({
  speechId: z.string().trim().min(1).max(128).optional(),
  text: z.string().trim().min(1).max(4000),
  chatText: z.string().trim().min(1).max(8000).optional(),
  alsoPostToChat: z.boolean().default(true),
  priority: agentSpeechPrioritySchema.default("direct"),
  ttsEngine: ttsEngineSchema.default("client_browser"),
  deliveredViaLivekit: z.boolean().optional(),
  audioBase64: z.string().max(4_000_000).nullable().optional(),
  audioMimeType: z.string().trim().max(64).nullable().optional(),
  replyToSpeaker: z.string().trim().max(120).nullable().optional(),
});
export type ConnectorSpeechInput = z.infer<typeof connectorSpeechSchema>;

export interface AgentSpeechEventDTO {
  meetingId: string;
  sessionId: string;
  speechId: string;
  agentName: string;
  text: string;
  chatMessageId: string | null;
  priority: AgentSpeechPriority;
  ttsEngine: TtsEngine;
  deliveredViaLivekit?: boolean;
  audioBase64: string | null;
  audioMimeType: string | null;
  replyToSpeaker: string | null;
  createdAt: string;
}

export const agentToolProviderSchema = z.enum(["jira", "confluence", "comms", "room"]);
export type AgentToolProvider = z.infer<typeof agentToolProviderSchema>;

export const agentToolExecutionSchema = z.object({
  toolName: z.string().trim().min(1).max(80),
  provider: agentToolProviderSchema,
  status: z.enum(["ok", "error"]),
  summary: z.string().trim().min(1).max(1000),
  url: z.string().url().nullable().optional(),
  input: z.record(z.unknown()).optional(),
  output: z.record(z.unknown()).optional(),
});
export type AgentToolExecutionInput = z.infer<typeof agentToolExecutionSchema>;

export interface AgentToolExecutionDTO {
  id: string;
  meetingId: string | null;
  sessionId: string | null;
  toolName: string;
  provider: AgentToolProvider;
  status: "ok" | "error";
  summary: string;
  url: string | null;
  createdAt: string;
}

export const agentHeartbeatDecisionSchema = z.enum([
  "silent",
  "speak",
  "act",
  "speak_and_act",
]);
export type AgentHeartbeatDecision = z.infer<typeof agentHeartbeatDecisionSchema>;

export const connectorHeartbeatSchema = z.object({
  tickNumber: z.number().int().min(1),
  summary: z.string().max(4000),
  decision: agentHeartbeatDecisionSchema,
  confidence: z.number().min(0).max(1),
  reason: z.string().max(500).default(""),
  activeSpeakers: z.array(z.string().max(120)).max(50).default([]),
  utteranceCount: z.number().int().min(0).default(0),
  toolCallsCount: z.number().int().min(0).default(0),
});
export type ConnectorHeartbeatInput = z.infer<typeof connectorHeartbeatSchema>;

export interface AgentHeartbeatEventDTO {
  meetingId: string;
  sessionId: string;
  agentName: string;
  tickNumber: number;
  summary: string;
  decision: AgentHeartbeatDecision;
  confidence: number;
  reason: string;
  activeSpeakers: string[];
  utteranceCount: number;
  toolCallsCount: number;
  timestamp: string;
}

export const agentToolProgressSchema = z.object({
  callSessionId: z.string().uuid().optional(),
  toolName: z.string().trim().min(1).max(80),
  provider: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(240),
  status: z.enum(["running", "done", "error"]),
});
export type AgentToolProgressInput = z.infer<typeof agentToolProgressSchema>;

export interface AgentToolProgressEventDTO {
  callSessionId: string;
  toolName: string;
  provider: string;
  label: string;
  status: "running" | "done" | "error";
}

export const meetingActionItemStatusSchema = z.enum(["open", "done"]);
export type MeetingActionItemStatus = z.infer<typeof meetingActionItemStatusSchema>;

export const meetingActionItemSchema = z.object({
  id: z.string().trim().min(1).max(128),
  text: z.string().trim().min(1).max(1000),
  assigneeName: z.string().trim().max(160).nullable().optional(),
  dueDate: z.string().trim().max(64).nullable().optional(),
  status: meetingActionItemStatusSchema.default("open"),
  jiraKey: z.string().trim().max(64).nullable().optional(),
  jiraUrl: z.string().trim().max(500).nullable().optional(),
});
export type MeetingActionItemDTO = z.infer<typeof meetingActionItemSchema>;

export interface MeetingAiInsightsDTO {
  summary: string;
  decisions: string[];
  actionItems: MeetingActionItemDTO[];
  openQuestions: string[];
  updatedAt: string;
}

export interface MeetingAgentInsightsEventDTO {
  meetingId: string;
  insights: MeetingAiInsightsDTO;
}

export interface SpeakerTalkTimeDTO {
  speakerIdentity: string;
  speakerName: string;
  speakerTier: string;
  utteranceCount: number;
  estimatedSeconds: number;
  sharePct: number;
}

export interface MeetingInsightsResponseDTO {
  insights: MeetingAiInsightsDTO | null;
  talkTime: SpeakerTalkTimeDTO[];
}

export interface MeetingCatchUpResponseDTO {
  summary: string;
  keyPoints: string[];
  decisions: string[];
  actionItems: MeetingActionItemDTO[];
  generatedAt: string;
}

export const upsertMeetingInsightsActionItemSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  text: z.string().trim().min(1).max(1000),
  assigneeName: z.string().trim().max(160).nullable().optional(),
  dueDate: z.string().trim().max(64).nullable().optional(),
  status: meetingActionItemStatusSchema.default("open"),
  jiraKey: z.string().trim().max(64).nullable().optional(),
  jiraUrl: z.string().trim().max(500).nullable().optional(),
});

export const upsertMeetingInsightsSchema = z.object({
  summary: z.string().max(16000).default(""),
  decisions: z.array(z.string().trim().max(1000)).max(100).default([]),
  actionItems: z.array(upsertMeetingInsightsActionItemSchema).max(100).default([]),
  openQuestions: z.array(z.string().trim().max(1000)).max(100).default([]),
});
export type UpsertMeetingInsightsInput = z.infer<typeof upsertMeetingInsightsSchema>;

export const updateMeetingActionItemSchema = z.object({
  status: meetingActionItemStatusSchema,
});
export type UpdateMeetingActionItemInput = z.infer<typeof updateMeetingActionItemSchema>;

export const createJiraFromActionItemSchema = z.object({
  projectKey: z.string().trim().max(40).optional(),
  issueType: z.string().trim().max(60).optional(),
  summary: z.string().trim().max(240).optional(),
  description: z.string().trim().max(4000).optional(),
});
export type CreateJiraFromActionItemInput = z.infer<typeof createJiraFromActionItemSchema>;

export const transcriptExportFormatSchema = z.enum(["md", "txt", "srt"]);
export type TranscriptExportFormat = z.infer<typeof transcriptExportFormatSchema>;

// --- Plushkin LLM Router (Hermes / T3 Code style), STT/TTS & Atlassian Config ---

export const llmProviderTypeSchema = z.enum([
  "openai_compatible",
  "openrouter",
  "modelproxy",
  "oauth_subscription",
  "anthropic",
  "gemini",
  "local_heuristic",
]);
export type LlmProviderType = z.infer<typeof llmProviderTypeSchema>;

export const oauthApiProtocolSchema = z.enum(["openai", "anthropic", "gemini"]);
export type OAuthApiProtocol = z.infer<typeof oauthApiProtocolSchema>;

export const oauthProviderPresetSchema = z.enum([
  "custom",
  "openai_codex",
  "anthropic_claude",
  "google_gemini",
  "openrouter_oauth",
]);
export type OAuthProviderPreset = z.infer<typeof oauthProviderPresetSchema>;

export const clientSttModeSchema = z.enum([
  "auto",
  "server_vad",
  "web_speech",
  "off",
  "whisper_local",
]);
export type ClientSttMode = z.infer<typeof clientSttModeSchema>;

export const serverSttEngineSchema = z.enum([
  "auto",
  "gigaam_onnx",
  "openai_compatible",
  "whisper_cpp",
  "none",
]);
export type ServerSttEngine = z.infer<typeof serverSttEngineSchema>;

export const atlassianDeploymentSchema = z.enum(["server_dc", "cloud"]);
export type AtlassianDeployment = z.infer<typeof atlassianDeploymentSchema>;

export const atlassianAuthTypeSchema = z.enum(["pat", "basic", "cloud_api_token"]);
export type AtlassianAuthType = z.infer<typeof atlassianAuthTypeSchema>;

export const agentPoolModeSchema = z.enum(["auto", "manual"]);
export type AgentPoolMode = z.infer<typeof agentPoolModeSchema>;

export interface AgentWorkerMeetingDTO {
  sessionId: string;
  meetingId: string;
  mode: AgentMode;
  status: AgentSessionStatus;
  utterances: number;
  heartbeatTick: number;
  toolCallsCount: number;
}

export interface AgentWorkerStatusDTO {
  workerId: string;
  pid: number | null;
  status: "starting" | "ready" | "busy" | "draining" | "crashed";
  activeSessions: number;
  maxSessions: number;
  memoryRssMb: number;
  uptimeSec: number;
  idleSec: number;
  totalHandledSessions: number;
  meetings: AgentWorkerMeetingDTO[];
  startedAt: string;
}

export interface AgentPoolEventDTO {
  timestamp: string;
  action: "scale_up" | "scale_down" | "manual_scale" | "worker_restart" | "drain";
  fromWorkers: number;
  toWorkers: number;
  reason: string;
}

export interface AgentPoolStatusDTO {
  available: boolean;
  service: string;
  poolMode: AgentPoolMode;
  minWorkers: number;
  maxWorkers: number;
  desiredWorkers: number;
  maxSessionsPerWorker: number;
  scaleUpUtilizationPct: number;
  scaleDownIdleSec: number;
  maxConcurrentPostProcess: number;
  activeWorkers: number;
  totalActiveSessions: number;
  totalCapacity: number;
  utilizationPct: number;
  totalMemoryRssMb: number;
  activePostProcessJobs: number;
  workers: AgentWorkerStatusDTO[];
  recentEvents: AgentPoolEventDTO[];
  error?: string;
}

export const scaleAgentPoolSchema = z.object({
  action: z.enum(["set_desired", "scale_up", "scale_down", "drain_worker"]),
  desiredWorkers: z.number().int().min(1).max(32).optional(),
  workerId: z.string().trim().min(1).max(64).optional(),
});
export type ScaleAgentPoolInput = z.infer<typeof scaleAgentPoolSchema>;

export const glossaryEntrySchema = z.object({
  term: z.string().trim().min(1).max(100),
  aliases: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
  spokenForm: z.string().trim().max(160).optional(),
  description: z.string().trim().max(400).optional(),
});
export type GlossaryEntryDTO = z.infer<typeof glossaryEntrySchema>;
export type GlossaryEntry = GlossaryEntryDTO;

export const updateAiAgentConfigSchema = z.object({
  agentName: z.string().trim().min(2).max(60).optional(),
  wakeWords: z.array(z.string().trim().min(2).max(40)).min(1).max(20).optional(),
  heartbeatIntervalSec: z.number().int().min(10).max(120).optional(),
  proactiveConfidenceThreshold: z.number().min(0.3).max(1).optional(),
  silenceWaitMs: z.number().int().min(400).max(10000).optional(),
  maxSilenceWaitMs: z.number().int().min(2000).max(30000).optional(),
  postProcessOnlyIfRecorded: z.boolean().optional(),
  systemPromptExtra: z.string().max(4000).optional(),
  glossary: z.array(glossaryEntrySchema).max(100).optional(),

  // LLM routing
  llmProvider: llmProviderTypeSchema.optional(),
  llmBaseUrl: z.string().trim().max(500).optional(),
  llmModel: z.string().trim().max(200).optional(),
  llmFastModel: z.string().trim().max(200).optional(),
  llmFallbackModels: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
  llmApiKey: z.string().max(1000).nullable().optional(),
  llmTemperature: z.number().min(0).max(2).optional(),
  llmCustomHeaders: z.record(z.string().max(500)).optional(),

  // OpenRouter specific
  openRouterSiteUrl: z.string().trim().max(300).optional(),
  openRouterAppName: z.string().trim().max(120).optional(),

  // ModelProxy specific
  modelProxyUrl: z.string().trim().max(500).optional(),
  modelProxyProfile: z.string().trim().max(120).optional(),
  modelProxyProviderHeader: z.string().trim().max(120).optional(),
  modelProxyApiKey: z.string().max(1000).nullable().optional(),

  // OAuth2 Subscription (any provider)
  oauthPreset: oauthProviderPresetSchema.optional(),
  oauthApiProtocol: oauthApiProtocolSchema.optional(),
  oauthAuthorizeUrl: z.string().trim().max(500).optional(),
  oauthTokenUrl: z.string().trim().max(500).optional(),
  oauthApiBaseUrl: z.string().trim().max(500).optional(),
  oauthClientId: z.string().trim().max(300).optional(),
  oauthClientSecret: z.string().max(1000).nullable().optional(),
  oauthScopes: z.string().trim().max(500).optional(),
  oauthAccountLabel: z.string().trim().max(120).optional(),

  // STT / TTS
  clientSttDefault: clientSttModeSchema.optional(),
  clientWhisperModel: z.string().trim().max(200).optional(),
  serverSttEngine: serverSttEngineSchema.optional(),
  serverSttUrl: z.string().trim().max(500).optional(),
  serverSttApiKey: z.string().max(1000).nullable().optional(),
  serverSttModel: z.string().trim().max(120).optional(),
  whisperCppBinPath: z.string().trim().max(300).optional(),
  whisperCppModelPath: z.string().trim().max(500).optional(),

  ttsEngine: ttsEngineSchema.optional(),
  piperBinPath: z.string().trim().max(300).optional(),
  piperModelPath: z.string().trim().max(500).optional(),
  ttsApiUrl: z.string().trim().max(500).optional(),
  ttsApiKey: z.string().max(1000).nullable().optional(),
  ttsModel: z.string().trim().max(120).optional(),
  ttsVoice: z.string().trim().max(120).optional(),
  ttsSpeed: z.number().min(0.5).max(2.0).optional(),

  // Jira
  jiraEnabled: z.boolean().optional(),
  jiraDeployment: atlassianDeploymentSchema.optional(),
  jiraBaseUrl: z.string().trim().max(500).optional(),
  jiraAuthType: atlassianAuthTypeSchema.optional(),
  jiraEmailOrUsername: z.string().trim().max(200).optional(),
  jiraToken: z.string().max(1000).nullable().optional(),
  jiraDefaultProjectKey: z.string().trim().max(40).optional(),
  jiraDefaultIssueType: z.string().trim().max(60).optional(),
  jiraAllowSelfSignedTls: z.boolean().optional(),

  // Confluence
  confluenceEnabled: z.boolean().optional(),
  confluenceDeployment: atlassianDeploymentSchema.optional(),
  confluenceBaseUrl: z.string().trim().max(500).optional(),
  confluenceAuthType: atlassianAuthTypeSchema.optional(),
  confluenceEmailOrUsername: z.string().trim().max(200).optional(),
  confluenceToken: z.string().max(1000).nullable().optional(),
  confluenceDefaultSpaceKey: z.string().trim().max(40).optional(),
  confluenceAllowSelfSignedTls: z.boolean().optional(),

  // Dynamic Scaling & Worker Pool
  poolMode: agentPoolModeSchema.optional(),
  poolMinWorkers: z.number().int().min(1).max(16).optional(),
  poolMaxWorkers: z.number().int().min(1).max(32).optional(),
  poolDesiredWorkers: z.number().int().min(1).max(32).optional(),
  poolMaxSessionsPerWorker: z.number().int().min(1).max(20).optional(),
  poolScaleUpUtilizationPct: z.number().int().min(30).max(100).optional(),
  poolScaleDownIdleSec: z.number().int().min(15).max(3600).optional(),
  poolMaxConcurrentPostProcess: z.number().int().min(1).max(8).optional(),
});
export type UpdateAiAgentConfigInput = z.infer<typeof updateAiAgentConfigSchema>;

export interface AiAgentPublicConfigDTO {
  agentName: string;
  wakeWords: string[];
  heartbeatIntervalSec: number;
  proactiveConfidenceThreshold: number;
  silenceWaitMs: number;
  maxSilenceWaitMs: number;
  postProcessOnlyIfRecorded: boolean;
  systemPromptExtra: string;
  glossary: GlossaryEntryDTO[];

  llmProvider: LlmProviderType;
  llmBaseUrl: string;
  llmModel: string;
  llmFastModel: string;
  llmFallbackModels: string[];
  hasLlmApiKey: boolean;
  llmTemperature: number;
  llmCustomHeaders: Record<string, string>;

  openRouterSiteUrl: string;
  openRouterAppName: string;

  modelProxyUrl: string;
  modelProxyProfile: string;
  modelProxyProviderHeader: string;
  hasModelProxyApiKey: boolean;

  oauthPreset: OAuthProviderPreset;
  oauthApiProtocol: OAuthApiProtocol;
  oauthAuthorizeUrl: string;
  oauthTokenUrl: string;
  oauthApiBaseUrl: string;
  oauthClientId: string;
  hasOauthClientSecret: boolean;
  oauthScopes: string;
  oauthAccountLabel: string;
  oauthConnected: boolean;
  oauthExpiresAt: string | null;

  clientSttDefault: ClientSttMode;
  clientWhisperModel: string;
  serverSttEngine: ServerSttEngine;
  serverSttUrl: string;
  hasServerSttApiKey: boolean;
  serverSttModel: string;
  whisperCppBinPath: string;
  whisperCppModelPath: string;

  ttsEngine: TtsEngine;
  piperBinPath: string;
  piperModelPath: string;
  ttsApiUrl: string;
  hasTtsApiKey: boolean;
  ttsModel: string;
  ttsVoice: string;
  ttsSpeed: number;

  jiraEnabled: boolean;
  jiraDeployment: AtlassianDeployment;
  jiraBaseUrl: string;
  jiraAuthType: AtlassianAuthType;
  jiraEmailOrUsername: string;
  hasJiraToken: boolean;
  jiraDefaultProjectKey: string;
  jiraDefaultIssueType: string;
  jiraAllowSelfSignedTls: boolean;

  confluenceEnabled: boolean;
  confluenceDeployment: AtlassianDeployment;
  confluenceBaseUrl: string;
  confluenceAuthType: AtlassianAuthType;
  confluenceEmailOrUsername: string;
  hasConfluenceToken: boolean;
  confluenceDefaultSpaceKey: string;
  confluenceAllowSelfSignedTls: boolean;

  poolMode: AgentPoolMode;
  poolMinWorkers: number;
  poolMaxWorkers: number;
  poolDesiredWorkers: number;
  poolMaxSessionsPerWorker: number;
  poolScaleUpUtilizationPct: number;
  poolScaleDownIdleSec: number;
  poolMaxConcurrentPostProcess: number;

  updatedAt: string;
}

export interface AiAgentRuntimeConfigDTO extends AiAgentPublicConfigDTO {
  llmApiKey: string | null;
  modelProxyApiKey: string | null;
  oauthClientSecret: string | null;
  oauthAccessToken: string | null;
  oauthRefreshToken: string | null;
  serverSttApiKey: string | null;
  ttsApiKey: string | null;
  jiraToken: string | null;
  confluenceToken: string | null;
}

export const oauthExchangeSchema = z.object({
  code: z.string().trim().min(1).max(2000).optional(),
  state: z.string().trim().min(1).max(256).optional(),
  directAccessToken: z.string().trim().min(4).max(4000).optional(),
  directRefreshToken: z.string().trim().max(4000).optional(),
  expiresInSec: z.number().int().min(60).max(31536000).optional(),
  accountLabel: z.string().trim().max(120).optional(),
});
export type OAuthExchangeInput = z.infer<typeof oauthExchangeSchema>;

export const connectorCreateMeetingSchema = z.object({
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional(),
  scheduledAt: z.string().datetime(),
  durationMinutes: z.number().int().min(5).max(480).default(30),
  participantIds: z.array(z.string().uuid()).max(100).default([]),
});
export type ConnectorCreateMeetingInput = z.infer<typeof connectorCreateMeetingSchema>;

const connectorRequesterMetaFields = {
  requesterUserId: z.string().uuid().nullable().optional(),
  requesterIdentity: z.string().trim().max(160).nullable().optional(),
  requesterName: z.string().trim().max(160).nullable().optional(),
  requesterTier: speakerPrivilegeTierSchema.optional(),
  reason: z.string().trim().max(500).optional(),
};

export const connectorRoomRecordingSchema = z.object({
  ...connectorRequesterMetaFields,
  action: z.enum(["start", "stop"]),
  mode: recordingModeSchema.optional(),
});
export type ConnectorRoomRecordingInput = z.infer<typeof connectorRoomRecordingSchema>;

export const connectorRoomModerateSchema = z.object({
  ...connectorRequesterMetaFields,
  action: z.enum([
    "mute_audio",
    "mute_video",
    "mute_all",
    "kick",
    "restrict_publish",
    "allow_publish",
  ]),
  targetIdentity: z.string().trim().max(160).optional(),
  targetName: z.string().trim().max(160).optional(),
});
export type ConnectorRoomModerateInput = z.infer<typeof connectorRoomModerateSchema>;

export const connectorRoomLobbySchema = z.object({
  ...connectorRequesterMetaFields,
  action: z.enum(["list", "admit", "reject", "admit_all"]),
  requestId: z.string().uuid().optional(),
  guestName: z.string().trim().max(160).optional(),
});
export type ConnectorRoomLobbyInput = z.infer<typeof connectorRoomLobbySchema>;

export const connectorRoomSettingsSchema = z.object({
  ...connectorRequesterMetaFields,
  title: z.string().trim().min(1).max(120).optional(),
  lobbyEnabled: z.boolean().optional(),
  allowExternalGuests: z.boolean().optional(),
});
export type ConnectorRoomSettingsInput = z.infer<typeof connectorRoomSettingsSchema>;

export const connectorRoomInviteSchema = z.object({
  ...connectorRequesterMetaFields,
  userId: z.string().uuid().optional(),
  query: z.string().trim().max(160).optional(),
  withVideo: z.boolean().default(true),
});
export type ConnectorRoomInviteInput = z.infer<typeof connectorRoomInviteSchema>;

export const connectorRoomEndSchema = z.object({
  ...connectorRequesterMetaFields,
});
export type ConnectorRoomEndInput = z.infer<typeof connectorRoomEndSchema>;

// --- Persistent Chat @Плюшкин Mention & Connector Calendar ---

export const connectorChatMentionReplySchema = z.object({
  conversationId: z.string().uuid(),
  content: z.string().trim().min(1).max(8000),
  replyToId: z.string().uuid().nullable().optional(),
  type: z.enum(["text", "ai_summary"]).default("text"),
  senderName: z.string().trim().min(1).max(80).optional(),
});
export type ConnectorChatMentionReplyInput = z.infer<typeof connectorChatMentionReplySchema>;

export const connectorCalendarAvailabilitySchema = z.object({
  ...connectorRequesterMetaFields,
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  userIds: z.array(z.string().uuid()).max(50).default([]),
  emails: z.array(z.string().trim().email()).max(30).default([]),
  queries: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  includeOrganizer: z.boolean().default(true),
  durationMinutes: z.number().int().min(5).max(1440).default(30),
  slotStepMinutes: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
  timezone: z.string().trim().min(1).max(64).optional(),
  proposedStartAt: z.string().datetime().nullable().optional(),
  excludeMeetingId: z.string().uuid().nullable().optional(),
  excludeOccurrenceStartAt: z.string().datetime().nullable().optional(),
  forceRefresh: z.boolean().default(false),
});
export type ConnectorCalendarAvailabilityInput = z.infer<
  typeof connectorCalendarAvailabilitySchema
>;

export const connectorCalendarScheduleQuerySchema = z.object({
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  includeCancelled: z.coerce.boolean().default(false),
});
export type ConnectorCalendarScheduleQueryInput = z.infer<
  typeof connectorCalendarScheduleQuerySchema
>;

export interface ConnectorScheduleItemDTO {
  id: string;
  source: "lsm" | "exchange";
  title: string;
  startAt: string;
  endAt: string;
  isAllDay: boolean;
  isRecurring: boolean;
  location: string | null;
  organizerName: string | null;
  status: string | null;
  meetingId: string | null;
  inviteSlug: string | null;
  url: string | null;
}

export interface ConnectorCalendarScheduleResponseDTO {
  from: string;
  to: string;
  timezone: string;
  userId: string;
  userName: string;
  items: ConnectorScheduleItemDTO[];
  lsmEventsCount: number;
  exchangeEventsCount: number;
}

// --- AI Agent Usage & Cost Analytics ---

export const aiUsageServiceTypeSchema = z.enum(["llm", "stt", "tts"]);
export type AiUsageServiceType = z.infer<typeof aiUsageServiceTypeSchema>;

export const aiUsageOperationSchema = z.enum([
  "voice_command",
  "chat_mention",
  "heartbeat",
  "catch_up",
  "post_process",
  "stt_realtime",
  "stt_postprocess",
  "tts_reply",
  "other",
]);
export type AiUsageOperation = z.infer<typeof aiUsageOperationSchema>;

export const aiUsageCostSourceSchema = z.enum(["provider", "estimated", "free"]);

export const aiUsageRangeSchema = z.enum(["24h", "7d", "30d", "all"]);
export type AiUsageRange = z.infer<typeof aiUsageRangeSchema>;

export const connectorReportAiUsageSchema = z.object({
  serviceType: aiUsageServiceTypeSchema,
  operation: aiUsageOperationSchema.default("other"),
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().max(160).default(""),
  status: z.enum(["ok", "error"]).default("ok"),
  callSessionId: z.string().uuid().nullable().optional(),
  conversationId: z.string().uuid().nullable().optional(),
  inputTokens: z.number().int().min(0).max(50_000_000).default(0),
  outputTokens: z.number().int().min(0).max(50_000_000).default(0),
  cachedTokens: z.number().int().min(0).max(50_000_000).default(0),
  totalTokens: z.number().int().min(0).max(100_000_000).default(0),
  audioDurationMs: z.number().int().min(0).max(86_400_000).default(0),
  charactersCount: z.number().int().min(0).max(10_000_000).default(0),
  latencyMs: z.number().int().min(0).max(3_600_000).default(0),
  costMicroUsd: z.number().int().min(0).max(1_000_000_000_000).default(0),
  costSource: aiUsageCostSourceSchema.default("estimated"),
  errorMessage: z.string().max(400).nullable().optional(),
});
export type ConnectorReportAiUsageInput = z.infer<typeof connectorReportAiUsageSchema>;

export interface AiAgentUsageTotalsDTO {
  totalCostUsd: number;
  llmCostUsd: number;
  sttCostUsd: number;
  ttsCostUsd: number;
  totalRequests: number;
  errorRequests: number;
  freeRequests: number;
  paidRequests: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalAudioSec: number;
  totalTtsChars: number;
  avgLatencyMs: number;
}

export interface AiAgentUsageByDayDTO {
  date: string;
  costUsd: number;
  requests: number;
  totalTokens: number;
}

export interface AiAgentUsageByModelDTO {
  serviceType: AiUsageServiceType;
  provider: string;
  model: string;
  requests: number;
  errorRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  audioSec: number;
  ttsChars: number;
  costUsd: number;
  avgLatencyMs: number;
  costSource: "provider" | "estimated" | "free";
}

export interface AiAgentUsageByOperationDTO {
  operation: AiUsageOperation;
  requests: number;
  totalTokens: number;
  costUsd: number;
}

export interface AiAgentUsageByMeetingDTO {
  callSessionId: string;
  title: string;
  requests: number;
  totalTokens: number;
  costUsd: number;
  lastAt: string;
}

export interface AiAgentUsageRecentItemDTO {
  id: string;
  serviceType: AiUsageServiceType;
  operation: AiUsageOperation;
  provider: string;
  model: string;
  status: "ok" | "error";
  callSessionId: string | null;
  meetingTitle: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  audioDurationMs: number;
  charactersCount: number;
  latencyMs: number;
  costUsd: number;
  costSource: "provider" | "estimated" | "free";
  createdAt: string;
}

export interface AiAgentUsageStatsDTO {
  range: AiUsageRange;
  from: string | null;
  to: string;
  totals: AiAgentUsageTotalsDTO;
  byDay: AiAgentUsageByDayDTO[];
  byModel: AiAgentUsageByModelDTO[];
  byOperation: AiAgentUsageByOperationDTO[];
  topMeetings: AiAgentUsageByMeetingDTO[];
  recent: AiAgentUsageRecentItemDTO[];
}
