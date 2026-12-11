import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, gt, inArray, lt, ne, or } from "drizzle-orm";
import { z } from "zod";
import {
  applyGlossaryToTranscript,
  calendarAvailabilityQuerySchema,
  cancelMeetingOccurrenceSchema,
  createJiraFromActionItemSchema,
  createMeetingSchema,
  detectWakeWord,
  exchangeNotifyModeSchema,
  expandMeetingOccurrences,
  formatRecurrenceSummary,
  inviteAgentSchema,
  joinGuestSchema,
  moderateMeetingSchema,
  normalizeTimezone,
  roomFloorUpdateSchema,
  startRecordingSchema,
  submitTranscriptAudioChunkSchema,
  submitTranscriptUtteranceSchema,
  switchAgentModeSchema,
  transcriptExportFormatSchema,
  updateMeetingActionItemSchema,
  updateMeetingOccurrenceSchema,
  updateMeetingRsvpSchema,
  updateMeetingSchema,
  type AgentToolExecutionDTO,
  type CalendarEventDTO,
  type ChatMessageDTO,
  type ExchangeExternalEventDTO,
  type ExchangeNotifyMode,
  type JoinMeetingResponse,
  type LobbyRequestDTO,
  type LobbyWaitingResponse,
  type MeetingAccessPolicy,
  type MeetingAccessUserDTO,
  type MeetingActionItemDTO,
  type MeetingAiInsightsDTO,
  type MeetingCatchUpResponseDTO,
  type MeetingInsightsResponseDTO,
  type MeetingOccurrenceOverrideDTO,
  type MeetingParticipantDTO,
  type MeetingRecurrenceRule,
  type MeetingSummary,
  type RecordingDTO,
  type RecordingMode,
  type ServerToClientEvents,
  type SpeakerTalkTimeDTO,
  type TranscriptSource,
  type TranscriptUtteranceDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  aiAgentToolLogs,
  callSessions,
  conversationMembers,
  conversations,
  exchangeAccounts,
  exchangeExternalEvents,
  exchangeMeetingLinks,
  lobbyRequests,
  meetingAiInsights,
  meetingOccurrenceOverrides,
  meetingParticipants,
  meetingTranscriptSegments,
  messages,
  recordings,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import { cancelAllRingingInvitesForCall } from "./calls.js";
import { resolvePlushkinControl } from "./ai-config.js";
import {
  getLatestMeetingHeartbeat,
  getPublicAiConfig,
} from "../services/ai-config.js";
import {
  dispatchCallEndedWebhooks,
  enqueueAndDispatchAgentWebhook,
  sendAgentWebhook,
} from "../services/ai-connector.js";
import { recordAuditLog } from "../services/audit.js";
import { getCalendarAvailability } from "../services/availability.js";
import { checkRecordingQuota } from "../services/quotas.js";
import {
  deleteMeetingFromExchangeForAllLinks,
  pushMeetingToExchangeForUser,
  pushOccurrenceCancelToExchange,
  pushOccurrenceUpdateToExchange,
  resolveAntiSpamUpdateMode,
} from "../services/exchange-sync.js";
import {
  extractBearerToken,
  signConnectorToken,
  signGuestToken,
  verifyAuthToken,
  type AnyAuthToken,
  type UserTokenPayload,
} from "../services/auth.js";
import {
  createLivekitParticipantToken,
  muteAllLivekitAudio,
  muteLivekitParticipantAudio,
  removeLivekitParticipant,
  startMeetingRecording,
  stopMeetingRecording,
} from "../services/livekit.js";
import { resolveSpeakerTierForMeeting } from "../services/meeting-security.js";
import { stopAndFinalizeRecording } from "../services/recording-control.js";
import { streamS3ToFastifyReply } from "../services/s3.js";
import { requireUser } from "./auth.js";

function generateInviteSlug(): string {
  const raw = randomBytes(5).toString("hex");
  return `${raw.slice(0, 3)}-${raw.slice(3, 7)}-${raw.slice(7, 10)}`;
}

function hashWaitingToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function verifyWaitingTokenHash(raw: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashWaitingToken(raw), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sanitizeRecurrence(
  rule: MeetingRecurrenceRule | null | undefined,
): MeetingRecurrenceRule | null {
  if (!rule || rule.frequency === "none") {
    return null;
  }
  const byWeekday =
    rule.frequency === "weekly" && rule.byWeekday && rule.byWeekday.length > 0
      ? Array.from(new Set(rule.byWeekday.filter((d) => d >= 1 && d <= 7))).sort((a, b) => a - b)
      : undefined;

  return {
    frequency: rule.frequency,
    interval: Math.max(1, Math.min(52, rule.interval || 1)),
    ...(byWeekday ? { byWeekday } : {}),
    endType: rule.endType ?? "never",
    until: rule.endType === "until" ? (rule.until ?? null) : null,
    count: rule.endType === "count" ? (rule.count ?? null) : null,
  };
}

async function resolveValidEmployeeIds(rawIds: string[] | undefined): Promise<string[]> {
  if (!rawIds || rawIds.length === 0) return [];
  const unique = Array.from(new Set(rawIds));
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, unique), inArray(users.role, ["admin", "employee"])));
  const validSet = new Set(rows.map((r) => r.id));
  return unique.filter((id) => validSet.has(id));
}

async function splitExternalAttendeeEmails(
  rawEmails: string[] | undefined,
  organizerId: string | null,
): Promise<{ matchedUserIds: string[]; externalEmails: string[] }> {
  if (!rawEmails || rawEmails.length === 0) {
    return { matchedUserIds: [], externalEmails: [] };
  }
  const normalized = Array.from(
    new Set(rawEmails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
  ).slice(0, 100);
  if (normalized.length === 0) {
    return { matchedUserIds: [], externalEmails: [] };
  }

  const [matchedUsers, matchedExchangeAccounts, organizerRows] = await Promise.all([
    db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(inArray(users.email, normalized), inArray(users.role, ["admin", "employee"]))),
    db
      .select({ userId: exchangeAccounts.userId, email: exchangeAccounts.email })
      .from(exchangeAccounts)
      .where(inArray(exchangeAccounts.email, normalized)),
    organizerId
      ? db
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, organizerId))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const matchedUserIds = new Set<string>();
  const matchedEmails = new Set<string>();

  if (organizerRows[0]?.email) {
    matchedEmails.add(organizerRows[0].email.toLowerCase());
  }
  for (const u of matchedUsers) {
    if (u.id !== organizerId) matchedUserIds.add(u.id);
    if (u.email) matchedEmails.add(u.email.toLowerCase());
  }
  for (const a of matchedExchangeAccounts) {
    if (a.userId !== organizerId) matchedUserIds.add(a.userId);
    if (a.email) matchedEmails.add(a.email.toLowerCase());
  }

  const validMatchedIds =
    matchedUserIds.size > 0 ? await resolveValidEmployeeIds(Array.from(matchedUserIds)) : [];
  const externalEmails = normalized.filter((email) => !matchedEmails.has(email));

  return { matchedUserIds: validMatchedIds, externalEmails };
}

function evaluateArtifactAccess(params: {
  viewer: UserTokenPayload | null | undefined;
  meeting: typeof callSessions.$inferSelect;
  policy: MeetingAccessPolicy;
  selectedUserIds: string[];
  participantUserIds: Set<string>;
  conversationMemberIds: Set<string>;
}): boolean {
  const { viewer, meeting, policy, selectedUserIds, participantUserIds, conversationMemberIds } =
    params;
  if (!viewer) return false;
  if (viewer.role === "guest") return false;
  if (viewer.role === "admin") return true;
  if (meeting.createdById && meeting.createdById === viewer.sub) return true;

  switch (policy) {
    case "organizer_only":
      return false;
    case "all_employees":
      return true;
    case "participants":
      return participantUserIds.has(viewer.sub) || conversationMemberIds.has(viewer.sub);
    case "selected_users":
      return selectedUserIds.includes(viewer.sub);
  }
}

export async function canUserAccessMeetingArtifact(
  viewer: UserTokenPayload,
  meeting: typeof callSessions.$inferSelect,
  kind: "recording" | "transcript",
): Promise<boolean> {
  if (viewer.role === "guest") return false;
  if (viewer.role === "admin") return true;
  if (meeting.createdById && meeting.createdById === viewer.sub) return true;

  const policy = kind === "recording" ? meeting.recordingAccess : meeting.transcriptAccess;
  const selectedUserIds =
    kind === "recording"
      ? Array.isArray(meeting.recordingAccessUserIds)
        ? meeting.recordingAccessUserIds
        : []
      : Array.isArray(meeting.transcriptAccessUserIds)
        ? meeting.transcriptAccessUserIds
        : [];

  if (policy === "organizer_only") return false;
  if (policy === "all_employees") return true;
  if (policy === "selected_users") return selectedUserIds.includes(viewer.sub);

  const [participantRows, memberRows] = await Promise.all([
    db
      .select({ userId: meetingParticipants.userId })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.callSessionId, meeting.id)),
    db
      .select({ userId: conversationMembers.userId })
      .from(conversationMembers)
      .where(eq(conversationMembers.conversationId, meeting.conversationId)),
  ]);

  return evaluateArtifactAccess({
    viewer,
    meeting,
    policy,
    selectedUserIds,
    participantUserIds: new Set(participantRows.map((r) => r.userId)),
    conversationMemberIds: new Set(memberRows.map((r) => r.userId)),
  });
}

export async function canAuthAccessMeetingTranscriptByConversation(
  auth: AnyAuthToken,
  conversationId: string,
): Promise<boolean> {
  if (auth.kind === "connector") return true;
  if (auth.kind === "guest") return false;
  if (auth.role === "guest") return false;

  const [meeting] = await db
    .select()
    .from(callSessions)
    .where(and(eq(callSessions.conversationId, conversationId), eq(callSessions.kind, "meeting")))
    .limit(1);

  if (!meeting) return true;
  return canUserAccessMeetingArtifact(auth, meeting, "transcript");
}

export function emitMeetingEventToUsers(
  userIds: Iterable<string>,
  event: "meeting:updated" | "meeting:deleted",
  meetingId: string,
): void {
  const io = getSocketServer();
  if (!io) return;
  const seen = new Set<string>();
  for (const uid of userIds) {
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    io.to(`user:${uid}`).emit(event, { meetingId });
  }
}

export async function issueGuestJoinSession(
  meeting: typeof callSessions.$inferSelect,
  rawDisplayName: string,
  existingIdentity?: string,
): Promise<JoinMeetingResponse> {
  const guestIdentity = existingIdentity || `guest:${randomBytes(6).toString("hex")}`;
  const trimmed = rawDisplayName.trim();
  const displayName = trimmed.endsWith(" (Гость)") ? trimmed : `${trimmed} (Гость)`;

  const lkToken = await createLivekitParticipantToken({
    roomName: meeting.livekitRoomName,
    identity: guestIdentity,
    name: displayName,
    isExternal: true,
  });

  const guestChatToken = await signGuestToken({
    identity: guestIdentity,
    displayName,
    meetingId: meeting.id,
    conversationId: meeting.conversationId,
  });

  const summary = await buildMeetingSummary(meeting, null);

  return {
    meeting: summary,
    livekit: {
      url: env.LIVEKIT_PUBLIC_URL,
      roomName: meeting.livekitRoomName,
      token: lkToken,
    },
    chatToken: guestChatToken,
    participant: {
      identity: guestIdentity,
      displayName,
      isExternal: true,
    },
  };
}

export async function buildMeetingSummariesBatch(
  rows: Array<typeof callSessions.$inferSelect>,
  viewer?: UserTokenPayload | null,
): Promise<MeetingSummary[]> {
  if (rows.length === 0) {
    return [];
  }

  const meetingIds = Array.from(new Set(rows.map((r) => r.id)));
  const conversationIds = Array.from(new Set(rows.map((r) => r.conversationId)));
  const accessLookupSet = new Set<string>();
  for (const row of rows) {
    if (Array.isArray(row.recordingAccessUserIds)) {
      for (const uid of row.recordingAccessUserIds) accessLookupSet.add(uid);
    }
    if (Array.isArray(row.transcriptAccessUserIds)) {
      for (const uid of row.transcriptAccessUserIds) accessLookupSet.add(uid);
    }
    if (row.createdById) {
      accessLookupSet.add(row.createdById);
    }
  }
  const accessLookupIds = Array.from(accessLookupSet);

  const [activeRecRows, activeAgentRows, participantRows, memberRows, lookupUsers, exchangeLinks] =
    await Promise.all([
      db
        .select()
        .from(recordings)
        .where(
          and(
            inArray(recordings.callSessionId, meetingIds),
            inArray(recordings.status, ["starting", "active"]),
          ),
        )
        .orderBy(desc(recordings.createdAt)),
      db
        .select({
          callSessionId: aiAgentSessions.callSessionId,
          sessionId: aiAgentSessions.id,
          agentId: aiAgentSessions.agentId,
          mode: aiAgentSessions.mode,
          status: aiAgentSessions.status,
          displayName: aiAgents.displayName,
        })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            inArray(aiAgentSessions.callSessionId, meetingIds),
            inArray(aiAgentSessions.status, [
              "requested",
              "joining",
              "listening",
              "thinking",
              "waiting_for_silence",
              "speaking",
              "summarizing",
            ]),
          ),
        )
        .orderBy(desc(aiAgentSessions.createdAt)),
      db
        .select({
          callSessionId: meetingParticipants.callSessionId,
          userId: meetingParticipants.userId,
          role: meetingParticipants.role,
          rsvpStatus: meetingParticipants.rsvpStatus,
          displayName: users.displayName,
          email: users.email,
          avatarUrl: users.avatarUrl,
          tags: users.tags,
        })
        .from(meetingParticipants)
        .innerJoin(users, eq(meetingParticipants.userId, users.id))
        .where(inArray(meetingParticipants.callSessionId, meetingIds))
        .orderBy(asc(meetingParticipants.addedAt)),
      db
        .select({
          conversationId: conversationMembers.conversationId,
          userId: conversationMembers.userId,
        })
        .from(conversationMembers)
        .where(inArray(conversationMembers.conversationId, conversationIds)),
      accessLookupIds.length > 0
        ? db
            .select({
              id: users.id,
              displayName: users.displayName,
              email: users.email,
            })
            .from(users)
            .where(inArray(users.id, accessLookupIds))
        : Promise.resolve([]),
      viewer
        ? db
            .select({
              callSessionId: exchangeMeetingLinks.callSessionId,
              syncStatus: exchangeMeetingLinks.syncStatus,
            })
            .from(exchangeMeetingLinks)
            .where(
              and(
                inArray(exchangeMeetingLinks.callSessionId, meetingIds),
                eq(exchangeMeetingLinks.userId, viewer.sub),
              ),
            )
        : Promise.resolve([]),
    ]);

  const activeRecByMeeting = new Map<string, (typeof activeRecRows)[number]>();
  for (const rec of activeRecRows) {
    if (!activeRecByMeeting.has(rec.callSessionId)) {
      activeRecByMeeting.set(rec.callSessionId, rec);
    }
  }

  const activeAgentByMeeting = new Map<
    string,
    NonNullable<MeetingSummary["activeAgentSession"]>
  >();
  for (const ag of activeAgentRows) {
    if (!activeAgentByMeeting.has(ag.callSessionId)) {
      activeAgentByMeeting.set(ag.callSessionId, {
        sessionId: ag.sessionId,
        agentId: ag.agentId,
        mode: ag.mode,
        status: ag.status,
        displayName: ag.displayName,
      });
    }
  }

  const participantsByMeeting = new Map<string, MeetingParticipantDTO[]>();
  for (const p of participantRows) {
    const list = participantsByMeeting.get(p.callSessionId) ?? [];
    list.push({
      userId: p.userId,
      displayName: p.displayName,
      email: p.email,
      avatarUrl: p.avatarUrl,
      role: p.role,
      rsvpStatus: p.rsvpStatus,
      tags: Array.isArray(p.tags) ? p.tags : [],
    });
    participantsByMeeting.set(p.callSessionId, list);
  }

  const memberIdsByConv = new Map<string, Set<string>>();
  for (const m of memberRows) {
    let set = memberIdsByConv.get(m.conversationId);
    if (!set) {
      set = new Set<string>();
      memberIdsByConv.set(m.conversationId, set);
    }
    set.add(m.userId);
  }

  const userById = new Map(lookupUsers.map((u) => [u.id, u]));
  const exchangeStatusByMeeting = new Map(
    exchangeLinks.map((l) => [l.callSessionId, l.syncStatus]),
  );

  return rows.map((row) => {
    const recAccessIds = Array.isArray(row.recordingAccessUserIds)
      ? row.recordingAccessUserIds
      : [];
    const transAccessIds = Array.isArray(row.transcriptAccessUserIds)
      ? row.transcriptAccessUserIds
      : [];

    const activeRec = activeRecByMeeting.get(row.id);
    const activeAgent = activeAgentByMeeting.get(row.id) ?? null;
    const participants = participantsByMeeting.get(row.id) ?? [];
    const participantUserIds = new Set(participants.map((p) => p.userId));
    const conversationMemberIds = memberIdsByConv.get(row.conversationId) ?? new Set<string>();

    const recordingAccessUsers: MeetingAccessUserDTO[] = recAccessIds
      .map((uid) => userById.get(uid))
      .filter((u): u is { id: string; displayName: string; email: string | null } => Boolean(u))
      .map((u) => ({ userId: u.id, displayName: u.displayName, email: u.email }));

    const transcriptAccessUsers: MeetingAccessUserDTO[] = transAccessIds
      .map((uid) => userById.get(uid))
      .filter((u): u is { id: string; displayName: string; email: string | null } => Boolean(u))
      .map((u) => ({ userId: u.id, displayName: u.displayName, email: u.email }));

    const organizerFromParticipants = participants.find((p) => p.role === "organizer");
    const organizerName =
      organizerFromParticipants?.displayName ??
      (row.createdById ? (userById.get(row.createdById)?.displayName ?? null) : null);

    const isOrganizer = Boolean(
      viewer && (viewer.role === "admin" || (row.createdById && row.createdById === viewer.sub)),
    );
    const myParticipantRow = viewer ? participants.find((p) => p.userId === viewer.sub) : undefined;
    const isParticipant = Boolean(
      viewer &&
        ((row.createdById && row.createdById === viewer.sub) ||
          participantUserIds.has(viewer.sub) ||
          conversationMemberIds.has(viewer.sub)),
    );

    const canAccessRecordings = evaluateArtifactAccess({
      viewer,
      meeting: row,
      policy: row.recordingAccess,
      selectedUserIds: recAccessIds,
      participantUserIds,
      conversationMemberIds,
    });

    const canAccessTranscript = evaluateArtifactAccess({
      viewer,
      meeting: row,
      policy: row.transcriptAccess,
      selectedUserIds: transAccessIds,
      participantUserIds,
      conversationMemberIds,
    });

    return {
      id: row.id,
      conversationId: row.conversationId,
      title: row.title,
      description: row.description ?? null,
      inviteSlug: row.inviteSlug,
      livekitRoomName: row.livekitRoomName,
      status: row.status,
      scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
      durationMinutes: row.durationMinutes,
      timezone: row.timezone,
      recurrence: row.recurrence ?? null,
      allowExternalGuests: row.allowExternalGuests,
      lobbyEnabled: row.lobbyEnabled,
      recordingMode: row.recordingMode,
      recordingAccess: row.recordingAccess,
      recordingAccessUserIds: recAccessIds,
      recordingAccessUsers,
      transcriptAccess: row.transcriptAccess,
      transcriptAccessUserIds: transAccessIds,
      transcriptAccessUsers,
      participants,
      externalAttendeeEmails: Array.isArray(row.externalAttendeeEmails)
        ? row.externalAttendeeEmails
        : [],
      organizerName,
      createdById: row.createdById,
      createdAt: row.createdAt.toISOString(),
      isOrganizer,
      isParticipant,
      myRsvpStatus: myParticipantRow?.rsvpStatus ?? null,
      canAccessRecordings,
      canAccessTranscript,
      exchangeSynced: exchangeStatusByMeeting.get(row.id) === "synced",
      activeRecordingId: activeRec?.id ?? null,
      activeRecordingMode: activeRec?.mode ?? null,
      activeAgentSession: activeAgent,
    };
  });
}

export async function buildMeetingSummary(
  row: typeof callSessions.$inferSelect,
  viewer?: UserTokenPayload | null,
): Promise<MeetingSummary> {
  const [summary] = await buildMeetingSummariesBatch([row], viewer);
  return summary!;
}

// --- Priority-aware utterance batching & short direct follow-up window ---
const NORMAL_UTTERANCE_BATCH_FLUSH_MS = 2_500;
const NORMAL_UTTERANCE_BATCH_MAX_ITEMS = 12;

interface PendingNormalBatch {
  webhookUrl: string;
  webhookSecret: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  utterances: TranscriptUtteranceDTO[];
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingNormalBatches = new Map<string, PendingNormalBatch>();
const directFollowUpUntilByMeeting = new Map<string, number>();
const sessionSpeechStartedAt = new Map<
  string,
  { startedAt: number; priority: "direct" | "heartbeat" }
>();

export function markSessionSpeechStarted(
  sessionId: string,
  priority: "direct" | "heartbeat" = "direct",
): void {
  sessionSpeechStartedAt.set(sessionId, { startedAt: Date.now(), priority });
  if (sessionSpeechStartedAt.size > 500) {
    const oldest = sessionSpeechStartedAt.keys().next().value;
    if (oldest) sessionSpeechStartedAt.delete(oldest);
  }
}

function isSessionPastBargeInGraceWindow(sessionId: string, nowMs = Date.now()): boolean {
  const rec = sessionSpeechStartedAt.get(sessionId);
  if (!rec) return true;
  const graceMs = rec.priority === "heartbeat" ? 450 : 900;
  return nowMs - rec.startedAt >= graceMs;
}

export function markMeetingDirectFollowUpWindow(meetingId: string, ttlMs = 11_000): void {
  const until = Date.now() + Math.max(1_000, ttlMs);
  directFollowUpUntilByMeeting.set(meetingId, until);
  if (directFollowUpUntilByMeeting.size > 500) {
    const now = Date.now();
    for (const [k, v] of directFollowUpUntilByMeeting.entries()) {
      if (v <= now) directFollowUpUntilByMeeting.delete(k);
    }
  }
}

function isMeetingInDirectFollowUpWindow(meetingId: string): boolean {
  const until = directFollowUpUntilByMeeting.get(meetingId);
  if (!until) return false;
  if (Date.now() > until) {
    directFollowUpUntilByMeeting.delete(meetingId);
    return false;
  }
  return true;
}

function drainPendingNormalBatch(sessionId: string): TranscriptUtteranceDTO[] {
  const existing = pendingNormalBatches.get(sessionId);
  if (!existing) return [];
  if (existing.timer) {
    clearTimeout(existing.timer);
    existing.timer = null;
  }
  pendingNormalBatches.delete(sessionId);
  return existing.utterances;
}

function flushPendingNormalBatch(sessionId: string): void {
  const existing = pendingNormalBatches.get(sessionId);
  if (!existing) return;
  if (existing.timer) {
    clearTimeout(existing.timer);
    existing.timer = null;
  }
  pendingNormalBatches.delete(sessionId);
  if (existing.utterances.length === 0) return;

  void sendAgentWebhook({
    webhookUrl: existing.webhookUrl,
    webhookSecret: existing.webhookSecret,
    pathSuffix: "/events",
    payload: {
      event: "transcript.utterance_batch",
      timestamp: new Date().toISOString(),
      sessionId: existing.sessionId,
      meetingId: existing.meetingId,
      conversationId: existing.conversationId,
      utterances: existing.utterances,
    },
  }).catch(() => {});
}

function enqueueNormalUtteranceForBatch(params: {
  webhookUrl: string;
  webhookSecret: string;
  sessionId: string;
  meetingId: string;
  conversationId: string;
  utterance: TranscriptUtteranceDTO;
}): void {
  let batch = pendingNormalBatches.get(params.sessionId);
  if (!batch) {
    batch = {
      webhookUrl: params.webhookUrl,
      webhookSecret: params.webhookSecret,
      sessionId: params.sessionId,
      meetingId: params.meetingId,
      conversationId: params.conversationId,
      utterances: [],
      timer: null,
    };
    pendingNormalBatches.set(params.sessionId, batch);
  }
  batch.utterances.push(params.utterance);

  if (batch.utterances.length >= NORMAL_UTTERANCE_BATCH_MAX_ITEMS) {
    flushPendingNormalBatch(params.sessionId);
    return;
  }

  if (!batch.timer) {
    batch.timer = setTimeout(() => {
      flushPendingNormalBatch(params.sessionId);
    }, NORMAL_UTTERANCE_BATCH_FLUSH_MS);
    batch.timer.unref?.();
  }
}

export async function postSystemMessage(
  conversationId: string,
  content: string,
): Promise<ChatMessageDTO> {
  const [inserted] = await db
    .insert(messages)
    .values({
      conversationId,
      senderId: null,
      senderName: "LSM.Comms",
      senderRole: "admin",
      type: "system",
      content,
    })
    .returning();

  const dto: ChatMessageDTO = {
    id: inserted!.id,
    conversationId: inserted!.conversationId,
    senderId: inserted!.senderId,
    senderName: inserted!.senderName,
    senderRole: inserted!.senderRole,
    type: inserted!.type,
    content: inserted!.content,
    replyToId: inserted!.replyToId,
    pinnedAt: inserted!.pinnedAt?.toISOString() ?? null,
    createdAt: inserted!.createdAt.toISOString(),
  };

  getSocketServer()?.to(`conversation:${conversationId}`).emit("message:new", dto);
  return dto;
}

const uuidParamSchema = z.string().uuid();

function isValidUuid(value: string): boolean {
  return uuidParamSchema.safeParse(value).success;
}

async function requireEmployee(
  request: Parameters<typeof requireUser>[0],
  reply: FastifyReply,
): Promise<UserTokenPayload | null> {
  const auth = await requireUser(request, reply);
  if (!auth) return null;
  if (auth.role === "guest") {
    await reply.code(403).send({ error: "Внешним пользователям этот раздел недоступен" });
    return null;
  }
  return auth;
}

function isMeetingHostOrAdmin(
  auth: UserTokenPayload,
  meeting: { createdById: string | null },
): boolean {
  return auth.role === "admin" || (Boolean(meeting.createdById) && meeting.createdById === auth.sub);
}

export async function listVisibleMeetingsForUser(
  userId: string,
  limit = 200,
): Promise<Array<typeof callSessions.$inferSelect>> {
  const [participantRows, memberRows] = await Promise.all([
    db
      .select({ callSessionId: meetingParticipants.callSessionId })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.userId, userId)),
    db
      .select({ conversationId: conversationMembers.conversationId })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
      .where(and(eq(conversationMembers.userId, userId), eq(conversations.type, "meeting"))),
  ]);

  const participantMeetingIds = participantRows.map((r) => r.callSessionId);
  const memberConversationIds = memberRows.map((r) => r.conversationId);

  const visibilityConditions = [eq(callSessions.createdById, userId)];
  if (participantMeetingIds.length > 0) {
    visibilityConditions.push(inArray(callSessions.id, participantMeetingIds));
  }
  if (memberConversationIds.length > 0) {
    visibilityConditions.push(inArray(callSessions.conversationId, memberConversationIds));
  }

  return db
    .select()
    .from(callSessions)
    .where(and(eq(callSessions.kind, "meeting"), or(...visibilityConditions)))
    .orderBy(desc(callSessions.createdAt))
    .limit(limit);
}

export async function canUserViewMeeting(
  viewer: UserTokenPayload,
  meeting: { id: string; conversationId: string; createdById: string | null },
  options?: { allowAdminOverride?: boolean },
): Promise<boolean> {
  if (viewer.role === "guest") return false;
  if (options?.allowAdminOverride && viewer.role === "admin") return true;
  if (meeting.createdById && meeting.createdById === viewer.sub) return true;

  const [participantRow, memberRow] = await Promise.all([
    db
      .select({ id: meetingParticipants.id })
      .from(meetingParticipants)
      .where(
        and(
          eq(meetingParticipants.callSessionId, meeting.id),
          eq(meetingParticipants.userId, viewer.sub),
        ),
      )
      .limit(1),
    db
      .select({ id: conversationMembers.id })
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, meeting.conversationId),
          eq(conversationMembers.userId, viewer.sub),
        ),
      )
      .limit(1),
  ]);

  return Boolean(participantRow[0] || memberRow[0]);
}

function isMeetingOrganizedByUser(summary: MeetingSummary, userId: string): boolean {
  if (summary.createdById === userId) return true;
  return summary.participants.some((p) => p.userId === userId && p.role === "organizer");
}

export async function emitToEligibleMeetingTranscriptUsers<
  E extends keyof ServerToClientEvents,
>(
  meeting: typeof callSessions.$inferSelect,
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
): Promise<void> {
  const io = getSocketServer();
  if (!io) return;

  const allowedUserIds = new Set<string>();
  if (meeting.createdById) allowedUserIds.add(meeting.createdById);

  const adminRows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, "admin"));
  for (const a of adminRows) allowedUserIds.add(a.id);

  if (meeting.transcriptAccess === "all_employees") {
    const empRows = await db
      .select({ id: users.id })
      .from(users)
      .where(ne(users.role, "guest"));
    for (const e of empRows) allowedUserIds.add(e.id);
  } else if (meeting.transcriptAccess === "participants") {
    const [partRows, memberRows] = await Promise.all([
      db
        .select({ userId: meetingParticipants.userId })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.callSessionId, meeting.id)),
      db
        .select({ userId: conversationMembers.userId })
        .from(conversationMembers)
        .where(eq(conversationMembers.conversationId, meeting.conversationId)),
    ]);
    for (const p of partRows) allowedUserIds.add(p.userId);
    for (const m of memberRows) allowedUserIds.add(m.userId);
  } else if (meeting.transcriptAccess === "selected_users") {
    for (const uid of meeting.transcriptAccessUserIds ?? []) {
      allowedUserIds.add(uid);
    }
  }

  const rooms = Array.from(allowedUserIds).map((uid) => `user:${uid}`);
  if (rooms.length > 0) {
    io.to(rooms).emit(event, ...args);
  }
}

async function authorizeMeetingTranscriptAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  meetingId: string,
  options?: { enforceTranscriptPolicy?: boolean },
): Promise<{
  auth: Extract<AnyAuthToken, { kind: "user" | "guest" }>;
  meeting: typeof callSessions.$inferSelect;
} | null> {
  const token = extractBearerToken(request.headers.authorization);
  const auth = token ? await verifyAuthToken(token) : null;
  if (!auth || (auth.kind !== "user" && auth.kind !== "guest")) {
    await reply.code(401).send({ error: "Unauthorized" });
    return null;
  }
  if (!isValidUuid(meetingId)) {
    await reply.code(404).send({ error: "Встреча не найдена" });
    return null;
  }

  const [meeting] = await db
    .select()
    .from(callSessions)
    .where(eq(callSessions.id, meetingId))
    .limit(1);
  if (!meeting) {
    await reply.code(404).send({ error: "Встреча не найдена" });
    return null;
  }

  if (options?.enforceTranscriptPolicy) {
    if (auth.kind === "guest" || auth.role === "guest") {
      await reply.code(403).send({ error: "Внешним участникам недоступны итоги и экспорт встречи" });
      return null;
    }
    const canAccess = await canUserAccessMeetingArtifact(auth, meeting, "transcript");
    if (!canAccess) {
      await reply.code(403).send({ error: "Доступ ограничен политикой transcriptAccess" });
      return null;
    }
    return { auth, meeting };
  }

  if (auth.kind === "guest") {
    const guestPolicyOk =
      meeting.transcriptAccess === "participants" || meeting.transcriptAccess === "all_employees";
    if (auth.meetingId !== meeting.id || meeting.status === "ended" || !guestPolicyOk) {
      await reply.code(403).send({ error: "Доступ к транскрипту ограничен" });
      return null;
    }
  } else {
    const canAccess = await canUserAccessMeetingArtifact(auth, meeting, "transcript");
    if (!canAccess) {
      await reply.code(403).send({ error: "Нет прав на просмотр транскрипта встречи" });
      return null;
    }
  }

  return { auth, meeting };
}

const AUDIO_CHUNK_RATE_WINDOW_MS = 60_000;
const AUDIO_CHUNK_RATE_MAX_PER_WINDOW = 45;
const AUDIO_CHUNK_RATE_MAX_KEYS = 5_000;
const audioChunkRateMap = new Map<string, number[]>();

function checkAudioChunkRateLimit(key: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const cutoff = now - AUDIO_CHUNK_RATE_WINDOW_MS;
  const existing = audioChunkRateMap.get(key) ?? [];
  const recent = existing.filter((ts) => ts > cutoff);

  if (recent.length >= AUDIO_CHUNK_RATE_MAX_PER_WINDOW) {
    audioChunkRateMap.set(key, recent);
    const oldest = recent[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + AUDIO_CHUNK_RATE_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  recent.push(now);
  audioChunkRateMap.delete(key);
  audioChunkRateMap.set(key, recent);

  if (audioChunkRateMap.size > AUDIO_CHUNK_RATE_MAX_KEYS) {
    for (const [k, timestamps] of audioChunkRateMap) {
      if (timestamps.every((ts) => ts <= cutoff)) {
        audioChunkRateMap.delete(k);
      }
      if (audioChunkRateMap.size <= AUDIO_CHUNK_RATE_MAX_KEYS) break;
    }
  }

  return { allowed: true, retryAfterSec: 0 };
}

function estimateSegmentSeconds(seg: typeof meetingTranscriptSegments.$inferSelect): number {
  const rawSec = Math.max(0, (seg.endedAt.getTime() - seg.startedAt.getTime()) / 1000);
  if (rawSec >= 0.8 && rawSec <= 180) {
    return rawSec;
  }
  const words = seg.text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(1, words * 0.45);
}

async function computeSpeakerTalkTime(
  meeting: typeof callSessions.$inferSelect,
  segments: Array<typeof meetingTranscriptSegments.$inferSelect>,
): Promise<SpeakerTalkTimeDTO[]> {
  const eligible = segments.filter(
    (seg) => seg.isFinal && seg.speakerIdentity !== "server:whisper",
  );
  if (eligible.length === 0) return [];

  const speakerUserIds = Array.from(
    new Set(eligible.map((s) => s.speakerUserId).filter((id): id is string => Boolean(id))),
  );

  const [userRows, participantRows] =
    speakerUserIds.length > 0
      ? await Promise.all([
          db
            .select({ id: users.id, role: users.role })
            .from(users)
            .where(inArray(users.id, speakerUserIds)),
          db
            .select({
              userId: meetingParticipants.userId,
              role: meetingParticipants.role,
            })
            .from(meetingParticipants)
            .where(
              and(
                eq(meetingParticipants.callSessionId, meeting.id),
                inArray(meetingParticipants.userId, speakerUserIds),
              ),
            ),
        ])
      : [[], []];

  const userRoleMap = new Map(userRows.map((u) => [u.id, u.role]));
  const partRoleMap = new Map(participantRows.map((p) => [p.userId, p.role]));

  const resolveTier = (seg: typeof meetingTranscriptSegments.$inferSelect): string => {
    if (seg.speakerIdentity.startsWith("guest:") || !seg.speakerUserId) return "external";
    const uRole = userRoleMap.get(seg.speakerUserId);
    if (uRole === "guest") return "external";
    if (
      uRole === "admin" ||
      meeting.createdById === seg.speakerUserId ||
      partRoleMap.get(seg.speakerUserId) === "organizer"
    ) {
      return "organizer";
    }
    return "internal";
  };

  const agg = new Map<
    string,
    {
      speakerIdentity: string;
      speakerName: string;
      speakerTier: string;
      utteranceCount: number;
      rawSeconds: number;
    }
  >();

  for (const seg of eligible) {
    const key = seg.speakerIdentity;
    const estSec = estimateSegmentSeconds(seg);
    const existing = agg.get(key);
    if (existing) {
      existing.utteranceCount += 1;
      existing.rawSeconds += estSec;
      if (seg.speakerName && existing.speakerName === "Участник") {
        existing.speakerName = seg.speakerName;
      }
    } else {
      agg.set(key, {
        speakerIdentity: key,
        speakerName: seg.speakerName,
        speakerTier: resolveTier(seg),
        utteranceCount: 1,
        rawSeconds: estSec,
      });
    }
  }

  const list = Array.from(agg.values()).map((item) => ({
    speakerIdentity: item.speakerIdentity,
    speakerName: item.speakerName,
    speakerTier: item.speakerTier,
    utteranceCount: item.utteranceCount,
    estimatedSeconds: Math.max(1, Math.round(item.rawSeconds)),
  }));

  const totalSeconds = list.reduce((sum, item) => sum + item.estimatedSeconds, 0);
  const result: SpeakerTalkTimeDTO[] = list.map((item) => ({
    ...item,
    sharePct:
      totalSeconds > 0 ? Math.round((item.estimatedSeconds / totalSeconds) * 1000) / 10 : 0,
  }));

  result.sort(
    (a, b) => b.estimatedSeconds - a.estimatedSeconds || b.utteranceCount - a.utteranceCount,
  );
  return result;
}

function formatSrtTimestamp(msInput: number): string {
  const safeMs = Math.max(0, Math.round(msInput));
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const millis = safeMs % 1000;
  return (
    `${String(hours).padStart(2, "0")}:` +
    `${String(minutes).padStart(2, "0")}:` +
    `${String(seconds).padStart(2, "0")},` +
    `${String(millis).padStart(3, "0")}`
  );
}

function formatShortTime(date: Date): string {
  return date.toISOString().slice(11, 19);
}

function formatTranscriptExport(params: {
  meeting: typeof callSessions.$inferSelect;
  segments: Array<typeof meetingTranscriptSegments.$inferSelect>;
  insights: typeof meetingAiInsights.$inferSelect | null;
  format: "md" | "txt" | "srt";
  query: string;
}): string {
  const { meeting, segments, insights, format, query } = params;

  if (format === "srt") {
    if (segments.length === 0) return "";
    const anchorMs = segments[0]!.startedAt.getTime();
    const blocks: string[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const startRelMs = Math.max(0, seg.startedAt.getTime() - anchorMs);
      const rawEndRelMs = seg.endedAt.getTime() - anchorMs;
      const estimatedMs = Math.round(estimateSegmentSeconds(seg) * 1000);
      let endRelMs =
        rawEndRelMs >= startRelMs + 500 ? rawEndRelMs : startRelMs + Math.max(1500, estimatedMs);

      const nextSeg = segments[i + 1];
      if (nextSeg) {
        const nextStartRelMs = Math.max(0, nextSeg.startedAt.getTime() - anchorMs);
        if (nextStartRelMs > startRelMs + 500 && endRelMs > nextStartRelMs) {
          endRelMs = nextStartRelMs;
        }
      }
      if (endRelMs <= startRelMs) {
        endRelMs = startRelMs + 1000;
      }

      blocks.push(
        `${i + 1}\n${formatSrtTimestamp(startRelMs)} --> ${formatSrtTimestamp(endRelMs)}\n${seg.speakerName}: ${seg.text.trim()}`,
      );
    }

    return `${blocks.join("\n\n")}\n`;
  }

  const dateLabel = (meeting.scheduledAt ?? meeting.createdAt).toISOString();

  if (format === "txt") {
    const lines: string[] = [
      `Встреча: ${meeting.title}`,
      `Дата (UTC): ${dateLabel}`,
      ...(query ? [`Фильтр: ${query}`] : []),
      "",
    ];
    for (const seg of segments) {
      lines.push(`[${formatShortTime(seg.startedAt)}] ${seg.speakerName}: ${seg.text.trim()}`);
    }
    if (segments.length === 0) {
      lines.push("(Нет подходящих реплик)");
    }
    return `${lines.join("\n")}\n`;
  }

  // Markdown
  const lines: string[] = [
    `# Транскрипт встречи: ${meeting.title}`,
    "",
    `- **Дата (UTC):** ${dateLabel}`,
    `- **Сегментов:** ${segments.length}`,
    ...(query ? [`- **Фильтр:** \`${query.replace(/`/g, "'")}\``] : []),
    "",
  ];

  if (!query && insights) {
    if (insights.summary.trim()) {
      lines.push("## ИИ-резюме", "", insights.summary.trim(), "");
    }
    if (insights.decisions.length > 0) {
      lines.push("## Решения", "");
      for (const d of insights.decisions) lines.push(`- ${d}`);
      lines.push("");
    }
    if (insights.actionItems.length > 0) {
      lines.push("## Задачи (Action Items)", "");
      for (const item of insights.actionItems) {
        const mark = item.status === "done" ? "x" : " ";
        const safeJiraUrl =
          item.jiraUrl && /^https?:\/\//i.test(item.jiraUrl) ? item.jiraUrl : null;
        const meta = [
          item.assigneeName ? `@${item.assigneeName}` : null,
          item.dueDate ? `срок: ${item.dueDate}` : null,
          item.jiraKey ? (safeJiraUrl ? `[${item.jiraKey}](${safeJiraUrl})` : item.jiraKey) : null,
        ]
          .filter(Boolean)
          .join(" · ");
        lines.push(`- [${mark}] ${item.text}${meta ? ` (${meta})` : ""}`);
      }
      lines.push("");
    }
  }

  lines.push("## Стенограмма", "");
  if (segments.length === 0) {
    lines.push("_Нет подходящих реплик._");
  } else {
    for (const seg of segments) {
      lines.push(`- **[${formatShortTime(seg.startedAt)}] ${seg.speakerName}:** ${seg.text.trim()}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

function buildExportContentDisposition(fileName: string, asciiFallback: string): string {
  const cleanAscii = asciiFallback.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "transcript.txt";
  return `attachment; filename="${cleanAscii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

export async function registerMeetingRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { scope?: string; scheduledOnly?: string } }>(
    "/api/v1/meetings",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;

      const rows = await listVisibleMeetingsForUser(auth.sub, 200);
      let summaries = await buildMeetingSummariesBatch(rows, auth);

      const scope = request.query.scope;
      if (scope === "organized") {
        summaries = summaries.filter((m) => isMeetingOrganizedByUser(m, auth.sub));
      }
      if (request.query.scheduledOnly === "true") {
        summaries = summaries.filter((m) => m.scheduledAt !== null);
      }

      return reply.send({ meetings: summaries });
    },
  );

  // Календарь встреч (с развертыванием правил повторения на интервал [from, to])
  app.get<{
    Querystring: {
      from?: string;
      to?: string;
      scope?: string;
      includeInstant?: string;
    };
  }>("/api/v1/calendar/events", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const now = new Date();
    const defaultFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 7 * 86_400_000);
    const defaultTo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) + 14 * 86_400_000);

    const parsedFrom = request.query.from ? new Date(request.query.from) : defaultFrom;
    const parsedTo = request.query.to ? new Date(request.query.to) : defaultTo;

    if (!Number.isFinite(parsedFrom.getTime()) || !Number.isFinite(parsedTo.getTime())) {
      return reply.code(400).send({ error: "Некорректный диапазон дат from/to" });
    }
    if (parsedTo.getTime() <= parsedFrom.getTime()) {
      return reply.code(400).send({ error: "Дата окончания должна быть позже даты начала" });
    }

    const maxSpanMs = 400 * 86_400_000;
    const clampedTo =
      parsedTo.getTime() - parsedFrom.getTime() > maxSpanMs
        ? new Date(parsedFrom.getTime() + maxSpanMs)
        : parsedTo;

    const rows = await listVisibleMeetingsForUser(auth.sub, 300);
    let summaries = await buildMeetingSummariesBatch(rows, auth);

    const scope = request.query.scope ?? "mine";
    if (scope === "organized") {
      summaries = summaries.filter((m) => isMeetingOrganizedByUser(m, auth.sub));
    }

    const includeInstant = request.query.includeInstant !== "false";
    const meetingIds = summaries.map((m) => m.id);
    const overrideRows =
      meetingIds.length > 0
        ? await db
            .select()
            .from(meetingOccurrenceOverrides)
            .where(inArray(meetingOccurrenceOverrides.callSessionId, meetingIds))
        : [];

    const overridesByMeeting = new Map<string, MeetingOccurrenceOverrideDTO[]>();
    for (const row of overrideRows) {
      const list = overridesByMeeting.get(row.callSessionId) ?? [];
      list.push({
        id: row.id,
        callSessionId: row.callSessionId,
        originalStartAt: row.originalStartAt.toISOString(),
        occurrenceIndex: row.occurrenceIndex,
        isCancelled: row.isCancelled,
        overrideStartAt: row.overrideStartAt ? row.overrideStartAt.toISOString() : null,
        overrideDurationMinutes: row.overrideDurationMinutes ?? null,
        overrideTitle: row.overrideTitle ?? null,
        overrideDescription: row.overrideDescription ?? null,
      });
      overridesByMeeting.set(row.callSessionId, list);
    }

    const events: CalendarEventDTO[] = [];

    for (const meeting of summaries) {
      const occurrences = expandMeetingOccurrences({
        meetingId: meeting.id,
        scheduledAt: meeting.scheduledAt,
        createdAt: meeting.createdAt,
        durationMinutes: meeting.durationMinutes,
        timezone: meeting.timezone,
        recurrence: meeting.recurrence,
        overrides: overridesByMeeting.get(meeting.id),
        rangeStart: parsedFrom,
        rangeEnd: clampedTo,
        includeUnscheduled: includeInstant,
      });

      for (const occ of occurrences) {
        events.push({
          occurrenceId: occ.occurrenceId,
          meetingId: occ.meetingId,
          originalStartAt: occ.originalStartAt,
          startAt: occ.startAt,
          endAt: occ.endAt,
          occurrenceIndex: occ.occurrenceIndex,
          isRecurring: occ.isRecurring,
          isScheduled: occ.isScheduled,
          isModifiedOccurrence: occ.isModifiedOccurrence,
          effectiveTitle: occ.overrideTitle ?? meeting.title,
          effectiveDescription:
            occ.overrideDescription !== null ? occ.overrideDescription : meeting.description,
          effectiveDurationMinutes: occ.overrideDurationMinutes ?? meeting.durationMinutes,
          meeting,
        });
      }
    }

    events.sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt));

    const extRows = await db
      .select()
      .from(exchangeExternalEvents)
      .where(
        and(
          eq(exchangeExternalEvents.userId, auth.sub),
          lt(exchangeExternalEvents.startAt, clampedTo),
          gt(exchangeExternalEvents.endAt, parsedFrom),
        ),
      )
      .orderBy(asc(exchangeExternalEvents.startAt));

    const externalEvents: ExchangeExternalEventDTO[] = extRows.map((ev) => ({
      id: ev.id,
      ewsItemId: ev.ewsItemId,
      subject: ev.subject,
      bodyPreview: ev.bodyPreview,
      location: ev.location,
      organizerName: ev.organizerName,
      organizerEmail: ev.organizerEmail,
      startAt: ev.startAt.toISOString(),
      endAt: ev.endAt.toISOString(),
      isAllDay: ev.isAllDay,
      isRecurring: ev.isRecurring,
      isCancelled: ev.isCancelled,
      myResponseType: ev.myResponseType,
      attendees: Array.isArray(ev.attendees) ? ev.attendees : [],
    }));

    return reply.send({
      from: parsedFrom.toISOString(),
      to: clampedTo.toISOString(),
      events,
      externalEvents,
      meetings: summaries,
    });
  });

  // Помощник по планированию (Scheduling Assistant — Free/Busy LSM.Comms + Exchange EWS)
  app.post("/api/v1/calendar/availability", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = calendarAvailabilityQuerySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Некорректные параметры запроса занятости",
        details: parsed.error.flatten(),
      });
    }

    try {
      const result = await getCalendarAvailability(auth, parsed.data);
      return reply.send(result);
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Не удалось получить расписание участников",
      });
    }
  });

  app.get<{ Params: { id: string } }>("/api/v1/meetings/:id", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const canView = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
    if (!canView) {
      return reply.code(403).send({ error: "Нет доступа к этой встрече" });
    }

    const summary = await buildMeetingSummary(meeting, auth);
    return reply.send({ meeting: summary });
  });

  app.post("/api/v1/meetings", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;

    const parsed = createMeetingSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const data = parsed.data;
    const description = data.description?.trim() ? data.description.trim() : null;
    const scheduledAt = data.scheduledAt ? new Date(data.scheduledAt) : null;
    if (scheduledAt && !Number.isFinite(scheduledAt.getTime())) {
      return reply.code(400).send({ error: "Некорректная дата и время встречи" });
    }

    const timezone = normalizeTimezone(data.timezone);
    const recurrence = scheduledAt ? sanitizeRecurrence(data.recurrence) : null;
    const allowExternalGuests = data.allowExternalGuests;
    const lobbyEnabled = allowExternalGuests ? data.lobbyEnabled : false;

    const [validParticipantIds, validRecAccessIds, validTransAccessIds, splitExt] =
      await Promise.all([
        resolveValidEmployeeIds(data.participantIds),
        resolveValidEmployeeIds(data.recordingAccessUserIds),
        resolveValidEmployeeIds(data.transcriptAccessUserIds),
        splitExternalAttendeeEmails(data.externalAttendeeEmails, auth.sub),
      ]);

    const invitedIds = Array.from(
      new Set([...validParticipantIds, ...splitExt.matchedUserIds]),
    ).filter((uid) => uid !== auth.sub);
    const externalAttendeeEmails = splitExt.externalEmails;
    const recordingAccessUserIds =
      data.recordingAccess === "selected_users" ? validRecAccessIds : [];
    const transcriptAccessUserIds =
      data.transcriptAccess === "selected_users" ? validTransAccessIds : [];

    const [conv] = await db
      .insert(conversations)
      .values({
        type: "meeting",
        title: data.title,
        description,
        isExternalAllowed: allowExternalGuests,
        createdById: auth.sub,
      })
      .returning();

    const memberValues = [
      { conversationId: conv!.id, userId: auth.sub, role: "owner" as const },
      ...invitedIds.map((uid) => ({
        conversationId: conv!.id,
        userId: uid,
        role: "member" as const,
      })),
    ];
    await db.insert(conversationMembers).values(memberValues).onConflictDoNothing();

    const inviteSlug = generateInviteSlug();
    const livekitRoomName = `lsm-${inviteSlug}`;

    const [meeting] = await db
      .insert(callSessions)
      .values({
        conversationId: conv!.id,
        kind: "meeting",
        title: data.title,
        description,
        inviteSlug,
        livekitRoomName,
        status: "active",
        scheduledAt,
        durationMinutes: data.durationMinutes,
        timezone,
        recurrence,
        allowExternalGuests,
        lobbyEnabled,
        recordingMode: data.recordingMode,
        recordingAccess: data.recordingAccess,
        recordingAccessUserIds,
        transcriptAccess: data.transcriptAccess,
        transcriptAccessUserIds,
        externalAttendeeEmails,
        createdById: auth.sub,
      })
      .returning();

    const participantValues = [
      {
        callSessionId: meeting!.id,
        userId: auth.sub,
        role: "organizer" as const,
        rsvpStatus: "accepted" as const,
      },
      ...invitedIds.map((uid) => ({
        callSessionId: meeting!.id,
        userId: uid,
        role: "participant" as const,
        rsvpStatus: "pending" as const,
      })),
    ];
    await db.insert(meetingParticipants).values(participantValues).onConflictDoNothing();

    const scheduleNote = scheduledAt
      ? ` Запланирована на ${scheduledAt.toLocaleString("ru-RU", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: timezone,
        })} (${data.durationMinutes} мин${recurrence ? `, ${formatRecurrenceSummary(recurrence, scheduledAt.toISOString())}` : ""}).`
      : "";

    await postSystemMessage(
      conv!.id,
      `Встреча «${data.title}» создана пользователем ${auth.displayName}.${scheduleNote} Чат сохраняется после завершения звонка.`,
    );

    emitMeetingEventToUsers([auth.sub, ...invitedIds], "meeting:updated", meeting!.id);

    if (scheduledAt && data.syncToExchange !== false) {
      await pushMeetingToExchangeForUser(auth.sub, meeting!.id, {
        force: data.syncToExchange === true,
      }).catch(() => {});
    }

    const summary = await buildMeetingSummary(meeting!, auth);
    return reply.code(201).send({ meeting: summary });
  });

  // Обновление настроек и расписания встречи (организатор или администратор)
  app.patch<{ Params: { id: string } }>("/api/v1/meetings/:id", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const parsed = updateMeetingSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }
    if (!isMeetingHostOrAdmin(auth, meeting)) {
      return reply
        .code(403)
        .send({ error: "Действие доступно только организатору встречи или администратору" });
    }

    const data = parsed.data;
    const updates: Partial<typeof callSessions.$inferInsert> = {};
    const convUpdates: Partial<typeof conversations.$inferInsert> = {};

    if (data.title !== undefined) {
      updates.title = data.title;
      convUpdates.title = data.title;
    }
    if (data.description !== undefined) {
      const cleaned = data.description?.trim() ? data.description.trim() : null;
      updates.description = cleaned;
      convUpdates.description = cleaned;
    }
    if (data.scheduledAt !== undefined) {
      if (data.scheduledAt === null) {
        updates.scheduledAt = null;
        updates.recurrence = null;
      } else {
        const dt = new Date(data.scheduledAt);
        if (!Number.isFinite(dt.getTime())) {
          return reply.code(400).send({ error: "Некорректная дата и время встречи" });
        }
        updates.scheduledAt = dt;
      }
    }
    if (data.durationMinutes !== undefined) {
      updates.durationMinutes = data.durationMinutes;
    }
    if (data.timezone !== undefined) {
      updates.timezone = normalizeTimezone(data.timezone);
    }
    if (data.recurrence !== undefined) {
      const effectiveScheduledAt =
        data.scheduledAt !== undefined ? updates.scheduledAt : meeting.scheduledAt;
      updates.recurrence = effectiveScheduledAt ? sanitizeRecurrence(data.recurrence) : null;
    }
    if (data.allowExternalGuests !== undefined) {
      updates.allowExternalGuests = data.allowExternalGuests;
      convUpdates.isExternalAllowed = data.allowExternalGuests;
      if (!data.allowExternalGuests) {
        updates.lobbyEnabled = false;
      }
    }
    if (data.lobbyEnabled !== undefined) {
      const effectiveExternal =
        data.allowExternalGuests !== undefined
          ? data.allowExternalGuests
          : meeting.allowExternalGuests;
      updates.lobbyEnabled = effectiveExternal ? data.lobbyEnabled : false;
    }
    if (data.recordingMode !== undefined) {
      updates.recordingMode = data.recordingMode;
    }
    if (data.recordingAccess !== undefined) {
      updates.recordingAccess = data.recordingAccess;
      if (data.recordingAccess !== "selected_users") {
        updates.recordingAccessUserIds = [];
      }
    }
    if (data.recordingAccessUserIds !== undefined) {
      const effectiveRecPolicy = data.recordingAccess ?? meeting.recordingAccess;
      updates.recordingAccessUserIds =
        effectiveRecPolicy === "selected_users"
          ? await resolveValidEmployeeIds(data.recordingAccessUserIds)
          : [];
    }
    if (data.transcriptAccess !== undefined) {
      updates.transcriptAccess = data.transcriptAccess;
      if (data.transcriptAccess !== "selected_users") {
        updates.transcriptAccessUserIds = [];
      }
    }
    if (data.transcriptAccessUserIds !== undefined) {
      const effectiveTransPolicy = data.transcriptAccess ?? meeting.transcriptAccess;
      updates.transcriptAccessUserIds =
        effectiveTransPolicy === "selected_users"
          ? await resolveValidEmployeeIds(data.transcriptAccessUserIds)
          : [];
    }

    let extraMatchedParticipantIds: string[] = [];
    let externalEmailsChanged = false;
    if (data.externalAttendeeEmails !== undefined) {
      const splitExt = await splitExternalAttendeeEmails(
        data.externalAttendeeEmails,
        meeting.createdById ?? auth.sub,
      );
      extraMatchedParticipantIds = splitExt.matchedUserIds;
      const oldSorted = [...(meeting.externalAttendeeEmails ?? [])].map((e) => e.toLowerCase()).sort();
      const newSorted = [...splitExt.externalEmails].sort();
      externalEmailsChanged = JSON.stringify(oldSorted) !== JSON.stringify(newSorted);
      updates.externalAttendeeEmails = splitExt.externalEmails;
    }

    let updatedMeeting = meeting;
    if (Object.keys(updates).length > 0) {
      const [row] = await db
        .update(callSessions)
        .set(updates)
        .where(eq(callSessions.id, meeting.id))
        .returning();
      if (row) {
        updatedMeeting = row;
      }
    }

    if (Object.keys(convUpdates).length > 0) {
      await db
        .update(conversations)
        .set(convUpdates)
        .where(eq(conversations.id, meeting.conversationId));
    }

    const existingParticipants = await db
      .select()
      .from(meetingParticipants)
      .where(eq(meetingParticipants.callSessionId, meeting.id));

    const affectedUserIds = new Set<string>(existingParticipants.map((p) => p.userId));
    if (meeting.createdById) affectedUserIds.add(meeting.createdById);
    affectedUserIds.add(auth.sub);

    let participantsChanged = externalEmailsChanged;
    let finalParticipantIds = new Set<string>(existingParticipants.map((p) => p.userId));

    if (data.participantIds !== undefined || extraMatchedParticipantIds.length > 0) {
      const baseIds =
        data.participantIds !== undefined
          ? await resolveValidEmployeeIds(data.participantIds)
          : existingParticipants.filter((p) => p.role !== "organizer").map((p) => p.userId);
      const validIds = Array.from(new Set([...baseIds, ...extraMatchedParticipantIds]));
      const organizerId = meeting.createdById;
      const desiredNonOrganizers = new Set(validIds.filter((uid) => uid !== organizerId));
      const existingByUserId = new Map(existingParticipants.map((p) => [p.userId, p]));

      const toRemove = existingParticipants
        .filter((p) => p.role !== "organizer" && !desiredNonOrganizers.has(p.userId))
        .map((p) => p.userId);

      if (toRemove.length > 0) {
        participantsChanged = true;
        await db
          .delete(meetingParticipants)
          .where(
            and(
              eq(meetingParticipants.callSessionId, meeting.id),
              inArray(meetingParticipants.userId, toRemove),
            ),
          );
        await db
          .delete(conversationMembers)
          .where(
            and(
              eq(conversationMembers.conversationId, meeting.conversationId),
              inArray(conversationMembers.userId, toRemove),
            ),
          );
        const io = getSocketServer();
        for (const uid of toRemove) {
          io?.in(`user:${uid}`).socketsLeave(`conversation:${meeting.conversationId}`);
          finalParticipantIds.delete(uid);
        }
      }

      const toAdd = Array.from(desiredNonOrganizers).filter((uid) => !existingByUserId.has(uid));
      if (toAdd.length > 0) {
        participantsChanged = true;
        await db
          .insert(meetingParticipants)
          .values(
            toAdd.map((uid) => ({
              callSessionId: meeting.id,
              userId: uid,
              role: "participant" as const,
              rsvpStatus: "pending" as const,
            })),
          )
          .onConflictDoNothing();

        await db
          .insert(conversationMembers)
          .values(
            toAdd.map((uid) => ({
              conversationId: meeting.conversationId,
              userId: uid,
              role: "member" as const,
            })),
          )
          .onConflictDoNothing();

        for (const uid of toAdd) {
          affectedUserIds.add(uid);
          finalParticipantIds.add(uid);
        }
      }
    }

    const oldScheduledMs = meeting.scheduledAt ? meeting.scheduledAt.getTime() : null;
    const newScheduledMs = updatedMeeting.scheduledAt ? updatedMeeting.scheduledAt.getTime() : null;
    const recurrenceChanged =
      JSON.stringify(meeting.recurrence ?? null) !==
      JSON.stringify(updatedMeeting.recurrence ?? null);
    const scheduleChanged =
      oldScheduledMs !== newScheduledMs ||
      meeting.durationMinutes !== updatedMeeting.durationMinutes ||
      meeting.timezone !== updatedMeeting.timezone ||
      recurrenceChanged;
    const contentChanged =
      meeting.title !== updatedMeeting.title ||
      (meeting.description ?? null) !== (updatedMeeting.description ?? null);

    // Если серия перестала быть повторяющейся или изменено базовое расписание серии —
    // очищаем устаревшие точечные переопределения экземпляров.
    if (
      !updatedMeeting.recurrence ||
      recurrenceChanged ||
      (meeting.recurrence && oldScheduledMs !== newScheduledMs)
    ) {
      await db
        .delete(meetingOccurrenceOverrides)
        .where(eq(meetingOccurrenceOverrides.callSessionId, meeting.id));
    }

    if (scheduleChanged) {
      const tz = normalizeTimezone(updatedMeeting.timezone);
      const whenLabel = updatedMeeting.scheduledAt
        ? `${updatedMeeting.scheduledAt.toLocaleString("ru-RU", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            timeZone: tz,
          })} (${updatedMeeting.durationMinutes} мин${
            updatedMeeting.recurrence
              ? `, ${formatRecurrenceSummary(
                  updatedMeeting.recurrence,
                  updatedMeeting.scheduledAt.toISOString(),
                )}`
              : ""
          })`
        : "без привязки к дате";
      await postSystemMessage(
        meeting.conversationId,
        `Расписание встречи изменено пользователем ${auth.displayName}: ${whenLabel}.`,
      );
    }

    emitMeetingEventToUsers(affectedUserIds, "meeting:updated", meeting.id);
    if (
      meeting.title !== updatedMeeting.title ||
      meeting.lobbyEnabled !== updatedMeeting.lobbyEnabled ||
      meeting.allowExternalGuests !== updatedMeeting.allowExternalGuests
    ) {
      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:room_updated", {
        meetingId: meeting.id,
        title: updatedMeeting.title,
        lobbyEnabled: updatedMeeting.lobbyEnabled,
        allowExternalGuests: updatedMeeting.allowExternalGuests,
        status: updatedMeeting.status,
      });
    }

    // Анти-спам политика синхронизации с Exchange:
    // - только внутренние права/лобби -> пропускаем вызов EWS (0 писем)
    // - только список участников -> SendToChangedAndSaveCopy (письма только новым/удалённым)
    // - перенос/изменение темы -> SendToAllAndSaveCopy или SendToNone по выбору организатора
    let exchangeSync: {
      synced: boolean;
      skipped?: boolean;
      sendMode?: string;
      error?: string;
    } = { synced: false, skipped: true };

    const syncUserId = meeting.createdById ?? auth.sub;
    const [existingExchangeLink] = await db
      .select({ id: exchangeMeetingLinks.id })
      .from(exchangeMeetingLinks)
      .where(
        and(
          eq(exchangeMeetingLinks.callSessionId, meeting.id),
          eq(exchangeMeetingLinks.userId, syncUserId),
        ),
      )
      .limit(1);

    if (existingExchangeLink) {
      const finalExternalEmails = Array.isArray(updatedMeeting.externalAttendeeEmails)
        ? updatedMeeting.externalAttendeeEmails
        : [];
      const hasAttendees =
        Array.from(finalParticipantIds).some((uid) => uid !== syncUserId) ||
        finalExternalEmails.length > 0;
      const resolvedSendMode = resolveAntiSpamUpdateMode({
        notifyMode: data.notifyAttendees ?? "auto",
        scheduleChanged,
        contentChanged,
        participantsChanged,
        hasAttendees,
      });

      if (resolvedSendMode === "SKIP") {
        exchangeSync = { synced: true, skipped: true, sendMode: "SKIP" };
      } else {
        const res = await pushMeetingToExchangeForUser(syncUserId, meeting.id, {
          force: true,
          sendMode: resolvedSendMode,
        }).catch((err) => ({
          synced: false,
          error: err instanceof Error ? err.message : String(err),
        }));
        exchangeSync = res;
      }
    }

    const summary = await buildMeetingSummary(updatedMeeting, auth);
    return reply.send({ meeting: summary, exchangeSync });
  });

  // Перенос или точечное изменение ОДНОГО экземпляра повторяющейся встречи
  app.patch<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/occurrences",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = updateMeetingOccurrenceSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Переносить экземпляры серии может только организатор или администратор" });
      }
      if (!meeting.scheduledAt || !meeting.recurrence || meeting.recurrence.frequency === "none") {
        return reply
          .code(400)
          .send({ error: "Встреча не является повторяющейся серией. Используйте общий перенос встречи." });
      }

      const data = parsed.data;
      const origDate = new Date(data.originalStartAt);
      if (!Number.isFinite(origDate.getTime())) {
        return reply.code(400).send({ error: "Некорректная исходная дата экземпляра" });
      }

      const newStartDate = data.newStartAt ? new Date(data.newStartAt) : null;
      if (newStartDate && !Number.isFinite(newStartDate.getTime())) {
        return reply.code(400).send({ error: "Некорректная новая дата и время встречи" });
      }

      const [existingOverride] = await db
        .select()
        .from(meetingOccurrenceOverrides)
        .where(
          and(
            eq(meetingOccurrenceOverrides.callSessionId, meeting.id),
            eq(meetingOccurrenceOverrides.originalStartAt, origDate),
          ),
        )
        .limit(1);

      const effectiveStart = newStartDate ?? existingOverride?.overrideStartAt ?? origDate;
      const effectiveDuration =
        data.durationMinutes ?? existingOverride?.overrideDurationMinutes ?? meeting.durationMinutes;
      const effectiveTitle =
        data.title !== undefined
          ? data.title
          : (existingOverride?.overrideTitle ?? null);
      const effectiveDescription =
        data.description !== undefined
          ? data.description?.trim()
            ? data.description.trim()
            : null
          : (existingOverride?.overrideDescription ?? null);

      const overrideRowValues = {
        callSessionId: meeting.id,
        originalStartAt: origDate,
        occurrenceIndex: data.occurrenceIndex,
        isCancelled: false,
        overrideStartAt: effectiveStart,
        overrideDurationMinutes: effectiveDuration,
        overrideTitle: effectiveTitle,
        overrideDescription: effectiveDescription,
        updatedAt: new Date(),
      };

      const [saved] = existingOverride
        ? await db
            .update(meetingOccurrenceOverrides)
            .set(overrideRowValues)
            .where(eq(meetingOccurrenceOverrides.id, existingOverride.id))
            .returning()
        : await db.insert(meetingOccurrenceOverrides).values(overrideRowValues).returning();

      const effEnd = new Date(effectiveStart.getTime() + Math.max(5, effectiveDuration) * 60_000);
      const tz = normalizeTimezone(meeting.timezone);
      const fmt = (d: Date) =>
        d.toLocaleString("ru-RU", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: tz,
        });

      const timeMoved =
        effectiveStart.getTime() !== origDate.getTime() ||
        effectiveDuration !== meeting.durationMinutes;

      if (timeMoved) {
        await postSystemMessage(
          meeting.conversationId,
          `Одна встреча серии от ${fmt(origDate)} перенесена на ${fmt(effectiveStart)} (${effectiveDuration} мин) пользователем ${auth.displayName}.`,
        );
      }

      const participantRows = await db
        .select({ userId: meetingParticipants.userId })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.callSessionId, meeting.id));

      const affectedUserIds = new Set<string>(participantRows.map((p) => p.userId));
      if (meeting.createdById) affectedUserIds.add(meeting.createdById);
      affectedUserIds.add(auth.sub);

      const syncUserId = meeting.createdById ?? auth.sub;
      const hasAttendees = Array.from(affectedUserIds).some((uid) => uid !== syncUserId);
      const effectiveNotifyMode: ExchangeNotifyMode = hasAttendees ? data.notifyAttendees : "none";

      const exchangeSync = await pushOccurrenceUpdateToExchange(
        syncUserId,
        meeting,
        data.occurrenceIndex,
        {
          startIso: effectiveStart.toISOString(),
          endIso: effEnd.toISOString(),
          ...(effectiveTitle !== null ? { title: effectiveTitle } : {}),
          ...(data.description !== undefined ? { description: effectiveDescription } : {}),
        },
        effectiveNotifyMode,
      ).catch((err) => ({
        synced: false,
        error: err instanceof Error ? err.message : String(err),
      }));

      emitMeetingEventToUsers(affectedUserIds, "meeting:updated", meeting.id);

      const overrideDto: MeetingOccurrenceOverrideDTO = {
        id: saved!.id,
        callSessionId: saved!.callSessionId,
        originalStartAt: saved!.originalStartAt.toISOString(),
        occurrenceIndex: saved!.occurrenceIndex,
        isCancelled: saved!.isCancelled,
        overrideStartAt: saved!.overrideStartAt ? saved!.overrideStartAt.toISOString() : null,
        overrideDurationMinutes: saved!.overrideDurationMinutes ?? null,
        overrideTitle: saved!.overrideTitle ?? null,
        overrideDescription: saved!.overrideDescription ?? null,
      };

      return reply.send({ ok: true, override: overrideDto, exchangeSync });
    },
  );

  // Отмена ОДНОГО экземпляра повторяющейся встречи (остальная серия сохраняется)
  app.delete<{
    Params: { id: string };
    Querystring: { originalStartAt?: string; occurrenceIndex?: string; notifyAttendees?: string };
  }>("/api/v1/meetings/:id/occurrences", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const candidate = {
      originalStartAt: rawBody.originalStartAt ?? request.query.originalStartAt,
      occurrenceIndex:
        rawBody.occurrenceIndex !== undefined
          ? Number(rawBody.occurrenceIndex)
          : request.query.occurrenceIndex !== undefined
            ? Number(request.query.occurrenceIndex)
            : undefined,
      notifyAttendees: rawBody.notifyAttendees ?? request.query.notifyAttendees ?? "auto",
    };

    const parsed = cancelMeetingOccurrenceSchema.safeParse(candidate);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }
    if (!isMeetingHostOrAdmin(auth, meeting)) {
      return reply
        .code(403)
        .send({ error: "Отменить встречу может только организатор или администратор" });
    }
    if (!meeting.scheduledAt || !meeting.recurrence || meeting.recurrence.frequency === "none") {
      return reply
        .code(400)
        .send({ error: "Встреча не является повторяющейся серией." });
    }

    const data = parsed.data;
    const origDate = new Date(data.originalStartAt);
    if (!Number.isFinite(origDate.getTime())) {
      return reply.code(400).send({ error: "Некорректная исходная дата экземпляра" });
    }

    const [existingOverride] = await db
      .select()
      .from(meetingOccurrenceOverrides)
      .where(
        and(
          eq(meetingOccurrenceOverrides.callSessionId, meeting.id),
          eq(meetingOccurrenceOverrides.originalStartAt, origDate),
        ),
      )
      .limit(1);

    if (existingOverride) {
      await db
        .update(meetingOccurrenceOverrides)
        .set({
          occurrenceIndex: data.occurrenceIndex,
          isCancelled: true,
          updatedAt: new Date(),
        })
        .where(eq(meetingOccurrenceOverrides.id, existingOverride.id));
    } else {
      await db.insert(meetingOccurrenceOverrides).values({
        callSessionId: meeting.id,
        originalStartAt: origDate,
        occurrenceIndex: data.occurrenceIndex,
        isCancelled: true,
      });
    }

    const tz = normalizeTimezone(meeting.timezone);
    await postSystemMessage(
      meeting.conversationId,
      `Встреча серии от ${origDate.toLocaleString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: tz,
      })} отменена пользователем ${auth.displayName}.`,
    );

    const participantRows = await db
      .select({ userId: meetingParticipants.userId })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.callSessionId, meeting.id));

    const notifyIds = new Set<string>(participantRows.map((p) => p.userId));
    if (meeting.createdById) notifyIds.add(meeting.createdById);
    notifyIds.add(auth.sub);

    const syncUserId = meeting.createdById ?? auth.sub;
    const hasAttendees = Array.from(notifyIds).some((uid) => uid !== syncUserId);
    const effectiveNotifyMode: ExchangeNotifyMode = hasAttendees ? data.notifyAttendees : "none";

    const exchangeSync = await pushOccurrenceCancelToExchange(
      syncUserId,
      meeting.id,
      data.occurrenceIndex,
      effectiveNotifyMode,
    ).catch((err) => ({
      synced: false,
      error: err instanceof Error ? err.message : String(err),
    }));

    emitMeetingEventToUsers(notifyIds, "meeting:updated", meeting.id);
    return reply.send({ ok: true, exchangeSync });
  });

  // Удаление / отмена встречи или всей серии (организатор или администратор)
  app.delete<{ Params: { id: string }; Querystring: { notify?: string } }>(
    "/api/v1/meetings/:id",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Удалить встречу может только организатор или администратор" });
      }

      const participantRows = await db
        .select({ userId: meetingParticipants.userId })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.callSessionId, meeting.id));

      const notifyIds = new Set<string>(participantRows.map((p) => p.userId));
      if (meeting.createdById) notifyIds.add(meeting.createdById);
      notifyIds.add(auth.sub);

      const parsedNotify = exchangeNotifyModeSchema.safeParse(request.query.notify);
      const hasAttendees = Array.from(notifyIds).some((uid) => uid !== auth.sub);
      const notifyMode: ExchangeNotifyMode = hasAttendees
        ? parsedNotify.success
          ? parsedNotify.data
          : "auto"
        : "none";

      const activeRecs = await db
        .select({ id: recordings.id, egressId: recordings.egressId })
        .from(recordings)
        .where(
          and(
            eq(recordings.callSessionId, meeting.id),
            inArray(recordings.status, ["starting", "active"]),
          ),
        );
      for (const rec of activeRecs) {
        await stopMeetingRecording(rec.egressId).catch(() => {});
      }

      const activeAgentRows = await db
        .select({ session: aiAgentSessions, agent: aiAgents })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            eq(aiAgentSessions.callSessionId, meeting.id),
            inArray(aiAgentSessions.status, [
              "requested",
              "joining",
              "listening",
              "thinking",
              "waiting_for_silence",
              "speaking",
              "summarizing",
            ]),
          ),
        );
      for (const row of activeAgentRows) {
        drainPendingNormalBatch(row.session.id);
        await removeLivekitParticipant(meeting.livekitRoomName, row.session.livekitIdentity).catch(() => {});
        await enqueueAndDispatchAgentWebhook({
          agentId: row.agent.id,
          callSessionId: null,
          pathSuffix: "/events",
          dedupeKey: `agent.session.terminated:${row.session.id}`,
          payload: {
            event: "agent.session.terminated",
            timestamp: new Date().toISOString(),
            sessionId: row.session.id,
            meetingId: meeting.id,
            conversationId: meeting.conversationId,
            reason: "meeting_ended",
          },
        }).catch(() => {});
      }

      await deleteMeetingFromExchangeForAllLinks(meeting.id, notifyMode);
      await db.delete(conversations).where(eq(conversations.id, meeting.conversationId));

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "meeting.deleted",
        targetType: "meeting",
        targetId: meeting.id,
        summary: `Удалена встреча «${meeting.title}»`,
        ipAddress: request.ip,
      });

      emitMeetingEventToUsers(notifyIds, "meeting:deleted", meeting.id);
      return reply.send({ ok: true, id: meeting.id });
    },
  );

  // Обновление RSVP-статуса участника встречи
  app.patch<{ Params: { id: string } }>("/api/v1/meetings/:id/rsvp", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const parsed = updateMeetingRsvpSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const [existing] = await db
      .select()
      .from(meetingParticipants)
      .where(
        and(
          eq(meetingParticipants.callSessionId, meeting.id),
          eq(meetingParticipants.userId, auth.sub),
        ),
      )
      .limit(1);

    if (existing) {
      await db
        .update(meetingParticipants)
        .set({ rsvpStatus: parsed.data.status })
        .where(eq(meetingParticipants.id, existing.id));
    } else if (meeting.createdById === auth.sub || auth.role === "admin") {
      await db
        .insert(meetingParticipants)
        .values({
          callSessionId: meeting.id,
          userId: auth.sub,
          role: meeting.createdById === auth.sub ? "organizer" : "participant",
          rsvpStatus: parsed.data.status,
        })
        .onConflictDoNothing();

      await db
        .insert(conversationMembers)
        .values({
          conversationId: meeting.conversationId,
          userId: auth.sub,
          role: "member",
        })
        .onConflictDoNothing();
    } else {
      return reply.code(403).send({ error: "Вы не приглашены на эту встречу" });
    }

    const allParticipants = await db
      .select({ userId: meetingParticipants.userId })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.callSessionId, meeting.id));

    emitMeetingEventToUsers(
      [...allParticipants.map((p) => p.userId), ...(meeting.createdById ? [meeting.createdById] : [])],
      "meeting:updated",
      meeting.id,
    );

    const summary = await buildMeetingSummary(meeting, auth);
    return reply.send({ meeting: summary });
  });

  // Публичная информация о встрече для экрана входа внешнего гостя
  app.get<{ Params: { slug: string } }>("/api/v1/meetings/slug/:slug", async (request, reply) => {
    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.inviteSlug, request.params.slug), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    return reply.send({
      meeting: {
        id: meeting.id,
        title: meeting.title,
        description: meeting.description ?? null,
        inviteSlug: meeting.inviteSlug,
        allowExternalGuests: meeting.allowExternalGuests,
        lobbyEnabled: meeting.lobbyEnabled,
        status: meeting.status,
        scheduledAt: meeting.scheduledAt ? meeting.scheduledAt.toISOString() : null,
        durationMinutes: meeting.durationMinutes,
        timezone: meeting.timezone,
      },
    });
  });

  // Вход авторизованного сотрудника во встречу
  app.post<{ Params: { id: string } }>("/api/v1/meetings/:id/join", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }
    if (meeting.status === "ended") {
      return reply.code(409).send({ error: "Встреча уже завершена" });
    }

    await Promise.all([
      db
        .insert(conversationMembers)
        .values({
          conversationId: meeting.conversationId,
          userId: auth.sub,
          role: "member",
        })
        .onConflictDoNothing(),
      db
        .insert(meetingParticipants)
        .values({
          callSessionId: meeting.id,
          userId: auth.sub,
          role: meeting.createdById === auth.sub ? "organizer" : "participant",
          rsvpStatus: "accepted",
        })
        .onConflictDoNothing(),
    ]);
    emitMeetingEventToUsers([auth.sub], "meeting:updated", meeting.id);

    const identity = `user:${auth.sub}`;
    const lkToken = await createLivekitParticipantToken({
      roomName: meeting.livekitRoomName,
      identity,
      name: auth.displayName,
      isExternal: false,
    });

    const summary = await buildMeetingSummary(meeting, auth);
    const chatToken = extractBearerToken(request.headers.authorization)!;

    const response: JoinMeetingResponse = {
      meeting: summary,
      livekit: {
        url: env.LIVEKIT_PUBLIC_URL,
        roomName: meeting.livekitRoomName,
        token: lkToken,
      },
      chatToken,
      participant: {
        identity,
        displayName: auth.displayName,
        isExternal: false,
      },
    };

    return reply.send(response);
  });

  // Бесшовное переподключение уже допущенного внешнего гостя (обновление LiveKit-токена без повторного лобби)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/rejoin-guest",
    async (request, reply) => {
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const rawToken = extractBearerToken(request.headers.authorization);
      if (!rawToken) {
        return reply.code(401).send({ error: "Требуется токен гостя" });
      }

      const auth = await verifyAuthToken(rawToken);
      if (!auth || auth.kind !== "guest") {
        return reply.code(401).send({ error: "Недействительный токен гостя" });
      }
      if (auth.meetingId !== request.params.id) {
        return reply.code(403).send({ error: "Нет доступа к этой встрече" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (meeting.conversationId !== auth.conversationId) {
        return reply.code(403).send({ error: "Нет доступа к этой встрече" });
      }
      if (meeting.status === "ended") {
        return reply.code(409).send({ error: "Встреча уже завершена" });
      }

      const response = await issueGuestJoinSession(meeting, auth.displayName, auth.sub);
      return reply.send(response);
    },
  );

  // Вход внешнего гостя по ссылке без регистрации
  app.post<{ Params: { slug: string } }>(
    "/api/v1/meetings/slug/:slug/join-guest",
    async (request, reply) => {
      const parsed = joinGuestSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Укажите имя для входа во встречу" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.inviteSlug, request.params.slug), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (meeting.status === "ended") {
        return reply.code(409).send({ error: "Встреча уже завершена" });
      }

      if (!meeting.allowExternalGuests) {
        return reply
          .code(403)
          .send({ error: "Подключение внешних участников отключено организатором встречи" });
      }

      if (!meeting.lobbyEnabled) {
        const response = await issueGuestJoinSession(meeting, parsed.data.displayName);
        return reply.send(response);
      }

      const waitingToken = randomBytes(24).toString("hex");
      const [reqRow] = await db
        .insert(lobbyRequests)
        .values({
          callSessionId: meeting.id,
          displayName: parsed.data.displayName,
          waitingTokenHash: hashWaitingToken(waitingToken),
          status: "waiting",
        })
        .returning();

      const dto: LobbyRequestDTO = {
        id: reqRow!.id,
        meetingId: meeting.id,
        displayName: reqRow!.displayName,
        status: "waiting",
        createdAt: reqRow!.createdAt.toISOString(),
      };

      getSocketServer()
        ?.to(`meeting-host:${meeting.id}`)
        .emit("meeting:lobby_request", dto);

      const waitingResponse: LobbyWaitingResponse = {
        waiting: true,
        requestId: reqRow!.id,
        waitingToken,
        meeting: {
          id: meeting.id,
          title: meeting.title,
          inviteSlug: meeting.inviteSlug,
          lobbyEnabled: true,
        },
      };

      return reply.code(202).send(waitingResponse);
    },
  );

  // Список ожидающих в комнате ожидания (Lobby)
  app.get<{ Params: { id: string } }>("/api/v1/meetings/:id/lobby", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }
    if (!isMeetingHostOrAdmin(auth, meeting)) {
      return reply
        .code(403)
        .send({ error: "Управление комнатой ожидания доступно только организатору" });
    }

    const rows = await db
      .select()
      .from(lobbyRequests)
      .where(and(eq(lobbyRequests.callSessionId, meeting.id), eq(lobbyRequests.status, "waiting")))
      .orderBy(asc(lobbyRequests.createdAt));

    const requests: LobbyRequestDTO[] = rows.map((r) => ({
      id: r.id,
      meetingId: meeting.id,
      displayName: r.displayName,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
    }));

    return reply.send({ requests });
  });

  // Допуск гостя из комнаты ожидания
  app.post<{ Params: { id: string; requestId: string } }>(
    "/api/v1/meetings/:id/lobby/:requestId/admit",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id) || !isValidUuid(request.params.requestId)) {
        return reply.code(404).send({ error: "Запрос или встреча не найдены" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Управление комнатой ожидания доступно только организатору" });
      }

      const guestIdentity = `guest:${randomBytes(6).toString("hex")}`;
      const [row] = await db
        .update(lobbyRequests)
        .set({
          status: "admitted",
          guestIdentity,
          resolvedAt: new Date(),
        })
        .where(
          and(
            eq(lobbyRequests.id, request.params.requestId),
            eq(lobbyRequests.callSessionId, meeting.id),
            eq(lobbyRequests.status, "waiting"),
          ),
        )
        .returning();

      if (!row) {
        return reply.code(404).send({ error: "Запрос в комнате ожидания не найден или уже обработан" });
      }

      const session = await issueGuestJoinSession(meeting, row.displayName, row.guestIdentity ?? guestIdentity);

      const io = getSocketServer();
      io?.to(`lobby:${row.id}`).emit("lobby:admitted", session);
      io?.to(`meeting-host:${meeting.id}`)
        .emit("meeting:lobby_resolved", {
          meetingId: meeting.id,
          requestId: row.id,
          status: "admitted",
        });

      await postSystemMessage(
        meeting.conversationId,
        `${auth.displayName} допустил(а) гостя «${row.displayName}» из комнаты ожидания.`,
      );

      return reply.send({ ok: true, requestId: row.id });
    },
  );

  // Отклонение гостя в комнате ожидания
  app.post<{ Params: { id: string; requestId: string } }>(
    "/api/v1/meetings/:id/lobby/:requestId/reject",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id) || !isValidUuid(request.params.requestId)) {
        return reply.code(404).send({ error: "Запрос или встреча не найдены" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Управление комнатой ожидания доступно только организатору" });
      }

      const [row] = await db
        .update(lobbyRequests)
        .set({
          status: "rejected",
          resolvedAt: new Date(),
        })
        .where(
          and(
            eq(lobbyRequests.id, request.params.requestId),
            eq(lobbyRequests.callSessionId, meeting.id),
            eq(lobbyRequests.status, "waiting"),
          ),
        )
        .returning();

      if (!row) {
        return reply.code(404).send({ error: "Запрос в комнате ожидания не найден или уже обработан" });
      }

      const io = getSocketServer();
      io?.to(`lobby:${row.id}`).emit("lobby:rejected", {
        requestId: row.id,
        reason: "Организатор отклонил запрос на вход во встречу",
      });
      io?.to(`meeting-host:${meeting.id}`)
        .emit("meeting:lobby_resolved", {
          meetingId: meeting.id,
          requestId: row.id,
          status: "rejected",
        });

      return reply.send({ ok: true });
    },
  );

  // Проверка статуса запроса гостя в комнате ожидания (fallback polling)
  app.get<{
    Params: { slug: string; requestId: string };
    Querystring: { waitingToken?: string };
  }>("/api/v1/meetings/slug/:slug/lobby/:requestId/status", async (request, reply) => {
    const waitingToken = request.query.waitingToken;
    if (!waitingToken || !isValidUuid(request.params.requestId)) {
      return reply.code(401).send({ error: "Неверный токен ожидания" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.inviteSlug, request.params.slug), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(401).send({ error: "Неверный токен ожидания" });
    }

    const [row] = await db
      .select()
      .from(lobbyRequests)
      .where(
        and(
          eq(lobbyRequests.id, request.params.requestId),
          eq(lobbyRequests.callSessionId, meeting.id),
        ),
      )
      .limit(1);

    if (!row || !verifyWaitingTokenHash(waitingToken, row.waitingTokenHash)) {
      return reply.code(401).send({ error: "Неверный токен ожидания" });
    }

    if (row.status === "waiting") {
      if (!meeting.allowExternalGuests || meeting.status === "ended") {
        return reply.send({
          status: "rejected",
          reason: "Вход внешних гостей в эту встречу закрыт",
        });
      }
      return reply.send({ status: "waiting" });
    }

    if (row.status === "rejected" || !meeting.allowExternalGuests || meeting.status === "ended") {
      return reply.send({
        status: "rejected",
        reason: "Организатор отклонил запрос или вход во встречу закрыт",
      });
    }

    if (row.resolvedAt && Date.now() - row.resolvedAt.getTime() > 10 * 60_000) {
      return reply.send({
        status: "rejected",
        reason: "Срок действия приглашения в комнату ожидания истёк. Запросите вход заново.",
      });
    }

    const session = await issueGuestJoinSession(
      meeting,
      row.displayName,
      row.guestIdentity ?? undefined,
    );
    return reply.send({ status: "admitted", session });
  });

  // Список записей встречи (с проверкой политики recordingAccess)
  app.get<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/recordings",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const allowed = await canUserAccessMeetingArtifact(auth, meeting, "recording");
      if (!allowed) {
        return reply.code(403).send({
          error: "Доступ к записям этой встречи ограничен настройками организатора",
        });
      }

      const rows = await db
        .select()
        .from(recordings)
        .where(eq(recordings.callSessionId, meeting.id))
        .orderBy(desc(recordings.createdAt));

      const list: RecordingDTO[] = rows.map((r) => ({
        id: r.id,
        callSessionId: r.callSessionId,
        mode: r.mode,
        status: r.status,
        s3Key: r.s3Key,
        durationSec: r.durationSec,
        createdAt: r.createdAt.toISOString(),
        completedAt: r.completedAt?.toISOString() ?? null,
        streamUrl: `/api/v1/recordings/${r.id}/stream`,
      }));

      return reply.send({ recordings: list });
    },
  );

  // Список транскрибаций и ИИ-итогов встречи (с проверкой политики transcriptAccess)
  app.get<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/transcripts",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const allowed = await canUserAccessMeetingArtifact(auth, meeting, "transcript");
      if (!allowed) {
        return reply.code(403).send({
          error: "Доступ к транскрибации этой встречи ограничен настройками организатора",
        });
      }

      const rows = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, meeting.conversationId),
            eq(messages.type, "ai_summary"),
          ),
        )
        .orderBy(asc(messages.createdAt));

      const transcripts: ChatMessageDTO[] = rows.map((row) => ({
        id: row.id,
        conversationId: row.conversationId,
        senderId: row.senderId,
        senderName: row.senderName,
        senderRole: row.senderRole,
        type: row.type,
        content: row.content,
        replyToId: row.replyToId,
        pinnedAt: row.pinnedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      }));

      return reply.send({ transcripts });
    },
  );

  // Стриминг и скачивание записи встречи (с поддержкой Range-запросов и проверкой recordingAccess)
  app.get<{
    Params: { id: string };
    Querystring: { token?: string; download?: string };
  }>("/api/v1/recordings/:id/stream", async (request, reply) => {
    const rawToken =
      extractBearerToken(request.headers.authorization) ??
      (typeof request.query.token === "string" ? request.query.token : null);

    if (!rawToken) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const auth = await verifyAuthToken(rawToken);
    if (!auth) {
      return reply.code(401).send({ error: "Invalid token" });
    }
    if (auth.kind !== "user" || auth.role === "guest") {
      return reply.code(403).send({ error: "Доступ к записям разрешен только сотрудникам" });
    }
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Запись не найдена" });
    }

    const [rec] = await db
      .select()
      .from(recordings)
      .where(eq(recordings.id, request.params.id))
      .limit(1);

    if (!rec) {
      return reply.code(404).send({ error: "Запись не найдена" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.id, rec.callSessionId))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Запись не найдена" });
    }
    const allowed = await canUserAccessMeetingArtifact(auth, meeting, "recording");
    if (!allowed) {
      return reply.code(403).send({
        error: "Доступ к записям этой встречи ограничен настройками организатора",
      });
    }

    const isAudioOnly = rec.mode === "audio_only" || rec.s3Key.endsWith(".mp3") || rec.s3Key.endsWith(".ogg");
    const ext = rec.s3Key.endsWith(".ogg") ? "ogg" : isAudioOnly ? "mp3" : "mp4";
    const fallbackContentType =
      ext === "ogg" ? "audio/ogg" : ext === "mp3" ? "audio/mpeg" : "video/mp4";

    return streamS3ToFastifyReply({
      key: rec.s3Key,
      request,
      reply,
      fallbackContentType,
      fileName: `recording-${rec.id}.${ext}`,
      download: request.query.download === "1",
    });
  });

  // Модерация встречи (выключить микрофон всем / участнику, удалить участника)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/moderate",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = moderateMeetingSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply.code(403).send({ error: "Модерация доступна только организатору встречи" });
      }

      if (parsed.data.action === "mute_all") {
        const mutedCount = await muteAllLivekitAudio(meeting.livekitRoomName, `user:${auth.sub}`);
        return reply.send({ ok: true, mutedCount });
      }

      if (!parsed.data.identity) {
        return reply.code(400).send({ error: "Не указан identity участника" });
      }

      if (parsed.data.action === "mute_participant") {
        await muteLivekitParticipantAudio(meeting.livekitRoomName, parsed.data.identity);
        return reply.send({ ok: true });
      }

      await removeLivekitParticipant(meeting.livekitRoomName, parsed.data.identity);
      return reply.send({ ok: true });
    },
  );

  // Запуск серверной записи встречи (LiveKit Egress -> MinIO S3)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/recording/start",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply.code(403).send({ error: "Запуск записи доступен только организатору" });
      }

      const [existingActiveRec] = await db
        .select({ id: recordings.id })
        .from(recordings)
        .where(
          and(
            eq(recordings.callSessionId, meeting.id),
            inArray(recordings.status, ["starting", "active"]),
          ),
        )
        .limit(1);

      if (existingActiveRec) {
        return reply.code(409).send({ error: "Запись этой встречи уже идёт" });
      }

      const parsedBody = startRecordingSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send({ error: "Некорректный режим записи", details: parsedBody.error.flatten() });
      }

      const mode: RecordingMode = parsedBody.data.mode ?? meeting.recordingMode ?? "audio_video";
      const quotaCheck = await checkRecordingQuota({ userId: auth.sub, mode });
      if (!quotaCheck.ok) {
        return reply.code(quotaCheck.status).send({ error: quotaCheck.error });
      }

      const ext = mode === "audio_only" ? "mp3" : "mp4";
      const s3Key = `recordings/${meeting.id}/${Date.now()}.${ext}`;
      try {
        const { egressId } = await startMeetingRecording({
          roomName: meeting.livekitRoomName,
          s3Key,
          mode,
        });

        const [rec] = await db
          .insert(recordings)
          .values({
            callSessionId: meeting.id,
            egressId,
            mode,
            status: "active",
            s3Key,
            startedById: auth.sub,
          })
          .returning();

        getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:recording", {
          meetingId: meeting.id,
          recordingId: rec!.id,
          mode,
          status: "active",
        });

        const modeLabel = mode === "audio_only" ? "только звук" : "видео + звук";
        await postSystemMessage(
          meeting.conversationId,
          `Запись встречи (${modeLabel}) запущена (${auth.displayName}).`,
        );

        void recordAuditLog({
          actorId: auth.sub,
          actorName: auth.displayName,
          actorRole: auth.role,
          action: "meeting.recording_started",
          targetType: "recording",
          targetId: rec!.id,
          summary: `Запущена запись (${modeLabel}) встречи «${meeting.title}»`,
          metadata: { meetingId: meeting.id, mode, s3Key },
          ipAddress: request.ip,
        });

        return reply.code(201).send({ recording: rec });
      } catch (err) {
        return reply.code(502).send({
          error:
            "Не удалось запустить LiveKit Egress. Убедитесь, что профиль записи запущен (pnpm infra:up:recording).",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // Остановка записи
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/recording/stop",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);

      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply.code(403).send({ error: "Остановка записи доступна только организатору" });
      }

      const [activeRec] = await db
        .select()
        .from(recordings)
        .where(
          and(
            eq(recordings.callSessionId, meeting.id),
            inArray(recordings.status, ["starting", "active"]),
          ),
        )
        .orderBy(desc(recordings.createdAt))
        .limit(1);

      if (!activeRec) {
        return reply.code(404).send({ error: "Активная запись не найдена" });
      }

      const finalized = await stopAndFinalizeRecording({
        meeting,
        recording: activeRec,
        immediateSystemMessage: `Запись остановлена (${auth.displayName}). Файл сохранен в S3: ${activeRec.s3Key}`,
        stoppingSystemMessage: `Остановка записи (${auth.displayName}). Файл сохраняется в S3…`,
      });

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "meeting.recording_stopped",
        targetType: "recording",
        targetId: activeRec.id,
        summary: `Остановлена запись встречи «${meeting.title}»`,
        metadata: {
          meetingId: meeting.id,
          durationSec: finalized.durationSec,
          sizeBytes: finalized.sizeBytes,
          recordingStatus: finalized.status,
          s3Key: activeRec.s3Key,
        },
        ipAddress: request.ip,
      });

      return reply.send({ ok: true, recordingId: activeRec.id, status: finalized.status });
    },
  );

  // Приглашение внешнего ИИ-агента во встречу через AI Agent Connector v1
  app.post<{ Params: { id: string; agentId: string } }>(
    "/api/v1/meetings/:id/agents/:agentId/invite",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id) || !isValidUuid(request.params.agentId)) {
        return reply.code(404).send({ error: "Встреча или агент не найдены" });
      }

      const parsed = inviteAgentSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid invite options" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Встреча не найдена" });
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Подключение ИИ-агента доступно только организатору" });
      }

      const [agent] = await db
        .select()
        .from(aiAgents)
        .where(eq(aiAgents.id, request.params.agentId))
        .limit(1);
      if (!agent || !agent.enabled) {
        return reply.code(404).send({ error: "ИИ-агент не найден или отключен" });
      }

      const mode = parsed.data.mode ?? agent.defaultMode;
      const livekitIdentity = `agent:${agent.slug}:${randomBytes(3).toString("hex")}`;

      const [session] = await db
        .insert(aiAgentSessions)
        .values({
          agentId: agent.id,
          callSessionId: meeting.id,
          mode,
          status: "requested",
          livekitIdentity,
        })
        .returning();

      const canPublish = mode === "active_voice" && agent.capabilities.includes("voice_speak");

      const lkToken = await createLivekitParticipantToken({
        roomName: meeting.livekitRoomName,
        identity: livekitIdentity,
        name: agent.displayName,
        isExternal: false,
        isAiAgent: true,
        canSubscribe: agent.capabilities.includes("voice_listen"),
        canPublish,
      });

      const connectorToken = await signConnectorToken({
        sessionId: session!.id,
        agentId: agent.id,
        agentName: agent.displayName,
        conversationId: meeting.conversationId,
        capabilities: agent.capabilities,
      });

      const dispatch = await enqueueAndDispatchAgentWebhook({
        agentId: agent.id,
        callSessionId: meeting.id,
        pathSuffix: "/sessions",
        maxAttempts: 2,
        payload: {
          event: "agent.session.requested",
          timestamp: new Date().toISOString(),
          sessionId: session!.id,
          meetingId: meeting.id,
          conversationId: meeting.conversationId,
          mode,
          livekit: {
            url: env.LIVEKIT_PUBLIC_URL,
            roomName: meeting.livekitRoomName,
            token: lkToken,
            identity: livekitIdentity,
          },
          api: {
            baseUrl: `${env.API_PUBLIC_URL}/api/v1/connector`,
            bearerToken: connectorToken,
          },
        },
      });

      if (!dispatch.ok) {
        await db
          .update(aiAgentSessions)
          .set({ status: "error", endedAt: new Date() })
          .where(eq(aiAgentSessions.id, session!.id));

        return reply.code(502).send({
          error: `Внешний сервис ИИ-агента недоступен (${dispatch.error ?? dispatch.status})`,
        });
      }

      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
        meetingId: meeting.id,
        sessionId: session!.id,
        agentId: agent.id,
        displayName: agent.displayName,
        mode,
        status: "requested",
      });

      await postSystemMessage(
        meeting.conversationId,
        `${auth.displayName} подключил(а) ИИ-агента «${agent.displayName}» (режим: ${mode}).`,
      );

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "meeting.agent_invited",
        targetType: "meeting",
        targetId: meeting.id,
        summary: `Подключен ИИ-агент «${agent.displayName}» к встрече «${meeting.title}»`,
        metadata: { agentId: agent.id, sessionId: session!.id, mode },
        ipAddress: request.ip,
      });

      return reply.code(201).send({ session });
    },
  );

  // Отключение ИИ-агента от встречи
  app.delete<{ Params: { id: string; sessionId: string } }>(
    "/api/v1/meetings/:id/agents/:sessionId",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id) || !isValidUuid(request.params.sessionId)) {
        return reply.code(404).send({ error: "Сессия ИИ-агента не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Встреча не найдена" });
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Отключение ИИ-агента доступно только организатору" });
      }

      const [sessionRow] = await db
        .select({
          session: aiAgentSessions,
          agent: aiAgents,
        })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            eq(aiAgentSessions.id, request.params.sessionId),
            eq(aiAgentSessions.callSessionId, meeting.id),
          ),
        )
        .limit(1);

      if (!sessionRow) {
        return reply.code(404).send({ error: "Сессия ИИ-агента не найдена" });
      }

      drainPendingNormalBatch(sessionRow.session.id);
      await removeLivekitParticipant(meeting.livekitRoomName, sessionRow.session.livekitIdentity);

      await db
        .update(aiAgentSessions)
        .set({ status: "disconnected", endedAt: new Date() })
        .where(eq(aiAgentSessions.id, sessionRow.session.id));

      await enqueueAndDispatchAgentWebhook({
        agentId: sessionRow.agent.id,
        callSessionId: meeting.id,
        pathSuffix: "/events",
        dedupeKey: `agent.session.terminated:${sessionRow.session.id}`,
        payload: {
          event: "agent.session.terminated",
          timestamp: new Date().toISOString(),
          sessionId: sessionRow.session.id,
          meetingId: meeting.id,
          conversationId: meeting.conversationId,
          reason: "host_removed",
        },
      });

      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
        meetingId: meeting.id,
        sessionId: sessionRow.session.id,
        agentId: sessionRow.agent.id,
        displayName: sessionRow.agent.displayName,
        mode: sessionRow.session.mode,
        status: "disconnected",
      });

      await postSystemMessage(
        meeting.conversationId,
        `${auth.displayName} отключил(а) ИИ-агента «${sessionRow.agent.displayName}».`,
      );

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "meeting.agent_removed",
        targetType: "meeting",
        targetId: meeting.id,
        summary: `Отключен ИИ-агент «${sessionRow.agent.displayName}» от встречи «${meeting.title}»`,
        metadata: { agentId: sessionRow.agent.id, sessionId: sessionRow.session.id },
        ipAddress: request.ip,
      });

      return reply.send({ ok: true });
    },
  );

  // Завершение встречи организатором / администратором (триггерит post-meeting webhook call.ended)
  app.post<{ Params: { id: string } }>("/api/v1/meetings/:id/end", async (request, reply) => {
    const auth = await requireEmployee(request, reply);
    if (!auth) return;
    if (!isValidUuid(request.params.id)) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(and(eq(callSessions.id, request.params.id), eq(callSessions.kind, "meeting")))
      .limit(1);

    if (!meeting) {
      return reply.code(404).send({ error: "Встреча не найдена" });
    }
    if (!isMeetingHostOrAdmin(auth, meeting)) {
      return reply.code(403).send({ error: "Завершить встречу может только организатор или администратор" });
    }

    const endedAt = new Date();
    const [updatedMeeting] = await db
      .update(callSessions)
      .set({ status: "ended", endedAt })
      .where(eq(callSessions.id, meeting.id))
      .returning();

    await cancelAllRingingInvitesForCall(meeting);

    // Закрываем активные агентские сессии
    const activeSessions = await db
      .select({
        session: aiAgentSessions,
        agent: aiAgents,
      })
      .from(aiAgentSessions)
      .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
      .where(
        and(
          eq(aiAgentSessions.callSessionId, meeting.id),
          ne(aiAgentSessions.status, "disconnected"),
        ),
      );

    for (const row of activeSessions) {
      try {
        await removeLivekitParticipant(meeting.livekitRoomName, row.session.livekitIdentity);
      } catch {
        // Ignore if already disconnected
      }
      await db
        .update(aiAgentSessions)
        .set({ status: "disconnected", endedAt })
        .where(eq(aiAgentSessions.id, row.session.id));

      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
        meetingId: meeting.id,
        sessionId: row.session.id,
        agentId: row.agent.id,
        displayName: row.agent.displayName,
        mode: row.session.mode,
        status: "disconnected",
      });
    }

    // Останавливаем активную запись, если она шла
    const [activeRec] = await db
      .select()
      .from(recordings)
      .where(
        and(
          eq(recordings.callSessionId, meeting.id),
          inArray(recordings.status, ["starting", "active"]),
        ),
      )
      .limit(1);

    if (activeRec) {
      await stopAndFinalizeRecording({
        meeting: updatedMeeting ?? meeting,
        recording: activeRec,
        stoppedAt: endedAt,
      });
    }

    const webhooksDispatched = await dispatchCallEndedWebhooks(
      updatedMeeting ?? meeting,
      "host_ended",
    );

    await postSystemMessage(
      meeting.conversationId,
      `Встреча завершена (${auth.displayName}).`,
    );

    void recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "meeting.ended",
      targetType: "meeting",
      targetId: meeting.id,
      summary: `Завершена встреча «${meeting.title}»`,
      metadata: { webhooksDispatched },
      ipAddress: request.ip,
    });

    return reply.send({
      ok: true,
      status: "ended",
      endedAt: endedAt.toISOString(),
      webhooksDispatched,
    });
  });

  // --- Phase 4: Клиентский VAD → Серверный STT, Floor Control и управление «Плюшкиным» ---

  async function persistAndDispatchTranscriptUtterance(params: {
    auth: Extract<AnyAuthToken, { kind: "user" | "guest" }>;
    meeting: typeof callSessions.$inferSelect;
    text: string;
    source: TranscriptSource;
    language: string;
    isFinal: boolean;
    confidence: number | null;
    startedAt: Date;
    endedAt: Date;
    forceDirect?: boolean;
  }): Promise<TranscriptUtteranceDTO> {
    const { auth, meeting } = params;
    const aiCfg = await getPublicAiConfig();
    const correctedText = applyGlossaryToTranscript(params.text, aiCfg.glossary);
    const wakeMatch = detectWakeWord(correctedText, aiCfg.wakeWords);
    const wakeWordDetected = Boolean(params.forceDirect || wakeMatch.matched);
    const wakeCommand = wakeMatch.matched
      ? wakeMatch.command
      : params.forceDirect
        ? correctedText.trim()
        : null;

    const speakerIdentity = auth.kind === "user" ? `user:${auth.sub}` : auth.sub;
    const speakerTier = await resolveSpeakerTierForMeeting(auth, meeting);

    const [inserted] = await db
      .insert(meetingTranscriptSegments)
      .values({
        callSessionId: meeting.id,
        speakerUserId: auth.kind === "user" ? auth.sub : null,
        speakerIdentity,
        speakerName: auth.displayName,
        text: correctedText,
        source: params.source,
        language: params.language,
        isFinal: params.isFinal,
        confidence:
          typeof params.confidence === "number" ? Math.round(params.confidence * 10000) : null,
        wakeWordDetected,
        wakeCommand,
        startedAt: params.startedAt,
        endedAt: params.endedAt,
      })
      .returning();

    const dto: TranscriptUtteranceDTO = {
      id: inserted!.id,
      meetingId: meeting.id,
      conversationId: meeting.conversationId,
      speakerId: inserted!.speakerUserId,
      speakerIdentity: inserted!.speakerIdentity,
      speakerName: inserted!.speakerName,
      speakerTier,
      text: inserted!.text,
      isFinal: inserted!.isFinal,
      source: inserted!.source,
      language: inserted!.language,
      confidence: inserted!.confidence !== null ? inserted!.confidence / 10000 : null,
      wakeWordDetected: inserted!.wakeWordDetected,
      wakeCommand: inserted!.wakeCommand,
      startedAt: inserted!.startedAt.toISOString(),
      endedAt: inserted!.endedAt.toISOString(),
      createdAt: inserted!.createdAt.toISOString(),
    };

    // Транслируем живой сегмент участникам комнаты
    getSocketServer()
      ?.to(`conversation:${meeting.conversationId}`)
      .emit("meeting:transcript_segment", dto);

    // Доставка текста активному ИИ-агенту
    const activeSessions = await db
      .select({
        session: aiAgentSessions,
        agent: aiAgents,
      })
      .from(aiAgentSessions)
      .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
      .where(
        and(
          eq(aiAgentSessions.callSessionId, meeting.id),
          ne(aiAgentSessions.status, "disconnected"),
          ne(aiAgentSessions.status, "error"),
        ),
      );

    // Доставка текста активному ИИ-агенту:
    // Приоритет 1 (имя бота / forceDirect / активное окно уточнения) — немедленно (с прикреплением буфера обычных реплик).
    // Обычные реплики для Плюшкина — батчем без спама вебхуками (обрабатываются только через Heartbeat).
    if (wakeWordDetected) {
      markMeetingDirectFollowUpWindow(meeting.id, 11_000);
    }
    const inFollowUpWindow = !wakeWordDetected && isMeetingInDirectFollowUpWindow(meeting.id);

    for (const row of activeSessions) {
      const isDirectOrFollowUp = wakeWordDetected || inFollowUpWindow;
      const shouldBatchNormal = row.agent.slug === "plushkin" && !isDirectOrFollowUp;

      if (shouldBatchNormal) {
        enqueueNormalUtteranceForBatch({
          webhookUrl: row.agent.webhookUrl,
          webhookSecret: row.agent.webhookSecret,
          sessionId: row.session.id,
          meetingId: meeting.id,
          conversationId: meeting.conversationId,
          utterance: dto,
        });
        continue;
      }

      const bufferedContext = drainPendingNormalBatch(row.session.id);
      void sendAgentWebhook({
        webhookUrl: row.agent.webhookUrl,
        webhookSecret: row.agent.webhookSecret,
        pathSuffix: "/events",
        payload: {
          event: "transcript.utterance",
          timestamp: new Date().toISOString(),
          sessionId: row.session.id,
          meetingId: meeting.id,
          conversationId: meeting.conversationId,
          priority: isDirectOrFollowUp ? "direct" : "normal",
          speakerTier,
          utterance: dto,
          ...(bufferedContext.length > 0 ? { contextUtterances: bufferedContext } : {}),
        },
      }).catch(() => {});
    }

    return dto;
  }

  // Приём распознанной или ручной реплики от участника встречи (employee или guest)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/transcript/utterances",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || (auth.kind !== "user" && auth.kind !== "guest")) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = submitTranscriptUtteranceSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.id))
        .limit(1);
      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      if (auth.kind === "guest") {
        if (auth.meetingId !== meeting.id) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      } else {
        const canAccess = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
        if (!canAccess) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      }

      const dto = await persistAndDispatchTranscriptUtterance({
        auth,
        meeting,
        text: parsed.data.text,
        source: parsed.data.source,
        language: parsed.data.language,
        isFinal: parsed.data.isFinal,
        confidence: parsed.data.confidence ?? null,
        startedAt: parsed.data.startedAt ? new Date(parsed.data.startedAt) : new Date(),
        endedAt: parsed.data.endedAt ? new Date(parsed.data.endedAt) : new Date(),
        forceDirect: parsed.data.forceDirect,
      });

      return reply.code(201).send({ utterance: dto });
    },
  );

  // Приём короткого VAD-аудиофрагмента от клиента (Web/Desktop/Mobile) → Серверный STT (GigaAM ONNX / Whisper API)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/transcript/audio-chunk",
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || (auth.kind !== "user" && auth.kind !== "guest")) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = submitTranscriptAudioChunkSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.id))
        .limit(1);
      if (!meeting) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      if (auth.kind === "guest") {
        if (auth.meetingId !== meeting.id) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      } else {
        const canAccess = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
        if (!canAccess) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      }

      const rateLimitKey = auth.kind === "user" ? `user:${auth.sub}` : `guest:${auth.sub}`;
      const rateCheck = checkAudioChunkRateLimit(rateLimitKey);
      if (!rateCheck.allowed) {
        reply.header("Retry-After", String(rateCheck.retryAfterSec));
        return reply.code(429).send({
          error: "Слишком много аудиофрагментов. Повторите через несколько секунд.",
          retryAfterSec: rateCheck.retryAfterSec,
        });
      }

      const ctrl = await resolvePlushkinControl();
      if (!ctrl) {
        return reply.code(502).send({
          error: "Сервис серверного STT («Плюшкин») не зарегистрирован",
        });
      }

      let sttRes: {
        ok?: boolean;
        text?: string | null;
        engine?: string;
        model?: string;
        latencyMs?: number;
        confidence?: number | null;
        error?: string;
      };
      try {
        const resp = await fetch(`${ctrl.baseUrl}/stt/transcribe`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lsm-agent-secret": ctrl.secret,
          },
          body: JSON.stringify({
            audioBase64: parsed.data.audioBase64,
            mimeType: parsed.data.mimeType,
            language: parsed.data.language,
          }),
          signal: AbortSignal.timeout(65_000),
        });
        sttRes = (await resp.json().catch(() => ({}))) as typeof sttRes;
        if (!resp.ok || sttRes.ok === false) {
          return reply.code(502).send({
            error: sttRes.error || `Серверный STT вернул HTTP ${resp.status}`,
            engine: sttRes.engine ?? "unknown",
            latencyMs: sttRes.latencyMs ?? 0,
          });
        }
      } catch (err) {
        return reply.code(502).send({
          error:
            err instanceof Error
              ? err.message
              : "Не удалось связаться с серверным обработчиком STT",
        });
      }

      const text = (sttRes.text ?? "").trim();
      if (text.length < 2) {
        return reply.code(200).send({
          utterance: null,
          ignored: true,
          engine: sttRes.engine ?? "server_stt",
          model: sttRes.model ?? "",
          latencyMs: sttRes.latencyMs ?? 0,
        });
      }

      const dto = await persistAndDispatchTranscriptUtterance({
        auth,
        meeting,
        text,
        source: parsed.data.source,
        language: parsed.data.language,
        isFinal: true,
        confidence: sttRes.confidence ?? 0.94,
        startedAt: parsed.data.startedAt ? new Date(parsed.data.startedAt) : new Date(),
        endedAt: parsed.data.endedAt ? new Date(parsed.data.endedAt) : new Date(),
        forceDirect: parsed.data.forceDirect,
      });

      return reply.code(201).send({
        utterance: dto,
        engine: sttRes.engine ?? "server_stt",
        model: sttRes.model ?? "",
        latencyMs: sttRes.latencyMs ?? 0,
      });
    },
  );

  // Получить накопленный транскрипт, последний heartbeat и журнал действий Плюшкина по встрече
  app.get<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/transcript",
    async (request, reply) => {
      const access = await authorizeMeetingTranscriptAccess(request, reply, request.params.id);
      if (!access) return;
      const { meeting } = access;

      const [segRows, toolRows] = await Promise.all([
        db
          .select()
          .from(meetingTranscriptSegments)
          .where(eq(meetingTranscriptSegments.callSessionId, meeting.id))
          .orderBy(asc(meetingTranscriptSegments.createdAt))
          .limit(500),
        db
          .select()
          .from(aiAgentToolLogs)
          .where(eq(aiAgentToolLogs.callSessionId, meeting.id))
          .orderBy(desc(aiAgentToolLogs.createdAt))
          .limit(50),
      ]);

      const segments: TranscriptUtteranceDTO[] = segRows.map((r) => ({
        id: r.id,
        meetingId: r.callSessionId,
        conversationId: meeting.conversationId,
        speakerId: r.speakerUserId,
        speakerIdentity: r.speakerIdentity,
        speakerName: r.speakerName,
        text: r.text,
        isFinal: r.isFinal,
        source: r.source,
        language: r.language,
        confidence: r.confidence !== null ? r.confidence / 10000 : null,
        wakeWordDetected: r.wakeWordDetected,
        wakeCommand: r.wakeCommand,
        startedAt: r.startedAt.toISOString(),
        endedAt: r.endedAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      }));

      const toolLogs: AgentToolExecutionDTO[] = toolRows.map((t) => ({
        id: t.id,
        meetingId: t.callSessionId,
        sessionId: t.agentSessionId,
        toolName: t.toolName,
        provider: t.provider,
        status: t.status,
        summary: t.summary,
        url: t.url,
        createdAt: t.createdAt.toISOString(),
      }));

      return reply.send({
        segments,
        latestHeartbeat: getLatestMeetingHeartbeat(meeting.id),
        toolLogs,
      });
    },
  );

  // Экспорт транскрипта в Markdown / TXT / SRT с фильтрацией по запросу q
  app.get<{ Params: { id: string }; Querystring: { format?: string; q?: string } }>(
    "/api/v1/meetings/:id/transcript/export",
    async (request, reply) => {
      const access = await authorizeMeetingTranscriptAccess(request, reply, request.params.id, {
        enforceTranscriptPolicy: true,
      });
      if (!access) return;
      const { meeting } = access;

      const parsedFormat = transcriptExportFormatSchema.safeParse(request.query.format ?? "md");
      if (!parsedFormat.success) {
        return reply.code(400).send({ error: "Поддерживаются форматы: md, txt, srt" });
      }
      const format = parsedFormat.data;
      const q = (request.query.q ?? "").trim();
      const qLower = q.toLowerCase();

      const [segRows, [insightsRow]] = await Promise.all([
        db
          .select()
          .from(meetingTranscriptSegments)
          .where(eq(meetingTranscriptSegments.callSessionId, meeting.id))
          .orderBy(asc(meetingTranscriptSegments.startedAt), asc(meetingTranscriptSegments.createdAt))
          .limit(5000),
        db
          .select()
          .from(meetingAiInsights)
          .where(eq(meetingAiInsights.callSessionId, meeting.id))
          .limit(1),
      ]);

      const filtered = qLower
        ? segRows.filter(
            (s) =>
              s.text.toLowerCase().includes(qLower) ||
              s.speakerName.toLowerCase().includes(qLower),
          )
        : segRows;

      const content = formatTranscriptExport({
        meeting,
        segments: filtered,
        insights: insightsRow ?? null,
        format,
        query: q,
      });

      const contentType =
        format === "md"
          ? "text/markdown; charset=utf-8"
          : format === "srt"
            ? "application/x-subrip; charset=utf-8"
            : "text/plain; charset=utf-8";

      const safeAsciiSlug =
        (meeting.inviteSlug || meeting.id).replace(/[^a-zA-Z0-9_-]/g, "_") || "meeting";
      const safeTitle = meeting.title
        .replace(/[\\/:*?"<>|\r\n]+/g, " ")
        .trim()
        .slice(0, 64);
      const displayFileName = `${safeTitle || `transcript-${safeAsciiSlug}`}.${format}`;
      const asciiFallback = `transcript-${safeAsciiSlug}.${format}`;

      reply.header("Content-Type", contentType);
      reply.header("Content-Disposition", buildExportContentDisposition(displayFileName, asciiFallback));
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Cache-Control", "private, no-store");
      return reply.send(content);
    },
  );

  // Живые ИИ-инсайты (резюме, решения, задачи, вопросы) + аналитика времени речи спикеров
  app.get<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/insights",
    async (request, reply) => {
      const access = await authorizeMeetingTranscriptAccess(request, reply, request.params.id, {
        enforceTranscriptPolicy: true,
      });
      if (!access) return;
      const { meeting } = access;

      const [[insightsRow], segRows] = await Promise.all([
        db
          .select()
          .from(meetingAiInsights)
          .where(eq(meetingAiInsights.callSessionId, meeting.id))
          .limit(1),
        db
          .select()
          .from(meetingTranscriptSegments)
          .where(eq(meetingTranscriptSegments.callSessionId, meeting.id))
          .orderBy(asc(meetingTranscriptSegments.createdAt))
          .limit(5000),
      ]);

      const insights: MeetingAiInsightsDTO | null = insightsRow
        ? {
            summary: insightsRow.summary,
            decisions: Array.isArray(insightsRow.decisions) ? insightsRow.decisions : [],
            actionItems: Array.isArray(insightsRow.actionItems) ? insightsRow.actionItems : [],
            openQuestions: Array.isArray(insightsRow.openQuestions)
              ? insightsRow.openQuestions
              : [],
            updatedAt: insightsRow.updatedAt.toISOString(),
          }
        : null;

      const talkTime = await computeSpeakerTalkTime(meeting, segRows);
      const payload: MeetingInsightsResponseDTO = { insights, talkTime };
      return reply.send(payload);
    },
  );

  async function authorizeMeetingInsightsMutation(
    request: FastifyRequest,
    reply: FastifyReply,
    meetingId: string,
  ): Promise<{
    auth: UserTokenPayload;
    meeting: typeof callSessions.$inferSelect;
  } | null> {
    const token = extractBearerToken(request.headers.authorization);
    const auth = token ? await verifyAuthToken(token) : null;
    if (!auth) {
      await reply.code(401).send({ error: "Unauthorized" });
      return null;
    }
    if (auth.kind !== "user" || auth.role === "guest") {
      await reply
        .code(403)
        .send({ error: "Внешним участникам недоступно управление задачами встречи" });
      return null;
    }
    if (!isValidUuid(meetingId)) {
      await reply.code(404).send({ error: "Встреча не найдена" });
      return null;
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.id, meetingId))
      .limit(1);
    if (!meeting) {
      await reply.code(404).send({ error: "Встреча не найдена" });
      return null;
    }

    const canAccess = await canUserAccessMeetingArtifact(auth, meeting, "transcript");
    if (!canAccess) {
      await reply.code(403).send({ error: "Нет прав доступа к итогам встречи" });
      return null;
    }

    const tier = await resolveSpeakerTierForMeeting(auth, meeting);
    if (tier !== "internal" && tier !== "organizer") {
      await reply
        .code(403)
        .send({ error: "Внешним участникам недоступно управление задачами встречи" });
      return null;
    }

    return { auth, meeting };
  }

  // Переключение статуса задачи (open / done) в инсайтах встречи
  app.patch<{ Params: { id: string; itemId: string } }>(
    "/api/v1/meetings/:id/insights/action-items/:itemId",
    async (request, reply) => {
      const ctx = await authorizeMeetingInsightsMutation(request, reply, request.params.id);
      if (!ctx) return;
      const { meeting } = ctx;

      const parsed = updateMeetingActionItemSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [existing] = await db
        .select()
        .from(meetingAiInsights)
        .where(eq(meetingAiInsights.callSessionId, meeting.id))
        .limit(1);
      if (!existing) {
        return reply.code(404).send({ error: "Инсайты встречи ещё не сформированы" });
      }

      const items = Array.isArray(existing.actionItems) ? [...existing.actionItems] : [];
      const idx = items.findIndex((item) => item.id === request.params.itemId);
      if (idx === -1) {
        return reply.code(404).send({ error: "Пункт действий не найден" });
      }

      const updatedItem: MeetingActionItemDTO = {
        ...items[idx]!,
        status: parsed.data.status,
      };
      items[idx] = updatedItem;

      const now = new Date();
      const [saved] = await db
        .update(meetingAiInsights)
        .set({ actionItems: items, updatedAt: now })
        .where(eq(meetingAiInsights.callSessionId, meeting.id))
        .returning();

      const insights: MeetingAiInsightsDTO = {
        summary: saved!.summary,
        decisions: saved!.decisions,
        actionItems: saved!.actionItems,
        openQuestions: saved!.openQuestions,
        updatedAt: saved!.updatedAt.toISOString(),
      };

      await emitToEligibleMeetingTranscriptUsers(meeting, "meeting:agent_insights", {
        meetingId: meeting.id,
        insights,
      });

      return reply.send({ ok: true, actionItem: updatedItem, insights });
    },
  );

  // Создание задачи Jira из пункта действий встречи через Плюшкина
  app.post<{ Params: { id: string; itemId: string } }>(
    "/api/v1/meetings/:id/insights/action-items/:itemId/jira",
    async (request, reply) => {
      const ctx = await authorizeMeetingInsightsMutation(request, reply, request.params.id);
      if (!ctx) return;
      const { auth, meeting } = ctx;

      const parsed = createJiraFromActionItemSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [existing] = await db
        .select()
        .from(meetingAiInsights)
        .where(eq(meetingAiInsights.callSessionId, meeting.id))
        .limit(1);
      if (!existing) {
        return reply.code(404).send({ error: "Инсайты встречи ещё не сформированы" });
      }

      const items = Array.isArray(existing.actionItems) ? [...existing.actionItems] : [];
      const idx = items.findIndex((item) => item.id === request.params.itemId);
      if (idx === -1) {
        return reply.code(404).send({ error: "Пункт действий не найден" });
      }

      const targetItem = items[idx]!;
      if (targetItem.jiraKey) {
        const currentInsights: MeetingAiInsightsDTO = {
          summary: existing.summary,
          decisions: existing.decisions,
          actionItems: existing.actionItems,
          openQuestions: existing.openQuestions,
          updatedAt: existing.updatedAt.toISOString(),
        };
        return reply.send({
          ok: true,
          alreadyCreated: true,
          jiraKey: targetItem.jiraKey,
          jiraUrl: targetItem.jiraUrl ?? null,
          actionItem: targetItem,
          insights: currentInsights,
        });
      }

      const ctrl = await resolvePlushkinControl();
      if (!ctrl) {
        return reply.code(502).send({ error: "Сервис агента «Плюшкин» недоступен" });
      }

      const description =
        parsed.data.description?.trim() ||
        [
          `Задача из итогов встречи «${meeting.title}» (LSM.Comms).`,
          targetItem.assigneeName ? `Ответственный: ${targetItem.assigneeName}` : null,
          targetItem.dueDate ? `Срок: ${targetItem.dueDate}` : null,
          `Инициатор: ${auth.displayName}`,
        ]
          .filter(Boolean)
          .join("\n");

      let jiraRes: {
        ok?: boolean;
        key?: string;
        jiraKey?: string;
        url?: string;
        jiraUrl?: string;
        summary?: string;
        error?: string;
      };
      try {
        const resp = await fetch(`${ctrl.baseUrl}/tools/create-jira`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-lsm-agent-secret": ctrl.secret,
          },
          body: JSON.stringify({
            meetingId: meeting.id,
            actionItemId: targetItem.id,
            summary: parsed.data.summary?.trim() || targetItem.text.slice(0, 200),
            description,
            ...(parsed.data.projectKey?.trim()
              ? { projectKey: parsed.data.projectKey.trim() }
              : {}),
            ...(parsed.data.issueType?.trim()
              ? { issueType: parsed.data.issueType.trim() }
              : {}),
          }),
          signal: AbortSignal.timeout(20_000),
        });
        jiraRes = (await resp.json().catch(() => ({}))) as typeof jiraRes;
        if (!resp.ok || jiraRes.ok === false) {
          return reply.code(502).send({
            ok: false,
            error: jiraRes.error || jiraRes.summary || `Jira tool HTTP ${resp.status}`,
          });
        }
      } catch (err) {
        return reply.code(502).send({
          ok: false,
          error: err instanceof Error ? err.message : "Ошибка соединения с сервисом Плюшкина",
        });
      }

      const jiraKey = (jiraRes.jiraKey ?? jiraRes.key ?? "").trim() || null;
      const jiraUrl = (jiraRes.jiraUrl ?? jiraRes.url ?? "").trim() || null;

      // Re-read latest insights so concurrent action-item status toggles aren't clobbered
      const [latest] = await db
        .select()
        .from(meetingAiInsights)
        .where(eq(meetingAiInsights.callSessionId, meeting.id))
        .limit(1);
      const latestItems = Array.isArray(latest?.actionItems) ? [...latest.actionItems] : [...items];
      const latestIdx = latestItems.findIndex((item) => item.id === targetItem.id);
      const updatedItem: MeetingActionItemDTO = {
        ...(latestIdx >= 0 ? latestItems[latestIdx]! : targetItem),
        jiraKey,
        jiraUrl,
      };
      if (latestIdx >= 0) {
        latestItems[latestIdx] = updatedItem;
      } else {
        latestItems.push(updatedItem);
      }

      const [saved] = await db
        .update(meetingAiInsights)
        .set({ actionItems: latestItems, updatedAt: new Date() })
        .where(eq(meetingAiInsights.callSessionId, meeting.id))
        .returning();

      const insights: MeetingAiInsightsDTO = {
        summary: saved!.summary,
        decisions: saved!.decisions,
        actionItems: saved!.actionItems,
        openQuestions: saved!.openQuestions,
        updatedAt: saved!.updatedAt.toISOString(),
      };

      await emitToEligibleMeetingTranscriptUsers(meeting, "meeting:agent_insights", {
        meetingId: meeting.id,
        insights,
      });

      void recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "meeting.action_item_jira_created",
        targetType: "meeting",
        targetId: meeting.id,
        summary: `Создана задача Jira ${jiraKey ?? ""} из пункта встречи «${meeting.title}»`,
        metadata: { itemId: targetItem.id, jiraKey, jiraUrl },
        ipAddress: request.ip,
      });

      return reply.code(201).send({
        ok: true,
        jiraKey,
        jiraUrl,
        actionItem: updatedItem,
        insights,
      });
    },
  );

  // Приватный «Что я пропустил?» (catch-up) только в HTTP-ответе для текущего пользователя
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/agent/catch-up",
    async (request, reply) => {
      const access = await authorizeMeetingTranscriptAccess(request, reply, request.params.id, {
        enforceTranscriptPolicy: true,
      });
      if (!access) return;
      const { auth, meeting } = access;

      const bodySchema = z.object({
        sinceMinutes: z.number().int().min(1).max(480).optional(),
      });
      const parsedBody = bodySchema.safeParse(request.body ?? {});
      const sinceMinutes = parsedBody.success ? parsedBody.data.sinceMinutes : undefined;

      const [activeSessionRow, ctrl] = await Promise.all([
        db
          .select({
            session: aiAgentSessions,
            agent: aiAgents,
          })
          .from(aiAgentSessions)
          .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
          .where(
            and(
              eq(aiAgentSessions.callSessionId, meeting.id),
              ne(aiAgentSessions.status, "disconnected"),
              ne(aiAgentSessions.status, "error"),
            ),
          )
          .orderBy(desc(aiAgentSessions.createdAt))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        resolvePlushkinControl(),
      ]);

      if (activeSessionRow && ctrl) {
        try {
          const resp = await fetch(
            `${ctrl.baseUrl}/sessions/${encodeURIComponent(activeSessionRow.session.id)}/catch-up`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-lsm-agent-secret": ctrl.secret,
              },
              body: JSON.stringify({
                meetingId: meeting.id,
                requesterName: auth.displayName,
                ...(sinceMinutes ? { sinceMinutes } : {}),
              }),
              signal: AbortSignal.timeout(20_000),
            },
          );
          if (resp.ok) {
            const data = (await resp.json().catch(() => null)) as Partial<MeetingCatchUpResponseDTO> | null;
            if (data && typeof data.summary === "string") {
              const catchUp: MeetingCatchUpResponseDTO = {
                summary: data.summary,
                keyPoints: Array.isArray(data.keyPoints) ? data.keyPoints : [],
                decisions: Array.isArray(data.decisions) ? data.decisions : [],
                actionItems: Array.isArray(data.actionItems) ? data.actionItems : [],
                generatedAt: data.generatedAt || new Date().toISOString(),
              };
              return reply.send(catchUp);
            }
          }
        } catch {
          // Fallback cleanly to persisted insights/transcript below
        }
      }

      const [[insightsRow], recentSegsDesc] = await Promise.all([
        db
          .select()
          .from(meetingAiInsights)
          .where(eq(meetingAiInsights.callSessionId, meeting.id))
          .limit(1),
        db
          .select()
          .from(meetingTranscriptSegments)
          .where(eq(meetingTranscriptSegments.callSessionId, meeting.id))
          .orderBy(desc(meetingTranscriptSegments.createdAt))
          .limit(40),
      ]);

      const recentSegs = recentSegsDesc.reverse();
      const filteredSegs = sinceMinutes
        ? recentSegs.filter(
            (s) => s.createdAt.getTime() >= Date.now() - sinceMinutes * 60_000,
          )
        : recentSegs;
      const sourceSegs = filteredSegs.length > 0 ? filteredSegs : recentSegs;

      const latestHeartbeat = getLatestMeetingHeartbeat(meeting.id);
      const fallbackSummary =
        insightsRow?.summary?.trim() ||
        latestHeartbeat?.summary?.trim() ||
        (sourceSegs.length > 0
          ? sourceSegs
              .slice(-8)
              .map((s) => `${s.speakerName}: ${s.text.trim()}`)
              .join("\n")
          : "Пока нет распознанных реплик или инсайтов для сводки.");

      const keyPoints =
        sourceSegs.length > 0
          ? sourceSegs
              .slice(-5)
              .map((s) => `${s.speakerName}: ${s.text.trim().slice(0, 180)}`)
          : [];

      const fallbackResponse: MeetingCatchUpResponseDTO = {
        summary: fallbackSummary,
        keyPoints,
        decisions: Array.isArray(insightsRow?.decisions) ? insightsRow.decisions : [],
        actionItems: Array.isArray(insightsRow?.actionItems) ? insightsRow.actionItems : [],
        generatedAt: new Date().toISOString(),
      };

      return reply.send(fallbackResponse);
    },
  );

  // Floor Control & Barge-in (сообщаем Плюшкину, кто сейчас говорит, чтобы он не перебивал коллег)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/agent/floor",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || (auth.kind !== "user" && auth.kind !== "guest")) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = roomFloorUpdateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.id))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Встреча не найдена" });

      if (auth.kind === "guest") {
        if (auth.meetingId !== meeting.id) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      } else {
        const canView = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
        if (!canView) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      }

      const activeSessions = await db
        .select({
          session: aiAgentSessions,
          agent: aiAgents,
        })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            eq(aiAgentSessions.callSessionId, meeting.id),
            ne(aiAgentSessions.status, "disconnected"),
            ne(aiAgentSessions.status, "error"),
          ),
        );

      const nowMs = Date.now();
      const speakingPastGrace = activeSessions.some(
        (row) =>
          row.session.status === "speaking" &&
          isSessionPastBargeInGraceWindow(row.session.id, nowMs),
      );
      const effectiveBargeIn = parsed.data.bargeIn && speakingPastGrace;

      if (effectiveBargeIn && activeSessions.length > 0) {
        getSocketServer()
          ?.to(`conversation:${meeting.conversationId}`)
          .emit("meeting:agent_speech_cancel", {
            meetingId: meeting.id,
            sessionId: activeSessions[0]!.session.id,
            reason: "barge_in",
            interruptedBy: auth.displayName,
          });
      }

      for (const row of activeSessions) {
        void sendAgentWebhook({
          webhookUrl: row.agent.webhookUrl,
          webhookSecret: row.agent.webhookSecret,
          pathSuffix: "/events",
          payload: {
            event: "room.floor_updated",
            timestamp: new Date().toISOString(),
            sessionId: row.session.id,
            meetingId: meeting.id,
            conversationId: meeting.conversationId,
            speakingIdentities: parsed.data.speakingIdentities,
            bargeIn: effectiveBargeIn,
            bargeInBy: effectiveBargeIn ? auth.displayName : null,
            force: false,
          },
        }).catch(() => {});
      }

      return reply.send({ ok: true });
    },
  );

  // Мгновенно остановить текущую озвучку Плюшкина
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/agent/stop-speech",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || (auth.kind !== "user" && auth.kind !== "guest")) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.id))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Встреча не найдена" });

      if (auth.kind === "guest") {
        if (auth.meetingId !== meeting.id) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      } else {
        const canView = await canUserViewMeeting(auth, meeting, { allowAdminOverride: true });
        if (!canView) {
          return reply.code(403).send({ error: "Нет доступа к этой встрече" });
        }
      }

      const activeSessions = await db
        .select({
          session: aiAgentSessions,
          agent: aiAgents,
        })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            eq(aiAgentSessions.callSessionId, meeting.id),
            ne(aiAgentSessions.status, "disconnected"),
            ne(aiAgentSessions.status, "error"),
          ),
        );

      for (const row of activeSessions) {
        getSocketServer()
          ?.to(`conversation:${meeting.conversationId}`)
          .emit("meeting:agent_speech_cancel", {
            meetingId: meeting.id,
            sessionId: row.session.id,
            reason: "host_stopped",
            interruptedBy: auth.displayName,
          });
        void sendAgentWebhook({
          webhookUrl: row.agent.webhookUrl,
          webhookSecret: row.agent.webhookSecret,
          pathSuffix: "/events",
          payload: {
            event: "room.floor_updated",
            timestamp: new Date().toISOString(),
            sessionId: row.session.id,
            meetingId: meeting.id,
            conversationId: meeting.conversationId,
            speakingIdentities: [],
            bargeIn: true,
            bargeInBy: auth.displayName,
            force: true,
          },
        }).catch(() => {});
      }

      return reply.send({ ok: true });
    },
  );

  // Живое переключение режима ИИ-агента (Постобработка ↔ Активный Плюшкин)
  app.post<{ Params: { id: string } }>(
    "/api/v1/meetings/:id/agent/mode",
    async (request, reply) => {
      const auth = await requireEmployee(request, reply);
      if (!auth) return;
      if (!isValidUuid(request.params.id)) {
        return reply.code(404).send({ error: "Встреча не найдена" });
      }

      const parsed = switchAgentModeSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid agent mode" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.id))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Встреча не найдена" });
      if (!isMeetingHostOrAdmin(auth, meeting)) {
        return reply
          .code(403)
          .send({ error: "Переключение режима ИИ-агента доступно только организатору" });
      }

      const [row] = await db
        .select({
          session: aiAgentSessions,
          agent: aiAgents,
        })
        .from(aiAgentSessions)
        .innerJoin(aiAgents, eq(aiAgentSessions.agentId, aiAgents.id))
        .where(
          and(
            eq(aiAgentSessions.callSessionId, meeting.id),
            ne(aiAgentSessions.status, "disconnected"),
            ne(aiAgentSessions.status, "error"),
          ),
        )
        .orderBy(desc(aiAgentSessions.createdAt))
        .limit(1);

      if (!row) {
        return reply.code(404).send({ error: "В этой встрече нет активного ИИ-агента" });
      }

      const [updated] = await db
        .update(aiAgentSessions)
        .set({ mode: parsed.data.mode })
        .where(eq(aiAgentSessions.id, row.session.id))
        .returning();

      flushPendingNormalBatch(row.session.id);

      void sendAgentWebhook({
        webhookUrl: row.agent.webhookUrl,
        webhookSecret: row.agent.webhookSecret,
        pathSuffix: "/events",
        payload: {
          event: "agent.mode.changed",
          timestamp: new Date().toISOString(),
          sessionId: row.session.id,
          meetingId: meeting.id,
          conversationId: meeting.conversationId,
          mode: parsed.data.mode,
        },
      }).catch(() => {});

      getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
        meetingId: meeting.id,
        sessionId: row.session.id,
        agentId: row.agent.id,
        displayName: row.agent.displayName,
        mode: parsed.data.mode,
        status: updated?.status ?? row.session.status,
      });

      const modeLabel =
        parsed.data.mode === "active_voice"
          ? "Активный режим (риалтайм + голос + действия)"
          : "Постобработка (транскрибация и саммари по итогам)";

      await postSystemMessage(
        meeting.conversationId,
        `${auth.displayName} переключил(а) ИИ-агента «${row.agent.displayName}» в режим: ${modeLabel}.`,
      );

      return reply.send({ ok: true, mode: parsed.data.mode });
    },
  );
}
