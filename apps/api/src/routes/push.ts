import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  deletePushSubscriptionSchema,
  updatePushPreferencesSchema,
  upsertPushSubscriptionSchema,
  type PushSubscriptionDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { pushSubscriptions } from "../db/schema.js";
import { getVapidPublicConfig, sendPushToUsers } from "../services/web-push.js";
import { validateOutboundUrl } from "../services/url-guard.js";
import { requireUser } from "./auth.js";

const uuidSchema = z.string().uuid();

function toDto(row: typeof pushSubscriptions.$inferSelect): PushSubscriptionDTO {
  return {
    id: row.id,
    endpoint: row.endpoint,
    deviceLabel: row.deviceLabel,
    userAgent: row.userAgent ?? null,
    notifyMessages: row.notifyMessages,
    notifyCalls: row.notifyCalls,
    notifyMail: row.notifyMail,
    privacyHideContent: row.privacyHideContent,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastSuccessAt: row.lastSuccessAt ? row.lastSuccessAt.toISOString() : null,
    lastErrorAt: row.lastErrorAt ? row.lastErrorAt.toISOString() : null,
  };
}

function inferDeviceLabel(userAgent: string | undefined): string {
  if (!userAgent) return "Веб-браузер";
  const ua = userAgent.toLowerCase();
  const os = ua.includes("iphone")
    ? "iPhone"
    : ua.includes("ipad")
      ? "iPad"
      : ua.includes("android")
        ? "Android"
        : ua.includes("mac os") || ua.includes("macintosh")
          ? "macOS"
          : ua.includes("windows")
            ? "Windows"
            : ua.includes("linux")
              ? "Linux"
              : "Устройство";
  const browser = ua.includes("edg/")
    ? "Edge"
    : ua.includes("firefox/")
      ? "Firefox"
      : ua.includes("chrome/") || ua.includes("crios/")
        ? "Chrome"
        : ua.includes("safari/")
          ? "Safari"
          : "Браузер";
  return `${os} • ${browser}`;
}

export async function registerPushRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/push/vapid-public-key", async (_request, reply) => {
    const cfg = await getVapidPublicConfig();
    return reply.send(cfg);
  });

  app.get("/api/v1/push/subscriptions", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const rows = await db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, auth.sub))
      .orderBy(desc(pushSubscriptions.updatedAt));

    return reply.send({
      subscriptions: rows.map(toDto),
    });
  });

  app.post("/api/v1/push/subscriptions", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const parsed = upsertPushSubscriptionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: "Некорректные данные подписки", details: parsed.error.flatten() });
    }

    const endpointCheck = await validateOutboundUrl(parsed.data.endpoint, {
      requireHttps: true,
      allowPrivateNetwork: false,
    });
    if (!endpointCheck.ok) {
      return reply.code(400).send({ error: `Недопустимый endpoint Web Push: ${endpointCheck.error}` });
    }

    const ua =
      typeof request.headers["user-agent"] === "string"
        ? request.headers["user-agent"].slice(0, 500)
        : null;
    const label = parsed.data.deviceLabel?.trim() || inferDeviceLabel(ua ?? undefined);
    const now = new Date();

    const [existing] = await db
      .select()
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, parsed.data.endpoint))
      .limit(1);

    const sameOwner = existing && existing.userId === auth.sub;

    const [saved] = await db
      .insert(pushSubscriptions)
      .values({
        userId: auth.sub,
        endpoint: parsed.data.endpoint,
        p256dh: parsed.data.keys.p256dh,
        auth: parsed.data.keys.auth,
        deviceLabel: label,
        userAgent: ua,
        notifyMessages: parsed.data.notifyMessages ?? true,
        notifyCalls: parsed.data.notifyCalls ?? true,
        notifyMail: parsed.data.notifyMail ?? true,
        privacyHideContent: parsed.data.privacyHideContent ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          userId: auth.sub,
          p256dh: parsed.data.keys.p256dh,
          auth: parsed.data.keys.auth,
          deviceLabel: sameOwner
            ? parsed.data.deviceLabel?.trim() || existing.deviceLabel || label
            : label,
          userAgent: ua,
          notifyMessages: sameOwner
            ? (parsed.data.notifyMessages ?? existing.notifyMessages)
            : (parsed.data.notifyMessages ?? true),
          notifyCalls: sameOwner
            ? (parsed.data.notifyCalls ?? existing.notifyCalls)
            : (parsed.data.notifyCalls ?? true),
          notifyMail: sameOwner
            ? (parsed.data.notifyMail ?? existing.notifyMail)
            : (parsed.data.notifyMail ?? true),
          privacyHideContent: sameOwner
            ? (parsed.data.privacyHideContent ?? existing.privacyHideContent)
            : (parsed.data.privacyHideContent ?? false),
          lastSuccessAt: sameOwner ? existing.lastSuccessAt : null,
          lastErrorAt: sameOwner ? existing.lastErrorAt : null,
          updatedAt: now,
        },
      })
      .returning();

    return reply.code(existing ? 200 : 201).send({ subscription: toDto(saved!) });
  });

  app.patch<{ Params: { id: string } }>(
    "/api/v1/push/subscriptions/:id",
    async (request, reply) => {
      const auth = await requireUser(request, reply);
      if (!auth) return;

      const parsedId = uuidSchema.safeParse(request.params.id);
      if (!parsedId.success) {
        return reply.code(404).send({ error: "Подписка не найдена" });
      }

      const parsed = updatePushPreferencesSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .code(400)
          .send({ error: "Некорректные настройки уведомлений", details: parsed.error.flatten() });
      }

      const [existing] = await db
        .select()
        .from(pushSubscriptions)
        .where(
          and(eq(pushSubscriptions.id, parsedId.data), eq(pushSubscriptions.userId, auth.sub)),
        )
        .limit(1);

      if (!existing) {
        return reply.code(404).send({ error: "Подписка не найдена" });
      }

      const [updated] = await db
        .update(pushSubscriptions)
        .set({
          deviceLabel: parsed.data.deviceLabel?.trim() || existing.deviceLabel,
          notifyMessages: parsed.data.notifyMessages ?? existing.notifyMessages,
          notifyCalls: parsed.data.notifyCalls ?? existing.notifyCalls,
          notifyMail: parsed.data.notifyMail ?? existing.notifyMail,
          privacyHideContent: parsed.data.privacyHideContent ?? existing.privacyHideContent,
          updatedAt: new Date(),
        })
        .where(eq(pushSubscriptions.id, existing.id))
        .returning();

      return reply.send({ subscription: toDto(updated!) });
    },
  );

  app.delete("/api/v1/push/subscriptions", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const parsed = deletePushSubscriptionSchema.safeParse(request.body ?? {});
    if (!parsed.success || (!parsed.data.endpoint && !parsed.data.id)) {
      return reply.code(400).send({ error: "Укажите endpoint или id подписки" });
    }

    if (parsed.data.id) {
      await db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, parsed.data.id), eq(pushSubscriptions.userId, auth.sub)));
    } else if (parsed.data.endpoint) {
      await db
        .delete(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.endpoint, parsed.data.endpoint),
            eq(pushSubscriptions.userId, auth.sub),
          ),
        );
    }

    return reply.send({ ok: true });
  });

  app.post("/api/v1/push/test", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const result = await sendPushToUsers(
      [auth.sub],
      {
        type: "test",
        title: "LSM.Comms • Проверка уведомлений",
        body: `Фоновые push-уведомления работают для ${auth.displayName}`,
        tag: "lsm-test-push",
        url: "/",
        renotify: true,
        timestamp: new Date().toISOString(),
      },
      {
        category: "test",
        ttl: 60,
        urgency: "high",
      },
    );

    return reply.send({ ok: true, result });
  });
}
