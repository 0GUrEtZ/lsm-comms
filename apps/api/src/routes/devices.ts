import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import {
  deleteDeviceTokenSchema,
  registerDeviceTokenSchema,
  type DeviceTokenDTO,
} from "@lsm/shared";
import { db } from "../db/index.js";
import { deviceTokens } from "../db/schema.js";
import { requireUser } from "./auth.js";

function toDeviceTokenDto(row: typeof deviceTokens.$inferSelect): DeviceTokenDTO {
  return {
    id: row.id,
    platform: row.platform,
    token: row.token,
    deviceLabel: row.deviceLabel,
    appVersion: row.appVersion ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function registerDeviceRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/v1/devices", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const rows = await db
      .select()
      .from(deviceTokens)
      .where(eq(deviceTokens.userId, auth.sub))
      .orderBy(desc(deviceTokens.updatedAt));

    return reply.send({ devices: rows.map(toDeviceTokenDto) });
  });

  app.post("/api/v1/devices/token", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const parsed = registerDeviceTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    const now = new Date();
    const { platform, token, deviceLabel, appVersion } = parsed.data;

    const [existing] = await db
      .select()
      .from(deviceTokens)
      .where(and(eq(deviceTokens.userId, auth.sub), eq(deviceTokens.token, token)))
      .limit(1);

    if (existing) {
      const [updated] = await db
        .update(deviceTokens)
        .set({
          platform,
          deviceLabel: deviceLabel ?? existing.deviceLabel,
          appVersion: appVersion ?? existing.appVersion,
          updatedAt: now,
        })
        .where(eq(deviceTokens.id, existing.id))
        .returning();
      return reply.send({ device: toDeviceTokenDto(updated!) });
    }

    const [created] = await db
      .insert(deviceTokens)
      .values({
        userId: auth.sub,
        platform,
        token,
        deviceLabel: deviceLabel ?? (platform === "desktop_electron" ? "Desktop App" : "Mobile App"),
        appVersion: appVersion ?? null,
        updatedAt: now,
      })
      .returning();

    return reply.code(201).send({ device: toDeviceTokenDto(created!) });
  });

  app.delete("/api/v1/devices/token", async (request, reply) => {
    const auth = await requireUser(request, reply);
    if (!auth) return;

    const parsed = deleteDeviceTokenSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: "Validation error", details: parsed.error.flatten() });
    }

    if (parsed.data.id) {
      await db
        .delete(deviceTokens)
        .where(and(eq(deviceTokens.id, parsed.data.id), eq(deviceTokens.userId, auth.sub)));
      return reply.send({ ok: true });
    }

    if (parsed.data.token) {
      await db
        .delete(deviceTokens)
        .where(and(eq(deviceTokens.token, parsed.data.token), eq(deviceTokens.userId, auth.sub)));
      return reply.send({ ok: true });
    }

    return reply.code(400).send({ error: "Укажите id или token устройства" });
  });
}
