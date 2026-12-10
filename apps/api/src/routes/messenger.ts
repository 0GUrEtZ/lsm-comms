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
import { db } from "../db/index.js";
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
import { getSocketServer } from "../realtime/socket.js";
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
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.createdAt))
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

function formatMessageNotificationPreview(message: ChatMessageDTO): string {
  switch (message.type) {
    case "sticker":
      return "Стикер";
    case "gif":
      return "GIF";
    case "voice":
      return "Голосовое сообщение";
    case "media":
    case "file":
      return message.content?.trim() ? message.content.slice(0, 120) : "Файл";
    default:
      return (message.content || "").slice(0, 140);
  }
}

export async function markSenderReadAndNotifyNewMessage(
  conversationId: string,
  message: ChatMessageDTO,
): Promise<void> {
  if (message.senderId) {
    await db
      .update(conversationMembers)
      .set({ lastReadAt: new Date(message.createdAt) })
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
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));

  const preview = formatMessageNotificationPreview(message);
  const conversationTitle =
    conv.type === "dm"
      ? message.senderName
      : conv.title || (conv.type === "channel" ? "Канал" : conv.type === "group" ? "Группа" : "Встреча");

  const pushRecipients: string[] = [];
  for (const row of memberRows) {
    io?.to(`user:${row.userId}`).emit("conversation:updated", { conversationId });
    if (conv.type !== "meeting" && row.userId !== message.senderId) {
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

export async function notifyConversationMembers(conversationId: string): Promise<void> {
  const io = getSocketServer();
  if (!io) return;

  const rows = await db
    .select({ userId: conversationMembers.userId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId));

  for (const row of rows) {
    io.to(`user:${row.userId}`).emit("conversation:updated", { conversationId });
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

export async function registerMessengerRoutes(app: FastifyInstance): Promise<void> {
  app.get<{ Querystring: { q?: string; tag?: string } }>("/api/v1/users", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    if (auth.role === "guest") {
      return reply
        .code(403)
        .send({ error: "Каталог сотрудников недоступен внешним пользователям" });
    }

    const rows = await db
      .select()
      .from(users)
      .where(inArray(users.role, ["admin", "employee"]))
      .orderBy(asc(users.displayName));

    const tagMap = new Map<string, string>();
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
    const availableTags = Array.from(tagMap.values()).sort((a, b) => a.localeCompare(b, "ru"));

    const tagFilter = request.query.tag?.trim().toLowerCase();
    const needle = request.query.q?.trim().toLowerCase();

    const filtered = rows.filter((row) => {
      if (tagFilter) {
        const hasTag =
          Array.isArray(row.tags) && row.tags.some((t) => t.trim().toLowerCase() === tagFilter);
        if (!hasTag) return false;
      }

      if (needle) {
        const matchesName = row.displayName.toLowerCase().includes(needle);
        const matchesEmail = row.email?.toLowerCase().includes(needle) ?? false;
        const matchesTag =
          Array.isArray(row.tags) && row.tags.some((t) => t.toLowerCase().includes(needle));
        if (!matchesName && !matchesEmail && !matchesTag) return false;
      }

      return true;
    });

    return reply.send({ users: filtered.map(toPublicUser), availableTags });
  });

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

    const summaries = (
      await Promise.all(
        memberConvs.map((row) => buildConversationSummary(row.conversationId, auth.sub)),
      )
    ).filter((item): item is ConversationSummaryDTO => item !== null);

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

    const channels = (
      await Promise.all(
        publicChannels.map((row) => buildConversationSummary(row.id, auth.sub)),
      )
    ).filter((item): item is ConversationSummaryDTO => item !== null);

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
        const existingSummary = await buildConversationSummary(
          existingPeer.conversationId,
          auth.sub,
        );
        return reply.code(200).send({ conversation: existingSummary });
      }
    }

    const [created] = await db
      .insert(conversations)
      .values({
        type: "dm",
        isExternalAllowed: false,
        createdById: auth.sub,
      })
      .returning();

    await db.insert(conversationMembers).values([
      { conversationId: created!.id, userId: auth.sub, role: "member" },
      { conversationId: created!.id, userId: targetUserId, role: "member" },
    ]);

    await notifyConversationMembers(created!.id);

    const summary = await buildConversationSummary(created!.id, auth.sub);
    return reply.code(201).send({ conversation: summary });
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

    await notifyConversationMembers(conv.id);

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

      await notifyConversationMembers(access.conversation.id);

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
        return reply.code(400).send({ error: "Нельзя добавлять участников в личный чат 1-на-1" });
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

      await notifyConversationMembers(access.conversation.id);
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
      await notifyConversationMembers(access.conversation.id);
      io?.to(`user:${request.params.userId}`).emit("conversation:updated", {
        conversationId: access.conversation.id,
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
      for (let i = 0; i < remaining.length; i += 1) {
        const row = remaining[i]!;
        if (row.pinOrder !== i) {
          await db
            .update(conversationMembers)
            .set({ pinOrder: i })
            .where(eq(conversationMembers.id, row.id));
        }
      }
    }

    getSocketServer()
      ?.to(`user:${auth.sub}`)
      .emit("conversation:updated", { conversationId: access.conversation.id });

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

    for (let i = 0; i < orderedIds.length; i += 1) {
      const convId = orderedIds[i]!;
      const row = byConvId.get(convId);
      if (row && row.pinOrder !== i) {
        await db
          .update(conversationMembers)
          .set({ pinOrder: i })
          .where(eq(conversationMembers.id, row.id));
      }
    }

    getSocketServer()
      ?.to(`user:${auth.sub}`)
      .emit("conversation:updated", { conversationId: orderedIds[0] ?? "" });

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
        .set({ lastReadAt: now })
        .where(
          and(
            eq(conversationMembers.conversationId, access.conversation.id),
            eq(conversationMembers.userId, auth.sub),
          ),
        );

      getSocketServer()
        ?.to(`user:${auth.sub}`)
        .emit("conversation:updated", { conversationId: access.conversation.id });

      return reply.send({ ok: true, lastReadAt: now.toISOString() });
    },
  );
}
