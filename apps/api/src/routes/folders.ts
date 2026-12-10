import type { FastifyInstance } from "fastify";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import {
  createChatFolderSchema,
  setConversationFoldersSchema,
  updateChatFolderSchema,
  type ChatFolderConversationType,
  type ChatFolderDTO,
  type ChatFolderIcon,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { chatFolderItems, chatFolders, conversationMembers, conversations } from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { requireUser } from "./auth.js";

const uuidSchema = z.string().uuid();
const MAX_FOLDERS_PER_USER = 30;

function notifyUserFoldersUpdated(userId: string): void {
  const io = getSocketServer();
  if (!io) return;
  io.to(`user:${userId}`).emit("folders:updated", {});
}

function dedupeIncludeTypes(types: ChatFolderConversationType[]): ChatFolderConversationType[] {
  return Array.from(new Set(types));
}

async function filterAccessibleConversationIds(
  userId: string,
  candidateIds: string[],
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(candidateIds));
  if (uniqueIds.length === 0) return [];

  const rows = await db
    .select({ conversationId: conversationMembers.conversationId })
    .from(conversationMembers)
    .innerJoin(conversations, eq(conversationMembers.conversationId, conversations.id))
    .where(
      and(
        eq(conversationMembers.userId, userId),
        inArray(conversationMembers.conversationId, uniqueIds),
        ne(conversations.type, "meeting"),
      ),
    );

  const allowedSet = new Set(rows.map((r) => r.conversationId));
  return uniqueIds.filter((id) => allowedSet.has(id));
}

async function listUserFoldersDto(userId: string): Promise<ChatFolderDTO[]> {
  const folderRows = await db
    .select()
    .from(chatFolders)
    .where(eq(chatFolders.userId, userId))
    .orderBy(asc(chatFolders.position), asc(chatFolders.createdAt));

  if (folderRows.length === 0) {
    return [];
  }

  const folderIds = folderRows.map((f) => f.id);
  const itemRows = await db
    .select({
      folderId: chatFolderItems.folderId,
      conversationId: chatFolderItems.conversationId,
    })
    .from(chatFolderItems)
    .innerJoin(
      conversationMembers,
      and(
        eq(conversationMembers.conversationId, chatFolderItems.conversationId),
        eq(conversationMembers.userId, userId),
      ),
    )
    .innerJoin(conversations, eq(conversations.id, chatFolderItems.conversationId))
    .where(and(inArray(chatFolderItems.folderId, folderIds), ne(conversations.type, "meeting")))
    .orderBy(asc(chatFolderItems.addedAt));

  const itemsByFolder = new Map<string, string[]>();
  for (const row of itemRows) {
    const list = itemsByFolder.get(row.folderId) ?? [];
    list.push(row.conversationId);
    itemsByFolder.set(row.folderId, list);
  }

  return folderRows.map((folder) => ({
    id: folder.id,
    name: folder.name,
    icon: (folder.icon || "folder") as ChatFolderIcon,
    position: folder.position,
    includeTypes: Array.isArray(folder.includeTypes) ? folder.includeTypes : [],
    conversationIds: itemsByFolder.get(folder.id) ?? [],
    createdAt: folder.createdAt.toISOString(),
    updatedAt: folder.updatedAt.toISOString(),
  }));
}

export async function registerFolderRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/chat-folders", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;

    const folders = await listUserFoldersDto(user.sub);
    return reply.send({ folders });
  });

  app.post("/api/v1/chat-folders", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;

    const parsed = createChatFolderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const existing = await db
      .select({ id: chatFolders.id, position: chatFolders.position })
      .from(chatFolders)
      .where(eq(chatFolders.userId, user.sub));

    if (existing.length >= MAX_FOLDERS_PER_USER) {
      return reply
        .code(400)
        .send({ error: `Максимум ${MAX_FOLDERS_PER_USER} папок на пользователя` });
    }

    const nextPosition =
      existing.length > 0 ? Math.max(...existing.map((f) => f.position)) + 1 : 0;

    const allowedConversationIds = await filterAccessibleConversationIds(
      user.sub,
      parsed.data.conversationIds,
    );
    const includeTypes =
      user.role === "guest"
        ? dedupeIncludeTypes(parsed.data.includeTypes).filter((t) => t !== "channel")
        : dedupeIncludeTypes(parsed.data.includeTypes);

    const [created] = await db
      .insert(chatFolders)
      .values({
        userId: user.sub,
        name: parsed.data.name,
        icon: parsed.data.icon,
        position: nextPosition,
        includeTypes,
      })
      .returning();

    if (!created) {
      return reply.code(500).send({ error: "Не удалось создать папку" });
    }

    if (allowedConversationIds.length > 0) {
      await db
        .insert(chatFolderItems)
        .values(
          allowedConversationIds.map((conversationId) => ({
            folderId: created.id,
            conversationId,
          })),
        )
        .onConflictDoNothing();
    }

    notifyUserFoldersUpdated(user.sub);

    const folders = await listUserFoldersDto(user.sub);
    const folder = folders.find((f) => f.id === created.id) ?? {
      id: created.id,
      name: created.name,
      icon: created.icon,
      position: created.position,
      includeTypes: created.includeTypes,
      conversationIds: allowedConversationIds,
      createdAt: created.createdAt.toISOString(),
      updatedAt: created.updatedAt.toISOString(),
    };

    return reply.code(201).send({ folder, folders });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/chat-folders/:id", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Папка не найдена" });
    }

    const parsed = updateChatFolderSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const [folder] = await db
      .select()
      .from(chatFolders)
      .where(and(eq(chatFolders.id, request.params.id), eq(chatFolders.userId, user.sub)))
      .limit(1);

    if (!folder) {
      return reply.code(404).send({ error: "Папка не найдена" });
    }

    const updates: Partial<typeof chatFolders.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (parsed.data.name !== undefined) {
      updates.name = parsed.data.name;
    }
    if (parsed.data.icon !== undefined) {
      updates.icon = parsed.data.icon;
    }
    if (parsed.data.position !== undefined) {
      updates.position = parsed.data.position;
    }
    if (parsed.data.includeTypes !== undefined) {
      const cleaned = dedupeIncludeTypes(parsed.data.includeTypes);
      updates.includeTypes = user.role === "guest" ? cleaned.filter((t) => t !== "channel") : cleaned;
    }

    await db.transaction(async (tx) => {
      await tx.update(chatFolders).set(updates).where(eq(chatFolders.id, folder.id));

      if (parsed.data.conversationIds !== undefined) {
        const allowedIds = await filterAccessibleConversationIds(
          user.sub,
          parsed.data.conversationIds,
        );
        await tx.delete(chatFolderItems).where(eq(chatFolderItems.folderId, folder.id));
        if (allowedIds.length > 0) {
          await tx
            .insert(chatFolderItems)
            .values(
              allowedIds.map((conversationId) => ({
                folderId: folder.id,
                conversationId,
              })),
            )
            .onConflictDoNothing();
        }
      }
    });

    notifyUserFoldersUpdated(user.sub);

    const folders = await listUserFoldersDto(user.sub);
    const updated = folders.find((f) => f.id === folder.id) ?? null;
    return reply.send({ folder: updated, folders });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/chat-folders/:id", async (request, reply) => {
    const user = await requireUser(request, reply);
    if (!user) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Папка не найдена" });
    }

    const deleted = await db
      .delete(chatFolders)
      .where(and(eq(chatFolders.id, request.params.id), eq(chatFolders.userId, user.sub)))
      .returning({ id: chatFolders.id });

    if (deleted.length === 0) {
      return reply.code(404).send({ error: "Папка не найдена" });
    }

    notifyUserFoldersUpdated(user.sub);

    const folders = await listUserFoldersDto(user.sub);
    return reply.send({ ok: true, id: request.params.id, folders });
  });

  app.put<{ Params: { id: string } }>(
    "/api/v1/conversations/:id/folders",
    async (request, reply) => {
      const user = await requireUser(request, reply);
      if (!user) return;

      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Чат не найден" });
      }

      const parsed = setConversationFoldersSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
      }

      const allowedConvIds = await filterAccessibleConversationIds(user.sub, [request.params.id]);
      if (allowedConvIds.length === 0) {
        return reply.code(403).send({ error: "Нет доступа к этому чату" });
      }

      const userFolders = await db
        .select({ id: chatFolders.id })
        .from(chatFolders)
        .where(eq(chatFolders.userId, user.sub));

      const userFolderIds = userFolders.map((f) => f.id);
      const userFolderIdSet = new Set(userFolderIds);
      const targetFolderIds = Array.from(
        new Set(parsed.data.folderIds.filter((id) => userFolderIdSet.has(id))),
      );

      await db.transaction(async (tx) => {
        if (userFolderIds.length > 0) {
          await tx
            .delete(chatFolderItems)
            .where(
              and(
                eq(chatFolderItems.conversationId, request.params.id),
                inArray(chatFolderItems.folderId, userFolderIds),
              ),
            );
        }

        if (targetFolderIds.length > 0) {
          await tx
            .insert(chatFolderItems)
            .values(
              targetFolderIds.map((folderId) => ({
                folderId,
                conversationId: request.params.id,
              })),
            )
            .onConflictDoNothing();
        }
      });

      notifyUserFoldersUpdated(user.sub);

      const folders = await listUserFoldersDto(user.sub);
      return reply.send({ ok: true, folders });
    },
  );
}
