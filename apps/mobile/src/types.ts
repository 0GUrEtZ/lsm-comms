export type UserRole = "admin" | "employee" | "guest" | "ai_agent";
export type AuthProvider = "local" | "oidc";
export type ConversationType = "dm" | "group" | "channel" | "meeting";
export type MemberRole = "owner" | "admin" | "member" | "readonly";
export type PinScope = "all" | "self";
export type PresenceStatus = "online" | "in_call" | "offline";
export type MessageType =
  | "text"
  | "file"
  | "media"
  | "voice"
  | "sticker"
  | "gif"
  | "call_log"
  | "system"
  | "ai_summary"
  | "poll";

export interface PublicUser {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  authProvider: AuthProvider;
  tags: string[];
}

export interface UserPresenceDTO {
  userId: string;
  status: PresenceStatus;
  lastSeenAt: string | null;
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
  editedAt?: string | null;
  deletedAt?: string | null;
  forwardedFrom?: ForwardedFromDTO | null;
  linkPreviews?: LinkPreviewDTO[];
  poll?: PollDTO | null;
  attachments?: AttachmentDTO[];
  reactions?: ReactionSummaryDTO[];
}

export interface GlobalSearchMessageDTO extends ChatMessageDTO {
  conversationTitle: string;
  conversationType: ConversationType;
}

export interface ConversationAttachmentItemDTO {
  id: string;
  messageId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "video" | "audio" | "file";
  url: string;
  durationSec?: number | null;
  waveform?: number[] | null;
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
  hasExternalMember?: boolean;
  hasExternalParticipants?: boolean;
  myRole: MemberRole | null;
  memberCount: number;
  unreadCount: number;
  isPinned: boolean;
  pinOrder: number | null;
  mutedUntil?: string | null;
  isArchived?: boolean;
  markedUnread?: boolean;
  peerLastReadAt?: string | null;
  peerUserId?: string | null;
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

export interface ConversationTypingEventDTO {
  conversationId: string;
  userId: string;
  displayName: string;
  isTyping: boolean;
}

export interface ConversationReadEventDTO {
  conversationId: string;
  userId: string;
  lastReadAt: string;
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
  speakerIdentity?: string;
  speakerName: string;
  speakerTier?: "organizer" | "internal" | "external";
  text: string;
  source: string;
  wakeWordDetected: boolean;
  wakeCommand: string | null;
  startedAt: string;
  endedAt?: string;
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
  provider: "jira" | "confluence" | "comms" | "room";
  status: "ok" | "error";
  summary: string;
  url: string | null;
  createdAt: string;
}

export interface AgentToolProgressEventDTO {
  callSessionId: string;
  toolName: string;
  provider: string;
  label: string;
  status: "running" | "done" | "error";
}

export type MeetingActionItemStatus = "open" | "done";

export interface MeetingActionItemDTO {
  id: string;
  text: string;
  assigneeName?: string | null;
  dueDate?: string | null;
  status: MeetingActionItemStatus;
  jiraKey?: string | null;
  jiraUrl?: string | null;
}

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

export type TtsEngine =
  | "auto"
  | "teratts_v2"
  | "silero_v5"
  | "edge_neural"
  | "piper"
  | "openai_compatible"
  | "system_os"
  | "client_browser";

export interface MobileTtsVoicePreset {
  id: string;
  engine: "teratts_v2" | "silero_v5" | "piper" | "edge_neural";
  shortLabel: string;
  sampleRateHz: number;
  licenseNote: string;
}

export const MOBILE_TTS_VOICES: readonly MobileTtsVoicePreset[] = [
  {
    id: "ru_m5",
    engine: "teratts_v2",
    shortLabel: "TeraTTSv2 · Мужской (ru_m5)",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },
  {
    id: "ru_m1",
    engine: "teratts_v2",
    shortLabel: "TeraTTSv2 · Мужской (ru_m1)",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },
  {
    id: "ru_f1",
    engine: "teratts_v2",
    shortLabel: "TeraTTSv2 · Женский (ru_f1)",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },
  {
    id: "ru_f2",
    engine: "teratts_v2",
    shortLabel: "TeraTTSv2 · Женский (ru_f2)",
    sampleRateHz: 44100,
    licenseNote: "Open RAIL-M (коммерч. OK с атрибуцией)",
  },
  {
    id: "eugene",
    engine: "silero_v5",
    shortLabel: "Silero v5 · Евгений",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "aidar",
    engine: "silero_v5",
    shortLabel: "Silero v5 · Айдар",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "xenia",
    engine: "silero_v5",
    shortLabel: "Silero v5 · Ксения",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "baya",
    engine: "silero_v5",
    shortLabel: "Silero v5 · Бая",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "kseniya",
    engine: "silero_v5",
    shortLabel: "Silero v5 · Ксения 2",
    sampleRateHz: 48000,
    licenseNote: "CC-BY-NC (v5_ru, некоммерч.)",
  },
  {
    id: "ru_RU-ruslan-medium",
    engine: "piper",
    shortLabel: "Piper · Руслан",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },
  {
    id: "ru_RU-dmitri-medium",
    engine: "piper",
    shortLabel: "Piper · Дмитрий",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },
  {
    id: "ru_RU-irina-medium",
    engine: "piper",
    shortLabel: "Piper · Ирина",
    sampleRateHz: 22050,
    licenseNote: "MIT / открытые веса",
  },
  {
    id: "ru-RU-DmitryNeural",
    engine: "edge_neural",
    shortLabel: "Edge · Дмитрий",
    sampleRateHz: 24000,
    licenseNote: "Облачный сервис Microsoft",
  },
  {
    id: "ru-RU-SvetlanaNeural",
    engine: "edge_neural",
    shortLabel: "Edge · Светлана",
    sampleRateHz: 24000,
    licenseNote: "Облачный сервис Microsoft",
  },
];

export function findMobileTtsVoicePreset(voice?: string | null): MobileTtsVoicePreset | undefined {
  const normalized = (voice || "").trim().toLowerCase();
  if (!normalized) return undefined;
  return MOBILE_TTS_VOICES.find((item) => item.id.toLowerCase() === normalized);
}

export function getDefaultMobileVoiceForEngine(engine: TtsEngine): string {
  switch (engine) {
    case "silero_v5":
      return "eugene";
    case "piper":
      return "ru_RU-dmitri-medium";
    case "edge_neural":
      return "ru-RU-DmitryNeural";
    case "teratts_v2":
    case "auto":
    default:
      return "ru_m5";
  }
}

export interface AgentSpeechEventDTO {
  meetingId: string;
  sessionId: string;
  speechId: string;
  agentName: string;
  text: string;
  priority: "direct" | "heartbeat";
  ttsEngine?: string | null;
  deliveredViaLivekit?: boolean;
  audioBase64?: string | null;
  audioMimeType?: string | null;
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

export type AiUsageRange = "24h" | "7d" | "30d" | "all";

export interface AiAgentUsageStatsDTO {
  range: AiUsageRange;
  from: string | null;
  to: string;
  totals: {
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
  };
  byModel: Array<{
    serviceType: "llm" | "stt" | "tts";
    provider: string;
    model: string;
    requests: number;
    errorRequests: number;
    totalTokens: number;
    audioSec: number;
    ttsChars: number;
    costUsd: number;
    avgLatencyMs: number;
    costSource: "provider" | "estimated" | "free";
  }>;
  byOperation: Array<{
    operation: string;
    requests: number;
    totalTokens: number;
    costUsd: number;
  }>;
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
  activeRecordingId?: string | null;
  activeRecordingMode?: "audio_video" | "audio_only" | null;
  createdAt: string;
  activeAgentSession?: ActiveAgentSessionDTO | null;
}

export interface CalendarEventDTO {
  occurrenceId: string;
  meetingId: string | null;
  originalStartAt?: string;
  startAt: string;
  endAt: string;
  occurrenceIndex?: number;
  isRecurring?: boolean;
  isScheduled?: boolean;
  isModifiedOccurrence?: boolean;
  effectiveTitle: string;
  effectiveDescription?: string | null;
  effectiveDurationMinutes: number;
  meeting?: MeetingSummary | null;
  // Optional legacy/fallback fields
  eventId?: string;
  source?: "lsm" | "exchange";
  title?: string;
  description?: string | null;
  durationMinutes?: number;
  status?: "ringing" | "active" | "ended" | "cancelled";
  inviteSlug?: string | null;
}

export interface MeetingSlugInfoDTO {
  id: string;
  title: string;
  description: string | null;
  inviteSlug: string;
  allowExternalGuests: boolean;
  lobbyEnabled: boolean;
  status: "ringing" | "active" | "ended";
  scheduledAt: string | null;
  durationMinutes: number;
  timezone: string;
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
