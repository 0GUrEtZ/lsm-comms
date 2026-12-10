import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, asc, eq, ne } from "drizzle-orm";
import { z } from "zod";
import {
  agentStatusUpdateSchema,
  registerAgentSchema,
  type ChatMessageDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  callSessions,
  conversationMembers,
  meetingParticipants,
  messages,
  recordings,
  users,
} from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import {
  dispatchCallEndedWebhooks,
  dispatchRecordingReadyWebhooks,
} from "../services/ai-connector.js";
import { recordAuditLog } from "../services/audit.js";
import {
  extractBearerToken,
  verifyAuthToken,
  verifyRecordingDownloadToken,
  type ConnectorTokenPayload,
} from "../services/auth.js";
import { receiveLivekitWebhook } from "../services/livekit.js";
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
        allowRecentDisconnectMs: parsed.data.type === "ai_summary" ? 10_000 : 0,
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
      const auth = await requireConnector(request, reply);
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
        });
      }

      return reply.send({ ok: true, status: updated.status });
    },
  );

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
