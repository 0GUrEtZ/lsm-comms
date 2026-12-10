export type UserRole = "admin" | "employee" | "guest" | "ai_agent";
export type AuthProvider = "local" | "oidc";
export type ConversationType = "dm" | "group" | "channel" | "meeting";
export type MemberRole = "owner" | "admin" | "member" | "readonly";
export type MessageType =
  | "text"
  | "file"
  | "media"
  | "voice"
  | "sticker"
  | "gif"
  | "call_log"
  | "system"
  | "ai_summary";

export interface PublicUser {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  authProvider: AuthProvider;
  tags: string[];
}

export interface AttachmentDTO {
  id: string;
  messageId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "video" | "audio" | "file";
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

export interface ReplyPreviewDTO {
  id: string;
  senderName: string;
  type: MessageType;
  content: string;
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
  replyTo?: ReplyPreviewDTO | null;
  pinnedAt: string | null;
  personalPinnedAt?: string | null;
  createdAt: string;
  attachments?: AttachmentDTO[];
  reactions?: ReactionSummaryDTO[];
}

export interface ConversationSummaryDTO {
  id: string;
  type: ConversationType;
  title: string;
  description: string | null;
  isBroadcast: boolean;
  isPublic: boolean;
  isExternalAllowed: boolean;
  hasExternalMember?: boolean;
  hasExternalParticipants?: boolean;
  myRole: MemberRole;
  memberCount: number;
  unreadCount: number;
  isPinned: boolean;
  pinOrder: number | null;
  peerUser: PublicUser | null;
  lastMessage: {
    id: string;
    senderName: string;
    type: MessageType;
    content: string;
    createdAt: string;
  } | null;
  createdAt: string;
}

export interface ChatFolderDTO {
  id: string;
  name: string;
  icon: string;
  position: number;
  includeTypes: Array<"dm" | "group" | "channel">;
  conversationIds: string[];
  unreadCount?: number;
  createdAt: string;
  updatedAt: string;
}

export type AgentMode = "passive_notetaker" | "active_voice";
export type AgentSessionStatus =
  | "requested"
  | "joining"
  | "listening"
  | "thinking"
  | "waiting_for_silence"
  | "speaking"
  | "summarizing"
  | "disconnected"
  | "error";

export interface RegisteredAgentDTO {
  id: string;
  slug: string;
  displayName: string;
  defaultMode: AgentMode;
  enabled: boolean;
}

export interface ActiveAgentSessionDTO {
  sessionId: string;
  agentId: string;
  displayName: string;
  mode: AgentMode;
  status: AgentSessionStatus;
  detail?: string | null;
}

export interface TranscriptUtteranceDTO {
  id: string;
  meetingId: string;
  speakerName: string;
  text: string;
  source: string;
  wakeWordDetected: boolean;
  wakeCommand: string | null;
  startedAt: string;
}

export interface AgentHeartbeatEventDTO {
  meetingId: string;
  sessionId: string;
  agentName: string;
  tickNumber: number;
  summary: string;
  decision: "silent" | "speak" | "act" | "speak_and_act";
  confidence: number;
  reason: string;
  timestamp: string;
}

export interface AgentToolExecutionDTO {
  id: string;
  meetingId: string | null;
  toolName: string;
  provider: "jira" | "confluence" | "comms";
  status: "ok" | "error";
  summary: string;
  url: string | null;
  createdAt: string;
}

export interface AgentSpeechEventDTO {
  meetingId: string;
  sessionId: string;
  speechId: string;
  agentName: string;
  text: string;
  priority: "direct" | "heartbeat";
  createdAt: string;
}

export interface AgentPoolStatusDTO {
  available: boolean;
  poolMode: "auto" | "manual";
  minWorkers: number;
  maxWorkers: number;
  activeWorkers: number;
  totalActiveSessions: number;
  totalCapacity: number;
  utilizationPct: number;
  totalMemoryRssMb: number;
  error?: string;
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
  allowExternalGuests: boolean;
  lobbyEnabled: boolean;
  isOrganizer: boolean;
  createdAt: string;
  activeAgentSession?: ActiveAgentSessionDTO | null;
}

export interface CalendarEventDTO {
  eventId: string;
  source: "lsm" | "exchange";
  meetingId: string | null;
  title: string;
  description: string | null;
  startAt: string;
  endAt: string;
  durationMinutes: number;
  status: "ringing" | "active" | "ended" | "cancelled";
  inviteSlug: string | null;
}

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

export interface IncomingCallPayload {
  callId: string;
  conversationId: string;
  conversationTitle: string;
  callerName: string;
  callerId: string;
  withVideo: boolean;
  callKind?: "direct_call" | "meeting";
  inviteId?: string | null;
}

export interface CallInviteDTO {
  id: string;
  callSessionId: string;
  inviterId: string;
  inviterName: string;
  inviteeId: string;
  inviteeName: string;
  inviteeEmail: string | null;
  withVideo: boolean;
  status: "ringing" | "accepted" | "declined" | "missed" | "cancelled";
  createdAt: string;
  respondedAt: string | null;
}

export interface ActiveCallState {
  session: JoinMeetingResponse;
  directCallId: string | null;
  directCallRinging: boolean;
  initialVideo: boolean;
  initialAudio: boolean;
}

export interface ClientReleaseDTO {
  id: string;
  platform: string;
  channel: string;
  version: string;
  versionCode: number;
  minSupportedVersion: string | null;
  mandatory: boolean;
  releaseNotes: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  downloadUrl: string;
  createdAt: string;
}

export interface UpdateCheckResponseDTO {
  updateAvailable: boolean;
  mandatory: boolean;
  currentVersion: string;
  currentBuild?: number;
  latest: ClientReleaseDTO | null;
}

export interface AppVersionInfo {
  versionName: string;
  versionCode: number;
  packageName: string;
  abi: string;
}
