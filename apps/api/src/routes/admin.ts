import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { and, count, desc, eq, ilike, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  adminUpdateAgentSchema,
  adminUpdateUserSchema,
  updateSystemSettingsSchema,
  type AdminAgentDTO,
  type AdminOverviewDTO,
  type AdminUserDTO,
  type AuditLogDTO,
  type WebhookDeliveryDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import {
  aiAgents,
  auditLogs,
  callSessions,
  recordings,
  users,
  webhookDeliveries,
} from "../db/schema.js";
import { getSocketServer } from "../realtime/socket.js";
import { retryWebhookDeliveryById } from "../services/ai-connector.js";
import { recordAuditLog } from "../services/audit.js";
import { invalidateUserAuthCache, type UserTokenPayload } from "../services/auth.js";
import {
  getAllUsersStorageUsage,
  getGlobalStorageUsage,
  getSystemSettings,
  getUserStorageUsage,
  updateSystemSettings,
} from "../services/quotas.js";
import { validateOutboundUrl } from "../services/url-guard.js";
import { requireUser } from "./auth.js";

const uuidSchema = z.string().uuid();
const GB = 1024 * 1024 * 1024;

async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<UserTokenPayload | null> {
  const auth = await requireUser(request, reply);
  if (!auth) return null;
  if (auth.role !== "admin") {
    await reply.code(403).send({ error: "Требуются права администратора" });
    return null;
  }
  return auth;
}

export async function registerAdminRoutes(app: FastifyInstance): Promise<void> {
  // Общая сводка для Админ-панели
  app.get("/api/v1/admin/overview", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    const [
      [userCounts],
      [meetingCounts],
      [recCounts],
      [webhookCounts],
      storageUsage,
      settings,
    ] = await Promise.all([
      db
        .select({
          total: sql<number>`count(*)::int`,
          admins: sql<number>`count(*) filter (where ${users.role} = 'admin')::int`,
          employees: sql<number>`count(*) filter (where ${users.role} = 'employee')::int`,
          guests: sql<number>`count(*) filter (where ${users.role} = 'guest')::int`,
          blocked: sql<number>`count(*) filter (where ${users.isBlocked} = true)::int`,
        })
        .from(users),
      db
        .select({
          total: sql<number>`count(*)::int`,
          active: sql<number>`count(*) filter (where ${callSessions.status} = 'active')::int`,
        })
        .from(callSessions)
        .where(eq(callSessions.kind, "meeting")),
      db
        .select({
          total: sql<number>`count(*)::int`,
          completed: sql<number>`count(*) filter (where ${recordings.status} = 'completed')::int`,
        })
        .from(recordings),
      db
        .select({
          total: sql<number>`count(*)::int`,
          delivered: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'delivered')::int`,
          pending: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'pending')::int`,
          failed: sql<number>`count(*) filter (where ${webhookDeliveries.status} = 'failed')::int`,
        })
        .from(webhookDeliveries),
      getGlobalStorageUsage(),
      getSystemSettings(),
    ]);

    const overview: AdminOverviewDTO = {
      users: {
        total: Number(userCounts?.total ?? 0),
        admins: Number(userCounts?.admins ?? 0),
        employees: Number(userCounts?.employees ?? 0),
        guests: Number(userCounts?.guests ?? 0),
        blocked: Number(userCounts?.blocked ?? 0),
      },
      meetings: {
        total: Number(meetingCounts?.total ?? 0),
        active: Number(meetingCounts?.active ?? 0),
        recordingsTotal: Number(recCounts?.total ?? 0),
        recordingsCompleted: Number(recCounts?.completed ?? 0),
      },
      storage: {
        attachmentsBytes: storageUsage.attachmentsBytes,
        recordingsBytes: storageUsage.recordingsBytes,
        totalBytes: storageUsage.totalBytes,
        globalQuotaBytes: settings.globalStorageQuotaGb * GB,
      },
      webhooks: {
        total: Number(webhookCounts?.total ?? 0),
        delivered: Number(webhookCounts?.delivered ?? 0),
        pending: Number(webhookCounts?.pending ?? 0),
        failed: Number(webhookCounts?.failed ?? 0),
      },
      settings,
    };

    return reply.send({ overview });
  });

  // Список всех пользователей с ролями, блокировкой и занятым хранилищем
  app.get<{ Querystring: { q?: string; role?: string; blocked?: string } }>(
    "/api/v1/admin/users",
    async (request, reply) => {
      const auth = await requireAdmin(request, reply);
      if (!auth) return;

      const [allUsers, usageMap, settings] = await Promise.all([
        db.select().from(users).orderBy(desc(users.createdAt)),
        getAllUsersStorageUsage(),
        getSystemSettings(),
      ]);

      const query = request.query.q?.trim().toLowerCase() ?? "";
      const roleFilter = request.query.role?.trim() ?? "";
      const blockedFilter = request.query.blocked?.trim() ?? "";

      const list: AdminUserDTO[] = allUsers
        .filter((u) => {
          if (roleFilter && roleFilter !== "all" && u.role !== roleFilter) return false;
          if (blockedFilter === "true" && !u.isBlocked) return false;
          if (blockedFilter === "false" && u.isBlocked) return false;
          if (query) {
            const hay = `${u.displayName} ${u.email ?? ""} ${(u.tags ?? []).join(" ")}`.toLowerCase();
            if (!hay.includes(query)) return false;
          }
          return true;
        })
        .map((u) => {
          const usage = usageMap.get(u.id) ?? {
            attachmentsBytes: 0,
            recordingsBytes: 0,
            totalBytes: 0,
          };
          return {
            id: u.id,
            email: u.email,
            displayName: u.displayName,
            avatarUrl: u.avatarUrl,
            role: u.role,
            authProvider: u.authProvider,
            tags: Array.isArray(u.tags) ? u.tags : [],
            isBlocked: u.isBlocked,
            blockedAt: u.blockedAt?.toISOString() ?? null,
            blockedReason: u.blockedReason ?? null,
            storageQuotaMb: u.storageQuotaMb ?? null,
            effectiveQuotaMb: u.storageQuotaMb ?? settings.defaultUserStorageQuotaMb,
            attachmentsBytes: usage.attachmentsBytes,
            recordingsBytes: usage.recordingsBytes,
            totalStorageBytes: usage.totalBytes,
            createdAt: u.createdAt.toISOString(),
          };
        });

      return reply.send({ users: list });
    },
  );

  // Обновление пользователя (роль, блокировка/разблокировка, индивидуальная квота, теги)
  app.patch<{ Params: { id: string } }>("/api/v1/admin/users/:id", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }

    const parsed = adminUpdateUserSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const [target] = await db
      .select()
      .from(users)
      .where(eq(users.id, request.params.id))
      .limit(1);

    if (!target) {
      return reply.code(404).send({ error: "Пользователь не найден" });
    }

    const data = parsed.data;
    if (target.id === auth.sub && data.isBlocked === true) {
      return reply.code(400).send({ error: "Нельзя заблокировать собственную учетную запись" });
    }

    const willDemoteOrBlockAdmin =
      target.role === "admin" &&
      ((data.role !== undefined && data.role !== "admin") || data.isBlocked === true);

    if (willDemoteOrBlockAdmin) {
      const [otherAdmins] = await db
        .select({ total: count() })
        .from(users)
        .where(
          and(
            eq(users.role, "admin"),
            eq(users.isBlocked, false),
            ne(users.id, target.id),
          ),
        );
      if (Number(otherAdmins?.total ?? 0) === 0) {
        return reply.code(400).send({
          error: "В системе должен оставаться хотя бы один активный администратор",
        });
      }
    }

    const updates: Partial<typeof users.$inferInsert> = {};
    const changes: string[] = [];

    if (data.role !== undefined && data.role !== target.role) {
      updates.role = data.role;
      changes.push(`роль: ${target.role} → ${data.role}`);
    }
    if (data.isBlocked !== undefined && data.isBlocked !== target.isBlocked) {
      updates.isBlocked = data.isBlocked;
      updates.blockedAt = data.isBlocked ? new Date() : null;
      updates.blockedReason = data.isBlocked ? data.blockedReason?.trim() || null : null;
      changes.push(
        data.isBlocked
          ? `заблокирован${updates.blockedReason ? ` (${updates.blockedReason})` : ""}`
          : "разблокирован",
      );
    } else if (data.blockedReason !== undefined && target.isBlocked) {
      updates.blockedReason = data.blockedReason?.trim() || null;
      changes.push("обновлена причина блокировки");
    }

    if (data.storageQuotaMb !== undefined && data.storageQuotaMb !== target.storageQuotaMb) {
      updates.storageQuotaMb = data.storageQuotaMb;
      changes.push(
        data.storageQuotaMb === null
          ? "квота сброшена на системную"
          : `квота: ${data.storageQuotaMb} МБ`,
      );
    }

    if (data.tags !== undefined) {
      const normalizedTags = Array.from(
        new Set(data.tags.map((t) => t.trim()).filter((t) => t.length > 0)),
      );
      updates.tags = normalizedTags;
      changes.push(`теги: [${normalizedTags.join(", ")}]`);
    }

    const [updated] =
      Object.keys(updates).length > 0
        ? await db.update(users).set(updates).where(eq(users.id, target.id)).returning()
        : [target];

    invalidateUserAuthCache(target.id);

    if (data.isBlocked === true) {
      // Мгновенно отключаем активные Socket.IO соединения заблокированного пользователя
      getSocketServer()?.in(`user:${target.id}`).disconnectSockets(true);
    }

    if (changes.length > 0) {
      const action =
        data.isBlocked === true
          ? "admin.user_blocked"
          : data.isBlocked === false
            ? "admin.user_unblocked"
            : data.role !== undefined && data.role !== target.role
              ? "admin.user_role_changed"
              : "admin.user_updated";

      await recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action,
        targetType: "user",
        targetId: target.id,
        summary: `Пользователь ${target.displayName}: ${changes.join("; ")}`,
        metadata: { changes, updates },
        ipAddress: request.ip,
      });
    }

    const [usage, settings] = await Promise.all([
      getUserStorageUsage(updated!.id),
      getSystemSettings(),
    ]);

    const dto: AdminUserDTO = {
      id: updated!.id,
      email: updated!.email,
      displayName: updated!.displayName,
      avatarUrl: updated!.avatarUrl,
      role: updated!.role,
      authProvider: updated!.authProvider,
      tags: Array.isArray(updated!.tags) ? updated!.tags : [],
      isBlocked: updated!.isBlocked,
      blockedAt: updated!.blockedAt?.toISOString() ?? null,
      blockedReason: updated!.blockedReason ?? null,
      storageQuotaMb: updated!.storageQuotaMb ?? null,
      effectiveQuotaMb: updated!.storageQuotaMb ?? settings.defaultUserStorageQuotaMb,
      attachmentsBytes: usage.attachmentsBytes,
      recordingsBytes: usage.recordingsBytes,
      totalStorageBytes: usage.totalBytes,
      createdAt: updated!.createdAt.toISOString(),
    };

    return reply.send({ user: dto });
  });

  // Настройки и квоты системы
  app.get("/api/v1/admin/settings", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    const settings = await getSystemSettings(true);
    return reply.send({ settings });
  });

  app.patch("/api/v1/admin/settings", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    const parsed = updateSystemSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    const settings = await updateSystemSettings(parsed.data, auth.sub);

    await recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.settings_updated",
      targetType: "system_settings",
      targetId: "default",
      summary: `Обновлены системные квоты и политики (макс. файл ${settings.maxAttachmentMb} МБ, квота юзера ${settings.defaultUserStorageQuotaMb} МБ, общая ${settings.globalStorageQuotaGb} ГБ, видеозапись: ${settings.allowAudioVideoRecording ? "вкл" : "выкл"})`,
      metadata: parsed.data as Record<string, unknown>,
      ipAddress: request.ip,
    });

    return reply.send({ settings });
  });

  // Журнал аудита
  app.get<{ Querystring: { action?: string; q?: string; limit?: string; offset?: string } }>(
    "/api/v1/admin/audit-logs",
    async (request, reply) => {
      const auth = await requireAdmin(request, reply);
      if (!auth) return;

      const limit = Math.max(1, Math.min(200, Number(request.query.limit ?? 50) || 50));
      const offset = Math.max(0, Number(request.query.offset ?? 0) || 0);
      const actionFilter = request.query.action?.trim();
      const q = request.query.q?.trim();

      const conditions = [];
      if (actionFilter && actionFilter !== "all") {
        conditions.push(eq(auditLogs.action, actionFilter));
      }
      if (q) {
        const pattern = `%${q}%`;
        conditions.push(
          or(
            ilike(auditLogs.summary, pattern),
            ilike(auditLogs.actorName, pattern),
            ilike(auditLogs.action, pattern),
          ),
        );
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const [rows, [totalRow]] = await Promise.all([
        db
          .select()
          .from(auditLogs)
          .where(whereClause)
          .orderBy(desc(auditLogs.createdAt))
          .limit(limit)
          .offset(offset),
        db.select({ total: count() }).from(auditLogs).where(whereClause),
      ]);

      const list: AuditLogDTO[] = rows.map((row) => ({
        id: row.id,
        actorId: row.actorId,
        actorName: row.actorName,
        actorRole: row.actorRole,
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        summary: row.summary,
        metadata: row.metadata ?? {},
        ipAddress: row.ipAddress,
        createdAt: row.createdAt.toISOString(),
      }));

      return reply.send({
        logs: list,
        total: Number(totalRow?.total ?? 0),
        limit,
        offset,
      });
    },
  );

  // Управление ИИ-агентами
  app.get("/api/v1/admin/agents", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    const rows = await db.select().from(aiAgents).orderBy(desc(aiAgents.createdAt));
    const list: AdminAgentDTO[] = rows.map((a) => ({
      id: a.id,
      slug: a.slug,
      displayName: a.displayName,
      avatarUrl: a.avatarUrl,
      webhookUrl: a.webhookUrl,
      capabilities: a.capabilities,
      defaultMode: a.defaultMode,
      enabled: a.enabled,
      createdAt: a.createdAt.toISOString(),
    }));
    return reply.send({ agents: list });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/admin/agents/:id", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Агент не найден" });
    }

    const parsed = adminUpdateAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ошибка валидации", details: parsed.error.flatten() });
    }

    if (parsed.data.webhookUrl) {
      const urlCheck = await validateOutboundUrl(parsed.data.webhookUrl, {
        requireHttps: false,
        allowPrivateNetwork: true,
      });
      if (!urlCheck.ok) {
        return reply.code(400).send({ error: `Недопустимый webhookUrl: ${urlCheck.error}` });
      }
    }

    const [updated] = await db
      .update(aiAgents)
      .set(parsed.data)
      .where(eq(aiAgents.id, request.params.id))
      .returning();

    if (!updated) {
      return reply.code(404).send({ error: "Агент не найден" });
    }

    await recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.agent_updated",
      targetType: "ai_agent",
      targetId: updated.id,
      summary: `Обновлен ИИ-агент «${updated.displayName}» (enabled: ${updated.enabled})`,
      metadata: {
        slug: updated.slug,
        enabled: updated.enabled,
        webhookUrl: updated.webhookUrl,
      },
      ipAddress: request.ip,
    });

    const dto: AdminAgentDTO = {
      id: updated.id,
      slug: updated.slug,
      displayName: updated.displayName,
      avatarUrl: updated.avatarUrl,
      webhookUrl: updated.webhookUrl,
      capabilities: updated.capabilities,
      defaultMode: updated.defaultMode,
      enabled: updated.enabled,
      createdAt: updated.createdAt.toISOString(),
    };
    return reply.send({ agent: dto });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/admin/agents/:id", async (request, reply) => {
    const auth = await requireAdmin(request, reply);
    if (!auth) return;

    if (!uuidSchema.safeParse(request.params.id).success) {
      return reply.code(404).send({ error: "Агент не найден" });
    }

    const [deleted] = await db
      .delete(aiAgents)
      .where(eq(aiAgents.id, request.params.id))
      .returning();

    if (!deleted) {
      return reply.code(404).send({ error: "Агент не найден" });
    }

    await recordAuditLog({
      actorId: auth.sub,
      actorName: auth.displayName,
      actorRole: auth.role,
      action: "admin.agent_deleted",
      targetType: "ai_agent",
      targetId: deleted.id,
      summary: `Удален ИИ-агент «${deleted.displayName}» (${deleted.slug})`,
      ipAddress: request.ip,
    });

    return reply.send({ ok: true });
  });

  // История доставок вебхуков и ручной повтор
  app.get<{ Querystring: { status?: string; event?: string; limit?: string } }>(
    "/api/v1/admin/webhooks",
    async (request, reply) => {
      const auth = await requireAdmin(request, reply);
      if (!auth) return;

      const limit = Math.max(1, Math.min(200, Number(request.query.limit ?? 60) || 60));
      const conditions = [];
      if (request.query.status && request.query.status !== "all") {
        conditions.push(eq(webhookDeliveries.status, request.query.status as "pending" | "delivered" | "failed"));
      }
      if (request.query.event && request.query.event !== "all") {
        conditions.push(eq(webhookDeliveries.event, request.query.event));
      }

      const rows = await db
        .select({
          delivery: webhookDeliveries,
          agentName: aiAgents.displayName,
        })
        .from(webhookDeliveries)
        .innerJoin(aiAgents, eq(webhookDeliveries.agentId, aiAgents.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(webhookDeliveries.createdAt))
        .limit(limit);

      const list: WebhookDeliveryDTO[] = rows.map(({ delivery, agentName }) => ({
        id: delivery.id,
        agentId: delivery.agentId,
        agentName,
        callSessionId: delivery.callSessionId,
        event: delivery.event,
        pathSuffix: delivery.pathSuffix,
        status: delivery.status,
        attempts: delivery.attempts,
        maxAttempts: delivery.maxAttempts,
        lastStatusCode: delivery.lastStatusCode,
        lastError: delivery.lastError,
        nextRetryAt: delivery.nextRetryAt?.toISOString() ?? null,
        deliveredAt: delivery.deliveredAt?.toISOString() ?? null,
        createdAt: delivery.createdAt.toISOString(),
      }));

      return reply.send({ deliveries: list });
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/admin/webhooks/:id/retry",
    async (request, reply) => {
      const auth = await requireAdmin(request, reply);
      if (!auth) return;

      if (!uuidSchema.safeParse(request.params.id).success) {
        return reply.code(404).send({ error: "Доставка вебхука не найдена" });
      }

      const result = await retryWebhookDeliveryById(request.params.id);

      await recordAuditLog({
        actorId: auth.sub,
        actorName: auth.displayName,
        actorRole: auth.role,
        action: "admin.webhook_retried",
        targetType: "webhook_delivery",
        targetId: request.params.id,
        summary: `Повторная отправка вебхука ${request.params.id}: ${result.ok ? "успешно" : `ошибка (${result.error ?? result.status})`}`,
        metadata: result,
        ipAddress: request.ip,
      });

      return reply.send({ ok: result.ok, status: result.status, error: result.error });
    },
  );
}
