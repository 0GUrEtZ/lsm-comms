import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  createPollSchema,
  createScheduledMessageSchema,
  editMessageSchema,
  extractUrlsFromText,
  forwardMessagesSchema,
  pinMessageSchema,
  sendMessageSchema,
  toggleReactionSchema,
  updateScheduledMessageSchema,
  votePollSchema,
  type AgentChatMentionRecentMessageDTO,
  type AttachmentDTO,
  type ChatMessageDTO,
  type ForwardedFromDTO,
  type PinScope,
  type PollDTO,
  type PollOptionDTO,
  type ReactionSummaryDTO,
  type ReplyPreviewDTO,
  type ScheduledMessageDTO,
  type SpeakerPrivilegeTier,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  aiAgentSessions,
  attachments,
  callSessions,
  conversationMembers,
  conversations,
  messages,
  personalMessagePins,
  pollOptions,
  polls,
  pollVotes,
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
import {
  extractPreviewCandidateUrls,
  scheduleLinkPreviewUnfurl,
} from "../services/link-preview.js";
import { resolveSpeakerTierForMeeting } from "../services/meeting-security.js";
import { deleteObjectFromS3 } from "../services/s3.js";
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
    .where(and(eq(messages.conversationId, conversation.id), isNull(messages.deletedAt)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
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

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function exactIsoSql(col: typeof messages.createdAt) {
  return sql<string>`to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

interface ParsedCompositeCursor {
  ts: Date;
  tsIso: string;
  id: string | null;
}

function parseCompositeCursor(raw: string | undefined): ParsedCompositeCursor | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const pipeIdx = trimmed.indexOf("|");
  const tsPart = pipeIdx > 0 ? trimmed.slice(0, pipeIdx) : trimmed;
  const idPart = pipeIdx > 0 ? trimmed.slice(pipeIdx + 1) : "";
  const ts = new Date(tsPart);
  if (Number.isNaN(ts.getTime())) return null;
  const tsIso = ISO_TIMESTAMP_RE.test(tsPart) ? tsPart : ts.toISOString();
  return {
    ts,
    tsIso,
    id: idPart && uuidSchema.safeParse(idPart).success ? idPart : null,
  };
}

function buildMessageCursorFilter(params: {
  conversationId: string;
  cursor: ParsedCompositeCursor;
  direction: "before" | "after";
  resolveIdTimestamp?: boolean;
}) {
  const { conversationId, cursor, direction, resolveIdTimestamp = true } = params;
  // PostgreSQL timestamptz has microsecond precision while JS Date truncates to ms.
  // Resolving via cursor.id (or exact microsecond ISO) prevents duplicate/skipped boundary rows.
  const cursorTsExpr =
    cursor.id && resolveIdTimestamp
      ? sql`COALESCE((SELECT m_ref.created_at FROM messages m_ref WHERE m_ref.id = ${cursor.id} AND m_ref.conversation_id = ${conversationId}), ${cursor.tsIso}::timestamptz)`
      : sql`${cursor.tsIso}::timestamptz`;
  const cmpTs =
    direction === "before"
      ? lt(messages.createdAt, cursorTsExpr)
      : gt(messages.createdAt, cursorTsExpr);
  if (!cursor.id) {
    return cmpTs;
  }
  const cmpId =
    direction === "before" ? lt(messages.id, cursor.id) : gt(messages.id, cursor.id);
  return and(
    ne(messages.id, cursor.id),
    or(cmpTs, and(eq(messages.createdAt, cursorTsExpr), cmpId))!,
  )!;
}

async function buildPollsMap(
  rawPollIds: string[],
  currentUserId: string | null,
): Promise<Map<string, PollDTO>> {
  const pollIds = Array.from(
    new Set(rawPollIds.filter((id) => uuidSchema.safeParse(id).success)),
  );
  if (pollIds.length === 0) {
    return new Map();
  }

  const [pollRows, optionRows, voteRows] = await Promise.all([
    db.select().from(polls).where(inArray(polls.id, pollIds)),
    db
      .select()
      .from(pollOptions)
      .where(inArray(pollOptions.pollId, pollIds))
      .orderBy(asc(pollOptions.position)),
    db.select().from(pollVotes).where(inArray(pollVotes.pollId, pollIds)),
  ]);

  const optionsByPoll = new Map<string, Array<typeof pollOptions.$inferSelect>>();
  for (const opt of optionRows) {
    const list = optionsByPoll.get(opt.pollId) ?? [];
    list.push(opt);
    optionsByPoll.set(opt.pollId, list);
  }

  const votersByOption = new Map<string, string[]>();
  const voteCountByPoll = new Map<string, number>();
  for (const vote of voteRows) {
    const list = votersByOption.get(vote.optionId) ?? [];
    list.push(vote.userId);
    votersByOption.set(vote.optionId, list);
    voteCountByPoll.set(vote.pollId, (voteCountByPoll.get(vote.pollId) ?? 0) + 1);
  }

  const map = new Map<string, PollDTO>();
  for (const poll of pollRows) {
    const opts = optionsByPoll.get(poll.id) ?? [];
    const optionDtos: PollOptionDTO[] = opts.map((opt) => {
      const voterIds = votersByOption.get(opt.id) ?? [];
      return {
        id: opt.id,
        text: opt.text,
        voteCount: voterIds.length,
        ...(poll.isAnonymous ? {} : { voterIds }),
        votedByMe: currentUserId ? voterIds.includes(currentUserId) : false,
      };
    });

    map.set(poll.id, {
      id: poll.id,
      question: poll.question,
      allowMultiple: poll.allowMultiple,
      isAnonymous: poll.isAnonymous,
      totalVotes: voteCountByPoll.get(poll.id) ?? 0,
      closedAt: poll.closedAt?.toISOString() ?? null,
      options: optionDtos,
    });
  }

  return map;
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
  const pollIds = Array.from(
    new Set(
      rows
        .filter((row) => !row.deletedAt && Boolean(row.pollId))
        .map((row) => row.pollId!),
    ),
  );

  const [attachmentRows, reactionRows, parentRows, personalPinRows, pollsById] = await Promise.all([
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
            deletedAt: messages.deletedAt,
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
    buildPollsMap(pollIds, currentUserId),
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
      content: parent.deletedAt ? "" : parent.content,
      type: parent.type,
    });
  }

  return rows.map((row) => {
    const isDeleted = Boolean(row.deletedAt);
    const msgReactions = reactionRowsByMessage.get(row.id);
    const forwardedFrom: ForwardedFromDTO | null =
      !isDeleted &&
      (row.forwardedFromSenderName || row.forwardedFromMessageId || row.forwardedFromChatTitle)
        ? {
            messageId: row.forwardedFromMessageId ?? null,
            senderName: row.forwardedFromSenderName ?? "Пользователь",
            chatTitle: row.forwardedFromChatTitle ?? null,
          }
        : null;

    return {
      id: row.id,
      conversationId: row.conversationId,
      senderId: row.senderId,
      senderName: row.senderName,
      senderRole: row.senderRole,
      type: row.type,
      content: isDeleted ? "" : row.content,
      replyToId: row.replyToId,
      pinnedAt: row.pinnedAt?.toISOString() ?? null,
      personalPinnedAt: personalPinsByMessage.get(row.id) ?? null,
      createdAt: row.createdAt.toISOString(),
      editedAt: row.editedAt?.toISOString() ?? null,
      deletedAt: row.deletedAt?.toISOString() ?? null,
      forwardedFrom,
      linkPreviews: isDeleted
        ? []
        : Array.isArray(row.linkPreviews)
          ? row.linkPreviews
          : [],
      poll: !isDeleted && row.pollId ? (pollsById.get(row.pollId) ?? null) : null,
      attachments: isDeleted ? [] : (attachmentsByMessage.get(row.id) ?? []),
      reactions: msgReactions ? aggregateReactions(msgReactions, currentUserId) : [],
      replyTo: row.replyToId ? (replyPreviewById.get(row.replyToId) ?? null) : null,
    };
  });
}

async function resolveAgentSecretAuth(
  request: FastifyRequest,
): Promise<typeof aiAgents.$inferSelect | null> {
  const raw = request.headers["x-lsm-agent-secret"];
  const secret = Array.isArray(raw) ? raw[0] : raw;
  if (!secret || secret.length < 16) return null;

  const enabledAgents = await db.select().from(aiAgents).where(eq(aiAgents.enabled, true));
  const secretBuf = Buffer.from(secret, "utf8");
  for (const agent of enabledAgents) {
    const candidateBuf = Buffer.from(agent.webhookSecret, "utf8");
    if (candidateBuf.length === secretBuf.length && timingSafeEqual(candidateBuf, secretBuf)) {
      return agent;
    }
  }
  return null;
}

async function emitConversationSummaryUpdatedForMembers(conversationId: string): Promise<void> {
  const io = getSocketServer();
  if (!io) return;
  const members = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));
  for (const member of members) {
    io.to(`user:${member.userId}`).emit("conversation:updated", { conversationId });
  }
}

export async function registerConversationRoutes(app: FastifyInstance): Promise<void> {
  app.get<{
    Params: { id: string };
    Querystring: {
      pinnedOnly?: string;
      q?: string;
      before?: string;
      after?: string;
      limit?: string;
    };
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

      let hideAiSummary = false;
      if (access.conversation.type === "meeting") {
        const canReadTranscript = await canAuthAccessMeetingTranscriptByConversation(
          auth,
          access.conversation.id,
        );
        if (!canReadTranscript) {
          hideAiSummary = true;
          conditions.push(ne(messages.type, "ai_summary"));
        }
      }

      if (pinnedOnly) {
        conditions.push(isNull(messages.deletedAt));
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
        conditions.push(isNull(messages.deletedAt));
        conditions.push(ilike(messages.content, `%${escapeLikePattern(q)}%`));
      }

      const beforeCursor = parseCompositeCursor(request.query.before);
      const afterCursor = !beforeCursor ? parseCompositeCursor(request.query.after) : null;

      if (beforeCursor) {
        conditions.push(
          buildMessageCursorFilter({
            conversationId: request.params.id,
            cursor: beforeCursor,
            direction: "before",
          }),
        );
      } else if (afterCursor) {
        conditions.push(
          buildMessageCursorFilter({
            conversationId: request.params.id,
            cursor: afterCursor,
            direction: "after",
          }),
        );
      }

      const requestedLimit = Number(request.query.limit);
      const pageLimit =
        Number.isFinite(requestedLimit) && requestedLimit > 0
          ? Math.min(Math.floor(requestedLimit), 200)
          : 200;

      const rawRows = await db
        .select({
          message: messages,
          exactCreatedAt: exactIsoSql(messages.createdAt),
        })
        .from(messages)
        .where(and(...conditions))
        .orderBy(
          afterCursor ? asc(messages.createdAt) : desc(messages.createdAt),
          afterCursor ? asc(messages.id) : desc(messages.id),
        )
        .limit(pageLimit + 1);

      const hasMore = rawRows.length > pageLimit;
      const sliced = afterCursor
        ? hasMore
          ? rawRows.slice(0, pageLimit)
          : rawRows
        : (hasMore ? rawRows.slice(0, pageLimit) : rawRows).reverse();

      const hydrated = await hydrateMessages(
        sliced.map((row) => row.message),
        currentUserId,
        { hideAiSummary },
      );
      const edgeRow = afterCursor ? sliced[sliced.length - 1] : sliced[0];
      const nextCursor =
        hasMore && edgeRow ? `${edgeRow.exactCreatedAt}|${edgeRow.message.id}` : null;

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

      if (parsed.data.type === "text") {
        scheduleLinkPreviewUnfurl({
          messageId: inserted!.id,
          conversationId: request.params.id,
          content: parsed.data.content,
        });
      }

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

  app.patch<{ Params: { id: string; messageId: string } }>(
    "/api/v1/conversations/:id/messages/:messageId",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply
          .code(403)
          .send({ error: "Редактирование сообщений доступно только авторизованным пользователям" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "post");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      if (!uuidSchema.safeParse(request.params.messageId).success) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const parsed = editMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [existing] = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.id, request.params.messageId),
            eq(messages.conversationId, request.params.id),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }
      if (existing.deletedAt) {
        return reply.code(400).send({ error: "Нельзя редактировать удалённое сообщение" });
      }
      if (existing.type !== "text") {
        return reply.code(400).send({ error: "Редактировать можно только текстовые сообщения" });
      }
      if (!existing.senderId || existing.senderId !== auth.sub) {
        return reply.code(403).send({ error: "Можно редактировать только собственные сообщения" });
      }

      if (existing.content === parsed.data.content) {
        const [sameDto] = await hydrateMessages([existing], auth.sub);
        return reply.send({ message: sameDto });
      }

      const prevUrls = extractPreviewCandidateUrls(existing.content);
      const nextUrls = extractPreviewCandidateUrls(parsed.data.content);
      const urlsChanged =
        prevUrls.length !== nextUrls.length || prevUrls.some((u, idx) => u !== nextUrls[idx]);

      const [updated] = await db
        .update(messages)
        .set({
          content: parsed.data.content,
          editedAt: new Date(),
          ...(urlsChanged ? { linkPreviews: [] } : {}),
        })
        .where(
          and(
            eq(messages.id, existing.id),
            eq(messages.conversationId, request.params.id),
            isNull(messages.deletedAt),
          ),
        )
        .returning();

      if (!updated) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const [userDto] = await hydrateMessages([updated], auth.sub);
      const [broadcastDto] = await hydrateMessages([updated], null);

      getSocketServer()
        ?.to(`conversation:${request.params.id}`)
        .emit("message:updated", broadcastDto ?? userDto!);
      void emitConversationSummaryUpdatedForMembers(request.params.id);

      if (urlsChanged && nextUrls.length > 0) {
        scheduleLinkPreviewUnfurl({
          messageId: updated.id,
          conversationId: request.params.id,
          content: updated.content,
        });
      }

      return reply.send({ message: userDto });
    },
  );

  app.delete<{ Params: { id: string; messageId: string } }>(
    "/api/v1/conversations/:id/messages/:messageId",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply
          .code(403)
          .send({ error: "Удаление сообщений доступно только авторизованным пользователям" });
      }

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      if (!uuidSchema.safeParse(request.params.messageId).success) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const [existing] = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.id, request.params.messageId),
            eq(messages.conversationId, request.params.id),
          ),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const isAuthor = existing.senderId === auth.sub;
      let canDelete = isAuthor;
      if (!canDelete) {
        const manageAccess = await assertConversationAccess(auth, request.params.id, "manage");
        canDelete = manageAccess.ok;
      }

      if (!canDelete) {
        return reply.code(403).send({ error: "Недостаточно прав для удаления этого сообщения" });
      }

      if (existing.deletedAt) {
        return reply.send({
          ok: true,
          messageId: existing.id,
          deletedAt: existing.deletedAt.toISOString(),
        });
      }

      const now = new Date();
      const deletedAttachmentRows = await db.transaction(async (tx) => {
        const attRows = await tx
          .select({ id: attachments.id, s3Key: attachments.s3Key })
          .from(attachments)
          .where(eq(attachments.messageId, existing.id));

        await tx
          .update(messages)
          .set({
            content: "",
            deletedAt: now,
            deletedById: auth.sub,
            pinnedAt: null,
            linkPreviews: [],
          })
          .where(eq(messages.id, existing.id));

        await tx
          .delete(personalMessagePins)
          .where(eq(personalMessagePins.messageId, existing.id));

        if (attRows.length > 0) {
          await tx.delete(attachments).where(eq(attachments.messageId, existing.id));
        }

        return attRows;
      });

      const uniqueS3Keys = Array.from(new Set(deletedAttachmentRows.map((a) => a.s3Key)));
      if (uniqueS3Keys.length > 0) {
        await Promise.allSettled(
          uniqueS3Keys.map(async (s3Key) => {
            // Forwarded messages may reference the same S3 object; only delete if unreferenced
            const [remaining] = await db
              .select({ id: attachments.id })
              .from(attachments)
              .where(eq(attachments.s3Key, s3Key))
              .limit(1);
            if (!remaining) {
              await deleteObjectFromS3(s3Key);
            }
          }),
        );
      }

      const deletedAtIso = now.toISOString();
      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:deleted", {
        conversationId: request.params.id,
        messageId: existing.id,
        deletedAt: deletedAtIso,
      });
      void emitConversationSummaryUpdatedForMembers(request.params.id);

      return reply.send({
        ok: true,
        messageId: existing.id,
        deletedAt: deletedAtIso,
      });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/messages/forward",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply
          .code(403)
          .send({ error: "Пересылка сообщений доступна только авторизованным пользователям" });
      }

      const sourceAccess = await assertConversationAccess(auth, request.params.id, "read");
      if (!sourceAccess.ok) {
        return reply.code(sourceAccess.status).send({ error: sourceAccess.error });
      }

      const parsed = forwardMessagesSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const uniqueMessageIds = Array.from(new Set(parsed.data.messageIds));
      const uniqueTargetIds = Array.from(new Set(parsed.data.targetConversationIds));

      if (auth.role === "guest" && !sourceAccess.conversation.isExternalAllowed) {
        return reply.code(403).send({
          error: "Внешним пользователям запрещено пересылать сообщения из внутренних чатов",
        });
      }

      for (const targetId of uniqueTargetIds) {
        const targetAccess = await assertConversationAccess(auth, targetId, "post");
        if (!targetAccess.ok) {
          return reply.code(targetAccess.status).send({ error: targetAccess.error });
        }
        if (auth.role === "guest" && !targetAccess.conversation.isExternalAllowed) {
          return reply.code(403).send({
            error: "Внешним пользователям запрещено пересылать сообщения во внутренние чаты",
          });
        }
      }

      let hideAiSummary = false;
      if (sourceAccess.conversation.type === "meeting") {
        const canReadTranscript = await canAuthAccessMeetingTranscriptByConversation(
          auth,
          sourceAccess.conversation.id,
        );
        hideAiSummary = !canReadTranscript;
      }

      const sourceMessages = await db
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, request.params.id),
            inArray(messages.id, uniqueMessageIds),
            isNull(messages.deletedAt),
            ...(hideAiSummary ? [ne(messages.type, "ai_summary")] : []),
          ),
        )
        .orderBy(asc(messages.createdAt), asc(messages.id));

      if (sourceMessages.length === 0) {
        return reply.code(404).send({ error: "Сообщения для пересылки не найдены" });
      }

      const sourceAtts = await db
        .select()
        .from(attachments)
        .where(
          inArray(
            attachments.messageId,
            sourceMessages.map((m) => m.id),
          ),
        )
        .orderBy(asc(attachments.createdAt));

      const attsBySourceMsg = new Map<string, Array<typeof attachments.$inferSelect>>();
      for (const att of sourceAtts) {
        const list = attsBySourceMsg.get(att.messageId) ?? [];
        list.push(att);
        attsBySourceMsg.set(att.messageId, list);
      }

      const defaultSourceChatTitle =
        sourceAccess.conversation.type === "dm"
          ? null
          : sourceAccess.conversation.title || null;

      const createdPairs = await db.transaction(async (tx) => {
        const insertedRows: Array<{
          targetId: string;
          message: typeof messages.$inferSelect;
        }> = [];

        for (const targetId of uniqueTargetIds) {
          for (const src of sourceMessages) {
            const nextType =
              src.type === "poll" ||
              src.type === "system" ||
              src.type === "call_log" ||
              src.type === "ai_summary"
                ? "text"
                : src.type;
            const [insertedMsg] = await tx
              .insert(messages)
              .values({
                conversationId: targetId,
                senderId: auth.sub,
                senderName: auth.displayName,
                senderRole: auth.role,
                type: nextType,
                content: src.content,
                forwardedFromMessageId: src.forwardedFromMessageId ?? src.id,
                forwardedFromSenderName: src.forwardedFromSenderName ?? src.senderName,
                forwardedFromChatTitle: src.forwardedFromChatTitle ?? defaultSourceChatTitle,
                linkPreviews: Array.isArray(src.linkPreviews) ? src.linkPreviews : [],
              })
              .returning();

            const srcAtts = attsBySourceMsg.get(src.id) ?? [];
            if (srcAtts.length > 0 && nextType !== "text") {
              await tx.insert(attachments).values(
                srcAtts.map((att) => ({
                  messageId: insertedMsg!.id,
                  conversationId: targetId,
                  s3Key: att.s3Key,
                  fileName: att.fileName,
                  mimeType: att.mimeType,
                  sizeBytes: att.sizeBytes,
                  kind: att.kind,
                  durationSec: att.durationSec,
                  waveform: att.waveform,
                })),
              );
            }

            insertedRows.push({ targetId, message: insertedMsg! });
          }
        }
        return insertedRows;
      });

      const hydratedAll = await hydrateMessages(
        createdPairs.map((p) => p.message),
        auth.sub,
      );

      const io = getSocketServer();
      for (let idx = 0; idx < createdPairs.length; idx += 1) {
        const targetId = createdPairs[idx]!.targetId;
        const dto = hydratedAll[idx]!;
        io?.to(`conversation:${targetId}`).emit("message:new", dto);
        void markSenderReadAndNotifyNewMessage(targetId, dto);
      }

      return reply.code(201).send({ messages: hydratedAll });
    },
  );

  app.get<{ Params: { id: string; messageId: string } }>(
    "/api/v1/conversations/:id/messages/around/:messageId",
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

      if (!uuidSchema.safeParse(request.params.messageId).success) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      let hideAiSummary = false;
      if (access.conversation.type === "meeting") {
        const canReadTranscript = await canAuthAccessMeetingTranscriptByConversation(
          auth,
          access.conversation.id,
        );
        hideAiSummary = !canReadTranscript;
      }

      const [anchorRow] = await db
        .select({
          message: messages,
          exactCreatedAt: exactIsoSql(messages.createdAt),
        })
        .from(messages)
        .where(
          and(
            eq(messages.id, request.params.messageId),
            eq(messages.conversationId, request.params.id),
            ...(hideAiSummary ? [ne(messages.type, "ai_summary")] : []),
          ),
        )
        .limit(1);

      if (!anchorRow) {
        return reply.code(404).send({ error: "Сообщение не найдено" });
      }

      const anchorCursor: ParsedCompositeCursor = {
        ts: anchorRow.message.createdAt,
        tsIso: anchorRow.exactCreatedAt,
        id: anchorRow.message.id,
      };
      const baseConditions = [
        eq(messages.conversationId, request.params.id),
        ...(hideAiSummary ? [ne(messages.type, "ai_summary")] : []),
      ];

      const halfWindow = 20;
      const [olderRaw, newerRaw] = await Promise.all([
        db
          .select({
            message: messages,
            exactCreatedAt: exactIsoSql(messages.createdAt),
          })
          .from(messages)
          .where(
            and(
              ...baseConditions,
              buildMessageCursorFilter({
                conversationId: request.params.id,
                cursor: anchorCursor,
                direction: "before",
                resolveIdTimestamp: false,
              }),
            ),
          )
          .orderBy(desc(messages.createdAt), desc(messages.id))
          .limit(halfWindow + 1),
        db
          .select({
            message: messages,
            exactCreatedAt: exactIsoSql(messages.createdAt),
          })
          .from(messages)
          .where(
            and(
              ...baseConditions,
              buildMessageCursorFilter({
                conversationId: request.params.id,
                cursor: anchorCursor,
                direction: "after",
                resolveIdTimestamp: false,
              }),
            ),
          )
          .orderBy(asc(messages.createdAt), asc(messages.id))
          .limit(halfWindow + 1),
      ]);

      const hasMoreOlder = olderRaw.length > halfWindow;
      const hasMoreNewer = newerRaw.length > halfWindow;
      const olderRows = (hasMoreOlder ? olderRaw.slice(0, halfWindow) : olderRaw).reverse();
      const newerRows = hasMoreNewer ? newerRaw.slice(0, halfWindow) : newerRaw;
      const windowRows = [...olderRows, anchorRow, ...newerRows];

      const currentUserId = auth.kind === "user" ? auth.sub : null;
      const hydrated = await hydrateMessages(
        windowRows.map((row) => row.message),
        currentUserId,
        { hideAiSummary },
      );

      const firstRow = windowRows[0];
      const lastRow = windowRows[windowRows.length - 1];
      const olderCursor =
        hasMoreOlder && firstRow ? `${firstRow.exactCreatedAt}|${firstRow.message.id}` : null;
      const newerCursor =
        hasMoreNewer && lastRow ? `${lastRow.exactCreatedAt}|${lastRow.message.id}` : null;

      return reply.send({
        messages: hydrated,
        anchorMessageId: anchorRow.message.id,
        hasMoreOlder,
        hasMoreNewer,
        olderCursor,
        newerCursor,
      });
    },
  );

  app.get<{
    Querystring: {
      q?: string;
      conversationId?: string;
      hasAttachment?: string;
      limit?: string;
    };
  }>("/api/v1/messages/search", async (request, reply) => {
    const token = extractBearerToken(request.headers.authorization);
    const auth = token ? await verifyAuthToken(token) : null;
    if (!auth) {
      return reply.code(401).send({ error: "Unauthorized" });
    }
    if (auth.kind !== "user") {
      return reply
        .code(403)
        .send({ error: "Глобальный поиск сообщений доступен только авторизованным пользователям" });
    }

    const q = request.query.q?.trim() ?? "";
    const hasAttachment =
      request.query.hasAttachment === "true" || request.query.hasAttachment === "1";
    const convIdFilter = request.query.conversationId?.trim();

    if (convIdFilter && !uuidSchema.safeParse(convIdFilter).success) {
      return reply.code(400).send({ error: "Некорректный conversationId" });
    }

    if (!q && !hasAttachment) {
      return reply.send({ messages: [] });
    }

    const requestedLimit = Number(request.query.limit);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 100)
        : 30;

    const conditions = [
      eq(conversationMembers.userId, auth.sub),
      isNull(messages.deletedAt),
      ne(messages.type, "ai_summary"),
    ];

    if (convIdFilter) {
      conditions.push(eq(messages.conversationId, convIdFilter));
    }
    if (q) {
      const pattern = `%${escapeLikePattern(q)}%`;
      conditions.push(
        or(
          ilike(messages.content, pattern),
          sql`EXISTS (
            SELECT 1 FROM attachments a
            WHERE a.message_id = ${messages.id}
              AND a.file_name ILIKE ${pattern} ESCAPE '\\'
          )`,
        )!,
      );
    }
    if (hasAttachment) {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = ${messages.id})`,
      );
    }

    const rows = await db
      .select({
        message: messages,
        conversationTitle: conversations.title,
        conversationType: conversations.type,
      })
      .from(messages)
      .innerJoin(
        conversationMembers,
        and(
          eq(conversationMembers.conversationId, messages.conversationId),
          eq(conversationMembers.userId, auth.sub),
        ),
      )
      .innerJoin(conversations, eq(conversations.id, messages.conversationId))
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);

    const dmConvIds = Array.from(
      new Set(
        rows
          .filter((r) => r.conversationType === "dm")
          .map((r) => r.message.conversationId),
      ),
    );
    const dmTitles = new Map<string, string>();
    if (dmConvIds.length > 0) {
      const dmPeers = await db
        .select({
          conversationId: conversationMembers.conversationId,
          displayName: users.displayName,
        })
        .from(conversationMembers)
        .innerJoin(users, eq(conversationMembers.userId, users.id))
        .where(
          and(
            inArray(conversationMembers.conversationId, dmConvIds),
            ne(conversationMembers.userId, auth.sub),
          ),
        );
      for (const peer of dmPeers) {
        if (!dmTitles.has(peer.conversationId)) {
          dmTitles.set(peer.conversationId, peer.displayName);
        }
      }
    }

    const hydrated = await hydrateMessages(
      rows.map((r) => r.message),
      auth.sub,
      { hideAiSummary: true },
    );

    const enriched = hydrated.map((msg, idx) => {
      const row = rows[idx]!;
      const fallbackTitle =
        row.conversationType === "dm"
          ? dmTitles.get(msg.conversationId) || row.conversationTitle || "Личный чат"
          : row.conversationTitle ||
            (row.conversationType === "channel"
              ? "Канал"
              : row.conversationType === "group"
                ? "Группа"
                : "Встреча");
      return {
        ...msg,
        conversationTitle: fallbackTitle,
        conversationType: row.conversationType,
      };
    });

    return reply.send({ messages: enriched });
  });

  app.get<{
    Params: { id: string };
    Querystring: { kind?: string; limit?: string; before?: string };
  }>("/api/v1/conversations/:id/attachments", async (request, reply) => {
    const token = extractBearerToken(request.headers.authorization);
    const auth = token ? await verifyAuthToken(token) : null;
    if (!auth) {
      return reply.code(401).send({ error: "Unauthorized" });
    }

    const access = await assertConversationAccess(auth, request.params.id, "read");
    if (!access.ok) {
      return reply.code(access.status).send({ error: access.error });
    }

    const rawKind = (request.query.kind ?? "media").trim().toLowerCase();
    if (rawKind !== "media" && rawKind !== "files" && rawKind !== "links") {
      return reply.code(400).send({ error: "kind должен быть media, files или links" });
    }

    const requestedLimit = Number(request.query.limit);
    const limit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 100)
        : 40;
    const beforeCursor = parseCompositeCursor(request.query.before);

    if (rawKind === "links") {
      const conditions = [
        eq(messages.conversationId, request.params.id),
        isNull(messages.deletedAt),
        ne(messages.type, "ai_summary"),
        sql`${messages.content} ~* 'https?://'`,
      ];
      if (beforeCursor) {
        conditions.push(
          buildMessageCursorFilter({
            conversationId: request.params.id,
            cursor: beforeCursor,
            direction: "before",
          }),
        );
      }

      const linkRows = await db
        .select()
        .from(messages)
        .where(and(...conditions))
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(limit);

      const items = linkRows
        .map((row) => ({
          id: row.id,
          messageId: row.id,
          urls: extractUrlsFromText(row.content),
          linkPreviews: Array.isArray(row.linkPreviews) ? row.linkPreviews : [],
          content: row.content,
          senderId: row.senderId,
          senderName: row.senderName,
          createdAt: row.createdAt.toISOString(),
        }))
        .filter((item) => item.urls.length > 0);

      return reply.send({ kind: "links" as const, items });
    }

    const targetKinds =
      rawKind === "media" ? (["image", "video"] as const) : (["file", "audio"] as const);
    const conditions = [
      eq(attachments.conversationId, request.params.id),
      isNull(messages.deletedAt),
      inArray(attachments.kind, [...targetKinds]),
    ];
    if (beforeCursor) {
      const cursorTsExpr = beforeCursor.id
        ? sql`COALESCE((SELECT m_ref.created_at FROM attachments a_ref INNER JOIN messages m_ref ON m_ref.id = a_ref.message_id WHERE a_ref.id = ${beforeCursor.id} AND a_ref.conversation_id = ${request.params.id}), ${beforeCursor.tsIso}::timestamptz)`
        : sql`${beforeCursor.tsIso}::timestamptz`;
      if (beforeCursor.id) {
        conditions.push(
          and(
            ne(attachments.id, beforeCursor.id),
            or(
              lt(messages.createdAt, cursorTsExpr),
              and(eq(messages.createdAt, cursorTsExpr), lt(attachments.id, beforeCursor.id)),
            )!,
          )!,
        );
      } else {
        conditions.push(lt(messages.createdAt, cursorTsExpr));
      }
    }

    const rows = await db
      .select({
        att: attachments,
        senderId: messages.senderId,
        senderName: messages.senderName,
        messageCreatedAt: messages.createdAt,
      })
      .from(attachments)
      .innerJoin(messages, eq(attachments.messageId, messages.id))
      .where(and(...conditions))
      .orderBy(desc(messages.createdAt), desc(attachments.id))
      .limit(limit);

    const items = rows.map(({ att, senderId, senderName, messageCreatedAt }) => ({
      id: att.id,
      messageId: att.messageId,
      fileName: att.fileName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      kind: att.kind,
      url: `/api/v1/attachments/${att.id}`,
      durationSec: att.durationSec,
      waveform: att.waveform,
      senderId,
      senderName,
      createdAt: messageCreatedAt.toISOString(),
    }));

    return reply.send({ kind: rawKind as "media" | "files", items });
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/polls",
    async (request, reply) => {
      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Чат не найден" });
      }

      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;

      let senderId: string | null = null;
      let senderName = "Плюшкин (ИИ)";
      let senderRole: UserTokenPayload["role"] | "ai_agent" = "ai_agent";

      if (auth) {
        if (auth.kind === "user") {
          if (auth.role === "guest") {
            return reply.code(403).send({ error: "Внешним пользователям запрещено создавать опросы" });
          }
          const access = await assertConversationAccess(auth, request.params.id, "post");
          if (!access.ok) {
            return reply.code(access.status).send({ error: access.error });
          }
          senderId = auth.sub;
          senderName = auth.displayName;
          senderRole = auth.role;
        } else if (auth.kind === "connector") {
          const reqTier = request.headers["x-lsm-requester-tier"];
          const tierVal = Array.isArray(reqTier) ? reqTier[0] : reqTier;
          if (tierVal === "external") {
            return reply.code(403).send({ error: "Внешним гостям запрещено создавать опросы" });
          }
          if (
            auth.conversationId !== request.params.id ||
            (!auth.capabilities.includes("chat_write") && !auth.capabilities.includes("room_control"))
          ) {
            return reply.code(403).send({ error: "Forbidden for this agent session" });
          }

          const [agent] = await db
            .select({ id: aiAgents.id, enabled: aiAgents.enabled })
            .from(aiAgents)
            .where(and(eq(aiAgents.id, auth.agentId), eq(aiAgents.enabled, true)))
            .limit(1);
          if (!agent) {
            return reply.code(401).send({ error: "Agent is disabled or not found" });
          }

          if (auth.scope !== "chat_mention") {
            const [session] = await db
              .select({ status: aiAgentSessions.status, endedAt: aiAgentSessions.endedAt })
              .from(aiAgentSessions)
              .where(eq(aiAgentSessions.id, auth.sessionId))
              .limit(1);
            const isRecentDisconnect =
              session?.status === "disconnected" &&
              session.endedAt !== null &&
              Date.now() - session.endedAt.getTime() <= 5_000;
            if (!session || session.status === "error" || (session.status === "disconnected" && !isRecentDisconnect)) {
              return reply.code(401).send({ error: "Agent session is no longer active" });
            }
          }

          senderId = null;
          senderName = auth.agentName;
          senderRole = "ai_agent";
        } else {
          return reply.code(403).send({ error: "Внешним гостям запрещено создавать опросы" });
        }
      } else {
        const agent = await resolveAgentSecretAuth(request);
        if (!agent) {
          return reply.code(401).send({ error: "Unauthorized" });
        }
        if (!agent.capabilities.includes("chat_write") && !agent.capabilities.includes("room_control")) {
          return reply.code(403).send({ error: "Agent lacks chat_write capability" });
        }
        const [conv] = await db
          .select({ id: conversations.id })
          .from(conversations)
          .where(eq(conversations.id, request.params.id))
          .limit(1);
        if (!conv) {
          return reply.code(404).send({ error: "Чат не найден" });
        }
        senderId = null;
        senderName = agent.displayName;
        senderRole = "ai_agent";
      }

      const parsed = createPollSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const txResult = await db.transaction(async (tx) => {
        const [createdPoll] = await tx
          .insert(polls)
          .values({
            conversationId: request.params.id,
            createdById: senderId,
            question: parsed.data.question,
            allowMultiple: parsed.data.allowMultiple,
            isAnonymous: parsed.data.isAnonymous,
          })
          .returning();

        await tx.insert(pollOptions).values(
          parsed.data.options.map((text, idx) => ({
            pollId: createdPoll!.id,
            position: idx,
            text,
          })),
        );

        const [insertedMessage] = await tx
          .insert(messages)
          .values({
            conversationId: request.params.id,
            senderId,
            senderName,
            senderRole,
            type: "poll",
            content: parsed.data.question,
            pollId: createdPoll!.id,
          })
          .returning();

        return { poll: createdPoll!, message: insertedMessage! };
      });

      const [dto] = await hydrateMessages([txResult.message], senderId);

      getSocketServer()?.to(`conversation:${request.params.id}`).emit("message:new", dto!);
      void markSenderReadAndNotifyNewMessage(request.params.id, dto!);

      return reply.code(201).send({
        message: dto,
        poll: dto!.poll ?? null,
      });
    },
  );

  app.post<{ Params: { pollId: string } }>(
    "/api/v1/polls/:pollId/vote",
    async (request, reply) => {
      const token = extractBearerToken(request.headers.authorization);
      const auth = token ? await verifyAuthToken(token) : null;
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (auth.kind !== "user") {
        return reply.code(403).send({ error: "Голосование доступно только авторизованным пользователям" });
      }

      if (!uuidSchema.safeParse(request.params.pollId).success) {
        return reply.code(404).send({ error: "Опрос не найден" });
      }

      const parsed = votePollSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [poll] = await db
        .select()
        .from(polls)
        .where(eq(polls.id, request.params.pollId))
        .limit(1);

      if (!poll) {
        return reply.code(404).send({ error: "Опрос не найден" });
      }
      if (poll.closedAt) {
        return reply.code(400).send({ error: "Опрос уже закрыт" });
      }

      const [pollMsg] = await db
        .select({ id: messages.id, deletedAt: messages.deletedAt })
        .from(messages)
        .where(eq(messages.pollId, poll.id))
        .limit(1);
      if (!pollMsg || pollMsg.deletedAt) {
        return reply.code(404).send({ error: "Опрос не найден или удалён" });
      }

      const access = await assertConversationAccess(auth, poll.conversationId, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const uniqueOptionIds = Array.from(new Set(parsed.data.optionIds));
      if (!poll.allowMultiple && uniqueOptionIds.length > 1) {
        return reply.code(400).send({ error: "В этом опросе можно выбрать только один вариант" });
      }

      if (uniqueOptionIds.length > 0) {
        const validOpts = await db
          .select({ id: pollOptions.id })
          .from(pollOptions)
          .where(and(eq(pollOptions.pollId, poll.id), inArray(pollOptions.id, uniqueOptionIds)));
        if (validOpts.length !== uniqueOptionIds.length) {
          return reply.code(400).send({ error: "Указан несуществующий вариант ответа" });
        }
      }

      await db.transaction(async (tx) => {
        if (!poll.allowMultiple || parsed.data.mode === "replace") {
          await tx
            .delete(pollVotes)
            .where(and(eq(pollVotes.pollId, poll.id), eq(pollVotes.userId, auth.sub)));

          if (uniqueOptionIds.length > 0) {
            await tx
              .insert(pollVotes)
              .values(
                uniqueOptionIds.map((optionId) => ({
                  pollId: poll.id,
                  optionId,
                  userId: auth.sub,
                })),
              )
              .onConflictDoNothing();
          }
          return;
        }

        // Multi-choice toggle
        if (uniqueOptionIds.length === 0) {
          await tx
            .delete(pollVotes)
            .where(and(eq(pollVotes.pollId, poll.id), eq(pollVotes.userId, auth.sub)));
          return;
        }

        const existingVotes = await tx
          .select({ id: pollVotes.id, optionId: pollVotes.optionId })
          .from(pollVotes)
          .where(
            and(
              eq(pollVotes.pollId, poll.id),
              eq(pollVotes.userId, auth.sub),
              inArray(pollVotes.optionId, uniqueOptionIds),
            ),
          );
        const existingOptSet = new Set(existingVotes.map((v) => v.optionId));
        const toRemove = existingVotes.map((v) => v.id);
        const toAdd = uniqueOptionIds.filter((id) => !existingOptSet.has(id));

        if (toRemove.length > 0) {
          await tx.delete(pollVotes).where(inArray(pollVotes.id, toRemove));
        }
        if (toAdd.length > 0) {
          await tx
            .insert(pollVotes)
            .values(
              toAdd.map((optionId) => ({
                pollId: poll.id,
                optionId,
                userId: auth.sub,
              })),
            )
            .onConflictDoNothing();
        }
      });

      const [userPollsMap, broadcastPollsMap] = await Promise.all([
        buildPollsMap([poll.id], auth.sub),
        buildPollsMap([poll.id], null),
      ]);
      const userPoll = userPollsMap.get(poll.id) ?? null;
      const broadcastPoll = broadcastPollsMap.get(poll.id) ?? userPoll;

      if (broadcastPoll) {
        getSocketServer()?.to(`conversation:${poll.conversationId}`).emit("poll:updated", {
          conversationId: poll.conversationId,
          poll: broadcastPoll,
        });
      }

      return reply.send({ poll: userPoll });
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
        .select({ id: messages.id, deletedAt: messages.deletedAt })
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
      if (existingMessage.deletedAt) {
        return reply.code(400).send({ error: "Нельзя оставлять реакции на удалённое сообщение" });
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
        .select({ id: messages.id, pinnedAt: messages.pinnedAt, deletedAt: messages.deletedAt })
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
      if (existingMessage.deletedAt) {
        return reply.code(400).send({ error: "Нельзя закреплять удалённое сообщение" });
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
