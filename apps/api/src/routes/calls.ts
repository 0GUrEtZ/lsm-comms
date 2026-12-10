import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import {
  startDirectCallSchema,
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
  callSessions,
  conversationMembers,
  conversations,
  messages,
  recordings,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import { extractBearerToken, type UserTokenPayload } from "../services/auth.js";
import { createLivekitParticipantToken } from "../services/livekit.js";
import {
  sendCallEndedPush,
  sendCallMissedPush,
  startIncomingCallPushPulse,
} from "../services/web-push.js";
import { requireUser } from "./auth.js";

const MISSED_CALL_TIMEOUT_MS = 40_000;
const uuidSchema = z.string().uuid();

const missedTimers = new Map<string, NodeJS.Timeout>();
const callWithVideoMap = new Map<string, boolean>();

function clearMissedTimer(callId: string): void {
  const timer = missedTimers.get(callId);
  if (timer) {
    clearTimeout(timer);
    missedTimers.delete(callId);
  }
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

export async function registerCallRoutes(app: FastifyInstance): Promise<void> {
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
        .where(and(eq(callSessions.id, parsedCallId.data), eq(callSessions.kind, "direct_call")))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const member = await isConversationMember(call.conversationId, auth.sub);
      if (!member) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
      }

      if (call.status === "ended") {
        return reply.code(409).send({ error: "Звонок уже завершен" });
      }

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

      clearMissedTimer(call.id);

      const chatToken = extractBearerToken(request.headers.authorization)!;
      const session = await buildParticipantJoinResponse(activeCall, auth, chatToken);

      const io = getSocketServer();
      io?.to(`user:${auth.sub}`).emit("call:answered_elsewhere", { callId: call.id });

      const memberIds = await getMemberUserIds(call.conversationId);
      emitToRooms(
        memberIds.map((uid) => `user:${uid}`),
        "call:accepted",
        {
          callId: call.id,
          conversationId: call.conversationId,
          acceptedByName: auth.displayName,
        },
      );
      void sendCallEndedPush(memberIds, call.id, call.conversationId);

      return reply.send({ session });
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
        .where(and(eq(callSessions.id, parsedCallId.data), eq(callSessions.kind, "direct_call")))
        .limit(1);

      if (!call) {
        return reply.code(404).send({ error: "Звонок не найден" });
      }

      const member = await isConversationMember(call.conversationId, auth.sub);
      if (!member) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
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

      const member = await isConversationMember(call.conversationId, auth.sub);
      if (!member) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого звонка" });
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

  app.get("/api/v1/calls/active", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const rows = await db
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
        ),
      )
      .orderBy(desc(callSessions.createdAt));

    const incomingCalls: DirectCallDTO[] = rows.map((row) => ({
      callId: row.callId,
      conversationId: row.conversationId,
      conversationTitle: row.conversationTitle?.trim() || row.callTitle || row.callerName,
      callerId: row.callerId,
      callerName: row.callerName,
      withVideo: callWithVideoMap.get(row.callId) ?? true,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    }));

    return reply.send({ incomingCalls });
  });
}
