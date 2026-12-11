import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  acceptExternalInviteSchema,
  addMembersSchema,
  adminResetPasswordSchema,
  conversationTypeSchema,
  createChannelSchema,
  createDmSchema,
  createExternalInviteSchema,
  createGroupSchema,
  pinConversationSchema,
  reorderPinnedConversationsSchema,
  updateConversationPreferencesSchema,
  updateConversationSchema,
  updateMemberRoleSchema,
  updateUserTagsSchema,
  type AuthProvider,
  type ChatMessageDTO,
  type ConversationMemberDTO,
  type ConversationSummaryDTO,
  type ConversationType,
  type ExternalInviteDTO,
  type MemberRole,
  type PublicUser,
  type UserRole,
} from "@lsm/shared";
import { db, pool } from "../db/index.js";
import { sendNewMessagePush } from "../services/web-push.js";
import {
  callSessions,
  conversationMembers,
  conversations,
  externalChatInvites,
  meetingParticipants,
  messages,
  users,
} from "../db/schema.js";
import { getSocketServer, getUsersPresenceList } from "../realtime/socket.js";
import { recordAuditLog } from "../services/audit.js";
import { hashPassword, signUserToken, type AnyAuthToken } from "../services/auth.js";
import { requireUser } from "./auth.js";

const uuidSchema = z.string().uuid();

function toPublicUser(row: {
  id: string;
  email: string | null;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  authProvider: AuthProvider;
  tags?: string[] | null;
}): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    role: row.role,
    authProvider: row.authProvider,
    tags: Array.isArray(row.tags) ? row.tags : [],
  };
}

export type ConversationAccessResult =
  | {
      ok: true;
      conversation: typeof conversations.$inferSelect;
      memberRole: MemberRole | null;
    }
  | {
      ok: false;
      status: 403 | 404;
      error: string;
    };

export async function assertConversationAccess(
  auth: AnyAuthToken,
  conversationId: string,
  mode: "read" | "post" | "react" | "manage",
): Promise<ConversationAccessResult> {
  if (!uuidSchema.safeParse(conversationId).success) {
    return { ok: false, status: 404, error: "Чат не найден" };
  }

  const [conv] = await db
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);

  if (!conv) {
    return { ok: false, status: 404, error: "Чат не найден" };
  }

  if (conv.type === "meeting") {
    if (auth.kind === "guest") {
      if (auth.conversationId !== conversationId) {
        return { ok: false, status: 403, error: "Нет доступа к этому чату" };
      }
      if (mode === "react" || mode === "manage") {
        return { ok: false, status: 403, error: "Недостаточно прав для этого действия" };
      }
      return { ok: true, conversation: conv, memberRole: null };
    }

    if (auth.kind === "connector") {
      if (auth.conversationId !== conversationId) {
        return { ok: false, status: 403, error: "Нет доступа к этому чату" };
      }
      if (mode === "react" || mode === "manage") {
        return { ok: false, status: 403, error: "Недостаточно прав для этого действия" };
      }
      if (mode === "read" && !auth.capabilities.includes("chat_read")) {
        return { ok: false, status: 403, error: "У коннектора нет права chat_read" };
      }
      if (mode === "post" && !auth.capabilities.includes("chat_write")) {
        return { ok: false, status: 403, error: "У коннектора нет права chat_write" };
      }
      return { ok: true, conversation: conv, memberRole: null };
    }

    const [member] = await db
      .select()
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.userId, auth.sub),
        ),
      )
      .limit(1);

    const [meetingRow] = await db
      .select({ id: callSessions.id, createdById: callSessions.createdById })
      .from(callSessions)
      .where(and(eq(callSessions.conversationId, conversationId), eq(callSessions.kind, "meeting")))
      .limit(1);

    const [participantRow] = meetingRow
      ? await db
          .select({ role: meetingParticipants.role })
          .from(meetingParticipants)
          .where(
            and(
              eq(meetingParticipants.callSessionId, meetingRow.id),
              eq(meetingParticipants.userId, auth.sub),
            ),
          )
          .limit(1)
      : [undefined];

    const isOrganizer =
      auth.role === "admin" ||
      meetingRow?.createdById === auth.sub ||
      participantRow?.role === "organizer";

    const hasMeetingAccess = Boolean(member || participantRow || isOrganizer);

    if (!hasMeetingAccess) {
      return { ok: false, status: 403, error: "Нет доступа к чату этой встречи" };
    }
    if (mode === "post" && member?.role === "readonly" && !isOrganizer) {
      return { ok: false, status: 403, error: "У вас режим только для чтения в этом чате" };
    }
    if (
      mode === "manage" &&
      !isOrganizer &&
      member?.role !== "owner" &&
      member?.role !== "admin"
    ) {
      return { ok: false, status: 403, error: "Недостаточно прав для управления этим чатом" };
    }
    return { ok: true, conversation: conv, memberRole: member?.role ?? null };
  }

  if (auth.kind !== "user") {
    return { ok: false, status: 403, error: "Нет доступа к этому чату" };
  }

  const [member] = await db
    .select()
    .from(conversationMembers)
    .where(
      and(
        eq(conversationMembers.conversationId, conversationId),
        eq(conversationMembers.userId, auth.sub),
      ),
    )
    .limit(1);

  if (!member) {
    return { ok: false, status: 403, error: "Нет доступа к этому чату" };
  }

  if (mode === "post") {
    if (member.role === "readonly") {
      return { ok: false, status: 403, error: "У вас режим только для чтения в этом чате" };
    }
    if (
      conv.type === "channel" &&
      conv.isBroadcast &&
      member.role !== "owner" &&
      member.role !== "admin" &&
      auth.role !== "admin"
    ) {
      return {
        ok: false,
        status: 403,
        error: "В этом канале публиковать сообщения могут только администраторы",
      };
    }
  }

  if (mode === "manage") {
    if (member.role !== "owner" && member.role !== "admin" && auth.role !== "admin") {
      return { ok: false, status: 403, error: "Недостаточно прав для управления этим чатом" };
    }
  }

  return { ok: true, conversation: conv, memberRole: member.role };
}

export async function buildConversationSummary(
  conversationId: string,
  currentUserId: string,
): Promise<ConversationSummaryDTO | null> {
  const [conv] = await db
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);

  if (!conv) {
    return null;
  }

  const [memberRows, latestMessages] = await Promise.all([
    db
      .select({
        userId: conversationMembers.userId,
        role: conversationMembers.role,
        isPinned: conversationMembers.isPinned,
        pinOrder: conversationMembers.pinOrder,
        mutedUntil: conversationMembers.mutedUntil,
        isArchived: conversationMembers.isArchived,
        markedUnread: conversationMembers.markedUnread,
        lastReadAt: conversationMembers.lastReadAt,
        email: users.email,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        userRole: users.role,
        authProvider: users.authProvider,
        tags: users.tags,
      })
      .from(conversationMembers)
      .innerJoin(users, eq(conversationMembers.userId, users.id))
      .where(eq(conversationMembers.conversationId, conversationId))
      .orderBy(asc(conversationMembers.joinedAt)),
    db
      .select({
        id: messages.id,
        senderName: messages.senderName,
        content: messages.content,
        type: messages.type,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), isNull(messages.deletedAt)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1),
  ]);

  const myMember = memberRows.find((m) => m.userId === currentUserId) ?? null;
  const hasExternalMember = memberRows.some((m) => m.userRole === "guest");
  const peerMember =
    conv.type === "dm" ? (memberRows.find((m) => m.userId !== currentUserId) ?? null) : null;

  const peerUser: PublicUser | null = peerMember
    ? toPublicUser({
        id: peerMember.userId,
        email: peerMember.email,
        displayName: peerMember.displayName,
        avatarUrl: peerMember.avatarUrl,
        role: peerMember.userRole,
        authProvider: peerMember.authProvider,
        tags: peerMember.tags,
      })
    : null;

  const title =
    conv.type === "dm"
      ? peerUser?.displayName || conv.title || "Личный чат"
      : conv.title || (conv.type === "channel" ? "Канал" : conv.type === "group" ? "Группа" : "Встреча");

  const latest = latestMessages[0] ?? null;

  let unreadCount = 0;
  if (myMember) {
    const [countRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          isNull(messages.deletedAt),
          gt(messages.createdAt, myMember.lastReadAt),
          or(isNull(messages.senderId), ne(messages.senderId, currentUserId)),
        ),
      );
    unreadCount = Number(countRow?.count ?? 0);
  }

  return {
    id: conv.id,
    type: conv.type,
    title,
    description: conv.description,
    isBroadcast: conv.isBroadcast,
    isPublic: conv.isPublic,
    isExternalAllowed: conv.isExternalAllowed,
    hasExternalMember,
    myRole: myMember?.role ?? null,
    memberCount: memberRows.length,
    isPinned: Boolean(myMember?.isPinned),
    pinOrder: myMember?.isPinned ? (myMember.pinOrder ?? 0) : null,
    unreadCount,
    mutedUntil: myMember?.mutedUntil?.toISOString() ?? null,
    isArchived: Boolean(myMember?.isArchived),
    markedUnread: Boolean(myMember?.markedUnread),
    peerLastReadAt: conv.type === "dm" ? (peerMember?.lastReadAt?.toISOString() ?? null) : null,
    peerUserId: conv.type === "dm" ? (peerUser?.id ?? null) : null,
    peerUser,
    lastMessage: latest
      ? {
          id: latest.id,
          senderName: latest.senderName,
          content: latest.content,
          type: latest.type,
          createdAt: latest.createdAt.toISOString(),
        }
      : null,
    createdAt: conv.createdAt.toISOString(),
  };
}

export async function buildConversationSummariesBatch(
  conversationIds: string[],
  currentUserId: string,
): Promise<ConversationSummaryDTO[]> {
  const orderedIds = Array.from(new Set(conversationIds));
  if (orderedIds.length === 0) {
    return [];
  }

  const [convRows, memberAggRows, myMemberRows, dmPeerRows, latestRes, unreadRes] =
    await Promise.all([
      db.select().from(conversations).where(inArray(conversations.id, orderedIds)),
      db
        .select({
          conversationId: conversationMembers.conversationId,
          memberCount: sql<number>`count(*)::int`,
          hasExternalMember: sql<boolean>`coalesce(bool_or(${users.role} = 'guest'), false)`,
        })
        .from(conversationMembers)
        .innerJoin(users, eq(conversationMembers.userId, users.id))
        .where(inArray(conversationMembers.conversationId, orderedIds))
        .groupBy(conversationMembers.conversationId),
      db
        .select({
          conversationId: conversationMembers.conversationId,
          role: conversationMembers.role,
          isPinned: conversationMembers.isPinned,
          pinOrder: conversationMembers.pinOrder,
          mutedUntil: conversationMembers.mutedUntil,
          isArchived: conversationMembers.isArchived,
          markedUnread: conversationMembers.markedUnread,
        })
        .from(conversationMembers)
        .where(
          and(
            inArray(conversationMembers.conversationId, orderedIds),
            eq(conversationMembers.userId, currentUserId),
          ),
        ),
      db
        .select({
          conversationId: conversationMembers.conversationId,
          userId: conversationMembers.userId,
          lastReadAt: conversationMembers.lastReadAt,
          email: users.email,
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
          userRole: users.role,
          authProvider: users.authProvider,
          tags: users.tags,
        })
        .from(conversationMembers)
        .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
        .innerJoin(users, eq(conversationMembers.userId, users.id))
        .where(
          and(
            inArray(conversationMembers.conversationId, orderedIds),
            eq(conversations.type, "dm"),
            ne(conversationMembers.userId, currentUserId),
          ),
        )
        .orderBy(asc(conversationMembers.joinedAt)),
      pool.query<{
        conversationId: string;
        id: string;
        senderName: string;
        content: string;
        type: ChatMessageDTO["type"];
        createdAt: Date | string;
      }>(
        `SELECT DISTINCT ON (m.conversation_id)
           m.conversation_id AS "conversationId",
           m.id,
           m.sender_name AS "senderName",
           m.content,
           m.type,
           m.created_at AS "createdAt"
         FROM messages m
         WHERE m.conversation_id = ANY($1::uuid[])
           AND m.deleted_at IS NULL
         ORDER BY m.conversation_id, m.created_at DESC, m.id DESC`,
        [orderedIds],
      ),
      pool.query<{
        conversationId: string;
        unreadCount: number;
      }>(
        `SELECT
           m.conversation_id AS "conversationId",
           COUNT(*)::int AS "unreadCount"
         FROM conversation_members cm
         INNER JOIN messages m
           ON m.conversation_id = cm.conversation_id
          AND m.deleted_at IS NULL
          AND m.created_at > cm.last_read_at
          AND (m.sender_id IS NULL OR m.sender_id <> $2::uuid)
         WHERE cm.user_id = $2::uuid
           AND cm.conversation_id = ANY($1::uuid[])
         GROUP BY m.conversation_id`,
        [orderedIds, currentUserId],
      ),
    ]);

  const convById = new Map(convRows.map((c) => [c.id, c]));
  const aggByConvId = new Map(memberAggRows.map((a) => [a.conversationId, a]));
  const myMemberByConvId = new Map(myMemberRows.map((m) => [m.conversationId, m]));
  const peerByConvId = new Map<string, PublicUser>();
  const peerLastReadAtByConvId = new Map<string, string | null>();
  for (const row of dmPeerRows) {
    if (!peerByConvId.has(row.conversationId)) {
      peerByConvId.set(
        row.conversationId,
        toPublicUser({
          id: row.userId,
          email: row.email,
          displayName: row.displayName,
          avatarUrl: row.avatarUrl,
          role: row.userRole,
          authProvider: row.authProvider,
          tags: row.tags,
        }),
      );
      peerLastReadAtByConvId.set(
        row.conversationId,
        row.lastReadAt ? row.lastReadAt.toISOString() : null,
      );
    }
  }
  const latestByConvId = new Map(latestRes.rows.map((r) => [r.conversationId, r]));
  const unreadByConvId = new Map(unreadRes.rows.map((r) => [r.conversationId, Number(r.unreadCount ?? 0)]));

  const result: ConversationSummaryDTO[] = [];
  for (const convId of orderedIds) {
    const conv = convById.get(convId);
    if (!conv) continue;

    const agg = aggByConvId.get(convId);
    const myMember = myMemberByConvId.get(convId) ?? null;
    const peerUser = conv.type === "dm" ? (peerByConvId.get(convId) ?? null) : null;
    const latest = latestByConvId.get(convId) ?? null;

    const title =
      conv.type === "dm"
        ? peerUser?.displayName || conv.title || "Личный чат"
        : conv.title || (conv.type === "channel" ? "Канал" : conv.type === "group" ? "Группа" : "Встреча");

    result.push({
      id: conv.id,
      type: conv.type,
      title,
      description: conv.description,
      isBroadcast: conv.isBroadcast,
      isPublic: conv.isPublic,
      isExternalAllowed: conv.isExternalAllowed,
      hasExternalMember: Boolean(agg?.hasExternalMember),
      myRole: myMember?.role ?? null,
      memberCount: Number(agg?.memberCount ?? 0),
      isPinned: Boolean(myMember?.isPinned),
      pinOrder: myMember?.isPinned ? (myMember.pinOrder ?? 0) : null,
      unreadCount: myMember ? (unreadByConvId.get(convId) ?? 0) : 0,
      mutedUntil: myMember?.mutedUntil?.toISOString() ?? null,
      isArchived: Boolean(myMember?.isArchived),
      markedUnread: Boolean(myMember?.markedUnread),
      peerLastReadAt: conv.type === "dm" ? (peerLastReadAtByConvId.get(convId) ?? null) : null,
      peerUserId: conv.type === "dm" ? (peerUser?.id ?? null) : null,
      peerUser,
      lastMessage: latest
        ? {
            id: latest.id,
            senderName: latest.senderName,
            content: latest.content,
            type: latest.type,
            createdAt:
              latest.createdAt instanceof Date
                ? latest.createdAt.toISOString()
                : new Date(latest.createdAt).toISOString(),
          }
        : null,
      createdAt: conv.createdAt.toISOString(),
    });
  }

  return result;
}

function formatMessageNotificationPreview(message: ChatMessageDTO): string {
  switch (message.type) {
    case "sticker":
      return "Стикер";
    case "gif":
      return "GIF";
    case "voice":
      return "Голосовое сообщение";
    case "poll":
      return message.poll?.question
        ? `Опрос: ${message.poll.question}`.slice(0, 140)
        : message.content?.trim()
          ? `Опрос: ${message.content.trim()}`.slice(0, 140)
          : "Опрос";
    case "media":
    case "file":
      return message.content?.trim() ? message.content.slice(0, 120) : "Файл";
    default:
      return (message.content || "").slice(0, 140);
  }
}

type ConversationUpdatedHint = {
  conversationId: string;
  reason?: "message" | "read" | "pin" | "members" | "created" | "updated";
  lastMessage?: ConversationSummaryDTO["lastMessage"];
  senderId?: string | null;
  unreadCount?: number;
  isPinned?: boolean;
  pinOrder?: number | null;
};

function emitConversationUpdated(
  io: NonNullable<ReturnType<typeof getSocketServer>>,
  userId: string,
  payload: ConversationUpdatedHint,
): void {
  io.to(`user:${userId}`).emit("conversation:updated", payload);
}

function emitConversationMembersUpdated(
  io: NonNullable<ReturnType<typeof getSocketServer>>,
  room: string,
  payload: {
    conversationId: string;
    action?: "added" | "removed" | "role_changed" | "joined";
    userIds?: string[];
  },
): void {
  const emitter = io.to(room) as unknown as {
    emit: (event: string, data: typeof payload) => void;
  };
  emitter.emit("conversation:members_updated", payload);
}

export async function markSenderReadAndNotifyNewMessage(
  conversationId: string,
  message: ChatMessageDTO,
): Promise<void> {
  if (message.senderId) {
    await db
      .update(conversationMembers)
      .set({ lastReadAt: new Date(message.createdAt), markedUnread: false })
      .where(
        and(
          eq(conversationMembers.conversationId, conversationId),
          eq(conversationMembers.userId, message.senderId),
        ),
      );
  }

  const io = getSocketServer();

  const [conv] = await db
    .select({ id: conversations.id, type: conversations.type, title: conversations.title })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);

  if (!conv) return;

  const memberRows = await db
    .select({
      userId: conversationMembers.userId,
      mutedUntil: conversationMembers.mutedUntil,
    })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));

  const preview = formatMessageNotificationPreview(message);
  const conversationTitle =
    conv.type === "dm"
      ? message.senderName
      : conv.title || (conv.type === "channel" ? "Канал" : conv.type === "group" ? "Группа" : "Встреча");
  const lastMessageHint: ConversationSummaryDTO["lastMessage"] = {
    id: message.id,
    senderName: message.senderName,
    content: message.content,
    type: message.type,
    createdAt: message.createdAt,
  };

  const nowMs = Date.now();
  const pushRecipients: string[] = [];
  for (const row of memberRows) {
    if (io) {
      emitConversationUpdated(io, row.userId, {
        conversationId,
        reason: "message",
        lastMessage: lastMessageHint,
        senderId: message.senderId,
      });
    }
    const isMuted = row.mutedUntil !== null && row.mutedUntil.getTime() > nowMs;
    if (conv.type !== "meeting" && row.userId !== message.senderId && !isMuted) {
      pushRecipients.push(row.userId);
      io?.to(`user:${row.userId}`).emit("conversation:message_notify", {
        conversationId,
        conversationTitle,
        conversationType: conv.type,
        messageId: message.id,
        senderId: message.senderId,
        senderName: message.senderName,
        preview,
        createdAt: message.createdAt,
      });
    }
  }

  if (pushRecipients.length > 0) {
    void sendNewMessagePush({
      recipientUserIds: pushRecipients,
      conversationId,
      conversationTitle,
      senderName: message.senderName,
      messageType: message.type,
      content: preview,
    });
  }
}

export async function notifyConversationMembers(
  conversationId: string,
  options?: {
    membersUpdated?: boolean;
    action?: "added" | "removed" | "role_changed" | "joined";
    userIds?: string[];
    extraUserIds?: string[];
  },
): Promise<void> {
  const io = getSocketServer();
  if (!io) return;

  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));

  const targetUserIds = new Set(rows.map((row) => row.userId));
  if (options?.extraUserIds) {
    for (const userId of options.extraUserIds) {
      targetUserIds.add(userId);
    }
  }

  const updatePayload: ConversationUpdatedHint = {
    conversationId,
    ...(options?.membersUpdated ? { reason: "members" } : {}),
  };

  const membersPayload = options?.membersUpdated
    ? {
        conversationId,
        ...(options.action ? { action: options.action } : {}),
        ...(options.userIds ? { userIds: options.userIds } : {}),
      }
    : null;

  for (const userId of targetUserIds) {
    emitConversationUpdated(io, userId, updatePayload);
    if (membersPayload) {
      emitConversationMembersUpdated(io, `user:${userId}`, membersPayload);
    }
  }

  if (membersPayload) {
    emitConversationMembersUpdated(io, `conversation:${conversationId}`, membersPayload);
  }
}

async function listConversationMembersDto(conversationId: string): Promise<ConversationMemberDTO[]> {
  const rows = await db
    .select({
      userId: conversationMembers.userId,
      role: conversationMembers.role,
      joinedAt: conversationMembers.joinedAt,
      displayName: users.displayName,
      email: users.email,
      avatarUrl: users.avatarUrl,
      userRole: users.role,
    })
    .from(conversationMembers)
    .innerJoin(users, eq(conversationMembers.userId, users.id))
    .where(eq(conversationMembers.conversationId, conversationId))
    .orderBy(asc(conversationMembers.joinedAt));

  return rows.map((row) => ({
    userId: row.userId,
    displayName: row.displayName,
    email: row.email,
    avatarUrl: row.avatarUrl,
    role: row.role,
    userRole: row.userRole,
    isExternal: row.userRole === "guest",
    joinedAt: row.joinedAt.toISOString(),
  }));
}

async function batchUpdatePinOrders(
  updates: Array<{ id: string; pinOrder: number }>,
): Promise<void> {
  if (updates.length === 0) return;
  const ids = updates.map((u) => u.id);
  const orders = updates.map((u) => u.pinOrder);
  await pool.query(
    `UPDATE conversation_members AS cm
     SET pin_order = v.pin_order
     FROM UNNEST($1::uuid[], $2::int[]) AS v(id, pin_order)
     WHERE cm.id = v.id`,
    [ids, orders],
  );
}

export async function registerMessengerRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { q?: string; tag?: string } }>("/api/v1/users", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Каталог сотрудников недоступен внешним пользователям" });
    }

    const tagFilter = request.query.tag?.trim().toLowerCase() || "";
    const needle = request.query.q?.trim().toLowerCase() || "";

    const conditions = [inArray(users.role, ["admin", "employee"])];
    if (tagFilter) {
      conditions.push(
        sql`EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(${users.tags}) = 'array' THEN ${users.tags} ELSE '[]'::jsonb END
          ) AS t(tag)
          WHERE lower(btrim(t.tag)) = ${tagFilter}
        )`,
      );
    }
    if (needle) {
      conditions.push(
        sql`(
          strpos(lower(${users.displayName}), ${needle}) > 0
          OR strpos(lower(coalesce(${users.email}, '')), ${needle}) > 0
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(${users.tags}) = 'array' THEN ${users.tags} ELSE '[]'::jsonb END
            ) AS t(tag)
            WHERE strpos(lower(t.tag), ${needle}) > 0
          )
        )`,
      );
    }

    const userSelect = {
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
      role: users.role,
      authProvider: users.authProvider,
      tags: users.tags,
    };

    const [rows, tagRows] = await Promise.all([
      db
        .select(userSelect)
        .from(users)
        .where(and(...conditions))
        .orderBy(asc(users.displayName)),
      tagFilter || needle
        ? pool.query<{ tag: string }>(
            `SELECT DISTINCT btrim(t.tag) AS tag
             FROM users u,
             LATERAL jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(u.tags) = 'array' THEN u.tags ELSE '[]'::jsonb END
             ) AS t(tag)
             WHERE u.role IN ('admin', 'employee')
               AND btrim(t.tag) <> ''`,
          )
        : Promise.resolve(null),
    ]);

    const tagMap = new Map<string, string>();
    if (tagRows) {
      for (const row of tagRows.rows) {
        const clean = row.tag.trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (!tagMap.has(key)) {
          tagMap.set(key, clean);
        }
      }
    } else {
      for (const row of rows) {
        if (!Array.isArray(row.tags)) continue;
        for (const rawTag of row.tags) {
          const clean = rawTag.trim();
          if (!clean) continue;
          const key = clean.toLowerCase();
          if (!tagMap.has(key)) {
            tagMap.set(key, clean);
          }
        }
      }
    }
    const availableTags = Array.from(tagMap.values()).sort((a, b) => a.localeCompare(b, "ru"));

    return reply.send({ users: rows.map(toPublicUser), availableTags });
  });

  app.get<{ Querystring: { userIds?: string } }>(
    "/api/v1/users/presence",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const requestedIds = request.query.userIds
        ? Array.from(
            new Set(
              request.query.userIds
                .split(",")
                .map((id) => id.trim())
                .filter((id) => uuidSchema.safeParse(id).success),
            ),
          ).slice(0, 500)
        : null;

      if (auth.role === "guest") {
        // Guests may ONLY inspect presence of their DM / allowed-chat peers, never the employee roster
        const myConvs = await db
          .select({ conversationId: conversationMembers.conversationId })
          .from(conversationMembers)
          .where(eq(conversationMembers.userId, auth.sub));
        const convIds = myConvs.map((c) => c.conversationId);
        const allowedPeerIds = new Set<string>([auth.sub]);

        if (convIds.length > 0) {
          const peers = await db
            .select({ userId: conversationMembers.userId })
            .from(conversationMembers)
            .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
            .where(
              and(
                inArray(conversationMembers.conversationId, convIds),
                or(eq(conversations.type, "dm"), eq(conversations.isExternalAllowed, true)),
              ),
            );
          for (const p of peers) {
            allowedPeerIds.add(p.userId);
          }
        }

        const targetIds = requestedIds
          ? requestedIds.filter((id) => allowedPeerIds.has(id))
          : Array.from(allowedPeerIds);

        return reply.send({ presences: getUsersPresenceList(targetIds) });
      }

      if (requestedIds) {
        if (requestedIds.length === 0) {
          return reply.send({ presences: [] });
        }
        const validRows = await db
          .select({ id: users.id })
          .from(users)
          .where(and(inArray(users.id, requestedIds), eq(users.isBlocked, false)));
        const validSet = new Set(validRows.map((r) => r.id));
        const targetIds = requestedIds.filter((id) => validSet.has(id));
        return reply.send({ presences: getUsersPresenceList(targetIds) });
      }

      const employeeRows = await db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.role, ["admin", "employee"]), eq(users.isBlocked, false)));

      return reply.send({
        presences: getUsersPresenceList(employeeRows.map((u) => u.id)),
      });
    },
  );

  app.patch<{ Params: { id: string } }>("/api/v1/users/:id/tags", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const [actor] = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, auth.sub))
      .limit(1);
    if (!actor || actor.role !== "admin") {
      return reply
        .code(403)
        .send({ error: "Редактировать теги контактов может только администратор" });
    }

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }

    const parsed = updateUserTagsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of parsed.data.tags) {
      const clean = raw.replace(/^#+/, "").trim().slice(0, 32).trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(clean);
      if (normalized.length >= 20) break;
    }

    const [target] = await db
      .select()
      .from(users)
      .where(eq(users.id, request.params.id))
      .limit(1);

    if (!target) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }
    if (target.role === "ai_agent" || target.role === "guest") {
      return reply.code(400).send({ error: "Теги доступны только для сотрудников компании" });
    }

    const [updated] = await db
      .update(users)
      .set({ tags: normalized })
      .where(eq(users.id, target.id))
      .returning();

    return reply.code(200).send({ user: toPublicUser(updated!) });
  });

  app.post<{ Params: { id: string } }>("/api/v1/users/:id/reset-password", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const [actor] = await db
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, auth.sub))
      .limit(1);
    if (!actor || actor.role !== "admin") {
      return reply
        .code(403)
        .send({ error: "Сбрасывать пароли пользователей может только администратор" });
    }

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }

    const parsed = adminResetPasswordSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "Пароль должен содержать от 8 до 128 символов",
        details: parsed.error.flatten(),
      });
    }

    const [target] = await db
      .select()
      .from(users)
      .where(eq(users.id, request.params.id))
      .limit(1);

    if (!target) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }
    if (target.role === "ai_agent") {
      return reply.code(400).send({ error: "Для ИИ-агентов локальный пароль не используется" });
    }
    if (target.authProvider !== "local") {
      return reply
        .code(400)
        .send({ error: "Сброс локального пароля недоступен для SSO/OIDC-учетных записей" });
    }

    const passwordHash = await hashPassword(parsed.data.newPassword);
    const [updated] = await db
      .update(users)
      .set({ passwordHash })
      .where(eq(users.id, target.id))
      .returning();

    void recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.user_password_reset",
      targetType: "user",
      targetId: target.id,
      summary: `Сброшен локальный пароль пользователя ${target.displayName}`,
      ipAddress: request.ip,
    });

    return reply.code(200).send({ ok: true, user: toPublicUser(updated!) });
  });

  app.get<{ Querystring: { type?: string } }>("/api/v1/conversations", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    let allowedTypes: ConversationType[] = ["dm", "group", "channel"];
    if (request.query.type) {
      const parsedType = conversationTypeSchema.safeParse(request.query.type);
      if (!parsedType.success) {
        return reply.code(400).send({ error: "Некорректный тип чата" });
      }
      allowedTypes = [parsedType.data];
    }

    const memberConvs = await db
      .select({ conversationId: conversations.id })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
      .where(
        and(
          eq(conversationMembers.userId, auth.sub),
          inArray(conversations.type, allowedTypes),
        ),
      );

    const summaries = await buildConversationSummariesBatch(
      memberConvs.map((row) => row.conversationId),
      auth.sub,
    );

    summaries.sort((a, b) => {
      if (a.isPinned !== b.isPinned) {
        return a.isPinned ? -1 : 1;
      }
      if (a.isPinned && b.isPinned) {
        const orderA = a.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const orderB = b.pinOrder ?? Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) {
          return orderA - orderB;
        }
      }
      const timeA = Date.parse(a.lastMessage?.createdAt ?? a.createdAt);
      const timeB = Date.parse(b.lastMessage?.createdAt ?? b.createdAt);
      return timeB - timeA;
    });

    return reply.send({ conversations: summaries });
  });

  app.get("/api/v1/conversations/discover", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply.code(403).send({ error: "Каталог каналов недоступен внешним пользователям" });
    }

    const publicChannels = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.type, "channel"), eq(conversations.isPublic, true)))
      .orderBy(desc(conversations.createdAt));

    const channels = await buildConversationSummariesBatch(
      publicChannels.map((row) => row.id),
      auth.sub,
    );

    return reply.send({ channels });
  });

  app.post("/api/v1/conversations/dm", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Внешние пользователи не могут создавать новые личные чаты" });
    }

    const parsed = createDmSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const { targetUserId } = parsed.data;
    if (targetUserId === auth.sub) {
      return reply.code(400).send({ error: "Нельзя создать личный чат с самим собой" });
    }

    const [targetUser] = await db
      .select()
      .from(users)
      .where(eq(users.id, targetUserId))
      .limit(1);

    if (!targetUser) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }
    if (targetUser.role === "guest") {
      return reply
        .code(400)
        .send({ error: "Для общения с внешним пользователем используйте ссылку-приглашение" });
    }

    const dmKey = [auth.sub, targetUserId].sort().join(":");

    const [existingByKey] = await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.type, "dm"), eq(conversations.dmKey, dmKey)))
      .limit(1);

    if (existingByKey) {
      const existingSummary = await buildConversationSummary(existingByKey.id, auth.sub);
      return reply.code(200).send({ conversation: existingSummary });
    }

    const myDmRows = await db
      .select({ conversationId: conversations.id })
      .from(conversationMembers)
      .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
      .where(and(eq(conversationMembers.userId, auth.sub), eq(conversations.type, "dm")));

    const myDmIds = myDmRows.map((row) => row.conversationId);
    if (myDmIds.length > 0) {
      const [existingPeer] = await db
        .select({ conversationId: conversationMembers.conversationId })
        .from(conversationMembers)
        .where(
          and(
            inArray(conversationMembers.conversationId, myDmIds),
            eq(conversationMembers.userId, targetUserId),
          ),
        )
        .limit(1);

      if (existingPeer) {
        try {
          await db
            .update(conversations)
            .set({ dmKey })
            .where(and(eq(conversations.id, existingPeer.conversationId), isNull(conversations.dmKey)));
        } catch {
          // Ignore concurrent dmKey backfill conflict
        }
        const existingSummary = await buildConversationSummary(
          existingPeer.conversationId,
          auth.sub,
        );
        return reply.code(200).send({ conversation: existingSummary });
      }
    }

    const txResult = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(conversations)
        .values({
          type: "dm",
          dmKey,
          isExternalAllowed: false,
          createdById: auth.sub,
        })
        .onConflictDoNothing({ target: conversations.dmKey })
        .returning();

      if (created) {
        await tx.insert(conversationMembers).values([
          { conversationId: created.id, userId: auth.sub, role: "member" },
          { conversationId: created.id, userId: targetUserId, role: "member" },
        ]);
        return { created: true as const, conversationId: created.id };
      }

      const [winner] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.dmKey, dmKey))
        .limit(1);

      return { created: false as const, conversationId: winner!.id };
    });

    if (txResult.created) {
      await notifyConversationMembers(txResult.conversationId);
    }

    const summary = await buildConversationSummary(txResult.conversationId, auth.sub);
    return reply.code(txResult.created ? 201 : 200).send({ conversation: summary });
  });

  app.post("/api/v1/conversations/external-invites", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Внешние пользователи не могут создавать приглашения" });
    }

    const parsed = createExternalInviteSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const token = randomBytes(16).toString("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    const [created] = await db
      .insert(externalChatInvites)
      .values({
        token,
        inviterId: auth.sub,
        label: parsed.data.label || null,
        expiresAt,
      })
      .returning();

    const invite: ExternalInviteDTO = {
      id: created!.id,
      token: created!.token,
      invitePath: `/chat-invite/${created!.token}`,
      label: created!.label,
      expiresAt: created!.expiresAt.toISOString(),
      createdAt: created!.createdAt.toISOString(),
    };

    return reply.code(201).send({ invite });
  });

  app.get<{ Params: { token: string } }>(
    "/api/v1/conversations/external-invites/:token",
    async (request, reply) => {
      const [row] = await db
        .select({
          id: externalChatInvites.id,
          label: externalChatInvites.label,
          usedAt: externalChatInvites.usedAt,
          expiresAt: externalChatInvites.expiresAt,
          inviterName: users.displayName,
        })
        .from(externalChatInvites)
        .leftJoin(users, eq(externalChatInvites.inviterId, users.id))
        .where(eq(externalChatInvites.token, request.params.token))
        .limit(1);

      if (!row) {
        return reply.send({
          valid: false,
          reason: "Приглашение не найдено",
          inviterName: null,
          label: null,
          expiresAt: null,
        });
      }

      if (row.usedAt) {
        return reply.send({
          valid: false,
          reason: "Приглашение уже использовано",
          inviterName: row.inviterName,
          label: row.label,
          expiresAt: row.expiresAt.toISOString(),
        });
      }

      if (row.expiresAt.getTime() < Date.now()) {
        return reply.send({
          valid: false,
          reason: "Срок действия приглашения истёк",
          inviterName: row.inviterName,
          label: row.label,
          expiresAt: row.expiresAt.toISOString(),
        });
      }

      return reply.send({
        valid: true,
        inviterName: row.inviterName,
        label: row.label,
        expiresAt: row.expiresAt.toISOString(),
      });
    },
  );

  app.post<{ Params: { token: string } }>(
    "/api/v1/conversations/external-invites/:token/accept",
    async (request, reply) => {
      const parsed = acceptExternalInviteSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [invite] = await db
        .select()
        .from(externalChatInvites)
        .where(eq(externalChatInvites.token, request.params.token))
        .limit(1);

      if (!invite) {
        return reply.code(404).send({ error: "Приглашение не найдено" });
      }
      if (invite.usedAt) {
        return reply.code(409).send({ error: "Приглашение уже использовано" });
      }
      if (invite.expiresAt.getTime() < Date.now()) {
        return reply.code(410).send({ error: "Срок действия приглашения истёк" });
      }

      const email = parsed.data.email.toLowerCase();
      const passwordHash = await hashPassword(parsed.data.password);

      let guest: typeof users.$inferSelect | undefined;
      let conv: typeof conversations.$inferSelect | undefined;
      try {
        const txResult = await db.transaction(async (tx) => {
          const [claimed] = await tx
            .update(externalChatInvites)
            .set({ usedAt: new Date() })
            .where(
              and(
                eq(externalChatInvites.id, invite.id),
                isNull(externalChatInvites.usedAt),
                gt(externalChatInvites.expiresAt, new Date()),
              ),
            )
            .returning();

          if (!claimed) {
            return { errorCode: 409 as const, error: "Приглашение уже использовано или истекло" };
          }

          const [existingUser] = await tx
            .select({ id: users.id })
            .from(users)
            .where(eq(users.email, email))
            .limit(1);

          if (existingUser) {
            throw Object.assign(new Error("EMAIL_EXISTS"), { code: "23505" });
          }

          const [createdGuest] = await tx
            .insert(users)
            .values({
              email,
              passwordHash,
              displayName: parsed.data.displayName,
              role: "guest",
              authProvider: "local",
            })
            .returning();

          const [createdConv] = await tx
            .insert(conversations)
            .values({
              type: "dm",
              title: `${createdGuest!.displayName} (Внешний)`,
              isExternalAllowed: true,
              createdById: invite.inviterId,
            })
            .returning();

          await tx.insert(conversationMembers).values([
            { conversationId: createdConv!.id, userId: invite.inviterId, role: "owner" },
            { conversationId: createdConv!.id, userId: createdGuest!.id, role: "member" },
          ]);

          await tx
            .update(externalChatInvites)
            .set({
              conversationId: createdConv!.id,
              usedByUserId: createdGuest!.id,
            })
            .where(eq(externalChatInvites.id, invite.id));

          await tx.insert(messages).values({
            conversationId: createdConv!.id,
            senderId: null,
            senderName: "Система",
            senderRole: "admin",
            type: "system",
            content: `Внешний собеседник ${createdGuest!.displayName} присоединился к чату 1-на-1.`,
          });

          return { guest: createdGuest!, conv: createdConv! };
        });

        if ("errorCode" in txResult && txResult.errorCode !== undefined) {
          return reply.code(txResult.errorCode).send({ error: txResult.error });
        }
        guest = txResult.guest;
        conv = txResult.conv;
      } catch (err: unknown) {
        const pgCode =
          (err as { code?: string; cause?: { code?: string } })?.code ??
          (err as { cause?: { code?: string } })?.cause?.code;
        if (pgCode === "23505") {
          return reply.code(409).send({ error: "Пользователь с таким email уже существует" });
        }
        throw err;
      }

      getSocketServer()
        ?.to(`user:${invite.inviterId}`)
        .emit("conversation:updated", { conversationId: conv!.id });

      const jwtToken = await signUserToken({
        id: guest!.id,
        role: "guest",
        displayName: guest!.displayName,
      });

      const summary = await buildConversationSummary(conv!.id, guest!.id);

      return reply.code(201).send({
        token: jwtToken,
        user: toPublicUser(guest!),
        conversation: summary,
      });
    },
  );

  app.post("/api/v1/conversations/groups", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply.code(403).send({ error: "Внешние пользователи не могут создавать группы" });
    }

    const parsed = createGroupSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const [conv] = await db
      .insert(conversations)
      .values({
        type: "group",
        title: parsed.data.title,
        description: parsed.data.description || null,
        isExternalAllowed: parsed.data.isExternalAllowed,
        createdById: auth.sub,
      })
      .returning();

    const uniqueMemberIds = Array.from(
      new Set(parsed.data.memberIds.filter((id) => id !== auth.sub)),
    );

    let validMemberIds: string[] = [];
    if (uniqueMemberIds.length > 0) {
      const foundUsers = await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(inArray(users.id, uniqueMemberIds));

      validMemberIds = foundUsers
        .filter((u) => parsed.data.isExternalAllowed || u.role !== "guest")
        .map((u) => u.id);
    }

    await db.insert(conversationMembers).values([
      { conversationId: conv!.id, userId: auth.sub, role: "owner" },
      ...validMemberIds.map((userId) => ({
        conversationId: conv!.id,
        userId,
        role: "member" as const,
      })),
    ]);

    await notifyConversationMembers(conv!.id);

    const summary = await buildConversationSummary(conv!.id, auth.sub);
    return reply.code(201).send({ conversation: summary });
  });

  app.post("/api/v1/conversations/channels", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply.code(403).send({ error: "Внешние пользователи не могут создавать каналы" });
    }

    const parsed = createChannelSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const [conv] = await db
      .insert(conversations)
      .values({
        type: "channel",
        title: parsed.data.title,
        description: parsed.data.description || null,
        isBroadcast: parsed.data.isBroadcast,
        isPublic: parsed.data.isPublic,
        isExternalAllowed: false,
        createdById: auth.sub,
      })
      .returning();

    const uniqueMemberIds = Array.from(
      new Set(parsed.data.memberIds.filter((id) => id !== auth.sub)),
    );

    let validMemberIds: string[] = [];
    if (uniqueMemberIds.length > 0) {
      const foundUsers = await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(inArray(users.id, uniqueMemberIds));

      validMemberIds = foundUsers.filter((u) => u.role !== "guest").map((u) => u.id);
    }

    await db.insert(conversationMembers).values([
      { conversationId: conv!.id, userId: auth.sub, role: "owner" },
      ...validMemberIds.map((userId) => ({
        conversationId: conv!.id,
        userId,
        role: "member" as const,
      })),
    ]);

    await notifyConversationMembers(conv!.id);

    const summary = await buildConversationSummary(conv!.id, auth.sub);
    return reply.code(201).send({ conversation: summary });
  });

  app.post<{ Params: { id: string } }>("/api/v1/conversations/:id/join", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Внешние пользователи не могут присоединяться к публичным каналам" });
    }

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Канал не найден" });
    }

    const [conv] = await db
      .select()
      .from(conversations)
      .where(eq(conversations.id, request.params.id))
      .limit(1);

    if (!conv) {
      return reply.code(404).send({ error: "Канал не найден" });
    }
    if (conv.type !== "channel" || !conv.isPublic) {
      return reply.code(403).send({ error: "К этому чату нельзя присоединиться самостоятельно" });
    }

    await db
      .insert(conversationMembers)
      .values({
        conversationId: conv.id,
        userId: auth.sub,
        role: "member",
      })
      .onConflictDoNothing();

    await notifyConversationMembers(conv.id, {
      membersUpdated: true,
      action: "joined",
      userIds: [auth.sub],
    });

    const summary = await buildConversationSummary(conv.id, auth.sub);
    return reply.send({ conversation: summary });
  });

  app.get<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/members",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const members = await listConversationMembersDto(access.conversation.id);
      return reply.send({ members });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/members",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "manage");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }
      if (access.conversation.type === "dm") {
        return reply.code(400).send({ error: "Нельзя добавлять участников в личный чат 1-на-1" });
      }

      const parsed = addMembersSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const uniqueIds = Array.from(new Set(parsed.data.userIds));
      const targetUsers = await db
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(inArray(users.id, uniqueIds));

      if (targetUsers.length === 0) {
        return reply.code(404).send({ error: "Пользователи не найдены" });
      }

      if (
        !access.conversation.isExternalAllowed &&
        targetUsers.some((user) => user.role === "guest")
      ) {
        return reply
          .code(403)
          .send({ error: "В этот чат нельзя добавлять внешних пользователей" });
      }

      await db
        .insert(conversationMembers)
        .values(
          targetUsers.map((user) => ({
            conversationId: access.conversation.id,
            userId: user.id,
            role: "member" as const,
          })),
        )
        .onConflictDoNothing();

      await notifyConversationMembers(access.conversation.id, {
        membersUpdated: true,
        action: "added",
        userIds: targetUsers.map((user) => user.id),
      });

      const members = await listConversationMembersDto(access.conversation.id);
      return reply.send({ members });
    },
  );

  app.patch<{ Params: { id: string; userId: string } }>(
    "/api/v1/conversations/:id/members/:userId",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "manage");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }
      if (access.conversation.type === "dm") {
        return reply.code(400).send({ error: "Нельзя изменять роли участников в личном чате 1-на-1" });
      }

      if (!uuidSchema.safeParse(request.params.userId).success) {
        return reply.code(404).send({ error: "Участник не найден" });
      }

      const parsed = updateMemberRoleSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [targetMember] = await db
        .select()
        .from(conversationMembers)
        .where(
          and(
            eq(conversationMembers.conversationId, access.conversation.id),
            eq(conversationMembers.userId, request.params.userId),
          ),
        )
        .limit(1);

      if (!targetMember) {
        return reply.code(404).send({ error: "Участник не найден" });
      }

      const actorCanManageOwners = auth.role === "admin" || access.memberRole === "owner";
      if ((targetMember.role === "owner" || parsed.data.role === "owner") && !actorCanManageOwners) {
        return reply.code(403).send({
          error: "Только владелец чата или администратор может назначать или изменять роль владельца",
        });
      }

      if (targetMember.role === "owner" && parsed.data.role !== "owner") {
        const owners = await db
          .select({ id: conversationMembers.id })
          .from(conversationMembers)
          .where(
            and(
              eq(conversationMembers.conversationId, access.conversation.id),
              eq(conversationMembers.role, "owner"),
            ),
          );

        if (owners.length <= 1) {
          return reply.code(400).send({ error: "Нельзя понизить последнего владельца чата" });
        }
      }

      await db
        .update(conversationMembers)
        .set({ role: parsed.data.role })
        .where(eq(conversationMembers.id, targetMember.id));

      await notifyConversationMembers(access.conversation.id, {
        membersUpdated: true,
        action: "role_changed",
        userIds: [request.params.userId],
      });
      return reply.send({ ok: true });
    },
  );

  app.delete<{ Params: { id: string; userId: string } }>(
    "/api/v1/conversations/:id/members/:userId",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const isSelf = request.params.userId === auth.sub;
      const access = await assertConversationAccess(
        auth,
        request.params.id,
        isSelf ? "read" : "manage",
      );
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }
      if (access.conversation.type === "dm") {
        return reply.code(400).send({ error: "Нельзя удалять участников из личного чата 1-на-1" });
      }

      if (!uuidSchema.safeParse(request.params.userId).success) {
        return reply.code(404).send({ error: "Участник не найден" });
      }

      const allMembers = await db
        .select()
        .from(conversationMembers)
        .where(eq(conversationMembers.conversationId, access.conversation.id));

      const targetMember = allMembers.find((m) => m.userId === request.params.userId);
      if (!targetMember) {
        return reply.code(404).send({ error: "Участник не найден" });
      }

      if (
        !isSelf &&
        targetMember.role === "owner" &&
        auth.role !== "admin" &&
        access.memberRole !== "owner"
      ) {
        return reply.code(403).send({ error: "Только владелец или администратор может удалить владельца" });
      }

      if (targetMember.role === "owner" && allMembers.length > 1) {
        const ownerCount = allMembers.filter((m) => m.role === "owner").length;
        if (ownerCount <= 1) {
          return reply.code(400).send({
            error: "Нельзя удалить последнего владельца, пока в чате есть другие участники",
          });
        }
      }

      await db.delete(conversationMembers).where(eq(conversationMembers.id, targetMember.id));

      const io = getSocketServer();
      io?.in(`user:${request.params.userId}`).socketsLeave(`conversation:${access.conversation.id}`);
      await notifyConversationMembers(access.conversation.id, {
        membersUpdated: true,
        action: "removed",
        userIds: [request.params.userId],
        extraUserIds: [request.params.userId],
      });

      return reply.send({ ok: true });
    },
  );

  app.patch<{ Params: { id: string } }>("/api/v1/conversations/:id/pin", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const access = await assertConversationAccess(auth, request.params.id, "read");
    if (!access.ok) {
      return reply.code(access.status).send({ error: access.error });
    }
    if (access.conversation.type === "meeting") {
      return reply.code(400).send({ error: "Чаты встреч нельзя закреплять в списке" });
    }

    const parsed = pinConversationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const [membership] = await db
      .select()
      .from(conversationMembers)
      .where(
        and(
          eq(conversationMembers.conversationId, access.conversation.id),
          eq(conversationMembers.userId, auth.sub),
        ),
      )
      .limit(1);

    if (!membership) {
      return reply.code(403).send({ error: "Нет доступа к этому чату" });
    }

    const pinnedRows = await db
      .select({
        id: conversationMembers.id,
        conversationId: conversationMembers.conversationId,
        pinOrder: conversationMembers.pinOrder,
      })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.userId, auth.sub), eq(conversationMembers.isPinned, true)))
      .orderBy(asc(conversationMembers.pinOrder), asc(conversationMembers.joinedAt));

    let nextPinOrder: number | null = null;
    if (parsed.data.pinned) {
      if (membership.isPinned) {
        nextPinOrder = membership.pinOrder ?? 0;
      } else {
        const maxOrder = pinnedRows.reduce(
          (max, row) => Math.max(max, row.pinOrder ?? -1),
          -1,
        );
        nextPinOrder = maxOrder + 1;
        await db
          .update(conversationMembers)
          .set({ isPinned: true, pinOrder: nextPinOrder })
          .where(eq(conversationMembers.id, membership.id));
      }
    } else {
      await db
        .update(conversationMembers)
        .set({ isPinned: false, pinOrder: null })
        .where(eq(conversationMembers.id, membership.id));

      const remaining = pinnedRows.filter((row) => row.id !== membership.id);
      const pinUpdates: Array<{ id: string; pinOrder: number }> = [];
      for (let i = 0; i < remaining.length; i += 1) {
        const row = remaining[i]!;
        if (row.pinOrder !== i) {
          pinUpdates.push({ id: row.id, pinOrder: i });
        }
      }
      await batchUpdatePinOrders(pinUpdates);
    }

    const io = getSocketServer();
    if (io) {
      emitConversationUpdated(io, auth.sub, {
        conversationId: access.conversation.id,
        reason: "pin",
        isPinned: parsed.data.pinned,
        pinOrder: nextPinOrder,
      });
    }

    return reply.send({ ok: true, isPinned: parsed.data.pinned, pinOrder: nextPinOrder });
  });

  app.put("/api/v1/conversations/pinned-order", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const parsed = reorderPinnedConversationsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const pinnedRows = await db
      .select({
        id: conversationMembers.id,
        conversationId: conversationMembers.conversationId,
        pinOrder: conversationMembers.pinOrder,
      })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.userId, auth.sub), eq(conversationMembers.isPinned, true)))
      .orderBy(asc(conversationMembers.pinOrder), asc(conversationMembers.joinedAt));

    const byConvId = new Map(pinnedRows.map((row) => [row.conversationId, row]));
    const orderedIds: string[] = [];
    const seen = new Set<string>();

    for (const convId of parsed.data.conversationIds) {
      if (byConvId.has(convId) && !seen.has(convId)) {
        orderedIds.push(convId);
        seen.add(convId);
      }
    }
    for (const row of pinnedRows) {
      if (!seen.has(row.conversationId)) {
        orderedIds.push(row.conversationId);
        seen.add(row.conversationId);
      }
    }

    const pinUpdates: Array<{ id: string; pinOrder: number }> = [];
    for (let i = 0; i < orderedIds.length; i += 1) {
      const convId = orderedIds[i]!;
      const row = byConvId.get(convId);
      if (row && row.pinOrder !== i) {
        pinUpdates.push({ id: row.id, pinOrder: i });
      }
    }
    await batchUpdatePinOrders(pinUpdates);

    const io = getSocketServer();
    if (io) {
      emitConversationUpdated(io, auth.sub, {
        conversationId: orderedIds[0] ?? "",
        reason: "pin",
      });
    }

    return reply.send({ ok: true, orderedIds });
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/read",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const now = new Date();
      await db
        .update(conversationMembers)
        .set({ lastReadAt: now, markedUnread: false })
        .where(
          and(
            eq(conversationMembers.conversationId, access.conversation.id),
            eq(conversationMembers.userId, auth.sub),
          ),
        );

      const io = getSocketServer();
      const lastReadIso = now.toISOString();
      if (io) {
        emitConversationUpdated(io, auth.sub, {
          conversationId: access.conversation.id,
          reason: "read",
          unreadCount: 0,
        });
        io.to(`conversation:${access.conversation.id}`).emit("conversation:read", {
          conversationId: access.conversation.id,
          userId: auth.sub,
          lastReadAt: lastReadIso,
        });
      }

      return reply.send({ ok: true, lastReadAt: lastReadIso });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/v1/conversations/:id",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "manage");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      if (access.conversation.type === "dm") {
        return reply.code(400).send({ error: "Нельзя изменять настройки личного чата" });
      }
      if (access.conversation.type === "meeting") {
        return reply.code(400).send({ error: "Настройки встречи редактируются в разделе встреч" });
      }

      const parsed = updateConversationSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const updates: Partial<typeof conversations.$inferInsert> = {};
      if (parsed.data.title !== undefined) {
        updates.title = parsed.data.title;
      }
      if (parsed.data.description !== undefined) {
        updates.description = parsed.data.description || null;
      }
      if (access.conversation.type === "channel") {
        if (parsed.data.isBroadcast !== undefined) {
          updates.isBroadcast = parsed.data.isBroadcast;
        }
        if (parsed.data.isPublic !== undefined) {
          updates.isPublic = parsed.data.isPublic;
        }
      }

      if (Object.keys(updates).length > 0) {
        await db
          .update(conversations)
          .set(updates)
          .where(eq(conversations.id, access.conversation.id));
        await notifyConversationMembers(access.conversation.id);
      }

      const summary = await buildConversationSummary(access.conversation.id, auth.sub);
      return reply.send({ conversation: summary });
    },
  );

  app.patch<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/preferences",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const access = await assertConversationAccess(auth, request.params.id, "read");
      if (!access.ok) {
        return reply.code(access.status).send({ error: access.error });
      }

      const parsed = updateConversationPreferencesSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
      }

      const [membership] = await db
        .select({ id: conversationMembers.id })
        .from(conversationMembers)
        .where(
          and(
            eq(conversationMembers.conversationId, access.conversation.id),
            eq(conversationMembers.userId, auth.sub),
          ),
        )
        .limit(1);

      if (!membership) {
        return reply.code(403).send({ error: "Вы не являетесь участником этого чата" });
      }

      const updates: Partial<typeof conversationMembers.$inferInsert> = {};
      if (parsed.data.mutedUntil !== undefined) {
        if (parsed.data.mutedUntil === null) {
          updates.mutedUntil = null;
        } else {
          const dt = new Date(parsed.data.mutedUntil);
          if (Number.isNaN(dt.getTime())) {
            return reply.code(400).send({ error: "Некорректная дата mutedUntil" });
          }
          updates.mutedUntil = dt;
        }
      }
      if (parsed.data.isArchived !== undefined) {
        updates.isArchived = parsed.data.isArchived;
      }
      if (parsed.data.markedUnread !== undefined) {
        updates.markedUnread = parsed.data.markedUnread;
      }

      const [updated] = await db
        .update(conversationMembers)
        .set(updates)
        .where(eq(conversationMembers.id, membership.id))
        .returning({
          mutedUntil: conversationMembers.mutedUntil,
          isArchived: conversationMembers.isArchived,
          markedUnread: conversationMembers.markedUnread,
        });

      const io = getSocketServer();
      if (io) {
        emitConversationUpdated(io, auth.sub, {
          conversationId: access.conversation.id,
          reason: "updated",
        });
      }

      return reply.send({
        ok: true,
        preferences: {
          mutedUntil: updated?.mutedUntil?.toISOString() ?? null,
          isArchived: Boolean(updated?.isArchived),
          markedUnread: Boolean(updated?.markedUnread),
        },
      });
    },
  );
}
