import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, ilike, inArray, isNotNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  createScheduledMessageSchema,
  pinMessageSchema,
  sendMessageSchema,
  toggleReactionSchema,
  updateScheduledMessageSchema,
  type AgentChatMentionRecentMessageDTO,
  type AttachmentDTO,
  type ChatMessageDTO,
  type PinScope,
  type ReactionSummaryDTO,
  type ReplyPreviewDTO,
  type ScheduledMessageDTO,
  type SpeakerPrivilegeTier,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  attachments,
  callSessions,
  conversations,
  messages,
  personalMessagePins,
  reactions,
  scheduledMessages,
  users,
} from "../db/schema.js";
import { env } from "../env.js";
import { getSocketServer } from "../realtime/socket.js";
import { enqueueAndDispatchAgentWebhook } from "../services/ai-connector.js";
import {
  extractBearerToken,
  signConnectorToken,
  verifyAuthToken,
  type UserTokenPayload,
} from "../services/auth.js";
import { resolveSpeakerTierForMeeting } from "../services/meeting-security.js";
import { dispatchScheduledMessageById } from "../services/scheduler.js";
import { canAuthAccessMeetingTranscriptByConversation } from "./meetings.js";
import {
  assertConversationAccess,
  markSenderReadAndNotifyNewMessage,
} from "./messenger.js";

const uuidSchema = z.string().uuid();
const PLUSHKIN_MENTION_RE = /(^|[^\p{L}\p{N}_])@(плюшкин|plushkin)(?=$|[^\p{L}\p{N}_])/iu;

function extractMentionPrompt(content: string): string {
  const stripped = content
    .replace(/(^|[^\p{L}\p{N}_])@(плюшкин|plushkin)(?=$|[^\p{L}\p{N}_])/giu, "$1")
    .replace(/^[\s,:;—–-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || content.trim();
}

async function dispatchChatMentionWebhook(params: {
  auth: UserTokenPayload;
  conversation: typeof conversations.$inferSelect;
  message: typeof messages.$inferSelect;
}): Promise<void> {
  const { auth, conversation, message } = params;
  const [agent] = await db
    .select()
    .from(aiAgents)
    .where(and(eq(aiAgents.slug, "plushkin"), eq(aiAgents.enabled, true)))
    .limit(1);

  if (!agent) return;

  let tier: SpeakerPrivilegeTier = auth.role === "admin" ? "organizer" : "internal";
  let hideAiSummary = false;

  if (conversation.type === "meeting") {
    const [meeting] = await db
      .select({ id: callSessions.id, createdById: callSessions.createdById })
      .from(callSessions)
      .where(
        and(eq(callSessions.conversationId, conversation.id), eq(callSessions.kind, "meeting")),
      )
      .limit(1);
    if (meeting) {
      tier = await resolveSpeakerTierForMeeting(auth, meeting);
    }
    hideAiSummary = !(await canAuthAccessMeetingTranscriptByConversation(auth, conversation.id));
  }

  const recentDesc = await db
    .select({
      id: messages.id,
      senderName: messages.senderName,
      senderRole: messages.senderRole,
      type: messages.type,
      content: messages.content,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(eq(messages.conversationId, conversation.id))
    .orderBy(desc(messages.createdAt))
    .limit(20);

  const recentMessages: AgentChatMentionRecentMessageDTO[] = recentDesc
    .reverse()
    .filter((m) => !(hideAiSummary && m.type === "ai_summary"))
    .map((m) => ({
      id: m.id,
      senderName: m.senderName,
      senderRole: m.senderRole,
      type: m.type,
      content: m.content,
      createdAt: m.createdAt.toISOString(),
    }));

  const conversationTitle =
    conversation.title ||
    (conversation.type === "dm"
      ? "Личный чат"
      : conversation.type === "group"
        ? "Группа"
        : conversation.type === "channel"
          ? "Канал"
          : "Встреча");

  const bearerToken = await signConnectorToken({
    sessionId: `chat-mention:${message.id}`,
    agentId: agent.id,
    agentName: agent.displayName,
    conversationId: conversation.id,
    capabilities: agent.capabilities,
    scope: "chat_mention",
    ttl: "15m",
  });

  await enqueueAndDispatchAgentWebhook({
    agentId: agent.id,
    callSessionId: null,
    pathSuffix: "/events",
    dedupeKey: `chat.mention:${message.id}:${agent.id}`,
    maxAttempts: 2,
    payload: {
      event: "chat.mention",
      timestamp: new Date().toISOString(),
      conversationId: conversation.id,
      messageId: message.id,
      conversationType: conversation.type,
      conversationTitle,
      prompt: extractMentionPrompt(message.content),
      rawContent: message.content,
      requester: {
        userId: auth.sub,
        displayName: auth.displayName,
        role: auth.role,
        tier,
      },
      canAccessMeetingTranscript: !hideAiSummary,
      recentMessages,
      api: {
        baseUrl: `${env.API_PUBLIC_URL.replace(/\/+$/, "")}/api/v1/connector`,
        bearerToken,
      },
    },
  });
}

function escapeLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

interface ReactionRow {
  messageId: string;
  userId: string;
  emoji: string;
  displayName: string | null;
}

function aggregateReactions(
  rows: ReactionRow[],
  currentUserId: string | null,
): ReactionSummaryDTO[] {
  const byEmoji = new Map<string, { userIds: string[]; users: string[] }>();

  for (const row of rows) {
    let entry = byEmoji.get(row.emoji);
    if (!entry) {
      entry = { userIds: [], users: [] };
      byEmoji.set(row.emoji, entry);
    }
    entry.userIds.push(row.userId);
    entry.users.push(row.displayName ?? "Пользователь");
  }

  const summaries: ReactionSummaryDTO[] = [];
  for (const [emoji, entry] of byEmoji.entries()) {
    summaries.push({
      emoji,
      count: entry.userIds.length,
      reactedByMe: currentUserId ? entry.userIds.includes(currentUserId) : false,
      users: entry.users,
      userIds: entry.userIds,
    });
  }

  summaries.sort((a, b) => b.count - a.count);
  return summaries;
}

export async function buildReactionsSummary(
  messageId: string,
  currentUserId: string | null,
): Promise<ReactionSummaryDTO[]> {
  const rows = await db
    .select({
      messageId: reactions.messageId,
      userId: reactions.userId,
      emoji: reactions.emoji,
      displayName: users.displayName,
    })
    .from(reactions)
    .leftJoin(users, eq(reactions.userId, users.id))
    .where(eq(reactions.messageId, messageId))
    .orderBy(asc(reactions.createdAt));

  return aggregateReactions(rows, currentUserId);
}

export async function hydrateMessages(
  rows: Array<typeof messages.$inferSelect>,
  currentUserId: string | null,
  options?: { hideAiSummary?: boolean },
): Promise<ChatMessageDTO[]> {
  if (rows.length === 0) {
    return [];
  }

  const msgIds = rows.map((row) => row.id);
  const replyIds = Array.from(
    new Set(rows.map((row) => row.replyToId).filter((id): id is string => Boolean(id))),
  );

  const [attachmentRows, reactionRows, parentRows, personalPinRows] = await Promise.all([
    db
      .select()
      .from(attachments)
      .where(inArray(attachments.messageId, msgIds))
      .orderBy(asc(attachments.createdAt)),
    db
      .select({
        messageId: reactions.messageId,
        userId: reactions.userId,
        emoji: reactions.emoji,
        displayName: users.displayName,
      })
      .from(reactions)
      .leftJoin(users, eq(reactions.userId, users.id))
      .where(inArray(reactions.messageId, msgIds))
      .orderBy(asc(reactions.createdAt)),
    replyIds.length > 0
      ? db
          .select({
            id: messages.id,
            senderName: messages.senderName,
            content: messages.content,
            type: messages.type,
          })
          .from(messages)
          .where(inArray(messages.id, replyIds))
      : Promise.resolve([]),
    currentUserId
      ? db
          .select({
            messageId: personalMessagePins.messageId,
            pinnedAt: personalMessagePins.pinnedAt,
          })
          .from(personalMessagePins)
          .where(
            and(
              eq(personalMessagePins.userId, currentUserId),
              inArray(personalMessagePins.messageId, msgIds),
            ),
          )
      : Promise.resolve([]),
  ]);

  const personalPinsByMessage = new Map<string, string>();
  for (const pin of personalPinRows) {
    personalPinsByMessage.set(pin.messageId, pin.pinnedAt.toISOString());
  }

  const attachmentsByMessage = new Map<string, AttachmentDTO[]>();
  for (const att of attachmentRows) {
    const list = attachmentsByMessage.get(att.messageId) ?? [];
    list.push({
      id: att.id,
      messageId: att.messageId,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      kind: att.kind,
      url: `/api/v1/attachments/${att.id}`,
      durationSec: att.durationSec,
      waveform: att.waveform,
    });
    attachmentsByMessage.set(att.messageId, list);
  }

  const reactionRowsByMessage = new Map<string, ReactionRow[]>();
  for (const r of reactionRows) {
    const list = reactionRowsByMessage.get(r.messageId) ?? [];
    list.push(r);
    reactionRowsByMessage.set(r.messageId, list);
  }

  const replyPreviewById = new Map<string, ReplyPreviewDTO>();
  for (const parent of parentRows) {
    if (options?.hideAiSummary && parent.type === "ai_summary") {
      continue;
    }
    replyPreviewById.set(parent.id, {
      id: parent.id,
      senderName: parent.senderName,
      content: parent.content,
      type: parent.type,
    });
  }

  return rows.map((row) => {
    const msgReactions = reactionRowsByMessage.get(row.id);
    return {
      id: row.id,
      conversationId: row.conversationId,
      senderId: row.senderId,
      senderName: row.senderName,
      senderRole: row.senderRole,
      type: row.type,
      content: row.content,
      replyToId: row.replyToId,
      pinnedAt: row.pinnedAt?.toISOString() ?? null,
      personalPinnedAt: personalPinsByMessage.get(row.id) ?? null,
      createdAt: row.createdAt.toISOString(),
      attachments: attachmentsByMessage.get(row.id) ?? [],
      reactions: msgReactions ? aggregateReactions(msgReactions, currentUserId) : [],
      replyTo: row.replyToId ? (replyPreviewById.get(row.replyToId) ?? null) : null,
    };
  });
}

export async function registerConversationRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Params: { id: string };
    Querystring: { pinnedOnly?: string; q?: string; before?: string; limit?: string };
  }>(
    "/api/v1/conversations/:id/messages",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const pinnedOnly = request.query.pinnedOnly === "true";
      const q = request.query.q?.trim();
      const currentUserId = auth.kind === "user" ? auth.sub : null;
      const conditions = [eq(messages.conversationId, request.params.id)];
      if (pinnedOnly) {
        if (currentUserId) {
          const personalPinRows = await db
            .select({ messageId: personalMessagePins.messageId })
            .from(personalMessagePins)
            .where(
              and(
                eq(personalMessagePins.conversationId, request.params.id),
                eq(personalMessagePins.userId, currentUserId),
              ),
            );
          const personalPinIds = personalPinRows.map((row) => row.messageId);
          if (personalPinIds.length > 0) {
            conditions.push(or(isNotNull(messages.pinnedAt), inArray(messages.id, personalPinIds))!);
          } else {
            conditions.push(isNotNull(messages.pinnedAt));
          }
        } else {
          conditions.push(isNotNull(messages.pinnedAt));
        }
      }
      if (q) {
        conditions.push(ilike(messages.content, `%${escapeLikePattern(q)}%`));
      }
      if (request.query.before) {
        const beforeDate = new Date(request.query.before);
        if (!Number.isNaN(beforeDate.getTime())) {
          conditions.push(lt(messages.createdAt, beforeDate));
        }
      }

      const requestedLimit = Number(request.query.limit);
      const pageLimit =
        Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.min(Math.floor(requestedLimit), 200)
          : 200;

      const rawRows = await db
        .select()
        .from(messages)
        .where(and(...conditions))
        .orderBy(desc(messages.createdAt))
        .limit(pageLimit + 1);

      const hasMore = rawRows.length > pageLimit;
      let rows = (hasMore ? rawRows.slice(0, pageLimit) : rawRows).reverse();

      let hideAiSummary = false;
      if (access.conversation.type === "meeting") {
        const canReadTranscript = await canAuthAccessMeetingTranscriptByConversation(
          auth,
          access.conversation.id,
        );
        if (!canReadTranscript) {
          hideAiSummary = true;
          rows = rows.filter((r) => r.type !== "ai_summary");
        }
      }

      const hydrated = await hydrateMessages(rows, currentUserId, { hideAiSummary });
      const nextCursor = hasMore && rows[0] ? rows[0].createdAt.toISOString() : null;

      return reply.send({ messages: hydrated, hasMore, nextCursor });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/messages",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || auth.kind === "connector") {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const parsed = sendMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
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

      const senderId = auth.kind === "user" ? auth.sub : null;
      const senderName = auth.displayName;
      const senderRole = auth.kind === "user" ? auth.role : "guest";

      const [inserted] = await db
        .insert(messages)
        .values({
          conversationId: request.params.id,
          senderId,
          senderName,
          senderRole,
          type: parsed.data.type,
          content: parsed.data.content,
          replyToId: validReplyToId,
        })
        .returning();

      const [dto] = await hydrateMessages([inserted!], senderId);

      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:new", dto!);
      void markSenderReadAndNotifyNewMessage(request.params.id, dto!);

      if (
        auth.kind === "user" &&
        auth.role !== "guest" &&
        auth.role !== "ai_agent" &&
        parsed.data.type === "text" &&
        PLUSHKIN_MENTION_RE.test(parsed.data.content)
      ) {
        void dispatchChatMentionWebhook({
          auth,
          conversation: access.conversation,
          message: inserted!,
        }).catch((err) => {
          app.log.warn({ err, conversationId: request.params.id }, "Failed to dispatch chat.mention webhook");
        });
      }

      return reply.code(201).send({ message: dto });
    },
  );

  app.post<{ Params: { id: string; messageId: string } }>(
    "/api/v1/conversations/:id/messages/:messageId/reactions",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply.code(403).send({ error: "Реакции доступны только авторизованным пользователям" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "react");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const parsed = toggleReactionSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      if (!uuidSchema.safeParse(request.params.messageId).success) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const [existingMessage] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.id, request.params.messageId),
            eq(messages.conversationId, request.params.id),
          ),
        )
        .limit(1);

      if (!existingMessage) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const { emoji } = parsed.data;
      const [existingReaction] = await db
        .select({ id: reactions.id })
        .from(reactions)
        .where(
          and(
            eq(reactions.messageId, existingMessage.id),
            eq(reactions.userId, auth.sub),
            eq(reactions.emoji, emoji),
          ),
        )
        .limit(1);

      if (existingReaction) {
        await db.delete(reactions).where(eq(reactions.id, existingReaction.id));
      } else {
        await db
          .insert(reactions)
          .values({
            messageId: existingMessage.id,
            userId: auth.sub,
            emoji,
          })
          .onConflictDoNothing();
      }

      const summary = await buildReactionsSummary(existingMessage.id, auth.sub);
      const reactionsForBroadcast: ReactionSummaryDTO[] = summary.map((item) => ({
        ...item,
        reactedByMe: false,
      }));

      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:reaction", {
        conversationId: request.params.id,
        messageId: existingMessage.id,
        reactions: reactionsForBroadcast,
      });

      return reply.send({
        messageId: existingMessage.id,
        reactions: summary,
      });
    },
  );

  app.post<{ Params: { id: string; messageId: string } }>(
    "/api/v1/conversations/:id/messages/:messageId/pin",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply
          .code(403)
          .send({ error: "Закрепление сообщений доступно только авторизованным пользователям" });
      }

      const parsed = pinMessageSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const scope: PinScope = parsed.data.scope;
      const access = await assertConversationAccess(
        auth,
        request.params.id,
        scope === "self" ? "read" : "post",
      );
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      if (!uuidSchema.safeParse(request.params.messageId).success) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const [existingMessage] = await db
        .select({ id: messages.id, pinnedAt: messages.pinnedAt })
        .from(messages)
        .where(
          and(
            eq(messages.id, request.params.messageId),
            eq(messages.conversationId, request.params.id),
          ),
        )
        .limit(1);

      if (!existingMessage) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      if (scope === "self") {
        const [existingPersonal] = await db
          .select({ id: personalMessagePins.id, pinnedAt: personalMessagePins.pinnedAt })
          .from(personalMessagePins)
          .where(
            and(
              eq(personalMessagePins.messageId, existingMessage.id),
              eq(personalMessagePins.userId, auth.sub),
            ),
          )
          .limit(1);

        const shouldPin =
          parsed.data.pinned !== undefined ? parsed.data.pinned : !existingPersonal;

        let personalPinnedAtIso: string | null = null;
        if (shouldPin) {
          const now = new Date();
          if (existingPersonal) {
            await db
              .update(personalMessagePins)
              .set({ pinnedAt: now })
              .where(eq(personalMessagePins.id, existingPersonal.id));
          } else {
            await db
              .insert(personalMessagePins)
              .values({
                conversationId: request.params.id,
                messageId: existingMessage.id,
                userId: auth.sub,
                pinnedAt: now,
              })
              .onConflictDoUpdate({
                target: [personalMessagePins.messageId, personalMessagePins.userId],
                set: { pinnedAt: now },
              });
          }
          personalPinnedAtIso = now.toISOString();
        } else if (existingPersonal) {
          await db
            .delete(personalMessagePins)
            .where(eq(personalMessagePins.id, existingPersonal.id));
        }

        getSocketServer()?.to(`user:${auth.sub}`).emit("message:pinned", {
          conversationId: request.params.id,
          messageId: existingMessage.id,
          pinnedAt: personalPinnedAtIso,
          scope: "self",
        });

        return reply.send({
          messageId: existingMessage.id,
          scope: "self" as PinScope,
          pinnedAt: existingMessage.pinnedAt?.toISOString() ?? null,
          personalPinnedAt: personalPinnedAtIso,
        });
      }

      const shouldPin =
        parsed.data.pinned !== undefined ? parsed.data.pinned : existingMessage.pinnedAt === null;
      const nextPinnedAt = shouldPin ? new Date() : null;

      await db
        .update(messages)
        .set({ pinnedAt: nextPinnedAt })
        .where(eq(messages.id, existingMessage.id));

      const [existingPersonal] = await db
        .select({ pinnedAt: personalMessagePins.pinnedAt })
        .from(personalMessagePins)
        .where(
          and(
            eq(personalMessagePins.messageId, existingMessage.id),
            eq(personalMessagePins.userId, auth.sub),
          ),
        )
        .limit(1);

      const pinnedAtIso = nextPinnedAt ? nextPinnedAt.toISOString() : null;

      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:pinned", {
        conversationId: request.params.id,
        messageId: existingMessage.id,
        pinnedAt: pinnedAtIso,
        scope: "all",
      });

      return reply.send({
        messageId: existingMessage.id,
        scope: "all" as PinScope,
        pinnedAt: pinnedAtIso,
        personalPinnedAt: existingPersonal?.pinnedAt.toISOString() ?? null,
      });
    },
  );

  // --- Scheduled Messages ---

  function toScheduledDto(row: typeof scheduledMessages.$inferSelect): ScheduledMessageDTO {
    return {
      id: row.id,
      conversationId: row.conversationId,
      senderId: row.senderId,
      senderName: row.senderName,
      type: row.type,
      content: row.content,
      replyToId: row.replyToId,
      scheduledFor: row.scheduledFor.toISOString(),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
    };
  }

  app.get<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/scheduled-messages",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply.send({ scheduledMessages: [] });
      }

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const rows = await db
        .select()
        .from(scheduledMessages)
        .where(
          and(
            eq(scheduledMessages.conversationId, request.params.id),
            eq(scheduledMessages.senderId, auth.sub),
            eq(scheduledMessages.status, "pending"),
          ),
        )
        .orderBy(asc(scheduledMessages.scheduledFor))
        .limit(100);

      return reply.send({
        scheduledMessages: rows.map(toScheduledDto),
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/scheduled-messages",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply
          .code(403)
          .send({ error: "Отложенные сообщения доступны только авторизованным пользователям" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const parsed = createScheduledMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const scheduledDate = new Date(parsed.data.scheduledFor);
      if (Number.isNaN(scheduledDate.getTime()) || scheduledDate.getTime() < Date.now() + 1_000) {
        return reply.code(400).send({ error: "Время отправки должно быть в будущем" });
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
        .insert(scheduledMessages)
        .values({
          conversationId: request.params.id,
          senderId: auth.sub,
          senderName: auth.displayName,
          senderRole: auth.role,
          type: parsed.data.type,
          content: parsed.data.content,
          replyToId: validReplyToId,
          scheduledFor: scheduledDate,
          status: "pending",
        })
        .returning();

      getSocketServer()?.to(`user:${auth.sub}`).emit("scheduled:updated", {
        conversationId: request.params.id,
      });

      return reply.code(201).send({
        scheduledMessage: toScheduledDto(inserted!),
      });
    },
  );

  app.patch<{ Params: { id: string; scheduledId: string } }>(
    "/api/v1/conversations/:id/scheduled-messages/:scheduledId",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || auth.kind !== "user") {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      if (
        !uuidSchema.safeParse(request.params.id).success ||
        !uuidSchema.safeParse(request.params.scheduledId).success
      ) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const parsed = updateScheduledMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [existing] = await db
        .select()
        .from(scheduledMessages)
        .where(
          and(
            eq(scheduledMessages.id, request.params.scheduledId),
            eq(scheduledMessages.conversationId, request.params.id),
            eq(scheduledMessages.senderId, auth.sub),
            eq(scheduledMessages.status, "pending"),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      const updates: Partial<typeof scheduledMessages.$inferInsert> = {};
      if (parsed.data.content !== undefined) {
        updates.content = parsed.data.content;
      }
      if (parsed.data.scheduledFor !== undefined) {
        const nextDate = new Date(parsed.data.scheduledFor);
        if (Number.isNaN(nextDate.getTime()) || nextDate.getTime() < Date.now() + 1_000) {
          return reply.code(400).send({ error: "Время отправки должно быть в будущем" });
        }
        updates.scheduledFor = nextDate;
      }

      const [updated] = await db
        .update(scheduledMessages)
        .set(updates)
        .where(eq(scheduledMessages.id, existing.id))
        .returning();

      getSocketServer()?.to(`user:${auth.sub}`).emit("scheduled:updated", {
        conversationId: request.params.id,
      });

      return reply.send({
        scheduledMessage: toScheduledDto(updated!),
      });
    },
  );

  app.post<{ Params: { id: string; scheduledId: string } }>(
    "/api/v1/conversations/:id/scheduled-messages/:scheduledId/send-now",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || auth.kind !== "user") {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      if (
        !uuidSchema.safeParse(request.params.id).success ||
        !uuidSchema.safeParse(request.params.scheduledId).success
      ) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const [existing] = await db
        .select({ id: scheduledMessages.id })
        .from(scheduledMessages)
        .where(
          and(
            eq(scheduledMessages.id, request.params.scheduledId),
            eq(scheduledMessages.conversationId, request.params.id),
            eq(scheduledMessages.senderId, auth.sub),
            eq(scheduledMessages.status, "pending"),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      const message = await dispatchScheduledMessageById(existing.id);
      if (!message) {
        return reply.code(409).send({ error: "Сообщение уже было отправлено" });
      }

      return reply.send({ message });
    },
  );

  app.delete<{ Params: { id: string; scheduledId: string } }>(
    "/api/v1/conversations/:id/scheduled-messages/:scheduledId",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth || auth.kind !== "user") {
        return reply.code(401).send({ error: "Unauthorized" });
      }

      if (
        !uuidSchema.safeParse(request.params.id).success ||
        !uuidSchema.safeParse(request.params.scheduledId).success
      ) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      const [deleted] = await db
        .update(scheduledMessages)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(scheduledMessages.id, request.params.scheduledId),
            eq(scheduledMessages.conversationId, request.params.id),
            eq(scheduledMessages.senderId, auth.sub),
            eq(scheduledMessages.status, "pending"),
          ),
        )
        .returning({ id: scheduledMessages.id });

      if (!deleted) {
        return reply.code(404).send({ error: "Отложенное сообщение не найдено" });
      }

      getSocketServer()?.to(`user:${auth.sub}`).emit("scheduled:updated", {
        conversationId: request.params.id,
      });

      return reply.send({ ok: true, id: deleted.id });
    },
  );
}
