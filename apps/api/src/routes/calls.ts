import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gte, inArray, lt, ne } from "drizzle-orm";
import { z } from "zod";
import {
  inviteToCallSchema,
  startDirectCallSchema,
  type CallInviteDTO,
  type ChatMessageDTO,
  type DirectCallDTO,
  type JoinMeetingResponse,
  type MeetingSummary,
  type ServerToClientEvents,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  callInvites,
  callSessions,
  conversationMembers,
  conversations,
  meetingParticipants,
  messages,
  recordings,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { clearCallPresence, getSocketServer } from "../realtime/socket.js";
import { extractBearerToken, type UserTokenPayload } from "../services/auth.js";
import { createLivekitParticipantToken } from "../services/livekit.js";
import {
  sendCallEndedPush,
  sendCallMissedPush,
  startIncomingCallPushPulse,
} from "../services/web-push.js";
import { requireUser } from "./auth.js";
import { buildMeetingSummary } from "./meetings.js";

const MISSED_CALL_TIMEOUT_MS = 40_000;
const uuidSchema = z.string().uuid();

const missedTimers = new Map<string, NodeJS.Timeout>();
const inviteMissedTimers = new Map<string, NodeJS.Timeout>();
const callWithVideoMap = new Map<string, boolean>();

function clearMissedTimer(callId: string): void {
  const timer = missedTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    missedTimers.delete(callId);
  }
}

function clearInviteMissedTimer(inviteId: string): void {
  const timer = inviteMissedTimers.get(inviteId);
  if (timer) {
    clearTimeout(timer);
    inviteMissedTimers.delete(inviteId);
  }
}

function invitePulseKey(inviteId: string): string {
  return `invite:${inviteId}`;
}

function emitToRooms<E extends keyof ServerToClientEvents>(
  rooms: string[],
  event: E,
  ...args: Parameters<ServerToClientEvents[E]>
): void {
  const io = getSocketServer();
  if (!io || rooms.length === 0) return;

  let broadcaster = io.to(rooms[0]!);
  for (let i = 1; i < rooms.length; i += 1) {
    broadcaster = broadcaster.to(rooms[i]!);
  }
  broadcaster.emit(event, ...args);
}

function formatCallDuration(createdAt: Date): string {
  const totalSec = Math.max(1, Math.round((Date.now() - createdAt.getTime()) / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

async function getMemberUserIds(conversationId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));
  return rows.map((r) => r.userId);
}

async function isConversationMember(conversationId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: conversationMembers.id })
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, userId),
      ),
    )
    .limit(1);
  return Boolean(row);
}

async function postCallLogMessage(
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
      type: "call_log",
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
    attachments: [],
    reactions: [],
    replyTo: null,
  };

  const io = getSocketServer();
  if (io) {
    io.to(`conversation:${conversationId}`).emit("message:new", dto);
    const memberIds = await getMemberUserIds(conversationId);
    for (const userId of memberIds) {
      io.to(`user:${userId}`).emit("conversation:updated", { conversationId });
    }
  }

  return dto;
}

async function buildDirectCallSessionSummary(
  callRow: typeof callSessions.$inferSelect,
): Promise<MeetingSummary> {
  const [activeRec] = await db
    .select()
    .from(recordings)
    .where(
      and(
        eq(recordings.callSessionId, callRow.id),
        inArray(recordings.status, ["starting", "active"]),
      ),
    )
    .orderBy(desc(recordings.createdAt))
    .limit(1);

  const [activeAgent] = await db
    .select({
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
        eq(aiAgentSessions.callSessionId, callRow.id),
        inArray(aiAgentSessions.status, [
          "requested",
          "joining",
          "listening",
          "thinking",
          "speaking",
          "summarizing",
        ]),
      ),
    )
    .orderBy(desc(aiAgentSessions.createdAt))
    .limit(1);

  return {
    id: callRow.id,
    conversationId: callRow.conversationId,
    title: callRow.title,
    description: callRow.description ?? null,
    inviteSlug: callRow.inviteSlug,
    livekitRoomName: callRow.livekitRoomName,
    status: callRow.status,
    scheduledAt: callRow.scheduledAt ? callRow.scheduledAt.toISOString() : null,
    durationMinutes: callRow.durationMinutes,
    timezone: callRow.timezone,
    recurrence: callRow.recurrence ?? null,
    allowExternalGuests: callRow.allowExternalGuests,
    lobbyEnabled: callRow.lobbyEnabled,
    recordingMode: callRow.recordingMode,
    recordingAccess: callRow.recordingAccess,
    recordingAccessUserIds: Array.isArray(callRow.recordingAccessUserIds)
      ? callRow.recordingAccessUserIds
      : [],
    recordingAccessUsers: [],
    transcriptAccess: callRow.transcriptAccess,
    transcriptAccessUserIds: Array.isArray(callRow.transcriptAccessUserIds)
      ? callRow.transcriptAccessUserIds
      : [],
    transcriptAccessUsers: [],
    participants: [],
    externalAttendeeEmails: Array.isArray(callRow.externalAttendeeEmails)
      ? callRow.externalAttendeeEmails
      : [],
    organizerName: null,
    createdById: callRow.createdById,
    createdAt: callRow.createdAt.toISOString(),
    isOrganizer: false,
    isParticipant: true,
    myRsvpStatus: null,
    canAccessRecordings: true,
    canAccessTranscript: true,
    activeRecordingId: activeRec?.id ?? null,
    activeRecordingMode: activeRec?.mode ?? null,
    activeAgentSession: activeAgent ?? null,
  };
}

async function buildParticipantJoinResponse(
  callRow: typeof callSessions.$inferSelect,
  auth: UserTokenPayload,
  chatToken: string,
): Promise<JoinMeetingResponse> {
  const identity = `user:${auth.sub}`;
  const isExternal = auth.role === "guest";

  const lkToken = await createLivekitParticipantToken({
    roomName: callRow.livekitRoomName,
    identity,
    name: auth.displayName,
    isExternal,
  });

  const meeting = await buildDirectCallSessionSummary(callRow);

  return {
    meeting,
    livekit: {
      url: env.LIVEKIT_PUBLIC_URL,
      roomName: callRow.livekitRoomName,
      token: lkToken,
    },
    chatToken,
    participant: {
      identity,
      displayName: auth.displayName,
      isExternal,
    },
  };
}

async function handleMissedCallTimeout(
  callId: string,
  conversationId: string,
  callerName: string,
): Promise<void> {
  missedTimers.delete(callId);

  try {
    const [updated] = await db
      .update(callSessions)
      .set({
        status: "ended",
        endedAt: new Date(),
      })
      .where(and(eq(callSessions.id, callId), eq(callSessions.status, "ringing")))
      .returning();

    if (!updated) {
      return;
    }

    callWithVideoMap.delete(callId);

    await postCallLogMessage(conversationId, `Пропущенный звонок от ${callerName}`);

    const memberIds = await getMemberUserIds(conversationId);
    const rooms = [
      ...memberIds.map((uid) => `user:${uid}`),
      `conversation:${conversationId}`,
    ];
    emitToRooms(rooms, "call:ended", { callId, reason: "missed" });

    const missedRecipients = memberIds.filter((uid) => uid !== updated.createdById);
    void sendCallMissedPush({
      recipientUserIds: missedRecipients,
      callId,
      conversationId,
      callerName,
    });
  } catch {
    // Игнорируем фоновые ошибки таймера, чтобы не уронить процесс
  }
}

async function canUserAccessCallSession(
  call: typeof callSessions.$inferSelect,
  auth: UserTokenPayload,
): Promise<{ allowed: boolean; isConversationMember: boolean }> {
  const member = await isConversationMember(call.conversationId, auth.sub);
  if (member) {
    return { allowed: true, isConversationMember: true };
  }
  if (auth.role === "admin" || call.createdById === auth.sub) {
    return { allowed: true, isConversationMember: false };
  }
  if (call.kind === "meeting") {
    const [participant] = await db
      .select({ id: meetingParticipants.id })
      .from(meetingParticipants)
      .where(
        and(
          eq(meetingParticipants.callSessionId, call.id),
          eq(meetingParticipants.userId, auth.sub),
        ),
      )
      .limit(1);
    if (participant) {
      return { allowed: true, isConversationMember: false };
    }
  }
  const [invite] = await db
    .select({ id: callInvites.id })
    .from(callInvites)
    .where(and(eq(callInvites.callSessionId, call.id), eq(callInvites.inviteeId, auth.sub)))
    .limit(1);
  if (invite) {
    return { allowed: true, isConversationMember: false };
  }
  return { allowed: false, isConversationMember: false };
}

async function hydrateCallInvites(
  rows: (typeof callInvites.$inferSelect)[],
): Promise<CallInviteDTO[]> {
  if (rows.length === 0) return [];
  const userIds = Array.from(
    new Set(rows.flatMap((r) => [r.inviterId, r.inviteeId]).filter(Boolean)),
  );
  const userRows =
    userIds.length > 0
      ? await db
          .select({
            id: users.id,
            displayName: users.displayName,
            email: users.email,
          })
          .from(users)
          .where(inArray(users.id, userIds))
      : [];
  const userMap = new Map(userRows.map((u) => [u.id, u]));

  return rows.map((row) => {
    const inviter = userMap.get(row.inviterId);
    const invitee = userMap.get(row.inviteeId);
    return {
      id: row.id,
      callSessionId: row.callSessionId,
      inviterId: row.inviterId,
      inviterName: inviter?.displayName ?? "Коллега",
      inviteeId: row.inviteeId,
      inviteeName: invitee?.displayName ?? "Сотрудник",
      inviteeEmail: invitee?.email ?? null,
      withVideo: row.withVideo,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      respondedAt: row.respondedAt ? row.respondedAt.toISOString() : null,
    };
  });
}

function emitCallInviteUpdated(
  call: Pick<typeof callSessions.$inferSelect, "id" | "conversationId">,
  invite: CallInviteDTO,
): void {
  const rooms = Array.from(
    new Set([
      `call:${call.id}`,
      `conversation:${call.conversationId}`,
      `user:${invite.inviterId}`,
      `user:${invite.inviteeId}`,
    ]),
  );
  emitToRooms(rooms, "call:invite_updated", {
    callSessionId: call.id,
    invite,
  });
}

async function handleMissedInviteTimeout(
  inviteId: string,
  call: Pick<typeof callSessions.$inferSelect, "id" | "conversationId" | "kind" | "title">,
  inviterName: string,
): Promise<void> {
  inviteMissedTimers.delete(inviteId);
  try {
    const [updated] = await db
      .update(callInvites)
      .set({ status: "missed", respondedAt: new Date() })
      .where(and(eq(callInvites.id, inviteId), eq(callInvites.status, "ringing")))
      .returning();

    if (!updated) return;

    const [dto] = await hydrateCallInvites([updated]);
    if (dto) {
      emitCallInviteUpdated(call, dto);
    }

    emitToRooms([`user:${updated.inviteeId}`], "call:ended", {
      callId: call.id,
      reason: "missed",
    });

    void sendCallMissedPush({
      recipientUserIds: [updated.inviteeId],
      callId: call.id,
      conversationId: call.conversationId,
      callerName: inviterName,
      callKind: call.kind,
      conversationTitle: call.title,
      pulseKey: invitePulseKey(inviteId),
    });
  } catch {
    // ignore background timeout errors
  }
}

export async function dispatchMeetingCallInvites(input: {
  call: typeof callSessions.$inferSelect;
  inviterId: string;
  inviterName: string;
  targetUsers: Array<{ id: string }>;
  withVideo: boolean;
}): Promise<CallInviteDTO[]> {
  const { call, inviterId, inviterName, targetUsers, withVideo } = input;
  if (targetUsers.length === 0) return [];

  const existingRinging = await db
    .select()
    .from(callInvites)
    .where(
      and(
        eq(callInvites.callSessionId, call.id),
        eq(callInvites.status, "ringing"),
        inArray(
          callInvites.inviteeId,
          targetUsers.map((u) => u.id),
        ),
      ),
    );
  const existingByInvitee = new Map(existingRinging.map((r) => [r.inviteeId, r]));

  const existingRows: (typeof callInvites.$inferSelect)[] = [];
  const newTargets: Array<{ id: string }> = [];
  const seenTargetIds = new Set<string>();

  for (const target of targetUsers) {
    if (seenTargetIds.has(target.id)) continue;
    seenTargetIds.add(target.id);
    const existing = existingByInvitee.get(target.id);
    if (existing) {
      existingRows.push(existing);
    } else {
      newTargets.push(target);
    }
  }

  let insertedRows: (typeof callInvites.$inferSelect)[] = [];
  if (newTargets.length > 0) {
    insertedRows = await db
      .insert(callInvites)
      .values(
        newTargets.map((target) => ({
          callSessionId: call.id,
          inviterId,
          inviteeId: target.id,
          withVideo,
          status: "ringing" as const,
        })),
      )
      .returning();

    if (call.kind === "meeting") {
      await Promise.all([
        db
          .insert(meetingParticipants)
          .values(
            newTargets.map((target) => ({
              callSessionId: call.id,
              userId: target.id,
              role: "participant" as const,
              rsvpStatus: "pending" as const,
            })),
          )
          .onConflictDoNothing(),
        db
          .insert(conversationMembers)
          .values(
            newTargets.map((target) => ({
              conversationId: call.conversationId,
              userId: target.id,
              role: "member" as const,
            })),
          )
          .onConflictDoNothing(),
      ]);
      for (const target of newTargets) {
        emitToRooms([`user:${target.id}`], "meeting:updated", { meetingId: call.id });
      }
    }
  }

  const createdRows = [...existingRows, ...insertedRows];

  const dtos = await hydrateCallInvites(createdRows);
  const callTitle = call.title?.trim() || "Созвон";

  for (const dto of dtos) {
    if (existingByInvitee.has(dto.inviteeId)) {
      continue;
    }

    emitCallInviteUpdated(call, dto);

    emitToRooms([`user:${dto.inviteeId}`], "call:incoming", {
      callId: call.id,
      conversationId: call.conversationId,
      conversationTitle: callTitle,
      callerId: inviterId,
      callerName: inviterName,
      withVideo: dto.withVideo,
      callKind: call.kind,
      inviteId: dto.id,
    });

    startIncomingCallPushPulse({
      callId: call.id,
      conversationId: call.conversationId,
      conversationTitle: callTitle,
      callerName: inviterName,
      withVideo: dto.withVideo,
      recipientUserIds: [dto.inviteeId],
      callKind: call.kind,
      pulseKey: invitePulseKey(dto.id),
    });

    const timer = setTimeout(() => {
      void handleMissedInviteTimeout(dto.id, call, inviterName);
    }, MISSED_CALL_TIMEOUT_MS);
    timer.unref();
    inviteMissedTimers.set(dto.id, timer);
  }

  return dtos;
}

export async function cancelAllRingingInvitesForCall(
  call: Pick<typeof callSessions.$inferSelect, "id" | "conversationId">,
): Promise<void> {
  const cancelledRows = await db
    .update(callInvites)
    .set({ status: "cancelled", respondedAt: new Date() })
    .where(and(eq(callInvites.callSessionId, call.id), eq(callInvites.status, "ringing")))
    .returning();

  if (cancelledRows.length === 0) return;

  const dtos = await hydrateCallInvites(cancelledRows);
  for (const dto of dtos) {
    clearInviteMissedTimer(dto.id);
    emitCallInviteUpdated(call, dto);
    emitToRooms([`user:${dto.inviteeId}`], "call:ended", {
      callId: call.id,
      reason: "cancelled",
    });
    void sendCallEndedPush([dto.inviteeId], call.id, call.conversationId, {
      pulseKey: invitePulseKey(dto.id),
    });
  }
}

let staleCallReaperTimer: NodeJS.Timeout | null = null;

async function reapStaleRingingCalls(): Promise<void> {
  const cutoff = new Date(Date.now() - MISSED_CALL_TIMEOUT_MS - 10_000);
  const now = new Date();
  try {
    const expiredCalls = await db
      .update(callSessions)
      .set({ status: "ended", endedAt: now })
      .where(
        and(
          eq(callSessions.kind, "direct_call"),
          eq(callSessions.status, "ringing"),
          lt(callSessions.createdAt, cutoff),
        ),
      )
      .returning({ id: callSessions.id });

    for (const row of expiredCalls) {
      clearMissedTimer(row.id);
      callWithVideoMap.delete(row.id);
    }

    const expiredInvites = await db
      .update(callInvites)
      .set({ status: "missed", respondedAt: now })
      .where(and(eq(callInvites.status, "ringing"), lt(callInvites.createdAt, cutoff)))
      .returning({ id: callInvites.id });

    for (const invite of expiredInvites) {
      clearInviteMissedTimer(invite.id);
    }
  } catch {
    // ignore transient DB error during startup/reap
  }
}

export async function registerCallRoutes(app: FastifyInstance): Promise<void> {
  void reapStaleRingingCalls();
  if (!staleCallReaperTimer) {
    staleCallReaperTimer = setInterval(() => {
      void reapStaleRingingCalls();
    }, 30_000);
    staleCallReaperTimer.unref();
  }
  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/call",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedConvId = uuidSchema.safeParse(request.params.id);
      if (!parsedConvId.success) {
        return reply.code(404).send({ error: "Чат не найден" });
      }

      const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.id, parsedConvId.data))
        .limit(1);

      if (!conv) {
        return reply.code(404).send({ error: "Чат не найден" });
      }

      if (conv.type !== "dm" && conv.type !== "group") {
        return reply
          .code(400)
          .send({ error: "Прямые звонки доступны только в личных и групповых чатах" });
      }

      const member = await isConversationMember(conv.id, auth.sub);
      if (!member) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого чата" });
      }

      const parsedBody = startDirectCallSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send({ error: "Validation error", details: parsedBody.error.flatten() });
      }

      const { withVideo } = parsedBody.data;
      const chatToken = extractBearerToken(request.headers.authorization)!;

      const [existingCall] = await db
        .select()
        .from(callSessions)
        .where(
          and(
            eq(callSessions.conversationId, conv.id),
            eq(callSessions.kind, "direct_call"),
            inArray(callSessions.status, ["ringing", "active"]),
          ),
        )
        .orderBy(desc(callSessions.createdAt))
        .limit(1);

      if (existingCall) {
        let callerName = auth.displayName;
        if (existingCall.createdById && existingCall.createdById !== auth.sub) {
          const [callerRow] = await db
            .select({ displayName: users.displayName })
            .from(users)
            .where(eq(users.id, existingCall.createdById))
            .limit(1);
          if (callerRow) {
            callerName = callerRow.displayName;
          }
        }

        const session = await buildParticipantJoinResponse(existingCall, auth, chatToken);
        const callDto: DirectCallDTO = {
          callId: existingCall.id,
          conversationId: existingCall.conversationId,
          conversationTitle: conv.title?.trim() || existingCall.title,
          callerId: existingCall.createdById ?? auth.sub,
          callerName,
          withVideo: callWithVideoMap.get(existingCall.id) ?? withVideo,
          status: existingCall.status,
          createdAt: existingCall.createdAt.toISOString(),
        };

        return reply.code(201).send({ call: callDto, session });
      }

      const conversationTitle =
        conv.title?.trim() || (conv.type === "dm" ? auth.displayName : "Групповой звонок");
      const inviteSlug = randomBytes(5).toString("hex");
      const livekitRoomName = `lsm-call-${inviteSlug}`;

      const [created] = await db
        .insert(callSessions)
        .values({
          kind: "direct_call",
          conversationId: conv.id,
          title: conversationTitle,
          inviteSlug,
          livekitRoomName,
          status: "ringing",
          lobbyEnabled: false,
          allowExternalGuests: false,
          createdById: auth.sub,
        })
        .returning();

      callWithVideoMap.set(created!.id, withVideo);

      const session = await buildParticipantJoinResponse(created!, auth, chatToken);

      const memberIds = await getMemberUserIds(conv.id);
      const otherMemberIds = memberIds.filter((uid) => uid !== auth.sub);
      const otherMemberRooms = otherMemberIds.map((uid) => `user:${uid}`);

      emitToRooms(otherMemberRooms, "call:incoming", {
        callId: created!.id,
        conversationId: conv.id,
        conversationTitle,
        callerId: auth.sub,
        callerName: auth.displayName,
        withVideo,
      });

      startIncomingCallPushPulse({
        callId: created!.id,
        conversationId: conv.id,
        conversationTitle,
        callerName: auth.displayName,
        withVideo,
        recipientUserIds: otherMemberIds,
      });

      const timer = setTimeout(() => {
        void handleMissedCallTimeout(created!.id, conv.id, auth.displayName);
      }, MISSED_CALL_TIMEOUT_MS);
      timer.unref();
      missedTimers.set(created!.id, timer);

      const callDto: DirectCallDTO = {
        callId: created!.id,
        conversationId: created!.conversationId,
        conversationTitle,
        callerId: auth.sub,
        callerName: auth.displayName,
        withVideo,
        status: created!.status,
        createdAt: created!.createdAt.toISOString(),
      };

      return reply.code(201).send({ call: callDto, session });
    },
  );

  app.post<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/accept",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, parsedCallId.data))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
      }

      if (call.status === "ended") {
        return reply.code(409).send({ error: "Звонок уже завершен" });
      }

      // Проверяем, есть ли активное входящее приглашение (звонок из созвона) для этого пользователя
      const ringingInvites = await db
        .select()
        .from(callInvites)
        .where(
          and(
            eq(callInvites.callSessionId, call.id),
            eq(callInvites.inviteeId, auth.sub),
            eq(callInvites.status, "ringing"),
          ),
        );

      let activeCall = call;
      if (call.status === "ringing") {
        const [updated] = await db
          .update(callSessions)
          .set({ status: "active" })
          .where(and(eq(callSessions.id, call.id), eq(callSessions.status, "ringing")))
          .returning();
        if (updated) {
          activeCall = updated;
        } else {
          const [latest] = await db
            .select()
            .from(callSessions)
            .where(eq(callSessions.id, call.id))
            .limit(1);
          if (!latest || latest.status === "ended") {
            return reply.code(409).send({ error: "Звонок уже завершен" });
          }
          activeCall = latest;
        }
      }

      const chatToken = extractBearerToken(request.headers.authorization)!;

      // Помечаем приглашение(я) принятым(и)
      if (ringingInvites.length > 0) {
        const acceptedRows = await db
          .update(callInvites)
          .set({ status: "accepted", respondedAt: new Date() })
          .where(
            and(
              eq(callInvites.callSessionId, call.id),
              eq(callInvites.inviteeId, auth.sub),
              eq(callInvites.status, "ringing"),
            ),
          )
          .returning();

        const dtos = await hydrateCallInvites(acceptedRows);
        for (const dto of dtos) {
          clearInviteMissedTimer(dto.id);
          emitCallInviteUpdated(activeCall, dto);
          void sendCallEndedPush([auth.sub], activeCall.id, activeCall.conversationId, {
            pulseKey: invitePulseKey(dto.id),
          });
        }
      }

      const io = getSocketServer();
      io?.to(`user:${auth.sub}`).emit("call:answered_elsewhere", { callId: activeCall.id });

      if (activeCall.kind === "meeting") {
        await Promise.all([
          db
            .insert(conversationMembers)
            .values({
              conversationId: activeCall.conversationId,
              userId: auth.sub,
              role: "member",
            })
            .onConflictDoNothing(),
          db
            .insert(meetingParticipants)
            .values({
              callSessionId: activeCall.id,
              userId: auth.sub,
              role: activeCall.createdById === auth.sub ? "organizer" : "participant",
              rsvpStatus: "accepted",
            })
            .onConflictDoUpdate({
              target: [meetingParticipants.callSessionId, meetingParticipants.userId],
              set: { rsvpStatus: "accepted" },
            }),
        ]);

        const identity = `user:${auth.sub}`;
        const lkToken = await createLivekitParticipantToken({
          roomName: activeCall.livekitRoomName,
          identity,
          name: auth.displayName,
          isExternal: auth.role === "guest",
        });
        const meeting = await buildMeetingSummary(activeCall, auth);
        const session: JoinMeetingResponse = {
          meeting,
          livekit: {
            url: env.LIVEKIT_PUBLIC_URL,
            roomName: activeCall.livekitRoomName,
            token: lkToken,
          },
          chatToken,
          participant: {
            identity,
            displayName: auth.displayName,
            isExternal: auth.role === "guest",
          },
        };

        io?.to(`user:${auth.sub}`).emit("meeting:updated", { meetingId: activeCall.id });

        return reply.send({
          session,
          callKind: "meeting" as const,
          isInvitedParticipant: true,
        });
      }

      clearMissedTimer(activeCall.id);

      const session = await buildParticipantJoinResponse(activeCall, auth, chatToken);

      const memberIds = await getMemberUserIds(activeCall.conversationId);
      emitToRooms(
        memberIds.map((uid) => `user:${uid}`),
        "call:accepted",
        {
          callId: activeCall.id,
          conversationId: activeCall.conversationId,
          acceptedByName: auth.displayName,
        },
      );
      if (access.isConversationMember) {
        void sendCallEndedPush(memberIds, activeCall.id, activeCall.conversationId);
      }

      return reply.send({
        session,
        callKind: "direct_call" as const,
        isInvitedParticipant: !access.isConversationMember,
      });
    },
  );

  app.post<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/rejoin",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, parsedCallId.data), eq(callSessions.kind, "direct_call")))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
      }

      if (call.status === "ended") {
        return reply.code(409).send({ error: "Звонок уже завершен" });
      }

      const chatToken = extractBearerToken(request.headers.authorization)!;
      const session = await buildParticipantJoinResponse(call, auth, chatToken);

      return reply.send({ session, status: call.status });
    },
  );

  app.post<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/decline",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, parsedCallId.data))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
      }

      // Если пользователь отклоняет входящее приглашение в уже идущий созвон / встречу —
      // отклоняем ТОЛЬКО его приглашение, не завершая сам созвон
      const declinedInvites = await db
        .update(callInvites)
        .set({ status: "declined", respondedAt: new Date() })
        .where(
          and(
            eq(callInvites.callSessionId, call.id),
            eq(callInvites.inviteeId, auth.sub),
            eq(callInvites.status, "ringing"),
          ),
        )
        .returning();

      if (declinedInvites.length > 0) {
        const dtos = await hydrateCallInvites(declinedInvites);
        for (const dto of dtos) {
          clearInviteMissedTimer(dto.id);
          emitCallInviteUpdated(call, dto);
          void sendCallEndedPush([auth.sub], call.id, call.conversationId, {
            pulseKey: invitePulseKey(dto.id),
          });
        }
        getSocketServer()
          ?.to(`user:${auth.sub}`)
          .emit("call:answered_elsewhere", { callId: call.id });
        return reply.send({ ok: true });
      }

      if (call.kind !== "direct_call") {
        getSocketServer()
          ?.to(`user:${auth.sub}`)
          .emit("call:answered_elsewhere", { callId: call.id });
        return reply.send({ ok: true });
      }

      const memberIds = await getMemberUserIds(call.conversationId);
      const isGroupCall = memberIds.length > 2;

      if (isGroupCall && call.createdById !== auth.sub) {
        getSocketServer()?.to(`user:${auth.sub}`).emit("call:answered_elsewhere", { callId: call.id });
        void sendCallEndedPush([auth.sub], call.id, call.conversationId, { stopPulse: false });
        return reply.send({ ok: true });
      }

      clearMissedTimer(call.id);

      if (call.status === "ringing") {
        const [updated] = await db
          .update(callSessions)
          .set({ status: "ended", endedAt: new Date() })
          .where(and(eq(callSessions.id, call.id), eq(callSessions.status, "ringing")))
          .returning();

        if (updated) {
          callWithVideoMap.delete(call.id);
          await cancelAllRingingInvitesForCall(call);
          await postCallLogMessage(call.conversationId, `Звонок отклонен (${auth.displayName})`);

          const rooms = [
            ...memberIds.map((uid) => `user:${uid}`),
            `conversation:${call.conversationId}`,
          ];
          emitToRooms(rooms, "call:ended", { callId: call.id, reason: "declined" });
          void sendCallEndedPush(memberIds, call.id, call.conversationId);
        }
      }

      return reply.send({ ok: true });
    },
  );

  app.post<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/end",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(and(eq(callSessions.id, parsedCallId.data), eq(callSessions.kind, "direct_call")))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
      }

      // Если выходит 3-й участник, добавленный через звонок из созвона, не обрываем основной звонок
      if (!access.isConversationMember) {
        return reply.send({ ok: true });
      }

      clearMissedTimer(call.id);

      if (call.status !== "ended") {
        const wasRinging = call.status === "ringing";
        const formattedDuration = wasRinging ? null : formatCallDuration(call.createdAt);

        const [updated] = await db
          .update(callSessions)
          .set({ status: "ended", endedAt: new Date() })
          .where(and(eq(callSessions.id, call.id), ne(callSessions.status, "ended")))
          .returning();

        if (updated) {
          callWithVideoMap.delete(call.id);
          clearCallPresence(call.id);
          await cancelAllRingingInvitesForCall(call);

          const logContent = wasRinging
            ? "Отмененный звонок"
            : `Звонок завершен (${formattedDuration})`;
          await postCallLogMessage(call.conversationId, logContent);

          const memberIds = await getMemberUserIds(call.conversationId);
          const rooms = [
            ...memberIds.map((uid) => `user:${uid}`),
            `conversation:${call.conversationId}`,
          ];
          emitToRooms(rooms, "call:ended", {
            callId: call.id,
            reason: wasRinging ? "cancelled" : "ended",
          });
          void sendCallEndedPush(memberIds, call.id, call.conversationId);
        }
      }

      return reply.send({ ok: true });
    },
  );

  // --- Звонок из созвона: пригласить и позвонить коллеге прямо во время активного звонка/встречи ---

  app.post<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/invite",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;
      if (auth.role === "guest") {
        return reply.code(403).send({ error: "Доступно только сотрудникам" });
      }

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Созвон не найден" });
      }

      const parsedBody = inviteToCallSchema.safeParse(request.body ?? {});
      if (!parsedBody.success) {
        return reply
          .code(400)
          .send({ error: "Validation error", details: parsedBody.error.flatten() });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, parsedCallId.data))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Созвон не найден" });
      }
      if (call.status === "ended") {
        return reply.code(409).send({ error: "Созвон уже завершен" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Нет доступа к этому созвону" });
      }

      const requestedIds = Array.from(
        new Set(parsedBody.data.userIds.filter((uid) => uid !== auth.sub)),
      );
      if (requestedIds.length === 0) {
        return reply.code(400).send({ error: "Выберите хотя бы одного коллегу" });
      }

      const targetUsers = await db
        .select({
          id: users.id,
          displayName: users.displayName,
          email: users.email,
          role: users.role,
          isBlocked: users.isBlocked,
        })
        .from(users)
        .where(inArray(users.id, requestedIds));

      const validUsers = targetUsers.filter((u) => !u.isBlocked && u.role !== "guest");
      if (validUsers.length === 0) {
        return reply.code(404).send({ error: "Указанные сотрудники не найдены" });
      }

      const dtos = await dispatchMeetingCallInvites({
        call,
        inviterId: auth.sub,
        inviterName: auth.displayName,
        targetUsers: validUsers,
        withVideo: parsedBody.data.withVideo,
      });

      return reply.code(201).send({ invites: dtos });
    },
  );

  app.get<{ Params: { callId: string } }>(
    "/api/v1/calls/:callId/invites",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      if (!parsedCallId.success) {
        return reply.code(404).send({ error: "Созвон не найден" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, parsedCallId.data))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Созвон не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Нет доступа к этому созвону" });
      }

      const rows = await db
        .select()
        .from(callInvites)
        .where(eq(callInvites.callSessionId, call.id))
        .orderBy(desc(callInvites.createdAt))
        .limit(50);

      const invites = await hydrateCallInvites(rows);
      return reply.send({ invites });
    },
  );

  app.post<{ Params: { callId: string; inviteId: string } }>(
    "/api/v1/calls/:callId/invites/:inviteId/cancel",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;
      if (auth.role === "guest") {
        return reply.code(403).send({ error: "Доступно только сотрудникам" });
      }

      const parsedCallId = uuidSchema.safeParse(request.params.callId);
      const parsedInviteId = uuidSchema.safeParse(request.params.inviteId);
      if (!parsedCallId.success || !parsedInviteId.success) {
        return reply.code(404).send({ error: "Приглашение не найдено" });
      }

      const [call] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, parsedCallId.data))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Созвон не найден" });
      }

      const access = await canUserAccessCallSession(call, auth);
      if (!access.allowed) {
        return reply.code(403).send({ error: "Нет доступа к этому созвону" });
      }

      const [updated] = await db
        .update(callInvites)
        .set({ status: "cancelled", respondedAt: new Date() })
        .where(
          and(
            eq(callInvites.id, parsedInviteId.data),
            eq(callInvites.callSessionId, call.id),
            eq(callInvites.status, "ringing"),
          ),
        )
        .returning();

      if (!updated) {
        return reply.send({ ok: true });
      }

      clearInviteMissedTimer(updated.id);
      const [dto] = await hydrateCallInvites([updated]);
      if (dto) {
        emitCallInviteUpdated(call, dto);
      }

      emitToRooms([`user:${updated.inviteeId}`], "call:ended", {
        callId: call.id,
        reason: "cancelled",
      });
      void sendCallEndedPush([updated.inviteeId], call.id, call.conversationId, {
        pulseKey: invitePulseKey(updated.id),
      });

      return reply.send({ ok: true, invite: dto ?? null });
    },
  );

  app.get("/api/v1/calls/active", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const activeCutoff = new Date(Date.now() - MISSED_CALL_TIMEOUT_MS - 20_000);

    const [directRows, inviteRows] = await Promise.all([
      db
        .select({
          callId: callSessions.id,
          conversationId: callSessions.conversationId,
          callTitle: callSessions.title,
          conversationTitle: conversations.title,
          callerId: users.id,
          callerName: users.displayName,
          status: callSessions.status,
          createdAt: callSessions.createdAt,
        })
        .from(callSessions)
        .innerJoin(
          conversationMembers,
          and(
            eq(conversationMembers.conversationId, callSessions.conversationId),
            eq(conversationMembers.userId, auth.sub),
          ),
        )
        .innerJoin(conversations, eq(conversations.id, callSessions.conversationId))
        .innerJoin(users, eq(users.id, callSessions.createdById))
        .where(
          and(
            eq(callSessions.kind, "direct_call"),
            eq(callSessions.status, "ringing"),
            ne(callSessions.createdById, auth.sub),
            gte(callSessions.createdAt, activeCutoff),
          ),
        )
        .orderBy(desc(callSessions.createdAt)),

      db
        .select({
          inviteId: callInvites.id,
          callId: callSessions.id,
          callKind: callSessions.kind,
          conversationId: callSessions.conversationId,
          callTitle: callSessions.title,
          callerId: users.id,
          callerName: users.displayName,
          withVideo: callInvites.withVideo,
          createdAt: callInvites.createdAt,
        })
        .from(callInvites)
        .innerJoin(callSessions, eq(callSessions.id, callInvites.callSessionId))
        .innerJoin(users, eq(users.id, callInvites.inviterId))
        .where(
          and(
            eq(callInvites.inviteeId, auth.sub),
            eq(callInvites.status, "ringing"),
            ne(callSessions.status, "ended"),
            gte(callInvites.createdAt, activeCutoff),
          ),
        )
        .orderBy(desc(callInvites.createdAt)),
    ]);

    const byCallId = new Map<string, DirectCallDTO>();

    for (const row of inviteRows) {
      byCallId.set(row.callId, {
        callId: row.callId,
        conversationId: row.conversationId,
        conversationTitle: row.callTitle?.trim() || row.callerName,
        callerId: row.callerId,
        callerName: row.callerName,
        withVideo: row.withVideo,
        status: "ringing",
        createdAt: row.createdAt.toISOString(),
        callKind: row.callKind,
        inviteId: row.inviteId,
      });
    }

    for (const row of directRows) {
      if (byCallId.has(row.callId)) continue;
      byCallId.set(row.callId, {
        callId: row.callId,
        conversationId: row.conversationId,
        conversationTitle: row.conversationTitle?.trim() || row.callTitle || row.callerName,
        callerId: row.callerId,
        callerName: row.callerName,
        withVideo: callWithVideoMap.get(row.callId) ?? true,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        callKind: "direct_call",
        inviteId: null,
      });
    }

    const incomingCalls = Array.from(byCallId.values()).sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );

    return reply.send({ incomingCalls });
  });
}
