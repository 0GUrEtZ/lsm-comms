import {
  bigint,
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  integer,
} from "drizzle-orm/pg-core";
import type {
  AgentCapability,
  AgentMode,
  AgentSessionStatus,
  AgentToolProvider,
  AgentWebhookPayload,
  AiUsageCostSource,
  AiUsageOperation,
  AiUsageServiceType,
  ChatFolderConversationType,
  ChatFolderIcon,
  ExchangeCalendarAttendeeDTO,
  ExchangeEmailAddressDTO,
  ExchangeMailAttachmentDTO,
  ExchangeMailImportance,
  ExchangeMailSettingsDTO,
  ExchangeSystemMailFolder,
  GlossaryEntryDTO,
  LinkPreviewDTO,
  MeetingActionItemDTO,
  MeetingRecurrenceRule,
  TranscriptSource,
  WebhookDeliveryStatus,
} from "@lsm/shared";

export const userRoleEnum = pgEnum("user_role", ["admin", "employee", "guest", "ai_agent"]);
export const authProviderEnum = pgEnum("auth_provider", ["local", "oidc"]);
export const conversationTypeEnum = pgEnum("conversation_type", [
  "dm",
  "group",
  "channel",
  "meeting",
]);
export const memberRoleEnum = pgEnum("member_role", ["owner", "admin", "member", "readonly"]);
export const messageTypeEnum = pgEnum("message_type", [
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
export const scheduledMessageStatusEnum = pgEnum("scheduled_message_status", [
  "pending",
  "sent",
  "cancelled",
]);
export const callKindEnum = pgEnum("call_kind", ["direct_call", "meeting"]);
export const callStatusEnum = pgEnum("call_status", ["ringing", "active", "ended"]);
export const callInviteStatusEnum = pgEnum("call_invite_status", [
  "ringing",
  "accepted",
  "declined",
  "missed",
  "cancelled",
]);
export const recordingStatusEnum = pgEnum("recording_status", [
  "starting",
  "active",
  "completed",
  "failed",
]);
export const recordingModeEnum = pgEnum("recording_mode", ["audio_video", "audio_only"]);
export const attachmentKindEnum = pgEnum("attachment_kind", ["image", "video", "audio", "file"]);
export const lobbyStatusEnum = pgEnum("lobby_status", ["waiting", "admitted", "rejected"]);
export const mediaLibraryKindEnum = pgEnum("media_library_kind", ["sticker", "gif"]);
export const meetingAccessPolicyEnum = pgEnum("meeting_access_policy", [
  "organizer_only",
  "participants",
  "all_employees",
  "selected_users",
]);
export const meetingParticipantRoleEnum = pgEnum("meeting_participant_role", [
  "organizer",
  "participant",
]);
export const meetingRsvpStatusEnum = pgEnum("meeting_rsvp_status", [
  "pending",
  "accepted",
  "declined",
  "tentative",
]);
export const exchangeAuthTypeEnum = pgEnum("exchange_auth_type", ["auto", "ntlm", "basic"]);
export const exchangeAccountStatusEnum = pgEnum("exchange_account_status", [
  "connected",
  "error",
  "disconnected",
]);
export const exchangeMailFolderEnum = pgEnum("exchange_mail_folder", ["inbox", "sentitems"]);
export const devicePlatformEnum = pgEnum("device_platform", [
  "android_fcm",
  "ios_apns",
  "ios_voip",
  "desktop_electron",
]);
export const clientReleasePlatformEnum = pgEnum("client_release_platform", [
  "desktop_mac_arm64",
  "desktop_mac_x64",
  "desktop_win_x64",
  "desktop_win_portable",
  "android_arm64",
  "android_universal",
]);
export const clientReleaseChannelEnum = pgEnum("client_release_channel", ["stable", "beta"]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email"),
    passwordHash: text("password_hash"),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    role: userRoleEnum("role").notNull().default("employee"),
    authProvider: authProviderEnum("auth_provider").notNull().default("local"),
    oidcSubject: text("oidc_subject"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    isBlocked: boolean("is_blocked").notNull().default(false),
    blockedAt: timestamp("blocked_at", { withTimezone: true }),
    blockedReason: text("blocked_reason"),
    storageQuotaMb: integer("storage_quota_mb"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("users_email_unique").on(table.email),
    uniqueIndex("users_oidc_subject_unique").on(table.oidcSubject),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    type: conversationTypeEnum("type").notNull(),
    dmKey: text("dm_key"),
    title: text("title"),
    description: text("description"),
    isBroadcast: boolean("is_broadcast").notNull().default(false),
    isPublic: boolean("is_public").notNull().default(false),
    isExternalAllowed: boolean("is_external_allowed").notNull().default(false),
    createdById: uuid("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("conversations_dm_key_unique").on(table.dmKey)],
);

export const conversationMembers = pgTable(
  "conversation_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRoleEnum("role").notNull().default("member"),
    isPinned: boolean("is_pinned").notNull().default(false),
    pinOrder: integer("pin_order"),
    mutedUntil: timestamp("muted_until", { withTimezone: true }),
    isArchived: boolean("is_archived").notNull().default(false),
    markedUnread: boolean("marked_unread").notNull().default(false),
    lastReadAt: timestamp("last_read_at", { withTimezone: true }).defaultNow().notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("conv_member_unique").on(table.conversationId, table.userId),
    index("conv_members_user_pin_idx").on(table.userId, table.isPinned, table.pinOrder),
  ],
);

export const chatFolders = pgTable(
  "chat_folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    icon: text("icon").$type<ChatFolderIcon>().notNull().default("folder"),
    position: integer("position").notNull().default(0),
    includeTypes: jsonb("include_types")
      .$type<ChatFolderConversationType[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("chat_folders_user_pos_idx").on(table.userId, table.position)],
);

export const chatFolderItems = pgTable(
  "chat_folder_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    folderId: uuid("folder_id")
      .notNull()
      .references(() => chatFolders.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    addedAt: timestamp("added_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("chat_folder_item_unique").on(table.folderId, table.conversationId),
    index("chat_folder_items_conv_idx").on(table.conversationId),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderId: uuid("sender_id").references(() => users.id, { onDelete: "set null" }),
    senderName: text("sender_name").notNull(),
    senderRole: userRoleEnum("sender_role").notNull().default("employee"),
    type: messageTypeEnum("type").notNull().default("text"),
    content: text("content").notNull(),
    replyToId: uuid("reply_to_id"),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedById: uuid("deleted_by_id").references(() => users.id, { onDelete: "set null" }),
    forwardedFromMessageId: uuid("forwarded_from_message_id"),
    forwardedFromSenderName: text("forwarded_from_sender_name"),
    forwardedFromChatTitle: text("forwarded_from_chat_title"),
    linkPreviews: jsonb("link_previews").$type<LinkPreviewDTO[]>().notNull().default([]),
    pollId: text("poll_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("messages_conv_created_id_idx").on(table.conversationId, table.createdAt, table.id),
    index("messages_sender_idx").on(table.senderId),
    index("messages_conv_type_idx").on(table.conversationId, table.type),
    index("messages_conv_pinned_idx").on(table.conversationId, table.pinnedAt),
    index("messages_poll_idx").on(table.pollId),
  ],
);

export const polls = pgTable(
  "polls",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    createdById: uuid("created_by_id").references(() => users.id, { onDelete: "set null" }),
    question: text("question").notNull(),
    allowMultiple: boolean("allow_multiple").notNull().default(false),
    isAnonymous: boolean("is_anonymous").notNull().default(false),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("polls_conv_idx").on(table.conversationId)],
);

export const pollOptions = pgTable(
  "poll_options",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pollId: uuid("poll_id")
      .notNull()
      .references(() => polls.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    text: text("text").notNull(),
  },
  (table) => [index("poll_options_poll_pos_idx").on(table.pollId, table.position)],
);

export const pollVotes = pgTable(
  "poll_votes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pollId: uuid("poll_id")
      .notNull()
      .references(() => polls.id, { onDelete: "cascade" }),
    optionId: uuid("option_id")
      .notNull()
      .references(() => pollOptions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("poll_votes_unique").on(table.pollId, table.optionId, table.userId),
    index("poll_votes_poll_idx").on(table.pollId),
  ],
);

export const personalMessagePins = pgTable(
  "personal_message_pins",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pinnedAt: timestamp("pinned_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("personal_pin_unique").on(table.messageId, table.userId),
    index("personal_pins_conv_user_idx").on(table.conversationId, table.userId),
  ],
);

export const reactions = pgTable(
  "reactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("reaction_unique").on(table.messageId, table.userId, table.emoji)],
);

export const callSessions = pgTable(
  "call_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    kind: callKindEnum("kind").notNull().default("meeting"),
    title: text("title").notNull(),
    description: text("description"),
    inviteSlug: text("invite_slug").notNull(),
    livekitRoomName: text("livekit_room_name").notNull(),
    status: callStatusEnum("status").notNull().default("active"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    durationMinutes: integer("duration_minutes").notNull().default(60),
    timezone: text("timezone").notNull().default("UTC"),
    recurrence: jsonb("recurrence").$type<MeetingRecurrenceRule | null>(),
    allowExternalGuests: boolean("allow_external_guests").notNull().default(true),
    lobbyEnabled: boolean("lobby_enabled").notNull().default(false),
    recordingMode: recordingModeEnum("recording_mode").notNull().default("audio_video"),
    recordingAccess: meetingAccessPolicyEnum("recording_access").notNull().default("participants"),
    recordingAccessUserIds: jsonb("recording_access_user_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    transcriptAccess: meetingAccessPolicyEnum("transcript_access")
      .notNull()
      .default("participants"),
    transcriptAccessUserIds: jsonb("transcript_access_user_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    externalAttendeeEmails: jsonb("external_attendee_emails")
      .$type<string[]>()
      .notNull()
      .default([]),
    createdById: uuid("created_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("call_sessions_slug_unique").on(table.inviteSlug),
    uniqueIndex("call_sessions_room_unique").on(table.livekitRoomName),
    index("call_sessions_conv_idx").on(table.conversationId),
    index("call_sessions_creator_idx").on(table.createdById),
    index("call_sessions_kind_status_created_idx").on(table.kind, table.status, table.createdAt),
  ],
);

export const meetingParticipants = pgTable(
  "meeting_participants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: meetingParticipantRoleEnum("role").notNull().default("participant"),
    rsvpStatus: meetingRsvpStatusEnum("rsvp_status").notNull().default("pending"),
    addedAt: timestamp("added_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("meeting_participant_unique").on(table.callSessionId, table.userId),
    index("meeting_participants_user_idx").on(table.userId),
  ],
);

export const callInvites = pgTable(
  "call_invites",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    inviterId: uuid("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    inviteeId: uuid("invitee_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    withVideo: boolean("with_video").notNull().default(true),
    status: callInviteStatusEnum("status").notNull().default("ringing"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (table) => [
    index("call_invites_session_idx").on(table.callSessionId),
    index("call_invites_invitee_status_idx").on(table.inviteeId, table.status),
  ],
);

export const meetingOccurrenceOverrides = pgTable(
  "meeting_occurrence_overrides",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    originalStartAt: timestamp("original_start_at", { withTimezone: true }).notNull(),
    occurrenceIndex: integer("occurrence_index").notNull(),
    isCancelled: boolean("is_cancelled").notNull().default(false),
    overrideStartAt: timestamp("override_start_at", { withTimezone: true }),
    overrideDurationMinutes: integer("override_duration_minutes"),
    overrideTitle: text("override_title"),
    overrideDescription: text("override_description"),
    updatedById: uuid("updated_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("meeting_occ_override_unique").on(table.callSessionId, table.originalStartAt),
  ],
);

export const recordings = pgTable(
  "recordings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    egressId: text("egress_id").notNull(),
    mode: recordingModeEnum("mode").notNull().default("audio_video"),
    status: recordingStatusEnum("status").notNull().default("starting"),
    s3Key: text("s3_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    durationSec: integer("duration_sec"),
    startedById: uuid("started_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("recordings_session_status_idx").on(table.callSessionId, table.status, table.createdAt),
    index("recordings_started_by_idx").on(table.startedById),
  ],
);

export const aiAgents = pgTable(
  "ai_agents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    avatarUrl: text("avatar_url"),
    webhookUrl: text("webhook_url").notNull(),
    webhookSecret: text("webhook_secret").notNull(),
    capabilities: jsonb("capabilities").$type<AgentCapability[]>().notNull(),
    defaultMode: text("default_mode").$type<AgentMode>().notNull().default("passive_notetaker"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("ai_agents_slug_unique").on(table.slug)],
);

export const aiAgentSessions = pgTable(
  "ai_agent_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => aiAgents.id, { onDelete: "cascade" }),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    mode: text("mode").$type<AgentMode>().notNull().default("passive_notetaker"),
    status: text("status").$type<AgentSessionStatus>().notNull().default("requested"),
    livekitIdentity: text("livekit_identity").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    index("ai_agent_sessions_call_status_idx").on(table.callSessionId, table.status, table.createdAt),
  ],
);

export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    s3Key: text("s3_key").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    kind: attachmentKindEnum("kind").notNull(),
    durationSec: integer("duration_sec"),
    waveform: jsonb("waveform").$type<number[] | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("attachments_message_idx").on(table.messageId),
    index("attachments_conv_idx").on(table.conversationId),
  ],
);

export const scheduledMessages = pgTable(
  "scheduled_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    senderName: text("sender_name").notNull(),
    senderRole: userRoleEnum("sender_role").notNull().default("employee"),
    type: messageTypeEnum("type").notNull().default("text"),
    content: text("content").notNull(),
    replyToId: uuid("reply_to_id"),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    status: scheduledMessageStatusEnum("status").notNull().default("pending"),
    sentMessageId: uuid("sent_message_id").references(() => messages.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (table) => [
    index("scheduled_messages_pending_idx").on(table.status, table.scheduledFor),
    index("scheduled_messages_conv_sender_idx").on(table.conversationId, table.senderId, table.status),
  ],
);

export const lobbyRequests = pgTable(
  "lobby_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    waitingTokenHash: text("waiting_token_hash").notNull(),
    status: lobbyStatusEnum("status").notNull().default("waiting"),
    guestIdentity: text("guest_identity"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("lobby_requests_session_status_idx").on(table.callSessionId, table.status, table.createdAt),
  ],
);

export const externalChatInvites = pgTable(
  "external_chat_invites",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    token: text("token").notNull(),
    inviterId: uuid("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    label: text("label"),
    usedByUserId: uuid("used_by_user_id").references(() => users.id, { onDelete: "set null" }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("external_invites_token_unique").on(table.token)],
);

export const mediaLibraryItems = pgTable("media_library_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  kind: mediaLibraryKindEnum("kind").notNull(),
  packName: text("pack_name").notNull().default("Корпоративный"),
  title: text("title").notNull(),
  s3Key: text("s3_key").notNull(),
  mimeType: text("mime_type").notNull(),
  createdById: uuid("created_by_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const calendarFeedTokens = pgTable(
  "calendar_feed_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("calendar_feed_tokens_user_unique").on(table.userId),
    uniqueIndex("calendar_feed_tokens_token_unique").on(table.token),
  ],
);

export const exchangeAccounts = pgTable(
  "exchange_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ewsUrl: text("ews_url").notNull(),
    email: text("email").notNull(),
    username: text("username").notNull(),
    encryptedPassword: text("encrypted_password").notNull(),
    authType: exchangeAuthTypeEnum("auth_type").notNull().default("auto"),
    allowSelfSignedTls: boolean("allow_self_signed_tls").notNull().default(true),
    syncCalendarEnabled: boolean("sync_calendar_enabled").notNull().default(true),
    pushMeetingsEnabled: boolean("push_meetings_enabled").notNull().default(true),
    syncMailEnabled: boolean("sync_mail_enabled").notNull().default(true),
    mailSettings: jsonb("mail_settings").$type<Partial<ExchangeMailSettingsDTO>>().notNull().default({}),
    status: exchangeAccountStatusEnum("status").notNull().default("connected"),
    lastError: text("last_error"),
    lastCalendarSyncAt: timestamp("last_calendar_sync_at", { withTimezone: true }),
    lastMailSyncAt: timestamp("last_mail_sync_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("exchange_accounts_user_unique").on(table.userId),
    index("exchange_accounts_email_idx").on(table.email),
    index("exchange_accounts_status_idx").on(table.status),
  ],
);

export const exchangeMeetingLinks = pgTable(
  "exchange_meeting_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ewsItemId: text("ews_item_id").notNull(),
    ewsChangeKey: text("ews_change_key"),
    syncStatus: text("sync_status").notNull().default("synced"),
    lastError: text("last_error"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("exchange_meeting_links_unique").on(table.callSessionId, table.userId),
    index("exchange_meeting_links_user_idx").on(table.userId),
  ],
);

export const exchangeExternalEvents = pgTable(
  "exchange_external_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    ewsItemId: text("ews_item_id").notNull(),
    ewsChangeKey: text("ews_change_key"),
    subject: text("subject").notNull(),
    bodyPreview: text("body_preview"),
    location: text("location"),
    organizerName: text("organizer_name"),
    organizerEmail: text("organizer_email"),
    startAt: timestamp("start_at", { withTimezone: true }).notNull(),
    endAt: timestamp("end_at", { withTimezone: true }).notNull(),
    isAllDay: boolean("is_all_day").notNull().default(false),
    isRecurring: boolean("is_recurring").notNull().default(false),
    isCancelled: boolean("is_cancelled").notNull().default(false),
    myResponseType: text("my_response_type"),
    attendees: jsonb("attendees").$type<ExchangeCalendarAttendeeDTO[]>().notNull().default([]),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("exchange_external_events_unique").on(table.userId, table.ewsItemId),
    index("exchange_ext_events_user_time_idx").on(table.userId, table.startAt, table.endAt),
  ],
);

export const exchangeMailFolders = pgTable(
  "exchange_mail_folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    folderKey: text("folder_key").notNull(),
    ewsFolderId: text("ews_folder_id"),
    ewsChangeKey: text("ews_change_key"),
    name: text("name").notNull(),
    kind: text("kind").$type<"system" | "custom">().notNull().default("custom"),
    systemType: text("system_type").$type<ExchangeSystemMailFolder | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("exchange_mail_folders_unique").on(table.userId, table.folderKey)],
);

export const exchangeMailMessages = pgTable(
  "exchange_mail_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    folder: text("folder").notNull().default("inbox"),
    ewsItemId: text("ews_item_id").notNull(),
    ewsChangeKey: text("ews_change_key"),
    conversationId: text("conversation_id"),
    threadKey: text("thread_key").notNull().default(""),
    internetMessageId: text("internet_message_id"),
    inReplyTo: text("in_reply_to"),
    subject: text("subject").notNull(),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    toRecipients: jsonb("to_recipients").$type<ExchangeEmailAddressDTO[]>().notNull().default([]),
    ccRecipients: jsonb("cc_recipients").$type<ExchangeEmailAddressDTO[]>().notNull().default([]),
    bccRecipients: jsonb("bcc_recipients").$type<ExchangeEmailAddressDTO[]>().notNull().default([]),
    bodyPreview: text("body_preview"),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    importance: text("importance").$type<ExchangeMailImportance>().notNull().default("normal"),
    isRead: boolean("is_read").notNull().default(false),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    attachments: jsonb("attachments").$type<ExchangeMailAttachmentDTO[]>().notNull().default([]),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    syncedAt: timestamp("synced_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("exchange_mail_messages_unique").on(table.userId, table.ewsItemId),
    index("exchange_mail_user_folder_recv_idx").on(table.userId, table.folder, table.receivedAt),
    index("exchange_mail_user_folder_read_idx").on(table.userId, table.folder, table.isRead),
    index("exchange_mail_user_thread_idx").on(table.userId, table.threadKey),
  ],
);

export const pushVapidKeys = pgTable("push_vapid_keys", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
  subject: text("subject").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    deviceLabel: text("device_label").notNull().default("Браузер"),
    userAgent: text("user_agent"),
    notifyMessages: boolean("notify_messages").notNull().default(true),
    notifyCalls: boolean("notify_calls").notNull().default(true),
    notifyMail: boolean("notify_mail").notNull().default(true),
    privacyHideContent: boolean("privacy_hide_content").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastErrorAt: timestamp("last_error_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("push_subscriptions_endpoint_unique").on(table.endpoint),
    index("push_subscriptions_user_idx").on(table.userId),
  ],
);

export const systemSettings = pgTable("system_settings", {
  id: text("id").primaryKey(),
  maxAttachmentMb: integer("max_attachment_mb").notNull().default(50),
  defaultUserStorageQuotaMb: integer("default_user_storage_quota_mb").notNull().default(2048),
  globalStorageQuotaGb: integer("global_storage_quota_gb").notNull().default(25),
  allowAudioVideoRecording: boolean("allow_audio_video_recording").notNull().default(true),
  maxRecordingDurationMinutes: integer("max_recording_duration_minutes").notNull().default(180),
  updatedById: uuid("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorId: uuid("actor_id").references(() => users.id, { onDelete: "set null" }),
    actorName: text("actor_name").notNull(),
    actorRole: text("actor_role").notNull().default("system"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    summary: text("summary").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_logs_created_idx").on(table.createdAt),
    index("audit_logs_action_created_idx").on(table.action, table.createdAt),
  ],
);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    dedupeKey: text("dedupe_key"),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => aiAgents.id, { onDelete: "cascade" }),
    callSessionId: uuid("call_session_id").references(() => callSessions.id, {
      onDelete: "set null",
    }),
    event: text("event").notNull(),
    pathSuffix: text("path_suffix").notNull(),
    payload: jsonb("payload").$type<AgentWebhookPayload>().notNull(),
    status: text("status").$type<WebhookDeliveryStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_dedupe_unique").on(table.dedupeKey),
    index("webhook_deliveries_retry_idx").on(table.status, table.nextRetryAt),
    index("webhook_deliveries_created_idx").on(table.createdAt),
  ],
);

export const deviceTokens = pgTable(
  "device_tokens",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    platform: devicePlatformEnum("platform").notNull(),
    token: text("token").notNull(),
    deviceLabel: text("device_label").notNull().default("Device"),
    appVersion: text("app_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex("device_tokens_user_token_unique").on(table.userId, table.token)],
);

export const clientReleases = pgTable(
  "client_releases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    platform: clientReleasePlatformEnum("platform").notNull(),
    channel: clientReleaseChannelEnum("channel").notNull().default("stable"),
    version: text("version").notNull(),
    versionCode: integer("version_code").notNull().default(1),
    minSupportedVersion: text("min_supported_version"),
    mandatory: boolean("mandatory").notNull().default(false),
    releaseNotes: text("release_notes").notNull().default(""),
    fileName: text("file_name").notNull(),
    s3Key: text("s3_key").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    sha512Base64: text("sha512_base64").notNull(),
    contentType: text("content_type").notNull().default("application/octet-stream"),
    isActive: boolean("is_active").notNull().default(true),
    publishedById: uuid("published_by_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("client_releases_platform_channel_version_unique").on(
      table.platform,
      table.channel,
      table.version,
    ),
  ],
);

export const meetingTranscriptSegments = pgTable(
  "meeting_transcript_segments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id")
      .notNull()
      .references(() => callSessions.id, { onDelete: "cascade" }),
    speakerUserId: uuid("speaker_user_id").references(() => users.id, { onDelete: "set null" }),
    speakerIdentity: text("speaker_identity").notNull(),
    speakerName: text("speaker_name").notNull(),
    text: text("text").notNull(),
    source: text("source").$type<TranscriptSource>().notNull().default("client_webspeech"),
    language: text("language").notNull().default("ru"),
    isFinal: boolean("is_final").notNull().default(true),
    confidence: integer("confidence_bp"),
    wakeWordDetected: boolean("wake_word_detected").notNull().default(false),
    wakeCommand: text("wake_command"),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("meeting_transcript_session_created_idx").on(table.callSessionId, table.createdAt),
  ],
);

export const aiAgentConfigs = pgTable("ai_agent_configs", {
  id: text("id").primaryKey(),
  configJson: jsonb("config_json").$type<Record<string, unknown>>().notNull().default({}),
  glossary: jsonb("glossary").$type<GlossaryEntryDTO[]>().notNull().default([]),
  encryptedSecrets: text("encrypted_secrets"),
  oauthExpiresAt: timestamp("oauth_expires_at", { withTimezone: true }),
  updatedById: uuid("updated_by_id").references(() => users.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const meetingAiInsights = pgTable("meeting_ai_insights", {
  callSessionId: uuid("call_session_id")
    .primaryKey()
    .references(() => callSessions.id, { onDelete: "cascade" }),
  summary: text("summary").notNull().default(""),
  decisions: jsonb("decisions").$type<string[]>().notNull().default([]),
  actionItems: jsonb("action_items").$type<MeetingActionItemDTO[]>().notNull().default([]),
  openQuestions: jsonb("open_questions").$type<string[]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const aiAgentToolLogs = pgTable(
  "ai_agent_tool_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    callSessionId: uuid("call_session_id").references(() => callSessions.id, {
      onDelete: "set null",
    }),
    agentSessionId: uuid("agent_session_id").references(() => aiAgentSessions.id, {
      onDelete: "set null",
    }),
    agentId: uuid("agent_id").references(() => aiAgents.id, { onDelete: "set null" }),
    toolName: text("tool_name").notNull(),
    provider: text("provider").$type<AgentToolProvider>().notNull(),
    status: text("status").$type<"ok" | "error">().notNull(),
    summary: text("summary").notNull(),
    url: text("url"),
    inputJson: jsonb("input_json").$type<Record<string, unknown>>().notNull().default({}),
    outputJson: jsonb("output_json").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("ai_agent_tool_logs_session_idx").on(table.callSessionId, table.createdAt)],
);

export const aiAgentUsageLogs = pgTable(
  "ai_agent_usage_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    agentId: uuid("agent_id").references(() => aiAgents.id, { onDelete: "set null" }),
    callSessionId: uuid("call_session_id").references(() => callSessions.id, {
      onDelete: "set null",
    }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    serviceType: text("service_type").$type<AiUsageServiceType>().notNull(),
    operation: text("operation").$type<AiUsageOperation>().notNull().default("other"),
    provider: text("provider").notNull(),
    model: text("model").notNull().default(""),
    status: text("status").$type<"ok" | "error">().notNull().default("ok"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cachedTokens: integer("cached_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    audioDurationMs: integer("audio_duration_ms").notNull().default(0),
    charactersCount: integer("characters_count").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    costMicroUsd: bigint("cost_micro_usd", { mode: "number" }).notNull().default(0),
    costSource: text("cost_source").$type<AiUsageCostSource>().notNull().default("estimated"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("ai_agent_usage_created_idx").on(table.createdAt),
    index("ai_agent_usage_service_created_idx").on(table.serviceType, table.createdAt),
    index("ai_agent_usage_call_created_idx").on(table.callSessionId, table.createdAt),
  ],
);
