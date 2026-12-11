import { randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, desc, eq, gte, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import {
  agentStatusUpdateSchema,
  agentToolExecutionSchema,
  connectorCreateMeetingSchema,
  connectorHeartbeatSchema,
  connectorRoomEndSchema,
  connectorRoomInviteSchema,
  connectorRoomLobbySchema,
  connectorRoomModerateSchema,
  connectorRoomRecordingSchema,
  connectorRoomSettingsSchema,
  connectorSpeechSchema,
  registerAgentSchema,
  speakerPrivilegeTierSchema,
  type AgentHeartbeatEventDTO,
  type AgentSpeechEventDTO,
  type AgentToolExecutionDTO,
  type ChatMessageDTO,
  type SpeakerPrivilegeTier,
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
  meetingParticipants,
  meetingTranscriptSegments,
  messages,
  recordings,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import {
  getRuntimeAiConfig,
  saveOAuthTokens,
  setLatestMeetingHeartbeat,
} from "../services/ai-config.js";
import {
  dispatchCallEndedWebhooks,
  dispatchRecordingReadyWebhooks,
} from "../services/ai-connector.js";
import { recordAuditLog } from "../services/audit.js";
import {
  extractBearerToken,
  signConnectorToken,
  verifyAuthToken,
  verifyRecordingDownloadToken,
  type ConnectorTokenPayload,
} from "../services/auth.js";
import { createLivekitParticipantToken, receiveLivekitWebhook } from "../services/livekit.js";
import {
  controlRoomEndMeeting,
  controlRoomInviteColleague,
  controlRoomLobby,
  controlRoomModeration,
  controlRoomRecording,
  controlRoomSettings,
  getRoomLiveState,
} from "../services/meeting-control.js";
import { verifyRequesterTierFromDb } from "../services/meeting-security.js";
import { headObjectSizeFromS3, streamS3ToFastifyReply } from "../services/s3.js";
import { validateOutboundUrl } from "../services/url-guard.js";
import { requireUser } from "./auth.js";
import { postSystemMessage } from "./meetings.js";

const connectorMessageSchema = z.object({
  content: z.string().trim().min(1).max(8000),
  type: z.enum(["text", "ai_summary"]).default("text"),
  replyToId: z.string().uuid().optional(),
});

async function requireConnector(
  request: FastifyRequest,
  reply: FastifyReply,
  options?: { allowRecentDisconnectMs?: number },
): Promise<ConnectorTokenPayload | null> {
  const token = extractBearerToken(request.headers.authorization);
  const auth = token ? await verifyAuthToken(token) : null;
  if (!auth || auth.kind !== "connector") {
    await reply.code(401).send({ error: "Invalid connector token" });
    return null;
  }

  const [session] = await db
    .select({
      id: aiAgentSessions.id,
      status: aiAgentSessions.status,
      endedAt: aiAgentSessions.endedAt,
    })
    .from(aiAgentSessions)
    .where(eq(aiAgentSessions.id, auth.sessionId))
    .limit(1);

  if (!session || session.status === "error") {
    await reply.code(401).send({ error: "Agent session is no longer active" });
    return null;
  }
  if (session.status === "disconnected") {
    const graceMs = options?.allowRecentDisconnectMs ?? 0;
    const withinGrace =
      graceMs > 0 &&
      session.endedAt !== null &&
      Date.now() - session.endedAt.getTime() <= graceMs;
    if (!withinGrace) {
      await reply.code(401).send({ error: "Agent session is no longer active" });
      return null;
    }
  }

  return auth;
}

async function requireAgentSecret(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<typeof aiAgents.$inferSelect | null> {
  const raw = request.headers["x-lsm-agent-secret"];
  const secret = Array.isArray(raw) ? raw[0] : raw;
  if (!secret || secret.length < 16) {
    await reply.code(401).send({ error: "Missing agent secret" });
    return null;
  }

  const enabledAgents = await db
    .select()
    .from(aiAgents)
    .where(eq(aiAgents.enabled, true));

  const secretBuf = Buffer.from(secret, "utf8");
  for (const agent of enabledAgents) {
    const candidateBuf = Buffer.from(agent.webhookSecret, "utf8");
    if (candidateBuf.length === secretBuf.length && timingSafeEqual(candidateBuf, secretBuf)) {
      return agent;
    }
  }

  await reply.code(401).send({ error: "Invalid agent secret" });
  return null;
}

async function emitAiSummaryRespectingPolicy(
  conversationId: string,
  dto: ChatMessageDTO,
): Promise<void> {
  const io = getSocketServer();
  if (!io) return;

  const [meeting] = await db
    .select()
    .from(callSessions)
    .where(
      and(
        eq(callSessions.conversationId, conversationId),
        eq(callSessions.kind, "meeting"),
      ),
    )
    .limit(1);

  if (!meeting) return;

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
    io.to(rooms).emit("message:new", dto);
  }
}

export async function registerConnectorRoutes(app: FastifyInstance): Promise<void> {
  // Список доступных ИИ-агентов для UI встречи
  app.get("/api/v1/agents", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const list = await db
      .select({
        id: aiAgents.id,
        slug: aiAgents.slug,
        displayName: aiAgents.displayName,
        avatarUrl: aiAgents.avatarUrl,
        capabilities: aiAgents.capabilities,
        defaultMode: aiAgents.defaultMode,
        enabled: aiAgents.enabled,
      })
      .from(aiAgents)
      .where(eq(aiAgents.enabled, true));

    return reply.send({ agents: list });
  });

  // Регистрация нового внешнего ИИ-агента (admin)
  app.post("/api/v1/agents", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;
    if (auth.role !== "admin") {
      return reply.code(403).send({ error: "Admin role required" });
    }

    const parsed = registerAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const urlCheck = await validateOutboundUrl(parsed.data.webhookUrl, {
      requireHttps: false,
      allowPrivateNetwork: true,
    });
    if (!urlCheck.ok) {
      return reply.code(400).send({ error: `Недопустимый webhookUrl: ${urlCheck.error}` });
    }

    const [created] = await db
      .insert(aiAgents)
      .values({
        slug: parsed.data.slug,
        displayName: parsed.data.displayName,
        avatarUrl: parsed.data.avatarUrl ?? null,
        webhookUrl: parsed.data.webhookUrl,
        webhookSecret: parsed.data.webhookSecret,
        capabilities: parsed.data.capabilities,
        defaultMode: parsed.data.defaultMode,
      })
      .returning();

    void recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.agent_created",
      targetType: "ai_agent",
      targetId: created!.id,
      summary: `Зарегистрирован ИИ-агент «${created!.displayName}» (${created!.slug})`,
      metadata: {
        slug: created!.slug,
        webhookUrl: created!.webhookUrl,
        capabilities: created!.capabilities,
      },
      ipAddress: request.ip,
    });

    return reply.code(201).send({
      agent: {
        id: created!.id,
        slug: created!.slug,
        displayName: created!.displayName,
        capabilities: created!.capabilities,
        defaultMode: created!.defaultMode,
      },
    });
  });

  // --- Scoped AI Agent Connector REST API (вызывается внешним сервисом ИИ-агента) ---

  app.get<{ Params: { id: string } }>(
    "/api/v1/connector/conversations/:id/messages",
    async (request, reply) => {
      const auth = await requireConnector(request, reply);
      if (!auth) return;

      if (auth.conversationId !== request.params.id || !auth.capabilities.includes("chat_read")) {
        return reply.code(403).send({ error: "Forbidden for this agent session" });
      }

      const rows = await db
        .select()
        .from(messages)
        .where(eq(messages.conversationId, request.params.id))
        .orderBy(asc(messages.createdAt))
        .limit(200);

      return reply.send({
        messages: rows.map((row) => ({
          id: row.id,
          senderName: row.senderName,
          senderRole: row.senderRole,
          type: row.type,
          content: row.content,
          createdAt: row.createdAt.toISOString(),
        })),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/connector/conversations/:id/messages",
    async (request, reply) => {
      const parsed = connectorMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const auth = await requireConnector(request, reply, {
        allowRecentDisconnectMs: parsed.data.type === "ai_summary" ? 10_000 : 5_000,
      });
      if (!auth) return;

      if (auth.conversationId !== request.params.id || !auth.capabilities.includes("chat_write")) {
        return reply.code(403).send({ error: "Forbidden for this agent session" });
      }

      let validReplyToId: string | null = null;
      if (parsed.data.replyToId) {
        const [parent] = await db
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.id, parsed.data.replyToId),
              eq(messages.conversationId, request.params.id),
            ),
          )
          .limit(1);
        if (parent) {
          validReplyToId = parent.id;
        }
      }

      const [inserted] = await db
        .insert(messages)
        .values({
          conversationId: request.params.id,
          senderId: null,
          senderName: auth.agentName,
          senderRole: "ai_agent",
          type: parsed.data.type,
          content: parsed.data.content,
          replyToId: validReplyToId,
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

      const io = getSocketServer();
      if (dto.type === "ai_summary") {
        // Respect meeting transcriptAccess policy on real-time broadcasts (never leak to guests/unauthorized users)
        const [meeting] = await db
          .select()
          .from(callSessions)
          .where(
            and(
              eq(callSessions.conversationId, request.params.id),
              eq(callSessions.kind, "meeting"),
            ),
          )
          .limit(1);

        if (meeting && io) {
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
            io.to(rooms).emit("message:new", dto);
          }
        }
      } else {
        io?.to(`conversation:${request.params.id}`).emit("message:new", dto);
      }
      return reply.code(201).send({ message: dto });
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/status",
    async (request, reply) => {
      const auth = await requireConnector(request, reply, { allowRecentDisconnectMs: 5_000 });
      if (!auth) return;

      if (auth.sessionId !== request.params.sessionId) {
        return reply.code(403).send({ error: "Session mismatch" });
      }

      const parsed = agentStatusUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [updated] = await db
        .update(aiAgentSessions)
        .set({
          status: parsed.data.status,
          endedAt: parsed.data.status === "disconnected" ? new Date() : null,
        })
        .where(eq(aiAgentSessions.id, request.params.sessionId))
        .returning();

      if (!updated) {
        return reply.code(404).send({ error: "Session not found" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, updated.callSessionId))
        .limit(1);

      if (meeting) {
        getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("meeting:agent_status", {
          meetingId: meeting.id,
          sessionId: updated.id,
          agentId: updated.agentId,
          displayName: auth.agentName,
          mode: updated.mode,
          status: updated.status,
          detail: parsed.data.detail ?? null,
        });
      }

      return reply.send({ ok: true, status: updated.status });
    },
  );

  // --- Connector v2: Runtime Config, Speech, Heartbeat, Tool Logs, Post-Summary & Comms Tools ---

  app.get("/api/v1/connector/config", async (request, reply) => {
    const agent = await requireAgentSecret(request, reply);
    if (!agent) return;
    const config = await getRuntimeAiConfig();
    return reply.send({ config });
  });

  app.post("/api/v1/connector/oauth/tokens", async (request, reply) => {
    const agent = await requireAgentSecret(request, reply);
    if (!agent) return;

    const schema = z.object({
      accessToken: z.string().min(4).max(4000),
      refreshToken: z.string().max(4000).nullable().optional(),
      expiresAt: z.string().datetime().nullable().optional(),
    });
    const parsed = schema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid token payload" });
    }

    await saveOAuthTokens({
      accessToken: parsed.data.accessToken,
      refreshToken: parsed.data.refreshToken,
      expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null,
    });
    return reply.send({ ok: true });
  });

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/speech",
    async (request, reply) => {
      const auth = await requireConnector(request, reply, { allowRecentDisconnectMs: 5_000 });
      if (!auth) return;
      if (auth.sessionId !== request.params.sessionId) {
        return reply.code(403).send({ error: "Session mismatch" });
      }

      const parsed = connectorSpeechSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [session] = await db
        .select()
        .from(aiAgentSessions)
        .where(eq(aiAgentSessions.id, auth.sessionId))
        .limit(1);
      if (!session) return reply.code(404).send({ error: "Session not found" });

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, session.callSessionId))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Meeting not found" });

      if (!auth.capabilities.includes("voice_speak")) {
        return reply.code(403).send({ error: "Agent lacks voice_speak capability" });
      }

      let chatMessageId: string | null = null;
      if (parsed.data.alsoPostToChat && auth.capabilities.includes("chat_write")) {
        const [inserted] = await db
          .insert(messages)
          .values({
            conversationId: meeting.conversationId,
            senderId: null,
            senderName: auth.agentName,
            senderRole: "ai_agent",
            type: "text",
            content: parsed.data.chatText ?? parsed.data.text,
          })
          .returning();

        if (inserted) {
          chatMessageId = inserted.id;
          const dto: ChatMessageDTO = {
            id: inserted.id,
            conversationId: inserted.conversationId,
            senderId: inserted.senderId,
            senderName: inserted.senderName,
            senderRole: inserted.senderRole,
            type: inserted.type,
            content: inserted.content,
            replyToId: inserted.replyToId,
            pinnedAt: inserted.pinnedAt?.toISOString() ?? null,
            createdAt: inserted.createdAt.toISOString(),
          };
          getSocketServer()?.to(`conversation:${meeting.conversationId}`).emit("message:new", dto);
        }
      }

      const speechEvent: AgentSpeechEventDTO = {
        meetingId: meeting.id,
        sessionId: session.id,
        speechId: parsed.data.speechId || `sp_${randomBytes(6).toString("hex")}`,
        agentName: auth.agentName,
        text: parsed.data.text,
        chatMessageId,
        priority: parsed.data.priority,
        ttsEngine: parsed.data.ttsEngine,
        deliveredViaLivekit: Boolean(parsed.data.deliveredViaLivekit),
        audioBase64: parsed.data.audioBase64 ?? null,
        audioMimeType: parsed.data.audioMimeType ?? null,
        replyToSpeaker: parsed.data.replyToSpeaker ?? null,
        createdAt: new Date().toISOString(),
      };

      getSocketServer()
        ?.to(`conversation:${meeting.conversationId}`)
        .emit("meeting:agent_speech", speechEvent);

      return reply.code(201).send({ ok: true, speech: speechEvent });
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/heartbeat",
    async (request, reply) => {
      const auth = await requireConnector(request, reply);
      if (!auth) return;
      if (auth.sessionId !== request.params.sessionId) {
        return reply.code(403).send({ error: "Session mismatch" });
      }

      const parsed = connectorHeartbeatSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [session] = await db
        .select()
        .from(aiAgentSessions)
        .where(eq(aiAgentSessions.id, auth.sessionId))
        .limit(1);
      if (!session) return reply.code(404).send({ error: "Session not found" });

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, session.callSessionId))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Meeting not found" });

      const hbEvent: AgentHeartbeatEventDTO = {
        meetingId: meeting.id,
        sessionId: session.id,
        agentName: auth.agentName,
        tickNumber: parsed.data.tickNumber,
        summary: parsed.data.summary,
        decision: parsed.data.decision,
        confidence: parsed.data.confidence,
        reason: parsed.data.reason,
        activeSpeakers: parsed.data.activeSpeakers,
        utteranceCount: parsed.data.utteranceCount,
        toolCallsCount: parsed.data.toolCallsCount,
        timestamp: new Date().toISOString(),
      };

      setLatestMeetingHeartbeat(hbEvent);
      getSocketServer()
        ?.to(`conversation:${meeting.conversationId}`)
        .emit("meeting:agent_heartbeat", hbEvent);

      return reply.send({ ok: true, heartbeat: hbEvent });
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/tool-log",
    async (request, reply) => {
      const auth = await requireConnector(request, reply, { allowRecentDisconnectMs: 120_000 });
      if (!auth) return;
      if (auth.sessionId !== request.params.sessionId) {
        return reply.code(403).send({ error: "Session mismatch" });
      }

      const parsed = agentToolExecutionSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [session] = await db
        .select()
        .from(aiAgentSessions)
        .where(eq(aiAgentSessions.id, auth.sessionId))
        .limit(1);
      if (!session) return reply.code(404).send({ error: "Session not found" });

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, session.callSessionId))
        .limit(1);

      const [inserted] = await db
        .insert(aiAgentToolLogs)
        .values({
          callSessionId: session.callSessionId,
          agentSessionId: session.id,
          agentId: auth.agentId,
          toolName: parsed.data.toolName,
          provider: parsed.data.provider,
          status: parsed.data.status,
          summary: parsed.data.summary,
          url: parsed.data.url ?? null,
          inputJson: parsed.data.input ?? {},
          outputJson: parsed.data.output ?? {},
        })
        .returning();

      const dto: AgentToolExecutionDTO = {
        id: inserted!.id,
        meetingId: inserted!.callSessionId,
        sessionId: inserted!.agentSessionId,
        toolName: inserted!.toolName,
        provider: inserted!.provider,
        status: inserted!.status,
        summary: inserted!.summary,
        url: inserted!.url,
        createdAt: inserted!.createdAt.toISOString(),
      };

      if (meeting) {
        getSocketServer()
          ?.to(`conversation:${meeting.conversationId}`)
          .emit("meeting:agent_tool_log", dto);
      }

      void recordAuditLog({
        actorName: auth.agentName,
        actorRole: "ai_agent",
        action: `ai_agent.tool.${parsed.data.provider}`,
        targetType: "meeting",
        targetId: session.callSessionId,
        summary: `${auth.agentName}: ${parsed.data.summary}`,
        metadata: {
          toolName: parsed.data.toolName,
          provider: parsed.data.provider,
          status: parsed.data.status,
          url: parsed.data.url ?? null,
        },
      });

      return reply.code(201).send({ log: dto });
    },
  );

  // Получить транскрипт встречи (для реконнекта агента или постобработки)
  app.get<{ Params: { meetingId: string } }>(
    "/api/v1/connector/meetings/:meetingId/transcript",
    async (request, reply) => {
      const hasAgentSecret = Boolean(request.headers["x-lsm-agent-secret"]);
      if (hasAgentSecret) {
        const agent = await requireAgentSecret(request, reply);
        if (!agent) return;
      } else {
        const auth = await requireConnector(request, reply, { allowRecentDisconnectMs: 600_000 });
        if (!auth) return;
        const [session] = await db
          .select({ callSessionId: aiAgentSessions.callSessionId })
          .from(aiAgentSessions)
          .where(eq(aiAgentSessions.id, auth.sessionId))
          .limit(1);
        if (!session || session.callSessionId !== request.params.meetingId) {
          return reply.code(403).send({ error: "Meeting scope mismatch" });
        }
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.meetingId))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Meeting not found" });

      const rows = await db
        .select()
        .from(meetingTranscriptSegments)
        .where(eq(meetingTranscriptSegments.callSessionId, meeting.id))
        .orderBy(asc(meetingTranscriptSegments.createdAt))
        .limit(2000);

      const segments: TranscriptUtteranceDTO[] = rows.map((r) => ({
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

      return reply.send({
        meeting: {
          id: meeting.id,
          title: meeting.title,
          description: meeting.description,
          conversationId: meeting.conversationId,
          status: meeting.status,
          createdAt: meeting.createdAt.toISOString(),
        },
        segments,
      });
    },
  );

  // Постобработка: публикация итогового ai_summary после recording.ready / call.ended (работает и после закрытия сессии!)
  app.post<{ Params: { meetingId: string } }>(
    "/api/v1/connector/meetings/:meetingId/summary",
    async (request, reply) => {
      const agent = await requireAgentSecret(request, reply);
      if (!agent) return;

      const bodySchema = z.object({
        content: z.string().trim().min(1).max(16000),
        transcriptText: z.string().max(100_000).optional(),
        source: z.enum(["recording_postprocess", "transcript_summary"]).default("recording_postprocess"),
      });
      const parsed = bodySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Invalid summary payload" });
      }

      const [meeting] = await db
        .select()
        .from(callSessions)
        .where(eq(callSessions.id, request.params.meetingId))
        .limit(1);
      if (!meeting) return reply.code(404).send({ error: "Meeting not found" });

      // Если пришёл серверный транскрипт из записи — сохраняем его как сегмент для полноты истории
      if (parsed.data.transcriptText && parsed.data.transcriptText.trim().length > 0) {
        await db.insert(meetingTranscriptSegments).values({
          callSessionId: meeting.id,
          speakerUserId: null,
          speakerIdentity: "server:whisper",
          speakerName: "Транскрипт записи (локальный STT)",
          text: parsed.data.transcriptText.trim().slice(0, 12000),
          source: "server_whisper",
          language: "ru",
          isFinal: true,
          wakeWordDetected: false,
        });
      }

      const [inserted] = await db
        .insert(messages)
        .values({
          conversationId: meeting.conversationId,
          senderId: null,
          senderName: agent.displayName,
          senderRole: "ai_agent",
          type: "ai_summary",
          content: parsed.data.content,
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

      await emitAiSummaryRespectingPolicy(meeting.conversationId, dto);
      return reply.code(201).send({ message: dto });
    },
  );

  // Восстановление активной сессии ИИ-агентом после перезапуска сервиса
  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/bootstrap",
    async (request, reply) => {
      const agent = await requireAgentSecret(request, reply);
      if (!agent) return;

      const [row] = await db
        .select({
          session: aiAgentSessions,
          meeting: callSessions,
        })
        .from(aiAgentSessions)
        .innerJoin(callSessions, eq(aiAgentSessions.callSessionId, callSessions.id))
        .where(
          and(
            eq(aiAgentSessions.id, request.params.sessionId),
            eq(aiAgentSessions.agentId, agent.id),
          ),
        )
        .limit(1);

      if (
        !row ||
        row.session.status === "disconnected" ||
        row.session.status === "error" ||
        row.meeting.status === "ended"
      ) {
        return reply.code(404).send({ error: "Active agent session not found" });
      }

      const bearerToken = await signConnectorToken({
        sessionId: row.session.id,
        agentId: agent.id,
        agentName: agent.displayName,
        conversationId: row.meeting.conversationId,
        capabilities: agent.capabilities,
      });

      const canPublish =
        row.session.mode === "active_voice" && agent.capabilities.includes("voice_speak");
      const lkToken = await createLivekitParticipantToken({
        roomName: row.meeting.livekitRoomName,
        identity: row.session.livekitIdentity,
        name: agent.displayName,
        isExternal: false,
        isAiAgent: true,
        canSubscribe: agent.capabilities.includes("voice_listen"),
        canPublish,
      });

      return reply.send({
        sessionId: row.session.id,
        meetingId: row.meeting.id,
        conversationId: row.meeting.conversationId,
        mode: row.session.mode,
        livekitRoomName: row.meeting.livekitRoomName,
        bearerToken,
        livekit: {
          url: env.LIVEKIT_PUBLIC_URL,
          roomName: row.meeting.livekitRoomName,
          token: lkToken,
          identity: row.session.livekitIdentity,
          canPublish,
        },
      });
    },
  );

  // --- Room Control Connector API (3-tier security: organizer / internal / external=403) ---

  function safeDecodeHeader(raw: string | undefined): string | null {
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  function extractHeaderRequester(request: FastifyRequest, bodyObj?: Record<string, unknown>) {
    const hdrUid = request.headers["x-lsm-requester-user-id"];
    const hdrIdent = request.headers["x-lsm-requester-identity"];
    const hdrName = request.headers["x-lsm-requester-name"];
    const hdrTier = request.headers["x-lsm-requester-tier"];
    const rawTier =
      (typeof bodyObj?.requesterTier === "string" ? bodyObj.requesterTier : undefined) ??
      (Array.isArray(hdrTier) ? hdrTier[0] : hdrTier);
    const parsedTier = rawTier ? speakerPrivilegeTierSchema.safeParse(rawTier) : null;

    return {
      requesterUserId:
        (typeof bodyObj?.requesterUserId === "string" ? bodyObj.requesterUserId : null) ??
        (Array.isArray(hdrUid) ? hdrUid[0] : hdrUid) ??
        null,
      requesterIdentity:
        (typeof bodyObj?.requesterIdentity === "string" ? bodyObj.requesterIdentity : null) ??
        (Array.isArray(hdrIdent) ? hdrIdent[0] : hdrIdent) ??
        null,
      requesterName:
        (typeof bodyObj?.requesterName === "string" ? bodyObj.requesterName : null) ??
        safeDecodeHeader(Array.isArray(hdrName) ? hdrName[0] : hdrName),
      requesterTier: parsedTier?.success ? (parsedTier.data as SpeakerPrivilegeTier) : undefined,
    };
  }

  async function resolveRoomControlSession(
    request: FastifyRequest<{ Params: { sessionId: string } }>,
    reply: FastifyReply,
  ) {
    const auth = await requireConnector(request, reply);
    if (!auth) return null;
    if (auth.sessionId !== request.params.sessionId) {
      await reply.code(403).send({ error: "Session mismatch" });
      return null;
    }
    if (!auth.capabilities.includes("room_control")) {
      await reply.code(403).send({ error: "Agent lacks room_control capability" });
      return null;
    }

    const [session] = await db
      .select()
      .from(aiAgentSessions)
      .where(eq(aiAgentSessions.id, auth.sessionId))
      .limit(1);
    if (!session) {
      await reply.code(404).send({ error: "Session not found" });
      return null;
    }

    const [meeting] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.id, session.callSessionId))
      .limit(1);
    if (!meeting) {
      await reply.code(404).send({ error: "Meeting not found" });
      return null;
    }

    return { auth, session, meeting };
  }

  app.get<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/state",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const actor = await verifyRequesterTierFromDb(ctx.meeting, extractHeaderRequester(request));
      const result = await getRoomLiveState(ctx.meeting, actor);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/recording",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomRecordingSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomRecording(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/moderate",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomModerateSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomModeration(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/lobby",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomLobbySchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomLobby(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/settings",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomSettingsSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomSettings(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/invite",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomInviteSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomInviteColleague(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  app.post<{ Params: { sessionId: string } }>(
    "/api/v1/connector/sessions/:sessionId/room/end",
    async (request, reply) => {
      const ctx = await resolveRoomControlSession(request, reply);
      if (!ctx) return;

      const parsed = connectorRoomEndSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const actor = await verifyRequesterTierFromDb(
        ctx.meeting,
        extractHeaderRequester(request, parsed.data as Record<string, unknown>),
      );
      const result = await controlRoomEndMeeting(ctx.meeting, actor, parsed.data);
      return reply.code(result.statusCode ?? (result.ok ? 200 : 400)).send(result);
    },
  );

  // Comms Tool: Поиск сотрудников (для создания встреч и назначения задач)
  app.get<{ Querystring: { q?: string } }>(
    "/api/v1/connector/comms/users",
    async (request, reply) => {
      const auth = await requireConnector(request, reply);
      if (!auth) return;

      const reqMeta = extractHeaderRequester(request);
      if (reqMeta.requesterUserId || reqMeta.requesterIdentity || reqMeta.requesterTier) {
        const actor = await verifyRequesterTierFromDb({ id: "", createdById: null }, reqMeta);
        if (actor.tier === "external") {
          return reply.code(403).send({
            error: "Внешним участникам недоступен корпоративный каталог сотрудников",
          });
        }
      }

      const q = (request.query.q ?? "").trim().toLowerCase();
      const rows = await db
        .select({
          id: users.id,
          displayName: users.displayName,
          email: users.email,
          role: users.role,
          tags: users.tags,
        })
        .from(users)
        .where(and(ne(users.role, "guest"), eq(users.isBlocked, false)))
        .limit(200);

      const filtered = q
        ? rows.filter(
            (u) =>
              u.displayName.toLowerCase().includes(q) ||
              (u.email ?? "").toLowerCase().includes(q) ||
              u.tags.some((t) => t.toLowerCase().includes(q)),
          )
        : rows;

      return reply.send({ users: filtered.slice(0, 50) });
    },
  );

  // Comms Tool: Список ближайших встреч (для проверки расписания)
  app.get("/api/v1/connector/comms/meetings", async (request, reply) => {
    const auth = await requireConnector(request, reply);
    if (!auth) return;

    const reqMeta = extractHeaderRequester(request);
    if (reqMeta.requesterUserId || reqMeta.requesterIdentity || reqMeta.requesterTier) {
      const actor = await verifyRequesterTierFromDb({ id: "", createdById: null }, reqMeta);
      if (actor.tier === "external") {
        return reply.code(403).send({
          error: "Внешним участникам недоступен список корпоративных встреч",
        });
      }
    }

    const [agentSession] = await db
      .select({ callSessionId: aiAgentSessions.callSessionId })
      .from(aiAgentSessions)
      .where(eq(aiAgentSessions.id, auth.sessionId))
      .limit(1);
    if (!agentSession) return reply.code(404).send({ error: "Session not found" });

    const [sourceMeeting] = await db
      .select({ id: callSessions.id, createdById: callSessions.createdById })
      .from(callSessions)
      .where(eq(callSessions.id, agentSession.callSessionId))
      .limit(1);

    const allowedUserIds = new Set<string>();
    if (sourceMeeting?.createdById) allowedUserIds.add(sourceMeeting.createdById);
    if (sourceMeeting) {
      const sourceParticipants = await db
        .select({ userId: meetingParticipants.userId })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.callSessionId, sourceMeeting.id));
      for (const p of sourceParticipants) allowedUserIds.add(p.userId);
    }

    const allowedMeetingIds = new Set<string>();
    if (sourceMeeting) allowedMeetingIds.add(sourceMeeting.id);
    if (allowedUserIds.size > 0) {
      const memberMeetings = await db
        .select({ callSessionId: meetingParticipants.callSessionId })
        .from(meetingParticipants)
        .where(inArray(meetingParticipants.userId, Array.from(allowedUserIds)));
      for (const m of memberMeetings) allowedMeetingIds.add(m.callSessionId);
    }

    if (allowedMeetingIds.size === 0) {
      return reply.send({ meetings: [] });
    }

    const nowMinus1h = new Date(Date.now() - 60 * 60 * 1000);
    const rows = await db
      .select({
        id: callSessions.id,
        title: callSessions.title,
        inviteSlug: callSessions.inviteSlug,
        status: callSessions.status,
        scheduledAt: callSessions.scheduledAt,
        durationMinutes: callSessions.durationMinutes,
      })
      .from(callSessions)
      .where(
        and(
          eq(callSessions.kind, "meeting"),
          gte(callSessions.createdAt, nowMinus1h),
          inArray(callSessions.id, Array.from(allowedMeetingIds)),
        ),
      )
      .orderBy(desc(callSessions.createdAt))
      .limit(30);

    return reply.send({
      meetings: rows.map((m) => ({
        ...m,
        scheduledAt: m.scheduledAt?.toISOString() ?? null,
        url: `${env.WEB_URL.replace(/\/+$/, "")}/m/${m.inviteSlug}`,
      })),
    });
  });

  // Comms Tool: Создание новой встречи в LSM.Comms от имени Плюшкина
  app.post("/api/v1/connector/comms/meetings", async (request, reply) => {
    const auth = await requireConnector(request, reply);
    if (!auth) return;

    const reqMeta = extractHeaderRequester(request);
    if (reqMeta.requesterUserId || reqMeta.requesterIdentity || reqMeta.requesterTier) {
      const actor = await verifyRequesterTierFromDb({ id: "", createdById: null }, reqMeta);
      if (actor.tier === "external") {
        return reply.code(403).send({
          error: "Внешним участникам запрещено создавать встречи",
        });
      }
    }

    const parsed = connectorCreateMeetingSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid meeting payload", details: parsed.error.flatten() });
    }

    const [agentSession] = await db
      .select()
      .from(aiAgentSessions)
      .where(eq(aiAgentSessions.id, auth.sessionId))
      .limit(1);
    if (!agentSession) return reply.code(404).send({ error: "Session not found" });

    const [sourceMeeting] = await db
      .select()
      .from(callSessions)
      .where(eq(callSessions.id, agentSession.callSessionId))
      .limit(1);

    const organizerId = sourceMeeting?.createdById ?? null;
    const inviteSlug = randomBytes(6).toString("base64url");
    const livekitRoomName = `lsm-meet-${randomBytes(5).toString("hex")}`;

    const [conv] = await db
      .insert(conversations)
      .values({
        type: "meeting",
        title: parsed.data.title,
        isExternalAllowed: true,
        createdById: organizerId,
      })
      .returning();

    const [created] = await db
      .insert(callSessions)
      .values({
        conversationId: conv!.id,
        kind: "meeting",
        title: parsed.data.title,
        description:
          parsed.data.description ||
          `Встреча создана ИИ-агентом «${auth.agentName}» по итогам обсуждения.`,
        inviteSlug,
        livekitRoomName,
        status: "active",
        scheduledAt: new Date(parsed.data.scheduledAt),
        durationMinutes: parsed.data.durationMinutes,
        timezone: sourceMeeting?.timezone || "UTC",
        createdById: organizerId,
      })
      .returning();

    const candidateParticipantSet = new Set<string>(parsed.data.participantIds);
    if (organizerId) candidateParticipantSet.add(organizerId);

    // Также добавим участников текущей встречи, если список пуст
    if (candidateParticipantSet.size <= 1 && sourceMeeting) {
      const currentParts = await db
        .select({ userId: meetingParticipants.userId })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.callSessionId, sourceMeeting.id));
      for (const p of currentParts) candidateParticipantSet.add(p.userId);
    }

    // Фильтруем только реально существующих пользователей (защита от галлюцинации UUID моделью)
    const candidateIds = Array.from(candidateParticipantSet);
    const existingUsers =
      candidateIds.length > 0
        ? await db
            .select({ id: users.id })
            .from(users)
            .where(inArray(users.id, candidateIds))
        : [];
    const participantSet = new Set<string>(existingUsers.map((u) => u.id));

    const io = getSocketServer();
    for (const uid of participantSet) {
      const isOrg = uid === organizerId;
      await db
        .insert(meetingParticipants)
        .values({
          callSessionId: created!.id,
          userId: uid,
          role: isOrg ? "organizer" : "participant",
          rsvpStatus: isOrg ? "accepted" : "pending",
        })
        .onConflictDoNothing();
      await db
        .insert(conversationMembers)
        .values({
          conversationId: conv!.id,
          userId: uid,
          role: isOrg ? "owner" : "member",
        })
        .onConflictDoNothing();
      io?.to(`user:${uid}`).emit("meeting:updated", { meetingId: created!.id });
    }

    const meetingUrl = `${env.WEB_URL.replace(/\/+$/, "")}/m/${created!.inviteSlug}`;

    return reply.code(201).send({
      meeting: {
        id: created!.id,
        title: created!.title,
        inviteSlug: created!.inviteSlug,
        scheduledAt: created!.scheduledAt?.toISOString() ?? null,
        durationMinutes: created!.durationMinutes,
        participantCount: participantSet.size,
        url: meetingUrl,
      },
    });
  });

  // Временное скачивание готовой записи внешним ИИ-агентом по подписанной ссылке из recording.ready
  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    "/api/v1/connector/recordings/:id/download",
    async (request, reply) => {
      const rawToken =
        extractBearerToken(request.headers.authorization) ??
        (typeof request.query.token === "string" ? request.query.token.trim() : null);

      if (!rawToken) {
        return reply.code(401).send({ error: "Missing recording download token" });
      }

      const payload = await verifyRecordingDownloadToken(rawToken);
      if (!payload || payload.recordingId !== request.params.id) {
        return reply.code(401).send({ error: "Invalid or expired recording download token" });
      }

      const [agent] = await db
        .select({ id: aiAgents.id, enabled: aiAgents.enabled, capabilities: aiAgents.capabilities })
        .from(aiAgents)
        .where(eq(aiAgents.id, payload.agentId))
        .limit(1);

      if (!agent || !agent.enabled || !agent.capabilities.includes("recording_read")) {
        return reply.code(403).send({ error: "Agent is not permitted to download recordings" });
      }

      const [rec] = await db
        .select()
        .from(recordings)
        .where(eq(recordings.id, request.params.id))
        .limit(1);

      if (!rec) {
        return reply.code(404).send({ error: "Запись не найдена" });
      }

      const isAudioOnly =
        rec.mode === "audio_only" || rec.s3Key.endsWith(".mp3") || rec.s3Key.endsWith(".ogg");
      const ext = rec.s3Key.endsWith(".ogg") ? "ogg" : isAudioOnly ? "mp3" : "mp4";
      const fallbackContentType =
        ext === "ogg" ? "audio/ogg" : ext === "mp3" ? "audio/mpeg" : "video/mp4";

      return streamS3ToFastifyReply({
        key: rec.s3Key,
        request,
        reply,
        fallbackContentType,
        fileName: `recording-${rec.id}.${ext}`,
        download: true,
      });
    },
  );

  // --- LiveKit Webhook Receiver (обновление статусов Egress / комнат) ---
  app.addContentTypeParser(
    "application/webhook+json",
    { parseAs: "string" },
    (_req, body, done) => {
      done(null, body);
    },
  );

  app.post("/api/v1/webhooks/livekit", async (request, reply) => {
    try {
      const rawBody =
        typeof request.body === "string" ? request.body : JSON.stringify(request.body ?? {});
      const event = await receiveLivekitWebhook(rawBody, request.headers.authorization);

      if (event.event === "egress_ended" && event.egressInfo?.egressId) {
        const hasError =
          Boolean(event.egressInfo.error) ||
          event.egressInfo.status === 4 || // EGRESS_FAILED
          event.egressInfo.status === 5; // EGRESS_ABORTED
        const nextStatus = hasError ? "failed" : "completed";

        const [existingRec] = await db
          .select()
          .from(recordings)
          .where(eq(recordings.egressId, event.egressInfo.egressId))
          .limit(1);

        const completedAt = new Date();
        const computedDurationSec = existingRec
          ? Math.max(0, Math.round((completedAt.getTime() - existingRec.createdAt.getTime()) / 1000))
          : null;
        const sizeBytes =
          !hasError && existingRec ? await headObjectSizeFromS3(existingRec.s3Key) : null;

        const [rec] = await db
          .update(recordings)
          .set({
            status: nextStatus,
            completedAt,
            ...(computedDurationSec !== null ? { durationSec: computedDurationSec } : {}),
            ...(sizeBytes !== null ? { sizeBytes } : {}),
          })
          .where(
            and(
              eq(recordings.egressId, event.egressInfo.egressId),
              ne(recordings.status, "completed"),
              ne(recordings.status, "failed"),
            ),
          )
          .returning();

        const targetRec = rec ?? existingRec ?? null;
        if (targetRec) {
          const [meeting] = await db
            .select()
            .from(callSessions)
            .where(eq(callSessions.id, targetRec.callSessionId))
            .limit(1);

          if (meeting && rec) {
            getSocketServer()
              ?.to(`conversation:${meeting.conversationId}`)
              .emit("meeting:recording", {
                meetingId: meeting.id,
                recordingId: null,
                mode: null,
                status: nextStatus,
              });
            await postSystemMessage(
              meeting.conversationId,
              hasError
                ? `Запись встречи завершилась с ошибкой (${event.egressInfo.error || "Egress error"}).`
                : `Запись встречи готова и сохранена в S3: ${rec.s3Key}`,
            );
          }

          if (meeting && !hasError) {
            void dispatchRecordingReadyWebhooks(meeting, targetRec).catch((err) =>
              app.log.error({ err }, "Failed to dispatch recording.ready webhooks"),
            );
          }
        }
      }

      if (event.event === "room_finished" && event.room?.name) {
        const [meeting] = await db
          .select()
          .from(callSessions)
          .where(eq(callSessions.livekitRoomName, event.room.name))
          .limit(1);

        if (meeting) {
          const endedAt = new Date();
          const [updatedMeeting] =
            meeting.status !== "ended"
              ? await db
                  .update(callSessions)
                  .set({ status: "ended", endedAt })
                  .where(eq(callSessions.id, meeting.id))
                  .returning()
              : [meeting];

          await db
            .update(aiAgentSessions)
            .set({ status: "disconnected", endedAt })
            .where(
              and(
                eq(aiAgentSessions.callSessionId, meeting.id),
                ne(aiAgentSessions.status, "disconnected"),
              ),
            );

          void dispatchCallEndedWebhooks(updatedMeeting ?? meeting, "room_finished").catch((err) =>
            app.log.error({ err }, "Failed to dispatch call.ended webhooks on room_finished"),
          );

          void recordAuditLog({
            actorName: "LiveKit",
            actorRole: "system",
            action: "meeting.ended",
            targetType: "meeting",
            targetId: meeting.id,
            summary: `Комната встречи «${meeting.title}» завершена (room_finished)`,
            metadata: { roomName: meeting.livekitRoomName },
          });
        }
      }

      return reply.send({ ok: true });
    } catch (err) {
      app.log.warn({ err }, "Invalid LiveKit webhook");
      return reply.code(400).send({ error: "Invalid LiveKit webhook" });
    }
  });
}
